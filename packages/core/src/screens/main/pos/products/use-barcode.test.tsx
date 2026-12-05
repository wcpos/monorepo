/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react';

import { barcodeLookupErrorCode, useBarcode } from './use-barcode';

import type { OrderPayload } from '../commands/cart-config-for-order';

const mockAddProduct = jest.fn();
const mockAddVariation = jest.fn();
let mockOrderPayload: OrderPayload;
const mockReadCounting = jest.fn(async () => false);
const mockShowCountingNotice = jest.fn();
const mockReadPriceCheck = jest.fn(async (): Promise<false | 'closed' | 'unbound'> => false);
const mockShowPriceCheckNotice = jest.fn();
const mockEngineRequire = jest.fn();
const mockEngineActive = jest.fn();
const mockEngineStatus = jest.fn();
const mockFetcher = jest.fn();
const mockFindEngineProducts = jest.fn(async () => engineProducts);
const mockFindEngineVariations = jest.fn(async () => engineVariations);
const mockFindEngineProductById = jest.fn(
	async (productId: number) =>
		engineProducts.find((document) => document.remoteId === String(productId)) ?? null
);
const mockOnKeyPress = jest.fn();
const engineProducts: EngineDocument[] = [];
const engineVariations: EngineDocument[] = [];
let mockSubscriptionCallback: ((barcode: unknown) => Promise<void> | void) | undefined;
let mockShowOutOfStock = true;
let mockSoundEnabled = false;
const mockSoundEnabledObservable = {};
const mockToastShow = jest.fn();
const mockPlayScanSuccess = jest.fn();

interface EngineDocument {
	uuid: string;
	payload: Record<string, unknown>;
	collection: { name: 'products' | 'variations' };
	getLatest: () => EngineDocument;
	toJSON: () => Record<string, unknown>;
	toMutableJSON: () => Record<string, unknown>;
	[key: string]: unknown;
}

jest.mock('@wcpos/utils/logger', () => {
	const barcodeLogger = {
		debug: jest.fn(),
		info: jest.fn(),
		error: jest.fn(),
		warn: jest.fn(),
		success: jest.fn(),
	};
	return {
		getErrorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
		getLogger: () => barcodeLogger,
		__barcodeLogger: barcodeLogger,
	};
});

jest.mock('@wcpos/components/toast', () => ({
	// Lazy closure: the hoisted factory must not evaluate mockToastShow before init.
	Toast: { show: (...args: unknown[]) => mockToastShow(...args) },
}));

jest.mock('@wcpos/sync-core', () => {
	const actual = jest.requireActual<typeof import('@wcpos/sync-core')>('@wcpos/sync-core');
	const resolveScan = jest.fn(actual.resolveScan);
	return { ...actual, resolveScan, __resolveScan: resolveScan };
});

jest.mock('observable-hooks', () => ({
	useObservableEagerState: (observable: unknown) =>
		observable === mockSoundEnabledObservable ? mockSoundEnabled : mockShowOutOfStock,
	// use-scan-feedback reads the sound settings via pick-state; calling the
	// initial-value factory per render keeps it live against mockSoundEnabled.
	useObservablePickState: (_observable: unknown, getInitial: () => unknown) => getInitial(),
	useSubscription: (_observable: unknown, callback: (barcode: unknown) => Promise<void> | void) => {
		mockSubscriptionCallback = callback;
	},
}));

jest.mock('@wcpos/query', () => ({
	...jest.requireActual('@wcpos/query'),
	useDocField: jest.requireActual('@wcpos/core-test/mock-use-doc-field').mockUseDocField,
	useQueryRuntime: () => ({
		engine: {
			active: mockEngineActive,
			status: mockEngineStatus,
			hostTransport: () => ({
				syncBaseUrl: 'https://example.test/wp-json/wcpos/v2',
				fetcher: mockFetcher,
			}),
			require: mockEngineRequire,
		},
	}),
}));

jest.mock('../../../../contexts/translations', () => ({
	useT: () => (key: string, values?: Record<string, unknown>) =>
		values ? `${key}:${JSON.stringify(values)}` : key,
}));

jest.mock('../../contexts/ui-settings', () => ({
	useUISettings: () => ({ uiSettings: { showOutOfStock$: {} } }),
}));

const mockUseBarcodeDetection = jest.fn();
jest.mock('../../hooks/barcodes', () => ({
	useBarcodeDetection: (options?: { isActive?: boolean }) => {
		mockUseBarcodeDetection(options);
		return {
			barcode$: {},
			scanEvents$: {},
			onKeyPress: mockOnKeyPress,
		};
	},
}));

jest.mock('../hooks/use-add-product', () => ({
	useAddProduct: () => ({ addProduct: mockAddProduct }),
	showCountingNotice: (...args: unknown[]) => mockShowCountingNotice(...args),
	showPriceCheckNotice: (...args: unknown[]) => mockShowPriceCheckNotice(...args),
}));

jest.mock('../hooks/use-action-context', () => ({
	useActionContext: () => ({
		readCounting: () => mockReadCounting(),
		readPriceCheck: () => mockReadPriceCheck(),
	}),
}));

jest.mock('../hooks/use-add-variation', () => ({
	useAddVariation: () => ({ addVariation: mockAddVariation }),
}));

jest.mock('../contexts/current-order', () => ({
	useCurrentOrderActions: () => ({
		getCurrentOrderRecord: () => ({ getLatest: () => ({ payload: mockOrderPayload }) }),
	}),
}));
jest.mock('../hooks/use-cart-config', () => ({ useCartConfigReader: () => () => ({ dp: 2 }) }));

jest.mock('../../../../contexts/app-state', () => ({
	useAppState: () => ({
		store: {
			$: mockSoundEnabledObservable,
			getLatest: () => ({ barcode_scanning_sound_enabled: mockSoundEnabled }),
		},
	}),
}));

// useScanFeedback links the offline toast to the health screen.
const mockRouterPush = jest.fn();
// The POS section owns scans (#1438): useBarcode derives its scan scope from
// the active route segments, so tests steer this list to move the cashier
// inside/outside the (pos) group.
let mockSegments: string[] = ['(app)', '(drawer)', '(pos)', '(tabs)', 'index'];
jest.mock('expo-router', () => ({
	useRouter: () => ({ push: mockRouterPush }),
	useSegments: () => mockSegments,
	useGlobalSearchParams: () => ({}),
}));

// Scan sounds are exercised in play-scan-sound's own tests; here they are no-ops
// so the native/web audio backends never load under jsdom.
jest.mock('./play-scan-sound', () => ({
	playScanSuccess: (...args: unknown[]) => mockPlayScanSuccess(...args),
	playScanFailure: jest.fn(),
}));

const mockBarcodeLogger = jest.requireMock('@wcpos/utils/logger').__barcodeLogger as {
	debug: jest.Mock;
	info: jest.Mock;
	error: jest.Mock;
	warn: jest.Mock;
	success: jest.Mock;
};
const mockResolveScan = jest.requireMock('@wcpos/sync-core').__resolveScan as jest.Mock;
/** The ACTIVE SCOPE's barcode carriers — the scan reads them off the scope. */
let scopeSelectors: {
	products: readonly string[];
	variations: readonly string[];
} = {
	products: [],
	variations: [],
};

function setSelectors(collection: 'products' | 'variations', list: readonly string[]): void {
	scopeSelectors = { ...scopeSelectors, [collection]: list };
}

const mockSetSearch = jest.fn();
const mockClearSearch = jest.fn();

function response(body: unknown): Response {
	return {
		ok: true,
		status: 200,
		text: async () => JSON.stringify(body),
	} as Response;
}

function onlineResponse(input?: {
	match?: {
		id: number;
		type: 'product' | 'variation';
		parent_id?: number;
	} | null;
	ambiguous?: { id: number; type: 'product' | 'variation' }[];
}): Response {
	const match = input?.match ?? null;
	return response({
		code: 'ABC',
		found: match !== null,
		// The 2.0.0 plugin serves `match` as a bare record; the resolver wraps it client-side.
		match,
		ambiguous: input?.ambiguous ?? [],
	});
}

function productDocument(id = 41, barcode = 'ABC'): EngineDocument {
	const payload = {
		id,
		name: 'Keyboard',
		status: 'publish',
		stock_status: 'instock',
		barcode,
	};
	const document = {
		uuid: `product-${id}`,
		remoteId: String(id),
		remoteKey: String(String(id) ?? ''),
		stockStatus: 'instock',
		payload,
		collection: { name: 'products' as const },
		getLatest: () => document,
		toJSON: () => ({ ...document, payload: { ...payload } }),
		toMutableJSON: () => ({ ...document, payload: { ...payload } }),
	};
	return document;
}

function variationDocument(id = 51, parentId = 41, barcode = 'ABC'): EngineDocument {
	const payload = {
		id,
		parent_id: parentId,
		name: 'Keyboard / Black',
		status: 'publish',
		stock_status: 'instock',
		barcode,
		attributes: [{ id: 7, name: 'Colour', option: 'Black' }],
	};
	const document = {
		uuid: `variation-${id}`,
		remoteId: String(id),
		remoteKey: String(String(id) ?? ''),
		parentRemoteId: String(parentId),
		parentRemoteKey: String(String(parentId) ?? ''),
		stockStatus: 'instock',
		payload,
		collection: { name: 'variations' as const },
		getLatest: () => document,
		toJSON: () => ({ ...document, payload: { ...payload } }),
		toMutableJSON: () => ({ ...document, payload: { ...payload } }),
	};
	return document;
}

async function scan(barcode = 'ABC'): Promise<void> {
	if (!mockSubscriptionCallback) throw new Error('barcode subscription was not registered');
	await mockSubscriptionCallback({
		code: barcode,
		source: { kind: 'wedge' },
		timestamp: 0,
	});
}

function renderBarcodeHook() {
	const useStoreBarcode = useBarcode as unknown as (
		setSearch: (search: string) => void,
		clearSearch: () => void
	) => {
		onKeyPress: (...args: unknown[]) => unknown;
	};
	return renderHook(() => useStoreBarcode(mockSetSearch, mockClearSearch));
}

describe('useBarcode online escalation', () => {
	beforeEach(() => {
		mockOrderPayload = { status: 'pos-open', total: '10.00', meta_data: [] };
		setSelectors('products', ['barcode']);
		setSelectors('variations', ['barcode']);
		mockShowOutOfStock = true;
		mockSoundEnabled = false;
		mockSegments = ['(app)', '(drawer)', '(pos)', '(tabs)', 'index'];
		mockUseBarcodeDetection.mockClear();
		for (const mock of [
			mockAddProduct,
			mockAddVariation,
			mockEngineRequire,
			mockEngineActive,
			mockEngineStatus,
			mockFetcher,
			mockToastShow,
			mockFindEngineProducts,
			mockFindEngineVariations,
			mockFindEngineProductById,
			mockOnKeyPress,
			mockSetSearch,
			mockClearSearch,
			mockPlayScanSuccess,
			mockBarcodeLogger.info,
			mockBarcodeLogger.debug,
			mockBarcodeLogger.error,
			mockBarcodeLogger.warn,
			mockBarcodeLogger.success,
		]) {
			mock.mockReset();
		}
		engineProducts.length = 0;
		engineVariations.length = 0;
		mockFindEngineProducts.mockImplementation(async () => engineProducts);
		mockFindEngineVariations.mockImplementation(async () => engineVariations);
		mockFindEngineProductById.mockImplementation(
			async (productId: number) =>
				engineProducts.find((document) => document.remoteId === String(productId)) ?? null
		);
		mockEngineActive.mockImplementation(() => ({
			barcodeSelectors: scopeSelectors,
			database: {
				collections: {
					products: {
						find: () => ({ exec: mockFindEngineProducts }),
						findOne: ({ selector }: { selector: { remoteId: string } }) => ({
							exec: () => mockFindEngineProductById(Number(selector.remoteId)),
						}),
					},
					variations: {
						find: () => ({ exec: mockFindEngineVariations }),
					},
				},
			},
		}));
		mockSubscriptionCallback = undefined;
		mockEngineStatus.mockReturnValue({ connectivity: 'online', gatedBy: null });
		mockToastShow.mockReturnValue('toast-id');
		mockAddProduct.mockResolvedValue(true);
		mockAddVariation.mockResolvedValue(true);
		mockResolveScan.mockClear();
		mockEngineRequire.mockImplementation(() => ({
			ready: Promise.resolve({
				action: 'fetched',
				missingRecordIds: [],
				reason: 'test',
			}),
			release: jest.fn(),
		}));
		mockAddProduct.mockResolvedValue(true);
		mockAddVariation.mockResolvedValue(true);
		mockReadCounting.mockReset().mockResolvedValue(false);
		mockShowCountingNotice.mockReset();
		mockReadPriceCheck.mockReset().mockResolvedValue(false);
		mockShowPriceCheckNotice.mockReset();
	});

	const capturedCash = (amount: string) => {
		const row = { id: 'leg', method_id: 'cash', amount, currency: 'USD', status: 'captured' };
		return [{ key: '_wcpos_payments', value: { schema: 1, payments: [row] } }];
	};

	it('refuses a scan into a sale its payments already cover', async () => {
		engineProducts.push(productDocument());
		renderBarcodeHook();
		mockOrderPayload = { ...mockOrderPayload, meta_data: capturedCash('10.00') };
		await act(async () => scan());
		expect(mockFindEngineProducts).not.toHaveBeenCalled();
		expect(mockFetcher).not.toHaveBeenCalled();
		expect(mockAddProduct).not.toHaveBeenCalled();
		expect(mockToastShow).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'pos-paid-sale-scan-refused' })
		);
	});

	it('a part-paid sale still takes a scan', async () => {
		mockOrderPayload = {
			...mockOrderPayload,
			status: 'pos-partial',
			meta_data: capturedCash('10.00'),
		};
		engineProducts.push(productDocument());
		renderBarcodeHook();
		await act(async () => scan());
		expect(mockAddProduct).toHaveBeenCalledTimes(1);
	});

	it('refuses a scan while the drawer is counted, with the notice and no "not found"', async () => {
		engineProducts.push(productDocument());
		mockReadCounting.mockResolvedValue(true);
		renderBarcodeHook();

		await act(async () => scan());
		expect(mockAddProduct).not.toHaveBeenCalled();
		expect(mockShowCountingNotice).toHaveBeenCalledTimes(1);
		expect(mockToastShow).not.toHaveBeenCalled();
		expect(mockSetSearch).not.toHaveBeenCalled();
		// An unknown code during the count is refused the same way, not reported as a miss.
		await act(async () => scan('UNKNOWN'));
		expect(mockFetcher).not.toHaveBeenCalled();
		expect(mockToastShow).not.toHaveBeenCalled();

		mockReadCounting.mockResolvedValue(false);
		await act(async () => scan());
		expect(mockAddProduct).toHaveBeenCalledTimes(1);
		expect(mockShowCountingNotice).toHaveBeenCalledTimes(2);
	});

	it('refuses a scan while the register is closed, with the price-check notice and no lookup', async () => {
		engineProducts.push(productDocument());
		mockReadPriceCheck.mockResolvedValue('closed');
		renderBarcodeHook();

		await act(async () => scan());
		expect(mockAddProduct).not.toHaveBeenCalled();
		expect(mockShowPriceCheckNotice).toHaveBeenCalledTimes(1);
		expect(mockShowPriceCheckNotice).toHaveBeenCalledWith(expect.any(Function), 'closed');
		expect(mockToastShow).not.toHaveBeenCalled();
		expect(mockSetSearch).not.toHaveBeenCalled();
		// An unknown code while closed is refused the same way, not looked up.
		await act(async () => scan('UNKNOWN'));
		expect(mockFetcher).not.toHaveBeenCalled();
		expect(mockToastShow).not.toHaveBeenCalled();
		// No register on this device: refused before the lookup too, naming that cause.
		mockReadPriceCheck.mockResolvedValue('unbound');
		await act(async () => scan('UNKNOWN'));
		expect(mockFetcher).not.toHaveBeenCalled();
		expect(mockShowPriceCheckNotice).toHaveBeenLastCalledWith(expect.any(Function), 'unbound');

		mockReadPriceCheck.mockResolvedValue(false);
		await act(async () => scan());
		expect(mockAddProduct).toHaveBeenCalledTimes(1);
		expect(mockShowPriceCheckNotice).toHaveBeenCalledTimes(3);
	});

	it.each([
		['product', mockAddProduct, () => engineProducts.push(productDocument())],
		[
			'variation',
			mockAddVariation,
			() => {
				engineProducts.push(productDocument(41, 'PARENT'));
				engineVariations.push(variationDocument());
			},
		],
	] as const)('does not report or clear a blocked %s scan', async (_type, add, arrange) => {
		arrange();
		add.mockResolvedValue(false);
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockBarcodeLogger.success).not.toHaveBeenCalled();
		expect(mockClearSearch).not.toHaveBeenCalled();
	});

	it.each(['sku', 'barcode', 'global_unique_id'] as const)(
		'adds a local product resident only in the engine database via payload.%s',
		async (field) => {
			const resident = productDocument();
			delete resident.payload.barcode;
			resident.payload[field] = '  ABC  ';
			engineProducts.push(resident);
			renderBarcodeHook();

			await act(async () => scan(' ABC '));

			expect(mockFetcher).not.toHaveBeenCalled();
			expect(mockAddProduct).toHaveBeenCalledTimes(1);
			const [product] = mockAddProduct.mock.calls[0] ?? [];
			expect(product).toBe(resident);
			expect(product.remoteId).toBe('41');
			expect(product.payload.name).toBe('Keyboard');
			expect(product.payload.stock_status).toBe('instock');
			expect(product.collection.name).toBe('products');
			expect(product.getLatest().toMutableJSON()).toMatchObject({
				remoteId: '41',
				payload: { id: 41, name: 'Keyboard' },
			});
			expect(mockClearSearch).toHaveBeenCalledTimes(1);
			expect(mockSetSearch).not.toHaveBeenCalled();
			expect(mockToastShow).toHaveBeenCalledTimes(1);
			expect(mockToastShow).toHaveBeenCalledWith({
				id: expect.stringMatching(/^scan:\d+$/),
				type: 'success',
				title: 'pos_products.scan_added',
				description: 'Keyboard',
				duration: 2500,
			});
			expect(mockBarcodeLogger.success).toHaveBeenCalledWith(
				expect.any(String),
				expect.not.objectContaining({
					showToast: expect.anything(),
					toast: expect.anything(),
				})
			);
		}
	);

	it('routes a local variable parent to search instead of adding it', async () => {
		const product = productDocument();
		product.payload.type = 'variable';
		engineProducts.push(product);
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockAddProduct).not.toHaveBeenCalled();
		expect(mockAddVariation).not.toHaveBeenCalled();
		expect(mockSetSearch).toHaveBeenCalledWith('ABC');
		expect(mockClearSearch).not.toHaveBeenCalled();
		expect(mockBarcodeLogger.success).not.toHaveBeenCalled();
		expect(mockToastShow).toHaveBeenLastCalledWith({
			id: expect.stringMatching(/^scan:\d+$/),
			type: 'warning',
			title: 'pos_products.scan_choose_variation',
			description: 'Keyboard — ABC',
			duration: 6000,
		});
	});

	it('falls back to resolve/barcode when an old envelope reports no active selectors', async () => {
		setSelectors('products', []);
		engineProducts.push(productDocument(41, 'ONLINE-ONLY'));
		mockFetcher.mockResolvedValue(onlineResponse());
		renderBarcodeHook();

		await act(async () => scan('ONLINE-ONLY'));

		expect(mockFetcher).toHaveBeenCalledTimes(1);
		expect(mockAddProduct).not.toHaveBeenCalled();
	});

	it('degrades an absent active engine scope to an online lookup', async () => {
		mockEngineActive.mockReturnValue(null);
		mockFetcher.mockResolvedValue(onlineResponse());
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockFetcher).toHaveBeenCalledTimes(1);
		expect(mockAddProduct).not.toHaveBeenCalled();
		expect(mockToastShow).toHaveBeenLastCalledWith({
			id: expect.stringMatching(/^scan:\d+$/),
			type: 'warning',
			title: 'pos_products.scan_not_found',
			description: 'pos_products.scan_not_found_description:{"code":"ABC"}',
			duration: 6000,
		});
		expect(mockBarcodeLogger.info).toHaveBeenCalledWith(
			expect.any(String),
			expect.not.objectContaining({
				showToast: expect.anything(),
				toast: expect.anything(),
			})
		);
	});

	it('resolves a local variation parent from the engine database', async () => {
		engineProducts.push(productDocument(41, 'PARENT'));
		engineVariations.push(variationDocument());
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockFetcher).not.toHaveBeenCalled();
		expect(mockEngineRequire).not.toHaveBeenCalled();
		expect(mockAddVariation).toHaveBeenCalledTimes(1);
		const [variation, parent, metaData] = mockAddVariation.mock.calls[0] ?? [];
		expect(variation.remoteId).toBe('51');
		expect(parent.remoteId).toBe('41');
		expect(metaData).toEqual([{ attr_id: 7, display_key: 'Colour', display_value: 'Black' }]);
	});

	// #1294 P1: malformed payload attributes must not throw inside the scan subscription —
	// the read goes through sanitizeVariationAttributesRead like every other UI consumer.
	it('adds a scanned variation whose payload attributes are not an array', async () => {
		engineProducts.push(productDocument(41, 'PARENT'));
		const variation = variationDocument();
		variation.payload.attributes = 'junk';
		engineVariations.push(variation);
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockAddVariation).toHaveBeenCalledTimes(1);
		const [, , metaData] = mockAddVariation.mock.calls[0] ?? [];
		expect(metaData).toEqual([]);
	});

	it('drops malformed attribute entries and keeps well-formed ones when adding a scanned variation', async () => {
		engineProducts.push(productDocument(41, 'PARENT'));
		const variation = variationDocument();
		variation.payload.attributes = [
			null,
			{ id: 9, name: 7, option: 'Black' },
			{ id: 8, name: 'Size', option: null },
			{ id: 7, name: 'Colour', option: 'Black' },
		];
		engineVariations.push(variation);
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockAddVariation).toHaveBeenCalledTimes(1);
		const [, , metaData] = mockAddVariation.mock.calls[0] ?? [];
		expect(metaData).toEqual([{ attr_id: 7, display_key: 'Colour', display_value: 'Black' }]);
	});

	it('does not add a published variation whose parent is non-published', async () => {
		const parent = productDocument(41, 'PARENT');
		parent.payload.status = 'draft';
		engineProducts.push(parent);
		engineVariations.push(variationDocument());
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockAddVariation.mock.calls.length).toBe(0);
		expect(mockToastShow).toHaveBeenLastCalledWith(
			expect.objectContaining({
				type: 'warning',
				title: 'pos_products.scan_not_found',
			})
		);
	});

	it('does not add an unsellable managed variation when out-of-stock items are hidden', async () => {
		mockShowOutOfStock = false;
		engineProducts.push(productDocument(41, 'PARENT'));
		const variation = variationDocument();
		variation.payload.manage_stock = true;
		variation.payload.stock_quantity = 0;
		variation.payload.stock_status = 'instock';
		variation.payload.backorders = 'no';
		engineVariations.push(variation);
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockAddVariation).not.toHaveBeenCalled();
		expect(mockToastShow).toHaveBeenCalledWith({
			id: expect.stringMatching(/^scan:\d+$/),
			type: 'warning',
			title: 'pos_products.out_of_stock:{"name":"Keyboard / Black"}',
			description: 'ABC',
			duration: 6000,
		});
		expect(mockBarcodeLogger.info).toHaveBeenCalledWith(
			expect.any(String),
			expect.not.objectContaining({
				showToast: expect.anything(),
				toast: expect.anything(),
			})
		);
	});

	it('adds an on-backorder variation when out-of-stock items are hidden', async () => {
		mockShowOutOfStock = false;
		engineProducts.push(productDocument(41, 'PARENT'));
		const variation = variationDocument();
		variation.payload.stock_status = 'onbackorder';
		engineVariations.push(variation);
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockAddVariation).toHaveBeenCalledTimes(1);
		expect(mockBarcodeLogger.warn).not.toHaveBeenCalled();
	});

	it('adds a managed product whose optimistic quantity outranks a stale out-of-stock flag', async () => {
		// The badge derives sellability from quantity (#1380); the scan gate must
		// agree — a raw stock_status check here would refuse the product the grid
		// is showing as in stock.
		mockShowOutOfStock = false;
		const product = productDocument();
		product.payload.manage_stock = true;
		product.payload.stock_quantity = 3;
		product.payload.stock_status = 'outofstock';
		engineProducts.push(product);
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockAddProduct).toHaveBeenCalledTimes(1);
		expect(mockBarcodeLogger.warn).not.toHaveBeenCalled();
	});

	it('does not add an unsellable managed product when out-of-stock items are hidden', async () => {
		mockShowOutOfStock = false;
		const product = productDocument();
		product.payload.manage_stock = true;
		product.payload.stock_quantity = 0;
		product.payload.stock_status = 'instock';
		product.payload.backorders = 'no';
		engineProducts.push(product);
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockAddProduct).not.toHaveBeenCalled();
		expect(mockToastShow).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'warning',
				title: 'pos_products.out_of_stock:{"name":"Keyboard"}',
			})
		);
	});

	it('target-requires a missing parent for a local variation before adding it', async () => {
		const parent = productDocument(41, 'PARENT');
		engineVariations.push(variationDocument());
		mockEngineRequire.mockImplementation(() => {
			engineProducts.push(parent);
			return {
				ready: Promise.resolve({
					action: 'fetched',
					missingRecordIds: [],
					reason: 'test',
				}),
				release: jest.fn(),
			};
		});
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockEngineRequire).toHaveBeenCalledWith({
			id: 'barcode:ABC:product:41',
			collection: 'products',
			kind: 'targeted-records',
			remoteIds: ['41'],
			forceRefresh: true,
		});
		expect(mockAddVariation).toHaveBeenCalledTimes(1);
		const [variation, addedParent] = mockAddVariation.mock.calls[0] ?? [];
		expect(variation.remoteId).toBe('51');
		expect(addedParent.remoteId).toBe('41');
		expect(mockEngineRequire.mock.results[0]?.value.release).toHaveBeenCalledTimes(1);
	});

	it('shows searching-online feedback before the fetch promise resolves', async () => {
		let resolveFetch: ((value: Response) => void) | undefined;
		const order: string[] = [];
		mockToastShow.mockImplementation(() => {
			order.push('toast');
			return 'toast-id';
		});
		mockFetcher.mockImplementation(
			() =>
				new Promise<Response>((resolve) => {
					order.push('fetch');
					resolveFetch = resolve;
				})
		);
		renderBarcodeHook();

		let scanPromise: Promise<void> | undefined;
		await act(async () => {
			scanPromise = scan();
			await Promise.resolve();
		});

		expect(order).toEqual(['toast', 'fetch']);
		expect(mockToastShow).toHaveBeenNthCalledWith(1, {
			id: expect.stringMatching(/^scan:\d+$/),
			title: 'common.barcode_searching_online',
			description: 'ABC',
			duration: 30000,
		});
		resolveFetch?.(onlineResponse());
		await act(async () => scanPromise);
		const [searching, terminal] = mockToastShow.mock.calls.map(([toast]) => toast);
		expect(terminal).toMatchObject({
			type: 'warning',
			title: 'pos_products.scan_not_found',
		});
		expect(terminal.id).toBe(searching.id);
		expect(mockBarcodeLogger.info).toHaveBeenCalledWith(
			expect.any(String),
			expect.not.objectContaining({
				showToast: expect.anything(),
				toast: expect.anything(),
			})
		);
	});

	it('force-refreshes a resident product with a stale barcode before re-querying locally', async () => {
		const product = productDocument();
		product.payload.barcode = 'STALE';
		mockFetcher.mockResolvedValue(
			onlineResponse({ match: { id: 41, type: 'product', parent_id: 0 } })
		);
		engineProducts.push(product);
		mockEngineRequire.mockImplementation(() => {
			product.payload.barcode = 'ABC';
			return {
				ready: Promise.resolve({
					action: 'fetched',
					missingRecordIds: [],
					reason: 'test',
				}),
				release: jest.fn(),
			};
		});
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockEngineRequire).toHaveBeenCalledWith({
			id: 'barcode:ABC:product:41',
			collection: 'products',
			kind: 'targeted-records',
			remoteIds: ['41'],
			forceRefresh: true,
		});
		expect(mockFindEngineProducts).toHaveBeenCalledTimes(2);
		expect(mockAddProduct).toHaveBeenCalledTimes(1);
		const [addedProduct] = mockAddProduct.mock.calls[0] ?? [];
		expect(addedProduct).toBe(product);
		expect(addedProduct.remoteId).toBe('41');
		expect(addedProduct.payload.name).toBe('Keyboard');
		expect(mockEngineRequire.mock.results[0]?.value.release).toHaveBeenCalledTimes(1);
	});

	it('replaces the searching toast when an online lookup resolves to a variable parent', async () => {
		const product = productDocument();
		product.payload.barcode = 'STALE';
		product.payload.type = 'variable';
		mockFetcher.mockResolvedValue(
			onlineResponse({ match: { id: 41, type: 'product', parent_id: 0 } })
		);
		engineProducts.push(product);
		mockEngineRequire.mockImplementation(() => {
			product.payload.barcode = 'ABC';
			return {
				ready: Promise.resolve({
					action: 'fetched',
					missingRecordIds: [],
					reason: 'test',
				}),
				release: jest.fn(),
			};
		});
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockAddProduct).not.toHaveBeenCalled();
		expect(mockSetSearch).toHaveBeenCalledWith('ABC');
		const [searching] = mockToastShow.mock.calls[0];
		expect(searching.title).toBe('common.barcode_searching_online');
		expect(mockToastShow).toHaveBeenLastCalledWith(
			expect.objectContaining({
				id: searching.id,
				title: 'pos_products.scan_choose_variation',
			})
		);
	});

	it('requires a variation and its parent product before adding the hydrated variation', async () => {
		const parent = productDocument(41, 'PARENT');
		const variation = variationDocument();
		mockFetcher.mockResolvedValue(
			onlineResponse({
				match: { id: 51, type: 'variation', parent_id: 41 },
			})
		);
		mockEngineRequire.mockImplementation(
			(requirement: { collection: 'products' | 'variations' }) => {
				if (requirement.collection === 'products') engineProducts.push(parent);
				if (requirement.collection === 'variations') engineVariations.push(variation);
				return {
					ready: Promise.resolve({
						action: 'fetched',
						missingRecordIds: [],
						reason: 'test',
					}),
					release: jest.fn(),
				};
			}
		);
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockEngineRequire).toHaveBeenNthCalledWith(1, {
			id: 'barcode:ABC:variation:51',
			collection: 'variations',
			kind: 'targeted-records',
			remoteIds: ['51'],
			forceRefresh: true,
		});
		expect(mockEngineRequire).toHaveBeenNthCalledWith(2, {
			id: 'barcode:ABC:product:41',
			collection: 'products',
			kind: 'targeted-records',
			remoteIds: ['41'],
			forceRefresh: true,
		});
		expect(mockAddVariation).toHaveBeenCalledTimes(1);
		const [addedVariation, addedParent, metaData] = mockAddVariation.mock.calls[0] ?? [];
		expect(addedVariation).toBe(variation);
		expect(addedVariation.remoteId).toBe('51');
		expect(addedParent).toBe(parent);
		expect(addedParent.remoteId).toBe('41');
		expect(metaData).toEqual([{ attr_id: 7, display_key: 'Colour', display_value: 'Black' }]);
		for (const result of mockEngineRequire.mock.results) {
			expect(result.value.release).toHaveBeenCalledTimes(1);
		}
	});

	it('falls through to not-found when the targeted records are still absent without escalating again', async () => {
		mockFetcher.mockResolvedValue(
			onlineResponse({ match: { id: 41, type: 'product', parent_id: 0 } })
		);
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockFindEngineProducts).toHaveBeenCalledTimes(2);
		expect(mockFetcher).toHaveBeenCalledTimes(1);
		expect(mockEngineRequire).toHaveBeenCalledTimes(1);
		expect(mockAddProduct).not.toHaveBeenCalled();
		expect(mockToastShow).toHaveBeenLastCalledWith(
			expect.objectContaining({
				type: 'warning',
				title: 'pos_products.scan_not_found',
			})
		);
	});

	it('adds the only published match after ambiguous candidates are hydrated', async () => {
		const published = productDocument(1);
		const draft = productDocument(2);
		draft.payload.status = 'draft';
		mockFetcher.mockResolvedValue(
			onlineResponse({
				match: { id: 1, type: 'product' },
				ambiguous: [{ id: 2, type: 'product' }],
			})
		);
		mockEngineRequire.mockImplementation(() => {
			if (engineProducts.length === 0) engineProducts.push(published, draft);
			return {
				ready: Promise.resolve({
					action: 'fetched',
					missingRecordIds: [],
					reason: 'test',
				}),
				release: jest.fn(),
			};
		});
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockFindEngineProducts).toHaveBeenCalledTimes(3);
		expect(mockAddProduct).toHaveBeenCalledTimes(1);
		expect(mockAddProduct.mock.calls[0]?.[0].remoteId).toBe('1');
		expect(mockSetSearch).not.toHaveBeenCalled();
	});

	it('reports not found when every hydrated ambiguous candidate is non-published', async () => {
		const draft = productDocument(1);
		draft.payload.status = 'draft';
		const privateProduct = productDocument(2);
		privateProduct.payload.status = 'private';
		mockFetcher.mockResolvedValue(
			onlineResponse({
				match: { id: 1, type: 'product' },
				ambiguous: [{ id: 2, type: 'product' }],
			})
		);
		mockEngineRequire.mockImplementation(() => {
			engineProducts.push(draft, privateProduct);
			return {
				ready: Promise.resolve({
					action: 'fetched',
					missingRecordIds: [],
					reason: 'test',
				}),
				release: jest.fn(),
			};
		});
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockFindEngineProducts).toHaveBeenCalledTimes(2);
		expect(mockAddProduct).not.toHaveBeenCalled();
		expect(mockToastShow).toHaveBeenLastCalledWith(
			expect.objectContaining({
				type: 'warning',
				title: 'pos_products.scan_not_found',
			})
		);
	});

	it('hydrates non-resident ambiguous products and variations before opening search', async () => {
		const hydrationResolvers: (() => void)[] = [];
		mockEngineRequire.mockImplementation(
			(requirement: { collection: 'products' | 'variations' }) => {
				if (requirement.collection === 'products') {
					engineProducts.push(productDocument(1), productDocument(2));
				} else {
					engineVariations.push(variationDocument(3));
				}
				return {
					ready: new Promise<void>((resolve) => hydrationResolvers.push(resolve)),
					release: jest.fn(),
				};
			}
		);
		mockFetcher.mockResolvedValue(
			onlineResponse({
				match: { id: 1, type: 'product' },
				ambiguous: [
					{ id: 2, type: 'product' },
					{ id: 3, type: 'variation' },
				],
			})
		);
		renderBarcodeHook();

		let scanPromise: Promise<void> | undefined;
		await act(async () => {
			scanPromise = scan();
			await Promise.resolve();
		});

		expect(mockEngineRequire).toHaveBeenNthCalledWith(1, {
			id: 'barcode:ABC:ambiguous:products',
			collection: 'products',
			kind: 'targeted-records',
			remoteIds: ['1', '2'],
			forceRefresh: true,
		});
		expect(mockEngineRequire).toHaveBeenNthCalledWith(2, {
			id: 'barcode:ABC:ambiguous:variations',
			collection: 'variations',
			kind: 'targeted-records',
			remoteIds: ['3'],
			forceRefresh: true,
		});
		expect(mockSetSearch).not.toHaveBeenCalled();
		for (const resolve of hydrationResolvers) resolve();
		await act(async () => scanPromise);

		expect(mockFindEngineProducts).toHaveBeenCalledTimes(2);
		expect(mockFindEngineVariations).toHaveBeenCalledTimes(2);
		expect(mockSetSearch).toHaveBeenCalledWith('ABC');
		expect(mockToastShow).toHaveBeenLastCalledWith({
			id: expect.stringMatching(/^scan:\d+$/),
			type: 'warning',
			title: 'pos_products.scan_several_matches',
			description: 'common.product_found_locally:{"count":3} — ABC',
			duration: 6000,
		});
		for (const result of mockEngineRequire.mock.results) {
			expect(result.value.release).toHaveBeenCalledTimes(1);
		}
	});

	it('caps ambiguous hydration at ten candidates and logs the truncation', async () => {
		mockFetcher.mockResolvedValue(
			onlineResponse({
				match: { id: 1, type: 'product' },
				ambiguous: Array.from({ length: 11 }, (_, index) => ({
					id: index + 2,
					type: index % 2 === 0 ? ('variation' as const) : ('product' as const),
				})),
			})
		);
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockEngineRequire).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				collection: 'products',
				remoteIds: ['1', '3', '5', '7', '9'],
			})
		);
		expect(mockEngineRequire).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				collection: 'variations',
				remoteIds: ['2', '4', '6', '8', '10'],
			})
		);
		expect(mockBarcodeLogger.debug).toHaveBeenCalledWith(
			expect.stringContaining('capped'),
			expect.objectContaining({
				context: expect.objectContaining({
					candidatesCount: 12,
					hydratedCandidatesCount: 10,
				}),
			})
		);
	});

	it('opens search when best-effort ambiguous hydration fails', async () => {
		mockFetcher.mockResolvedValue(
			onlineResponse({
				match: { id: 1, type: 'product' },
				ambiguous: [{ id: 2, type: 'variation' }],
			})
		);
		mockEngineRequire
			.mockImplementationOnce(() => ({
				ready: Promise.reject(new Error('offline')),
				release: jest.fn(),
			}))
			.mockImplementationOnce(() => ({
				ready: Promise.resolve(),
				release: jest.fn(),
			}));
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockSetSearch).toHaveBeenCalledWith('ABC');
		expect(mockToastShow).toHaveBeenLastCalledWith(
			expect.objectContaining({
				type: 'error',
				title: 'pos_products.scan_lookup_failed',
			})
		);
		for (const result of mockEngineRequire.mock.results) {
			expect(result.value.release).toHaveBeenCalledTimes(1);
		}
	});

	it('aborts a stalled online lookup at the ten-second deadline and shows failure', async () => {
		jest.useFakeTimers();
		try {
			let fetchSignal: AbortSignal | null | undefined;
			mockFetcher.mockImplementation((_url: string, init?: RequestInit) => {
				fetchSignal = init?.signal;
				return new Promise<Response>(() => undefined);
			});
			renderBarcodeHook();

			let scanPromise: Promise<void> | undefined;
			await act(async () => {
				scanPromise = scan();
				await Promise.resolve();
			});

			await act(async () => {
				jest.advanceTimersByTime(9_999);
				await Promise.resolve();
			});
			expect(mockToastShow).toHaveBeenCalledTimes(1);

			await act(async () => {
				jest.advanceTimersByTime(1);
				await scanPromise;
			});

			expect(fetchSignal?.aborted).toBe(true);
			expect(mockToastShow).toHaveBeenLastCalledWith({
				id: expect.stringMatching(/^scan:\d+$/),
				type: 'error',
				title: 'pos_products.scan_lookup_failed',
				description: 'pos_products.scan_lookup_failed_description:{"code":"ABC"}',
				duration: 6000,
			});
			expect(mockSetSearch).toHaveBeenCalledWith('ABC');
		} finally {
			jest.useRealTimers();
		}
	});

	it('spends ONE ten-second deadline across both probes of an equivalent code pair', async () => {
		// A UPC-A resolves through two forms (#740). The first probe answering
		// found:false at 9s must leave the retry 1s, not hand it a fresh 10 — the
		// scan budget belongs to the scan, not to each request.
		jest.useFakeTimers();
		try {
			const signals: (AbortSignal | null | undefined)[] = [];
			let releaseFirst: ((value: Response) => void) | undefined;
			mockFetcher.mockImplementation((_url: string, init?: RequestInit) => {
				signals.push(init?.signal);
				if (signals.length === 1) {
					return new Promise<Response>((resolve) => {
						releaseFirst = resolve;
					});
				}
				return new Promise<Response>(() => undefined);
			});
			renderBarcodeHook();

			let scanPromise: Promise<void> | undefined;
			await act(async () => {
				scanPromise = scan('733620209958');
				await Promise.resolve();
			});

			// First probe answers "not here" just before the budget runs out.
			await act(async () => {
				jest.advanceTimersByTime(9_000);
				releaseFirst?.(onlineResponse());
				await Promise.resolve();
			});
			expect(mockFetcher).toHaveBeenCalledTimes(2);
			expect(new URL(mockFetcher.mock.calls[1][0]).searchParams.get('code')).toBe('0733620209958');
			expect(signals[1]?.aborted).toBe(false);

			// The remaining second of the budget, not another ten.
			await act(async () => {
				jest.advanceTimersByTime(1_000);
				await scanPromise;
			});
			expect(signals[1]?.aborted).toBe(true);
			expect(mockToastShow).toHaveBeenLastCalledWith(
				expect.objectContaining({ type: 'error', title: 'pos_products.scan_lookup_failed' })
			);
		} finally {
			jest.useRealTimers();
		}
	});

	it.each([
		{
			name: 'not found online',
			fetch: () => Promise.resolve(onlineResponse()),
			type: 'warning',
			title: 'pos_products.scan_not_found',
		},
		{
			name: 'online lookup failure',
			fetch: () => Promise.reject(new Error('offline')),
			type: 'error',
			title: 'pos_products.scan_lookup_failed',
		},
	])('uses the distinct $name toast', async ({ fetch, type, title }) => {
		mockFetcher.mockImplementation(fetch);
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockToastShow).toHaveBeenLastCalledWith(
			expect.objectContaining({
				type,
				title,
				description: expect.stringContaining('ABC'),
			})
		);
		expect(mockSetSearch).toHaveBeenCalledWith('ABC');
	});

	it('does not resolve online when the engine is unavailable after a local miss', async () => {
		mockEngineStatus.mockReturnValue({
			connectivity: 'offline',
			gatedBy: 'offline',
		});
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockResolveScan).not.toHaveBeenCalled();
		expect(mockFetcher).not.toHaveBeenCalled();
		expect(mockSetSearch).toHaveBeenCalledWith('ABC');
		expect(mockToastShow).toHaveBeenCalledWith({
			id: expect.stringMatching(/^scan:\d+$/),
			type: 'error',
			title: 'pos_products.scan_unavailable',
			description: 'pos_products.scan_unavailable_description:{"code":"ABC"}',
			duration: 6000,
			action: {
				label: 'pos_products.scan_outage_view_status',
				onClick: expect.any(Function),
			},
		});

		// With no standing outage banner, the toast's action is the only route to
		// the health screen — it must actually navigate there.
		const [{ action }] = mockToastShow.mock.calls.at(-1) as [{ action: { onClick: () => void } }];
		action.onClick();
		expect(mockRouterPush).toHaveBeenCalledWith('/health/database');
	});

	// #163: the storage worker died mid-checkout and the whole scan path went
	// silent. Every local barcode lookup runs through the same wrapped storage, so
	// a worker loss must produce terminal feedback rather than a swallowed
	// rejection.
	const workerLoss = () =>
		new Error(
			'could not requestRemote: {"methodName":"query","error":{"message":"worker connection lost"}}'
		);

	it.each([
		['the local barcode lookup', () => mockFindEngineProducts.mockRejectedValue(workerLoss())],
		[
			'the variation parent lookup',
			() => {
				engineProducts.push(productDocument(41, 'PARENT'));
				engineVariations.push(variationDocument());
				mockFindEngineProductById.mockRejectedValue(workerLoss());
			},
		],
	])('reports a storage worker loss during %s', async (_name, arrange) => {
		arrange();
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockToastShow).toHaveBeenLastCalledWith({
			id: expect.stringMatching(/^scan:\d+$/),
			type: 'error',
			title: 'pos_products.scan_unavailable',
			description: 'pos_products.scan_storage_unavailable_description:{"code":"ABC"}',
			duration: 6000,
		});
		expect(mockAddProduct).not.toHaveBeenCalled();
		expect(mockAddVariation).not.toHaveBeenCalled();
		expect(mockClearSearch).not.toHaveBeenCalled();
		expect(mockBarcodeLogger.error).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({
				code: 'SYNC161',
				context: expect.objectContaining({
					barcode: 'ABC',
				}),
			})
		);
	});

	// The hydration catches report CONNECTION_REFUSED; a lost storage worker is not
	// a connection problem and must not be disguised as one.
	it('reports a storage worker loss during online hydration as a storage failure', async () => {
		mockFetcher.mockResolvedValue(onlineResponse({ match: { id: 41, type: 'product' } }));
		mockEngineRequire.mockImplementation(() => ({
			ready: Promise.reject(workerLoss()),
			release: jest.fn(),
		}));
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockToastShow).toHaveBeenLastCalledWith(
			expect.objectContaining({
				type: 'error',
				title: 'pos_products.scan_unavailable',
				description: 'pos_products.scan_storage_unavailable_description:{"code":"ABC"}',
			})
		);
		expect(mockBarcodeLogger.error).not.toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({
				code: 'PRODUCT999',
			})
		);
	});

	it('still reports a genuine hydration connection failure as a lookup error', async () => {
		mockFetcher.mockResolvedValue(onlineResponse({ match: { id: 41, type: 'product' } }));
		mockEngineRequire.mockImplementation(() => ({
			ready: Promise.reject(new Error('network down')),
			release: jest.fn(),
		}));
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockToastShow).toHaveBeenLastCalledWith(
			expect.objectContaining({
				type: 'error',
				title: 'pos_products.scan_lookup_failed',
			})
		);
	});

	it('leaves unrelated scan failures to the subscription guard', async () => {
		mockFindEngineProducts.mockRejectedValue(new Error('something else entirely'));
		renderBarcodeHook();

		await act(async () => scan());

		// Unhandled by design: only the worker-loss class gets terminal scan feedback,
		// everything else keeps falling through to the last-resort logger.
		expect(mockToastShow).not.toHaveBeenCalled();
		expect(mockBarcodeLogger.error).toHaveBeenCalledWith(
			expect.stringContaining('something else entirely'),
			expect.objectContaining({ code: 'PRODUCT999' })
		);
	});

	it.each(['lifecycle', 'bootstrap-failed'] as const)(
		'resolves online instead of reporting an offline outage when gated by %s',
		async (gatedBy) => {
			mockEngineStatus.mockReturnValue({ connectivity: 'online', gatedBy });
			mockFetcher.mockResolvedValue(onlineResponse());
			renderBarcodeHook();

			await act(async () => scan());

			expect(mockResolveScan).toHaveBeenCalledTimes(1);
			expect(mockToastShow).toHaveBeenLastCalledWith(
				expect.objectContaining({
					type: 'warning',
					title: 'pos_products.scan_not_found',
				})
			);
		}
	);

	it('waits for the cart mutation before showing scan success', async () => {
		let resolveAdd: ((success: boolean) => void) | undefined;
		mockAddProduct.mockImplementation(
			() =>
				new Promise<boolean>((resolve) => {
					resolveAdd = resolve;
				})
		);
		engineProducts.push(productDocument());
		renderBarcodeHook();

		let scanPromise: Promise<void> | undefined;
		await act(async () => {
			scanPromise = scan();
			await Promise.resolve();
		});

		expect(mockAddProduct).toHaveBeenCalledTimes(1);
		expect(mockToastShow).not.toHaveBeenCalled();

		resolveAdd?.(true);
		await act(async () => scanPromise);

		expect(mockToastShow).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'success',
				title: 'pos_products.scan_added',
			})
		);
	});

	it.each([
		{ initial: false, latest: true, expectedCalls: 1 },
		{ initial: true, latest: false, expectedCalls: 0 },
	])(
		'uses the latest sound setting when terminal feedback runs ($initial → $latest)',
		async ({ initial, latest, expectedCalls }) => {
			let resolveAdd: ((success: boolean) => void) | undefined;
			mockSoundEnabled = initial;
			mockAddProduct.mockImplementation(
				() =>
					new Promise<boolean>((resolve) => {
						resolveAdd = resolve;
					})
			);
			engineProducts.push(productDocument());
			const { rerender } = renderBarcodeHook();

			let scanPromise: Promise<void> | undefined;
			await act(async () => {
				scanPromise = scan();
				await Promise.resolve();
			});

			act(() => {
				mockSoundEnabled = latest;
				rerender();
			});
			resolveAdd?.(true);
			await act(async () => scanPromise);

			expect(mockPlayScanSuccess).toHaveBeenCalledTimes(expectedCalls);
		}
	);

	it('does not show scan success when the cart mutation reports failure', async () => {
		mockAddProduct.mockResolvedValue(false);
		engineProducts.push(productDocument());
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockAddProduct).toHaveBeenCalledTimes(1);
		expect(mockToastShow).not.toHaveBeenCalled();
		expect(mockClearSearch).not.toHaveBeenCalled();
	});

	it('replaces the searching-online toast with terminal feedback when the online add fails', async () => {
		const product = productDocument();
		product.payload.barcode = 'STALE';
		mockFetcher.mockResolvedValue(
			onlineResponse({ match: { id: 41, type: 'product', parent_id: 0 } })
		);
		engineProducts.push(product);
		mockEngineRequire.mockImplementation(() => {
			product.payload.barcode = 'ABC';
			return {
				ready: Promise.resolve({
					action: 'fetched',
					missingRecordIds: [],
					reason: 'test',
				}),
				release: jest.fn(),
			};
		});
		mockAddProduct.mockResolvedValue(false);
		renderBarcodeHook();

		await act(async () => scan());

		expect(mockAddProduct).toHaveBeenCalledTimes(1);
		const toasts = mockToastShow.mock.calls.map(([toast]) => toast);
		const searching = toasts.find((toast) => toast.title === 'common.barcode_searching_online');
		const failed = toasts.find((toast) => toast.type === 'error');
		expect(searching).toBeDefined();
		expect(failed).toMatchObject({
			type: 'error',
			title: expect.stringContaining('pos_products.scan_add_failed'),
			description: 'Keyboard',
		});
		// The terminal toast reuses the scan id, so it replaces the persistent
		// "Searching store…" toast in place instead of leaving it up indefinitely.
		expect(failed.id).toBe(searching.id);
		expect(mockClearSearch).not.toHaveBeenCalled();
	});

	it('keeps the scan scope active anywhere inside the (pos) section (#1438)', () => {
		mockSegments = ['(app)', '(drawer)', '(pos)', '(tabs)', 'cart'];
		renderBarcodeHook();

		expect(mockUseBarcodeDetection).toHaveBeenLastCalledWith({ isActive: true });
	});

	it('deactivates the scan scope outside the (pos) section', () => {
		mockSegments = ['(app)', '(drawer)', 'products'];
		renderBarcodeHook();

		expect(mockUseBarcodeDetection).toHaveBeenLastCalledWith({ isActive: false });
	});
});

describe('barcodeLookupErrorCode', () => {
	it('calls a lookup that never got a reply "store unreachable", not a product fault', () => {
		expect(barcodeLookupErrorCode('resolve/barcode request failed: Network request failed')).toBe(
			'SYNC121'
		);
	});

	it('codes a reply it could not parse SYNC151, not "unreachable"', () => {
		expect(
			barcodeLookupErrorCode(
				'resolve/barcode request failed: Unexpected token < in JSON at position 0'
			)
		).toBe('SYNC151');
	});

	it('codes a store error SYNC131 and an ended session AUTH101', () => {
		expect(barcodeLookupErrorCode('resolve/barcode failed: 502 Bad Gateway')).toBe('SYNC131');
		expect(barcodeLookupErrorCode('resolve/barcode failed: 401 {"code":"jwt"}')).toBe('AUTH101');
	});

	it('keeps anything else the product code', () => {
		expect(barcodeLookupErrorCode('resolve/barcode returned found=true without a match')).toBe(
			'PRODUCT999'
		);
		expect(barcodeLookupErrorCode(undefined)).toBe('PRODUCT999');
	});
});
