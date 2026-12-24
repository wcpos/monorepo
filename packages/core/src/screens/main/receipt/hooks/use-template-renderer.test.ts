/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react';
import { BehaviorSubject } from 'rxjs';

import { loadBarcodeLibrary } from '@wcpos/receipt-renderer/barcode-library';

import { renderOfflineTemplatePreview, useTemplateRenderer } from './use-template-renderer';

beforeAll(() => loadBarcodeLibrary());

const mockUseReceiptData = jest.fn();
let mockTemplatesSynced = true;
const mockUseActiveTemplates = jest.fn((..._args: unknown[]) => []);
const createStore = (dp = 2) => ({
	name: 'Test Store',
	wc_price_decimals$: new BehaviorSubject(dp),
});
const mockUseAppState = jest.fn(() => ({ store: createStore() }));
const mockUseOnlineStatus = jest.fn(() => ({
	status: 'online-website-available',
}));
const mockBuildReceiptData = jest.fn(
	(
		order: Record<string, unknown>,
		store: Record<string, unknown>,
		dp?: number,
		_options?: Record<string, unknown>
	) => ({
		source: 'local',
		order,
		store,
		dp,
	})
);

jest.mock('@wcpos/query', () => ({
	useDocField: jest.requireActual('@wcpos/core-test/mock-use-doc-field').mockUseDocField,
}));

jest.mock('./use-receipt-data', () => ({
	useReceiptData: (...args: unknown[]) => mockUseReceiptData(...args),
}));

jest.mock('./use-active-templates', () => ({
	useActiveTemplatesState: (...args: unknown[]) => ({
		templates: mockUseActiveTemplates(...args),
		synced: mockTemplatesSynced,
	}),
}));

jest.mock('../../contexts/tax-rates', () => ({
	useTaxRates: () => {
		throw new Error('useTaxRates must be called within TaxRatesProvider');
	},
}));

jest.mock('../../contexts/tax-rates/provider', () => ({
	useTaxSettingsOptional: () => null,
}));

jest.mock('../../../../contexts/app-state', () => ({
	useAppState: () => mockUseAppState(),
}));

jest.mock('@wcpos/hooks/use-online-status', () => ({
	useOnlineStatus: () => mockUseOnlineStatus(),
}));

jest.mock('../utils/build-receipt-data', () => ({
	buildReceiptData: (
		order: Record<string, unknown>,
		store: Record<string, unknown>,
		dp?: number,
		options?: Record<string, unknown>
	) => mockBuildReceiptData(order, store, dp, options),
}));

jest.mock('@wcpos/printer', () => ({
	renderThermalPreview: jest.fn(() => '<div>thermal preview</div>'),
	mapReceiptData: jest.fn((data: Record<string, unknown>) => data),
	formatReceiptData: jest.fn((data: Record<string, unknown>) => data),
}));

jest.mock('../../hooks/use-order-status-label', () => ({
	useOrderStatusLabel: () => ({
		items: [],
		getLabel: (status: string) => status,
	}),
}));

const defaultOptions = {
	orderId: 42,
	baseReceiptURL: undefined,
	mode: 'live' as const,
	order: { id: 42, total: '10.00' },
};

describe('useTemplateRenderer', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockTemplatesSynced = true;
		mockUseReceiptData.mockReturnValue({ data: null, isLoading: false });
		mockUseActiveTemplates.mockReturnValue([]);
		mockUseAppState.mockReturnValue({ store: createStore() });
		mockUseOnlineStatus.mockReturnValue({ status: 'online-website-available' });
	});

	// Receipt-only fallback fields lose every report figure, before sync and without a usable template.
	it.each(['loading', 'empty', 'legacy', 'missing-content', 'broken'])(
		'renders report figures without a usable template: %s',
		async (state) => {
			mockTemplatesSynced = state !== 'loading';
			mockUseActiveTemplates.mockReturnValue(
				state === 'legacy'
					? ([{ id: 1, offline_capable: false, engine: 'legacy-php' }] as never)
					: state === 'missing-content'
						? ([{ id: 1, offline_capable: true, engine: 'logicless', content: '' }] as never)
						: state === 'broken'
							? ([
									{ id: 1, offline_capable: true, engine: 'logicless', content: '{{#report}}' },
								] as never)
							: []
			);
			const rows = [{ cells: [{ formatted: '£12.34', align: 'right' }] }];
			const localReport = {
				report: {
					title: 'Sales by payment method',
					subtitle: 'Completed sales',
					scope: { label: 'Today · Front' },
					columns: [{ label: 'Amount', align: 'right' }],
					column_count: 1,
					rows,
					has_groups: false,
					groups: [
						{ label: 'Cash', rows, subtotal: { cells: [{ formatted: '£24.68', align: 'right' }] } },
					],
					totals: { cells: [{ formatted: '£37.02', align: 'right' }] },
					is_partial: true,
					partial_reason: 'Incomplete range',
					generated_at: { datetime: '30 Oct 2026, 12:00' },
				},
				store: { name: 'Test Store' },
				software: { name: 'WCPOS', plugin_version: 'test' },
				fiscal: { document_type: 'report', is_report_document: true },
			};
			const { result, rerender } = renderHook(
				({ hasGroups }) =>
					useTemplateRenderer({
						...defaultOptions,
						order: undefined,
						orderId: undefined,
						templateType: 'report',
						localReport: {
							...localReport,
							report: { ...localReport.report, has_groups: hasGroups },
						},
					}),
				{ initialProps: { hasGroups: false } }
			);
			for (const text of [
				'Sales by payment method',
				'Completed sales',
				'Test Store · Today · Front',
				'Amount',
				'£12.34',
				'£37.02',
				'Incomplete range',
				'30 Oct 2026, 12:00',
				'WCPOS test',
			]) {
				expect(result.current.renderedHtml).toContain(text);
			}
			expect(result.current.renderedHtml).not.toContain('undefined');
			expect(result.current.renderedHtml).not.toContain('£24.68');
			rerender({ hasGroups: true });
			expect(result.current.renderedHtml).toContain('Cash');
			expect(result.current.renderedHtml).toContain('£24.68');
			expect(result.current.renderedHtml?.match(/£12.34/g)).toHaveLength(1);
			expect(result.current.selectedTemplateEngine).toBe('logicless');
			const printed = await result.current.preparePrintContent(jest.fn());
			expect(printed.html).toBe(result.current.renderedHtml);
		}
	);

	it('keeps the chosen template when Sync assigns a server id to the same record', () => {
		mockUseActiveTemplates.mockReturnValue([{ id: 1 }, { id: 2 }] as never);
		const { result, rerender } = renderHook(
			({ orderId }: { orderId: number | undefined }) =>
				useTemplateRenderer({ ...defaultOptions, orderId, orderUuid: 'local-order' }),
			{ initialProps: { orderId: undefined as number | undefined } }
		);

		act(() => result.current.setSelectedTemplateId(2));
		expect(result.current.selectedTemplateId).toBe(2);
		rerender({ orderId: 42 });
		expect(result.current.selectedTemplateId).toBe(2);
	});

	describe('receiptData selection', () => {
		it('local receipt build receives storedValueBalances', () => {
			const storedValueBalances = { '418': '0.00' };
			renderHook(() => useTemplateRenderer({ ...defaultOptions, storedValueBalances }));
			expect(mockBuildReceiptData).toHaveBeenCalledWith(
				defaultOptions.order,
				expect.anything(),
				2,
				expect.objectContaining({ storedValueBalances })
			);
		});

		it('uses API data when available', () => {
			const apiData = { source: 'api', meta: { order_number: '123' } };
			mockUseReceiptData.mockReturnValue({ data: apiData, isLoading: false });

			const { result } = renderHook(() => useTemplateRenderer(defaultOptions));

			expect(result.current.receiptData).toBe(apiData);
			expect(mockBuildReceiptData).not.toHaveBeenCalled();
		});

		it('falls back to local data when API data is null', () => {
			mockUseReceiptData.mockReturnValue({ data: null, isLoading: false });

			const { result } = renderHook(() => useTemplateRenderer(defaultOptions));

			expect(result.current.receiptData).toEqual({
				source: 'local',
				order: defaultOptions.order,
				store: expect.objectContaining({ name: 'Test Store' }),
				dp: 2,
			});
			expect(mockBuildReceiptData).toHaveBeenCalledWith(
				defaultOptions.order,
				{
					name: 'Test Store',
					wc_price_decimals$: expect.anything(),
				},
				2,
				expect.objectContaining({ getStatusLabel: expect.any(Function) })
			);
		});

		it('falls back to store wc_price_decimals when TaxRatesProvider is absent', () => {
			const store = createStore(3);
			mockUseAppState.mockReturnValue({ store });

			const { result } = renderHook(() => useTemplateRenderer(defaultOptions));

			expect(result.current.receiptData).toEqual({
				source: 'local',
				order: defaultOptions.order,
				store,
				dp: 3,
			});
			expect(mockBuildReceiptData).toHaveBeenCalledWith(
				defaultOptions.order,
				expect.objectContaining({ name: 'Test Store' }),
				3,
				expect.objectContaining({ getStatusLabel: expect.any(Function) })
			);
		});

		it('passes the store receipt label dictionary to the local builder', () => {
			const store = {
				...createStore(),
				receipt_i18n$: new BehaviorSubject({ order: 'Bestelling' }),
			};
			mockUseAppState.mockReturnValue({ store });

			renderHook(() => useTemplateRenderer(defaultOptions));

			expect(mockBuildReceiptData).toHaveBeenLastCalledWith(
				defaultOptions.order,
				expect.anything(),
				2,
				expect.objectContaining({ receiptI18n: { order: 'Bestelling' } })
			);
		});

		it('rebuilds the fallback render when the dictionary syncs in mid-screen', () => {
			// The store RxDocument identity is stable, so without the useDocField
			// subscription the memo would never recompute and a dictionary arriving
			// after mount would keep rendering English defaults (#1252).
			const receiptI18n$ = new BehaviorSubject<Record<string, string>>({});
			const store = { ...createStore(), receipt_i18n$: receiptI18n$ };
			mockUseAppState.mockReturnValue({ store });

			renderHook(() => useTemplateRenderer(defaultOptions));

			expect(mockBuildReceiptData).toHaveBeenLastCalledWith(
				defaultOptions.order,
				expect.anything(),
				2,
				expect.objectContaining({ receiptI18n: {} })
			);

			act(() => receiptI18n$.next({ order: 'Bestelling' }));

			expect(mockBuildReceiptData).toHaveBeenLastCalledWith(
				defaultOptions.order,
				expect.anything(),
				2,
				expect.objectContaining({ receiptI18n: { order: 'Bestelling' } })
			);
		});

		it('returns null when no API data and no order', () => {
			mockUseReceiptData.mockReturnValue({ data: null, isLoading: false });

			const { result } = renderHook(() =>
				useTemplateRenderer({ ...defaultOptions, order: undefined })
			);

			expect(result.current.receiptData).toBeNull();
		});
	});

	describe('isSyncing', () => {
		it('is true when loading and no API data yet', () => {
			mockUseReceiptData.mockReturnValue({ data: null, isLoading: true });

			const { result } = renderHook(() => useTemplateRenderer(defaultOptions));

			expect(result.current.isSyncing).toBe(true);
		});

		it('is false when loading is complete', () => {
			const apiData = { source: 'api' };
			mockUseReceiptData.mockReturnValue({ data: apiData, isLoading: false });

			const { result } = renderHook(() => useTemplateRenderer(defaultOptions));

			expect(result.current.isSyncing).toBe(false);
		});

		it('is false when API data has arrived even if loading flag is stale', () => {
			const apiData = { source: 'api' };
			mockUseReceiptData.mockReturnValue({ data: apiData, isLoading: true });

			const { result } = renderHook(() => useTemplateRenderer(defaultOptions));

			expect(result.current.isSyncing).toBe(false);
		});

		it('is false when loading completes without data', () => {
			mockUseReceiptData.mockReturnValue({ data: null, isLoading: false });

			const { result } = renderHook(() => useTemplateRenderer(defaultOptions));

			expect(result.current.isSyncing).toBe(false);
		});
	});

	describe('isOffline', () => {
		it('is false when online', () => {
			mockUseOnlineStatus.mockReturnValue({
				status: 'online-website-available',
			});

			const { result } = renderHook(() => useTemplateRenderer(defaultOptions));

			expect(result.current.isOffline).toBe(false);
		});

		it('is true when offline', () => {
			mockUseOnlineStatus.mockReturnValue({ status: 'offline' });

			const { result } = renderHook(() => useTemplateRenderer(defaultOptions));

			expect(result.current.isOffline).toBe(true);
		});

		it('is true when website is unavailable', () => {
			mockUseOnlineStatus.mockReturnValue({
				status: 'online-website-unavailable',
			});

			const { result } = renderHook(() => useTemplateRenderer(defaultOptions));

			expect(result.current.isOffline).toBe(true);
		});
	});

	describe('hasFinalData', () => {
		it.each([
			[
				'offline',
				{ status: 'offline', orderId: 42, data: null, error: null, hasResponded: false },
				true,
			],
			[
				'fetch error',
				{
					status: 'online-website-available',
					orderId: 42,
					data: null,
					error: new Error('fetch failed'),
					hasResponded: true,
				},
				true,
			],
			[
				'settled empty response',
				{
					status: 'online-website-available',
					orderId: 42,
					data: null,
					error: null,
					hasResponded: true,
				},
				true,
			],
			[
				'API data present',
				{
					status: 'online-website-available',
					orderId: 42,
					data: { source: 'api' },
					error: null,
					hasResponded: true,
				},
				true,
			],
			[
				'order ID undefined',
				{
					status: 'online-website-available',
					orderId: undefined,
					data: null,
					error: null,
					hasResponded: false,
				},
				true,
			],
		] as const)('is %s', (_case, { status, orderId, data, error, hasResponded }, expected) => {
			mockUseOnlineStatus.mockReturnValue({ status });
			mockUseReceiptData.mockReturnValue({ data, error, hasResponded, isLoading: false });

			const { result } = renderHook(() => useTemplateRenderer({ ...defaultOptions, orderId }));

			expect(result.current.hasFinalData).toBe(expected);
		});

		it('stops waiting for a pending fetch after the settle deadline', () => {
			jest.useFakeTimers();
			try {
				mockUseReceiptData.mockReturnValue({
					data: null,
					error: null,
					hasResponded: false,
					isLoading: true,
				});

				const { result } = renderHook(() => useTemplateRenderer(defaultOptions));

				expect(result.current.hasFinalData).toBe(false);
				expect(result.current.isSyncing).toBe(true);

				act(() => jest.advanceTimersByTime(8000));

				expect(result.current.hasFinalData).toBe(true);
				expect(result.current.isSyncing).toBe(false);
			} finally {
				jest.useRealTimers();
			}
		});
	});
});

describe('renderOfflineTemplatePreview', () => {
	it('renders logicless barcode elements through the canonical renderer', () => {
		const html = renderOfflineTemplatePreview({
			engine: 'logicless',
			content: '<div>Order <barcode type="code128" height="40">{{order.number}}</barcode></div>',
			receiptData: {
				order: { id: 1001, number: '1001', currency: 'USD' },
				store: { name: 'Demo Store' },
				lines: [],
				totals: {
					subtotal_incl: 0,
					subtotal_excl: 0,
					total_incl: 0,
					total_excl: 0,
					tax_total: 0,
					paid_total: 0,
					change_total: 0,
				},
				payments: [],
			},
		});

		expect(html).toContain('data-barcode-kind="barcode"');
		expect(html).toContain('data-barcode-value="1001"');
		expect(html).not.toContain('<barcode');
	});

	it('renders thermal barcode elements through the canonical renderer', () => {
		const html = renderOfflineTemplatePreview({
			engine: 'thermal',
			content: '<receipt><barcode type="code128">{{order.number}}</barcode></receipt>',
			receiptData: {
				order: { id: 1001, number: '1001', currency: 'USD' },
				store: { name: 'Demo Store' },
				lines: [],
				totals: {
					subtotal_incl: 0,
					subtotal_excl: 0,
					total_incl: 0,
					total_excl: 0,
					tax_total: 0,
					paid_total: 0,
					change_total: 0,
				},
				payments: [],
			},
		});

		expect(html).toContain("font-family: 'Courier New'");
		expect(html).toContain('data-barcode-value="1001"');
	});

	it.each([null, undefined])('defaults %s engines to the logicless preview path', (engine) => {
		const html = renderOfflineTemplatePreview({
			engine,
			content:
				'<div>Order {{order.number}}</div><barcode type="code128">{{order.number}}</barcode>',
			receiptData: {
				order: { id: 1001, number: '1001', currency: 'USD' },
				store: { name: 'Demo Store' },
				lines: [],
				totals: {
					subtotal_incl: 0,
					subtotal_excl: 0,
					total_incl: 0,
					total_excl: 0,
					tax_total: 0,
					paid_total: 0,
					change_total: 0,
				},
				payments: [],
			},
		});

		expect(html).toContain('Order 1001');
		expect(html).toContain('data-barcode-value="1001"');
		expect(html).not.toContain('<barcode');
	});

	it('passes formatted template data to logicless templates', () => {
		const html = renderOfflineTemplatePreview({
			engine: 'logicless',
			content: '<div>{{totals.total_incl_display}}</div>',
			receiptData: {
				order: { id: 1001, number: '1001', currency: 'USD' },
				store: { name: 'Demo Store' },
				lines: [],
				totals: {
					subtotal_incl: 12.5,
					subtotal_excl: 12.5,
					total_incl: 12.5,
					total_excl: 12.5,
					tax_total: 0,
					paid_total: 0,
					change_total: 0,
				},
				payments: [],
			},
		});

		expect(html).toContain('12.50');
	});

	it('throws for unsupported template engines', () => {
		expect(() =>
			renderOfflineTemplatePreview({
				engine: 'unsupported',
				content: '<div>{{order.number}}</div>',
				receiptData: {},
			})
		).toThrow('Unsupported template engine: unsupported');
	});
});

jest.mock('../../../../services/register/use-register', () => ({ useRegister: () => null }));

it.each(['offline', 'online-website-available'])(
	'prints an unsent closure from its frozen local report when %s',
	async (status) => {
		mockUseOnlineStatus.mockReturnValue({ status });
		const fetchForPrint = jest.fn();
		mockUseReceiptData.mockReturnValue({ data: null, fetchForPrint });
		mockUseActiveTemplates.mockReturnValue([]);
		const localReport = {
			title: 'Z-report',
			order_number: 'Closure 1',
			footer: 'Unsynced',
			line_items: [{ name: 'Counted', amount: '150.00' }],
		};
		const { result } = renderHook(() =>
			useTemplateRenderer({
				...defaultOptions,
				order: undefined,
				orderId: undefined,
				document: 'closure:s',
				documentReady: false,
				localReport,
			})
		);
		const printed = await result.current.preparePrintContent(jest.fn(async () => 2));
		expect(printed.receiptData).toMatchObject({
			...localReport,
			fiscal: { is_reprint: true, reprint_count: 1 },
		});
		expect(printed.html).toContain('Closure 1');
		expect(printed.html).toContain('150.00');
		expect(printed.html).toContain('Unsynced');
		expect(fetchForPrint).not.toHaveBeenCalled();
	}
);
it('uses fresh server-marked closure data for printing, not the preview', async () => {
	mockUseOnlineStatus.mockReturnValue({ status: 'online-website-available' });
	const formatReport = (data: Record<string, unknown>) => ({ ...data, title: 'Z-report' });
	mockUseReceiptData.mockReturnValue({
		data: { footer: 'Original' },
		fetchForPrint: async () => ({ footer: 'Reprint copy' }),
	});
	mockUseActiveTemplates.mockReturnValue([]);
	const { result } = renderHook(() =>
		useTemplateRenderer({
			...defaultOptions,
			order: undefined,
			orderId: undefined,
			document: 'closure:s',
			localReport: { footer: 'Offline' },
			formatReport,
		})
	);
	expect(result.current.renderedHtml).toContain('Original');
	const printed = await result.current.preparePrintContent(jest.fn());
	expect(printed.html).toContain('Reprint copy');
	expect(printed.html).not.toContain('Original');
});

it.each(['offline', 'online-website-available'])(
	'never builds a refund locally when %s',
	async (status) => {
		jest.clearAllMocks();
		mockUseOnlineStatus.mockReturnValue({ status });
		mockUseReceiptData.mockReturnValue({
			data: null,
			fetchForPrint: jest.fn().mockRejectedValue(new Error('404')),
		});
		const { result } = renderHook(() =>
			useTemplateRenderer({
				...defaultOptions,
				document: 'refund:12',
				baseReceiptURL: 'https://store.test/receipt/42',
			})
		);
		const count = jest.fn();
		expect(result.current.receiptData).toBeNull();
		expect(result.current.receiptUrl).toBeNull();
		await expect(result.current.preparePrintContent(count)).rejects.toThrow(
			'receipt_document_requires_store'
		);
		expect(mockBuildReceiptData).not.toHaveBeenCalled();
		expect(count).not.toHaveBeenCalled();
	}
);

it.each(['https://store.test/receipt/42?foo=bar#preview', '/receipt/42?foo=bar#preview'])(
	'preserves the refund selector on legacy preview URL %s',
	async (baseReceiptURL) => {
		mockUseOnlineStatus.mockReturnValue({ status: 'online-website-available' });
		const data = { fiscal: { document_type: 'refund' } };
		mockUseReceiptData.mockReturnValue({ data, fetchForPrint: jest.fn().mockResolvedValue(data) });
		mockUseActiveTemplates.mockReturnValue([]);
		const { result } = renderHook(() =>
			useTemplateRenderer({ ...defaultOptions, document: 'refund:12', baseReceiptURL })
		);
		const url = new URL(result.current.receiptUrl!, 'https://store.test');
		expect(url.searchParams.get('document')).toBe('refund:12');
		expect(url.searchParams.get('mode')).toBe('fiscal');
		expect(url.searchParams.get('foo')).toBe('bar');
		expect(url.hash).toBe('#preview');
		const count = jest.fn();
		expect((await result.current.preparePrintContent(count)).receiptData).toBe(data);
		expect(count).not.toHaveBeenCalled();
	}
);

// Revert: feed the closure through the order normalizer (which drops its fields), or select report templates.
it('renders the orderless closure envelope unchanged through its closure template online and offline', () => {
	const local = {
		closure: { number: 4 },
		order: { currency: 'USD' },
		fiscal: { document_type: 'closure' },
	};
	const remote = { ...local, closure: { number: 9 } };
	mockUseActiveTemplates.mockReturnValue([
		{
			id: 'closure-core',
			engine: 'logicless',
			offline_capable: true,
			content: '<b>{{closure.number}}</b>',
		},
	] as never);
	mockUseReceiptData.mockReturnValue({ data: remote, hasResponded: true, isLoading: false });
	mockUseOnlineStatus.mockReturnValue({ status: 'online-website-available' });
	const { result, rerender } = renderHook(() =>
		useTemplateRenderer({
			...defaultOptions,
			orderId: undefined,
			order: undefined,
			document: 'closure:uuid',
			localReport: local,
			templateType: 'closure',
			storeId: 7,
		})
	);
	expect(mockUseActiveTemplates).toHaveBeenLastCalledWith('closure', 7);
	expect(mockUseReceiptData).toHaveBeenLastCalledWith({
		previewEnabled: true,
		orderId: undefined,
		mode: 'fiscal',
		document: 'closure:uuid',
		isReprint: false,
	});
	expect(result.current.renderedHtml).toBe('<b>9</b>');
	mockUseOnlineStatus.mockReturnValue({ status: 'offline' });
	rerender();
	expect(result.current.renderedHtml).toBe('<b>4</b>');
	expect(mockUseReceiptData).toHaveBeenLastCalledWith({
		previewEnabled: true,
		orderId: undefined,
		mode: 'fiscal',
		document: undefined,
		isReprint: false,
	});
});
// Revert: require an order-derived URL for a merchant's PHP closure template.
it('addresses the orderless legacy closure page without an order', () => {
	mockUseAppState.mockReturnValue({
		store: createStore(),
		site: { url: 'https://shop.test/subdir/' },
	} as never);
	mockUseOnlineStatus.mockReturnValue({ status: 'online-website-available' });
	mockUseReceiptData.mockReturnValue({
		data: { closure: { number: 9 } },
		hasResponded: true,
		isLoading: false,
	});
	mockUseActiveTemplates.mockReturnValue([
		{ id: 77, engine: 'legacy-php', offline_capable: false },
	] as never);
	const { result } = renderHook(() =>
		useTemplateRenderer({
			...defaultOptions,
			orderId: undefined,
			order: undefined,
			document: 'closure:uuid',
			templateType: 'closure',
		})
	);
	const url = new URL(result.current.receiptUrl!);
	expect(url.pathname).toBe('/subdir/');
	expect(url.searchParams.get('wcpos-receipt')).toBe('0');
	expect(url.searchParams.get('document')).toBe('closure:uuid');
	expect(url.searchParams.get('template')).toBe('77');
});

jest.mock('../../../../hooks/use-store-day', () => ({
	useStoreDay: () => ({ timezone: 'America/Los_Angeles' }),
}));
jest.mock('../../../../hooks/use-locale', () => ({
	useLocale: () => ({ code: 'en-GB' }),
}));

// Revert: update only last_printed_at_gmt, leaving the template's order.printed at preview time.
it.each([
	['offline', true],
	['online-website-available', false],
])(
	'refreshes the rendered closure print date at dispatch when %s (ready: %s)',
	async (status, documentReady) => {
		jest.useFakeTimers().setSystemTime(new Date('2026-09-17T09:00:00Z'));
		try {
			mockUseOnlineStatus.mockReturnValue({ status });
			const fetchForPrint = jest.fn();
			mockUseReceiptData.mockReturnValue({ data: null, fetchForPrint });
			mockUseActiveTemplates.mockReturnValue([
				{
					id: 'closure',
					offline_capable: true,
					engine: 'logicless',
					content: '<p>{{order.printed.datetime}} / {{order.printed.time}}</p>',
				},
			] as never);
			const localReport = {
				order: { currency: 'GBP', printed: { datetime: '17 Sept 2026, 02:00', time: '02:00' } },
				closure: { last_printed_at_gmt: '2026-09-17T09:00:00.000Z' },
			};
			const { result } = renderHook(() =>
				useTemplateRenderer({
					...defaultOptions,
					order: undefined,
					orderId: undefined,
					document: 'closure:s',
					templateType: 'closure',
					documentReady,
					localReport,
				})
			);
			expect(result.current.renderedHtml).toContain('02:00');
			jest.setSystemTime(new Date('2026-09-17T10:15:00Z'));
			const printed = await result.current.preparePrintContent(jest.fn(async () => 2));
			expect(printed.receiptData).toMatchObject({
				order: {
					currency: 'GBP',
					printed: {
						datetime: '17 Sept 2026, 03:15',
						time: '03:15',
						date_ymd: '2026-09-17',
					},
				},
				closure: { last_printed_at_gmt: '2026-09-17T10:15:00.000Z' },
			});
			expect(printed.html).toContain('17 Sept 2026, 03:15 / 03:15');
			expect(fetchForPrint).not.toHaveBeenCalled();
			expect(localReport.order.printed.time).toBe('02:00');
		} finally {
			jest.useRealTimers();
		}
	}
);

// Revert: let local X-reports reuse the preview timestamp (or reject their online fallback).
it.each(
	['offline', 'online-website-available'].flatMap((status) =>
		['xreport', 'handover'].map((variant) => [status, variant])
	)
)('refreshes the local report timestamp at dispatch when %s (%s)', async (status, variant) => {
	jest.useFakeTimers().setSystemTime(new Date('2026-09-17T09:00:00Z'));
	try {
		mockUseOnlineStatus.mockReturnValue({ status });
		const fetchForPrint = jest.fn().mockRejectedValue(new Error('Unavailable'));
		mockUseReceiptData.mockReturnValue({ data: null, fetchForPrint });
		mockUseActiveTemplates.mockReturnValue([
			{
				id: 'closure',
				offline_capable: true,
				engine: 'logicless',
				content: '<p>{{order.printed.datetime}} / {{order.printed.time}}</p>',
			},
		] as never);
		const localReport = {
			order: { currency: 'GBP', printed: { datetime: '17 Sept 2026, 02:00', time: '02:00' } },
			closure: { status: 'open' },
			fiscal: { document_type: variant, is_reprint: false },
		};
		const { result } = renderHook(() =>
			useTemplateRenderer({
				...defaultOptions,
				order: undefined,
				orderId: undefined,
				document: `${variant}:s`,
				templateType: 'closure',
				localReport,
			})
		);
		expect(result.current.renderedHtml).toContain('02:00');
		jest.setSystemTime(new Date('2026-09-17T10:15:00Z'));
		const count = jest.fn();
		const printed = await result.current.preparePrintContent(count);
		expect(printed.html).toContain('17 Sept 2026, 03:15 / 03:15');
		expect(printed.receiptData).toMatchObject({
			order: { currency: 'GBP' },
			fiscal: { document_type: variant, is_reprint: false },
		});
		expect(count).not.toHaveBeenCalled();
		expect(fetchForPrint).toHaveBeenCalledTimes(status === 'offline' ? 0 : 1);
		expect(localReport.order.printed.time).toBe('02:00');
	} finally {
		jest.useRealTimers();
	}
});

// ADR 0040 Decided 1 rule 1: a sale the store has not heard renders locally, its line first.
it('renders a local-only sale from local data with the awaiting-store line, and drops both once answered', async () => {
	mockUseOnlineStatus.mockReturnValue({ status: 'online-website-available' });
	mockUseReceiptData.mockReturnValue({ data: null, isLoading: false, hasResponded: false });
	mockUseActiveTemplates.mockReturnValue([
		{
			id: 'html',
			engine: 'logicless',
			offline_capable: true,
			is_active: true,
			content: '<b>R</b>',
		},
		{
			id: 'thermal',
			engine: 'thermal',
			offline_capable: true,
			content: '<receipt><text>R</text></receipt>',
		},
	] as never);
	const line = 'Awaiting store · not yet confirmed';
	const { result, rerender } = renderHook(
		({ awaitingStoreLine }: { awaitingStoreLine: string | null }) =>
			useTemplateRenderer({
				...defaultOptions,
				localOnly: awaitingStoreLine !== null,
				awaitingStoreLine,
			}),
		{ initialProps: { awaitingStoreLine: line as string | null } }
	);
	expect(result.current.isOffline).toBe(true);
	expect(mockUseReceiptData).toHaveBeenLastCalledWith(
		expect.objectContaining({ orderId: undefined })
	);
	expect(result.current.renderedHtml).toBe(
		`<p class="wcpos-awaiting-store" style="text-align:center;font-weight:700;margin:0 0 8px">${line}</p><b>R</b>`
	);
	expect((await result.current.preparePrintContent(jest.fn(async () => 1))).html).toContain(
		'wcpos-awaiting-store'
	);
	// The thermal template prints it from usePrint; the preview shows it here.
	act(() => result.current.setSelectedTemplateId('thermal'));
	expect(result.current.selectedTemplateContent).toBe('<receipt><text>R</text></receipt>');

	rerender({ awaitingStoreLine: null });
	expect(result.current.isOffline).toBe(false);
	expect(mockUseReceiptData).toHaveBeenLastCalledWith(expect.objectContaining({ orderId: 42 }));
	act(() => result.current.setSelectedTemplateId('html'));
	expect(result.current.renderedHtml).toBe('<b>R</b>');
});
