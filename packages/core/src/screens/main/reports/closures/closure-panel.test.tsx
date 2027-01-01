/** @jest-environment jsdom */
import * as React from 'react';

import { of } from 'rxjs';
import { act, fireEvent, render as renderUI, screen, waitFor } from '@testing-library/react';

import type { ClosureRow } from '@wcpos/database';
import type { PrinterProfile } from '@wcpos/printer';
import { renderLogiclessTemplate } from '@wcpos/receipt-renderer/render-template';
import { OverlayHostProvider } from '@wcpos/components/lib/overlay-host';

import { ClosurePanel } from './closure-panel';
import { mergeAvailablePrinterProfiles } from '../../settings/printer/available-printer-profiles';

const wrapper = ({ children }: React.PropsWithChildren) => (
	<OverlayHostProvider name="scene:reports" phoneUsesRoot>
		{children}
	</OverlayHostProvider>
);
const render = (ui: React.ReactElement) => renderUI(ui, { wrapper });

// Keep routing real without loading printer transports/encoders in jsdom.
jest.mock('@wcpos/components/loader', () => ({ Loader: () => null }));
jest.mock('@wcpos/utils/open-external-url', () => ({ openExternalURL: jest.fn() }));
jest.mock('@wcpos/components/icon', () => ({ Icon: () => null }));
jest.mock('@wcpos/query/user-db', () => ({
	...jest.requireActual('@wcpos/query/user-db'),
	observeCredentialStores: (credentials: { populate$: (key: string) => unknown }) =>
		credentials.populate$('stores'),
}));
jest.mock('@wcpos/printer', () => ({
	...jest.requireActual('@wcpos/printer/resolve-printer'),
	...jest.requireActual('@wcpos/printer/detect-mismatch'),
}));

const mockPatch = jest.fn(async (_patch: { receipt_snapshot: string }) => undefined);
const mockCollection = {
	findOne: jest.fn((_query: unknown) => ({ exec: async () => ({ incrementalPatch: mockPatch }) })),
};
jest.mock('react-native-safe-area-context', () => ({
	useSafeAreaInsets: () => ({ bottom: 34 }),
}));
let mockPhone = true;
let mockSyncing = false;
let mockLoadError: Error | null = null;
let mockOffline: boolean | undefined;
let mockRemote: Record<string, unknown> | null = null;
const template = {
	id: 'core',
	title: 'Default',
	offline_capable: true,
	engine: 'logicless',
	content: '<b>{{closure.number}}</b>',
};
jest.mock('@wcpos/components/lib/device', () => ({
	...jest.requireActual('@wcpos/components/lib/device'),
	useIsPhone: () => mockPhone,
}));
jest.mock('../../../../contexts/translations', () => ({
	useT: () => jest.requireActual('../../../../../jest/translate').createTestT(),
}));
const mockOverrides = of([{ template_id: 'core', printer_profile_id: 'thermal' }]);
const mockPrinters = mergeAvailablePrinterProfiles([], null);
mockPrinters.push({
	...mockPrinters[0],
	id: 'thermal',
	name: 'Thermal',
	connectionType: 'network',
});
jest.mock('../../settings/printer/use-available-printer-profiles', () => ({
	useAvailablePrinterProfiles: () => ({ printers: mockPrinters }),
}));
const mockSession = {
	storeDB: { collections: { template_printer_overrides: { find: () => ({ $: mockOverrides }) } } },
	store: { id: 0, currency: 'USD', name: 'Shop', timezone: 'UTC' },
	site: { url: 'https://shop.test' },
	wpCredentials: {
		populate$: () =>
			of([0, 2].map((id) => ({ id, currency: 'JPY', name: 'Tokyo', timezone: 'Asia/Tokyo' }))),
	},
};
jest.mock('../../../../contexts/app-state', () => ({
	useAppState: () => mockSession,
	useStoreSession: () => mockSession,
}));
jest.mock('../../../../hooks/use-locale', () => ({ useLocale: () => ({ code: 'en-US' }) }));
jest.mock('../../hooks/use-currency-format', () => ({
	useCurrencyFormat: (options?: { currency?: string }) => ({
		format: (n: number) =>
			new Intl.NumberFormat('en-US', {
				style: 'currency',
				currency: options?.currency ?? 'USD',
			}).format(n),
	}),
}));
jest.mock('@wcpos/query/register-session', () => ({
	...jest.requireActual('@wcpos/query/register-session'),
	readClosure: async (_db: unknown, identity: { id?: string; serverClosureId?: string }) =>
		mockCollection
			.findOne({
				selector: {
					$or: [
						{ id: identity.id ?? identity.serverClosureId },
						{ server_closure_id: identity.serverClosureId ?? identity.id },
					],
				},
			})
			.exec(),
	setClosureReceiptSnapshot: async (_db: unknown, _id: string, snapshot: string) =>
		mockPatch({ receipt_snapshot: snapshot }),
}));
jest.mock('@wcpos/query', () => ({
	useDocField: <T,>(source: T, select: (v: T) => unknown) => (source ? select(source) : undefined),
	// The resolved-printer hook reads the overrides through this named read; the test's
	// override rows (`mockOverrides`) drive the Thermal route exactly as the collection did.
	observeTemplatePrinterOverrides: () => mockOverrides,
}));
jest.mock('@wcpos/components/button', () => ({
	Button: ({
		testID,
		onPress,
		children,
		disabled,
	}: {
		testID: string;
		onPress: () => void;
		children: React.ReactNode;
		disabled: boolean;
	}) => (
		<button data-testid={testID} onClick={onPress} disabled={disabled}>
			{children}
		</button>
	),
}));
jest.mock('@wcpos/components/dialog', () => ({
	DismissIsClose: jest.requireActual('../../../../../jest/footer.test-utils').DismissIsClose,
	Dialog: ({ children, open }: React.PropsWithChildren<{ open: boolean }>) => {
		const Root = jest.requireActual('@radix-ui/react-dialog').Root;
		return <Root open={open}>{open ? children : null}</Root>;
	},
	DialogContent: ({
		children,
		side,
		portalHost,
		testID,
		closeButtonProps,
	}: {
		children: React.ReactNode;
		side: string;
		portalHost?: string;
		testID?: string;
		closeButtonProps?: { testID?: string };
	}) => (
		<div data-testid={`dialog-${side}`} data-host={portalHost}>
			<div data-testid={testID}>{children}</div>
			<button data-testid={closeButtonProps?.testID ?? `${testID}-close`} />
		</div>
	),
	DialogBody: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
	DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
	DialogTitle: jest.requireActual('@radix-ui/react-dialog').Title,
	DialogDescription: ({ children }: { children: React.ReactNode }) => {
		const Description = jest.requireActual('@radix-ui/react-dialog').Description;
		const Text = jest.requireActual('react-native').Text;
		return (
			<Description asChild>
				<Text>{children}</Text>
			</Description>
		);
	},
	DialogFooter: jest.requireActual('../../../../../jest/footer.test-utils').DialogFooter,
}));
jest.mock('@wcpos/components/select', () => {
	const C = React.createContext({
		value: { label: '' },
		onValueChange: (_option: { value: string; label: string }) => {},
	});
	return {
		Select: ({
			children,
			...props
		}: React.ComponentProps<typeof C.Provider>['value'] & { children: React.ReactNode }) => (
			<C.Provider value={props}>{children}</C.Provider>
		),
		SelectTrigger: ({
			children,
			testID,
			className,
		}: {
			children: React.ReactNode;
			testID: string;
			className: string;
		}) => (
			<button data-testid={testID} className={className}>
				{children}
			</button>
		),
		SelectValue: () => React.useContext(C).value?.label,
		SelectContent: ({ children }: { children: React.ReactNode }) => children,
		SelectGroup: ({ children }: { children: React.ReactNode }) => children,
		SelectItem: ({
			testID,
			label,
			value,
			className,
		}: {
			testID: string;
			label: string;
			value: string;
			className: string;
		}) => {
			const { onValueChange } = React.useContext(C);
			return (
				<button
					data-testid={testID}
					className={className}
					onClick={() => onValueChange({ value, label })}
				>
					{label}
				</button>
			);
		},
	};
});
jest.mock('../../../../services/register/use-register-names', () => ({
	useRegisterNames: () => ({ r: 'Front till' }),
}));
const mockPrint = jest.fn(async (_printer?: PrinterProfile | null) => true);
const mockRefetch = jest.fn();
const mockGet = jest.fn();
jest.mock('../../hooks/use-rest-http-client', () => ({
	useRestHttpClient: () => ({ get: mockGet }),
}));
const mockRecount = jest.fn();
jest.mock('./recount-sheet', () => ({
	RecountSheet: (props: {
		onSaved: () => void | Promise<void>;
		onOpenChange: (v: boolean) => void;
	}) => {
		mockRecount(props);
		return (
			<button
				data-testid="save-recount"
				onClick={async () => {
					await props.onSaved();
					props.onOpenChange(false);
				}}
			/>
		);
	},
}));
const mockDocument = jest.fn((options: { localReport: Record<string, unknown> }) => ({
	printedTo: null,
	printHeld: false,
	print: mockPrint,
	refetch: mockRefetch,
	isPrinting: false,
	templates: [template],
	selectedTemplateId: 'core',
	setSelectedTemplateId: jest.fn(),
	isOffline: mockOffline ?? !mockRemote,
	documentError: mockLoadError,
	isSyncing: mockSyncing,
	receiptData: mockRemote ?? options.localReport,
	serverReceiptData: mockRemote,
	previewProps: {
		renderedHtml: renderLogiclessTemplate(template.content, mockRemote ?? options.localReport),
	},
}));
jest.mock('../../receipt/use-receipt-document', () => ({
	useReceiptDocument: (options: { localReport: Record<string, unknown> }) => {
		const routing = jest
			.requireActual('../../receipt/hooks/use-resolved-printer')
			.useResolvedPrinter({
				template: { id: 'core', output_type: 'html', paper_width: 'A4' },
			});
		return {
			...mockDocument(options),
			...routing,
			print: () => mockPrint(routing.resolvedPrinter),
		};
	},
}));
jest.mock('../../receipt/receipt-body', () => ({
	ReceiptBody: ({
		doc,
		fullWidth,
	}: {
		doc: { previewProps: { renderedHtml: string } };
		fullWidth?: boolean;
	}) => (
		<div
			data-testid="document"
			data-full-width={fullWidth}
			dangerouslySetInnerHTML={{ __html: doc.previewProps.renderedHtml }}
		/>
	),
}));
// Importing the pure renderer doesn't need these live hooks.
jest.mock('../../receipt/hooks/use-active-templates', () => ({ useActiveTemplates: jest.fn() }));
jest.mock('../../receipt/hooks/use-receipt-data', () => ({ useReceiptData: jest.fn() }));
jest.mock('../../../../services/register/use-register', () => ({ useRegister: jest.fn() }));
jest.mock('../../hooks/use-order-status-label', () => ({ useOrderStatusLabel: jest.fn() }));
jest.mock('../../contexts/tax-rates/provider', () => ({ useTaxSettingsOptional: jest.fn() }));
const row: ClosureRow = {
	id: 'c',
	session_id: 's',
	register_id: 'r',
	number: 4,
	opened_at: '2026-09-11T08:00:00Z',
	closed_at: '2026-09-11T17:00:00Z',
	till_expected: { cash: '100' },
	expected: { cash: '100' },
	counted: { cash: '99' },
	variance: { cash: '-1' },
	period_sales_total: '0',
	period_refunds_total: '0',
	perpetual_sales_total: '0',
	perpetual_refunds_total: '0',
	unsynced_count: 0,
	unsynced_total: '0',
	software_version: '',
	breakdowns: {},
	order_ids: [],
	movement_ids: [],
	print_count: 0,
	sync_status: 'synced',
	sync_attempts: 0,
};
beforeEach(() => {
	mockRemote = null;
	mockSyncing = false;
	mockLoadError = null;
	mockOffline = undefined;
	mockPhone = true;
	jest.clearAllMocks();
	mockGet.mockImplementation(async () => ({ data: { data: mockRemote } }));
});
it('P1: the closure view supplies the marked row’s notice for preview and print', () => {
	const breakdowns = { incomplete: { reason: 'missing', final: false } };
	render(<ClosurePanel row={{ ...row, breakdowns, sync_status: 'pending' }} onClose={jest.fn()} />);
	expect(mockDocument).toHaveBeenLastCalledWith(
		expect.objectContaining({
			document: 'closure:c',
			documentLine: 'Some sales are still loading, so these figures are incomplete.',
		})
	);
});

it('P2: a complete closure has no notice in preview or print', () => {
	render(<ClosurePanel row={row} onClose={jest.fn()} />);
	expect(mockDocument).toHaveBeenLastCalledWith(
		expect.objectContaining({ document: 'closure:c', documentLine: undefined })
	);
});

const filed = { ...row, number: 6, server_number: 6, printed_number: 5 };
const store = { closure: { ...row, number: 6 }, fiscal: { receipt_number: '6' }, order: {} };
/** What the panel hands the receipt hook: the line, and the document online or offline. */
const shown = () => {
	const { localReport, formatReport, documentLine } = mockDocument.mock.calls.at(
		-1
	)![0] as unknown as {
		localReport: typeof store;
		formatReport: (data: object) => typeof store;
		documentLine?: string;
	};
	const { closure, fiscal } = mockRemote ? formatReport(mockRemote) : localReport;
	return [closure.number, fiscal.receipt_number, documentLine];
};
// Revert: leave out `formatReport`, show the kept copy as it is, or store it with the paper's number.
it('#4482 D3, D6: online the document has the paper’s number; the kept copy stays the store’s', async () => {
	mockRemote = store;
	const view = render(<ClosurePanel row={filed} onClose={jest.fn()} />);
	expect(shown()).toEqual([5, '5', 'Closure #6 was printed as #5']);
	const { formatReport } = mockDocument.mock.lastCall![0] as { formatReport?: unknown };
	view.rerender(<ClosurePanel row={filed} onClose={jest.fn()} />);
	expect(mockDocument.mock.lastCall![0]).toHaveProperty('formatReport', formatReport);
	await waitFor(() => expect(mockPatch).toHaveBeenCalled());
	expect(JSON.parse(mockPatch.mock.calls[0][0].receipt_snapshot)).toEqual(store);
});
it.each([
	['D4: a kept copy', { ...filed, receipt_snapshot: JSON.stringify(store) }, 5, 6],
	['D5: never fetched', filed, 5, 6],
	[
		'D7: filed as printed',
		{ ...row, number: 5, server_number: 5, printed_number: null },
		5,
		undefined,
	],
	[
		'D8: not filed yet',
		{ ...filed, server_number: null, sync_status: 'pending' as const },
		5,
		undefined,
	],
	['D9: from the store’s list', { ...row, number: 7, printed_number: 5 }, 5, 7],
])('#4482 %s, offline', (_, closure, paper, other: number | undefined) => {
	render(<ClosurePanel row={closure} onClose={jest.fn()} />);
	const line = other && `Closure #${other} was printed as #${paper}`;
	expect(shown()).toEqual([paper, String(paper), line]);
});
const superseded = {
	...row,
	number: 9,
	printed_number: 5,
	server_number: null,
	server_closure_id: 'other',
	sync_status: 'superseded' as const,
};
const others = { closure: { ...row, number: 3 }, fiscal: { receipt_number: '3' }, order: {} };
const tenth = { closure: { ...row, number: 10 }, fiscal: { receipt_number: '10' }, order: {} };
const sameId = { server_closure_id: 'c', server_number: 10 };
// Reverts: leave `sync_status` out of what `formatReport` passes on, or title the row by its own
// printed number (all but the third row); title it `server_number ?? number` (the first three).
it.each([
	['online', others, superseded, 3],
	['offline, kept copy', null, { ...superseded, receipt_snapshot: JSON.stringify(others) }, 3],
	['offline, no kept copy: the till’s own document', null, superseded, 5],
	['online, under the same id', tenth, { ...superseded, ...sameId }, 10],
])('#4482 T5: a superseded row, %s', (_, remote, closure, number) => {
	mockRemote = remote;
	render(<ClosurePanel row={closure} onClose={jest.fn()} />);
	expect(shown()).toEqual([number, String(number), undefined]);
	expect(screen.getByText(`Closure ${number}`)).toBeTruthy();
});
// Revert: leave `sync_status` out of the `formatReport` callback's dependency list.
it('#4482: a closure superseded while its panel is open gives the store’s number back', () => {
	const synced = { ...row, number: 9, server_number: 9, printed_number: 5 };
	const view = render(<ClosurePanel row={synced} onClose={jest.fn()} />);
	const turned = { ...synced, server_number: 10, sync_status: 'superseded' as const };
	view.rerender(<ClosurePanel row={turned} onClose={jest.fn()} />);
	const { formatReport } = mockDocument.mock.lastCall![0] as unknown as {
		formatReport: (data: object) => object;
	};
	expect(formatReport({ closure: { number: 10 } })).toEqual({ closure: { number: 10 } });
});
// Revert: title it from the document the panel opened with.
it('#4482: the panel’s title follows the document when the store’s page arrives', () => {
	const closure = { ...superseded, ...sameId };
	mockRemote = null;
	const view = render(<ClosurePanel row={closure} onClose={jest.fn()} />);
	expect(screen.getByText('Closure 5')).toBeTruthy();
	mockRemote = tenth;
	view.rerender(<ClosurePanel row={closure} onClose={jest.fn()} />);
	expect(screen.getByText('Closure 10')).toBeTruthy();
	expect(screen.queryByText('Closure 5')).toBeNull();
});

// Revert: use an order/report renderer, hide the sole template, or omit phone navigation.
it('opens a template-backed phone page with its single selector and available reprint action', () => {
	const close = jest.fn();
	render(<ClosurePanel row={row} onClose={close} />);
	fireEvent.click(screen.getByTestId('closure-paper'));
	expect(screen.getByTestId('document').textContent).toBe('4');
	expect(screen.getByTestId('receipt-template-select')).toBeTruthy();
	expect(screen.getByTestId('receipt-template-core').textContent).toBe('Default');
	expect(screen.queryByTestId('closure-settled')).toBeNull();
	expect((screen.getByTestId('closure-reprint') as HTMLButtonElement).disabled).toBe(false);
	expect((screen.getByTestId('closure-recount') as HTMLButtonElement).disabled).toBe(true);
	fireEvent.click(screen.getByTestId('closure-back'));
	expect(close).toHaveBeenCalledTimes(1);
	expect(mockDocument).toHaveBeenCalledWith(
		expect.objectContaining({ document: 'closure:c', templateType: 'closure' })
	);
});
it('V2: applies the store’s late sale to the row breakdowns behind the receipt', () => {
	const closed = {
		...row,
		period_sales_total: '0.5000',
		breakdowns: { transaction_count: 0, items_sold: '0', tax_rates: {}, average_sale: '0.0000' },
	};
	mockRemote = {
		closure: {
			...closed,
			breakdowns: { tax_rates: [] },
			corrections: [
				{
					id: 1,
					type: 'late_sale',
					actor: { id: 1, name: 'Pat' },
					approver: null,
					reason: 'Paid later',
					created_at: '2026-09-11 18:00:00',
					figures: {
						expected_delta: { cash: '0.5900' },
						sales_delta: '0.5900',
						sale_facts: {
							transaction_count: 1,
							items_sold: '1',
							discounts: { count: 0, amount: '0.0000' },
							tax_rates: {
								'1': { rate: 1, name: 'VAT 10%', net: '0.9900', tax: '0.1000', gross: '1.0900' },
							},
						},
					},
				},
			],
		},
	};
	render(<ClosurePanel row={closed} onClose={jest.fn()} />);
	expect(screen.getByText('Sales').nextElementSibling?.textContent).toBe('1 · $1.09');
});

// Revert: derive from the local baseline, mutate the printed document, omit correction metadata, or discard offline read history.
it('shows settled figures below the server document and retains its baseline/corrections offline', async () => {
	mockPhone = false;
	mockRemote = {
		closure: {
			...row,
			number: 9,
			expected: { cash: '110' },
			variance: { cash: '-11' },
			corrections: [
				{
					id: 1,
					type: 'recount',
					actor: { id: 1, name: 'Pat' },
					approver: { id: 2, name: 'Alex' },
					reason: 'Second count',
					created_at: '2026-09-11 18:00:00',
					figures: { counted: { cash: '111' } },
				},
			],
		},
		order: { currency: 'USD' },
		fiscal: { document_type: 'closure' },
	};
	const view = render(<ClosurePanel row={row} onClose={() => {}} />);
	expect(screen.getByTestId('dialog-right')).toBeTruthy();
	fireEvent.click(screen.getByTestId('closure-paper'));
	expect(screen.getByTestId('document').textContent).toBe('9');
	expect(screen.getByTestId('closure-settled').textContent).toContain(
		'Recorded $99.00 · −$11.00 short. Settled at $111.00 after 1 recount.'
	);
	expect(screen.getByTestId('closure-figure-counted').textContent).toBe('$111.00');
	expect(screen.getByTestId('closure-correction-1').textContent).toContain('Pat');
	expect(screen.getByTestId('closure-correction-1').textContent).toContain('Alex');
	expect(screen.getByTestId('closure-correction-1').textContent).toContain('Second count');
	fireEvent.click(screen.getByTestId('closure-recount'));
	expect(mockRecount).toHaveBeenLastCalledWith(
		expect.objectContaining({
			corrections: (mockRemote.closure as { corrections: unknown }).corrections,
		})
	);
	await waitFor(() => expect(mockPatch).toHaveBeenCalled());
	const snapshot = mockPatch.mock.calls[0][0] as { receipt_snapshot: string };
	view.unmount();
	mockRemote = null;
	render(<ClosurePanel row={{ ...row, ...snapshot }} onClose={() => {}} />);
	fireEvent.click(screen.getByTestId('closure-paper'));
	expect(screen.getByTestId('document').textContent).toBe('9');
	expect(screen.getByTestId('closure-settled').textContent).toContain(
		'Recorded $99.00 · −$11.00 short. Settled at $111.00 after 1 recount.'
	);
});

// Revert: leave Reprint disabled, suppress dispatch errors, or reprint automatically after refusal.
it('dispatches reprint once and shows a failed print without retry', async () => {
	mockPrint.mockRejectedValueOnce(new Error('refused'));
	render(<ClosurePanel row={row} onClose={() => {}} />);
	expect(screen.queryByTestId('closure-print-sheet')).toBeNull();
	fireEvent.click(screen.getByTestId('closure-reprint'));
	expect(mockPrint).not.toHaveBeenCalled();
	expect(screen.getByTestId('closure-print-sheet')).toBeTruthy();
	expect(screen.getByTestId('print-sheet-print').textContent).toBe('Print closure');
	fireEvent.click(screen.getByTestId('print-sheet-print'));
	await waitFor(() => expect(screen.getByTestId('print-sheet-error')).toBeTruthy());
	expect(mockPrint).toHaveBeenCalledTimes(1);
});
// Revert: do not open recount or reload the corrected document after saving.
it('opens recount online and reloads the closure after success', async () => {
	const refreshRow = jest.fn();
	mockRemote = { closure: row };
	render(<ClosurePanel row={row} onClose={() => {}} {...{ onRecountSaved: refreshRow }} />);
	fireEvent.click(screen.getByTestId('closure-recount'));
	expect(mockRecount).toHaveBeenCalledWith(expect.objectContaining({ row }));
	fireEvent.click(screen.getByTestId('save-recount'));
	await waitFor(() => expect(refreshRow).toHaveBeenCalled());
	expect(mockRefetch).toHaveBeenCalledTimes(1);
});

// Revert: use the root or a page-mounted host, thumbnail preview, or omit the panel close action.
it("hosts the tablet panel on the drawer's scene host with a full-width document and close action", () => {
	mockPhone = false;
	const close = jest.fn();
	render(<ClosurePanel row={row} onClose={close} />);
	expect(screen.getByTestId('dialog-right').getAttribute('data-host')).toBe('scene:reports');
	fireEvent.click(screen.getByTestId('closure-paper'));
	expect(screen.getByTestId('document').getAttribute('data-full-width')).toBe('true');
	expect(screen.getByTestId('closure-panel-close')).toBeTruthy();
	expect(screen.queryByTestId('closure-back')).toBeNull();
});

// Revert: put the footer's buttons back in the scrolling body, or the record action in the intent.
it('pins the tablet footer outside the body, Recount as the record and Reprint beside it', () => {
	mockPhone = false;
	render(<ClosurePanel row={row} onClose={() => {}} />);
	const panel = screen.getByTestId('closure-panel');
	const body = screen.getByTestId('closure-panel-body');
	expect(getComputedStyle(body.firstElementChild as HTMLElement).overflowX).toBe('hidden');
	const footer = screen.getByTestId('closure-panel-footer');
	expect(body.contains(footer)).toBe(false);
	expect(panel.contains(footer)).toBe(true);
	expect(footer.contains(screen.getByTestId('closure-reprint'))).toBe(true);
	expect(screen.getByTestId('closure-reprint').textContent).toBe('Print closure');
	expect(footer.contains(screen.getByTestId('closure-recount'))).toBe(true);
});

// Revert: call the document context without row.store_id or coerce null to undefined.
it.each([2, null])(
	'formats settled amounts and correction timestamps in closure store %s',
	(storeId) => {
		const previous = mockSession.store;
		mockSession.store = { id: 5, currency: 'GBP', name: 'Till', timezone: 'Europe/London' };
		try {
			mockRemote = {
				closure: {
					...row,
					corrections: [
						{
							id: 1,
							type: 'recount',
							actor: { name: 'Pat' },
							approver: null,
							reason: 'Count',
							created_at: '2026-09-11 18:00:00',
							figures: { counted: { cash: '101' } },
						},
					],
				},
			};
			render(<ClosurePanel row={{ ...row, store_id: storeId }} onClose={() => {}} />);
			expect(screen.getByTestId('closure-settled').textContent).toContain(
				'Recorded ¥99 · −¥1 short. Settled at ¥101 after 1 recount.'
			);
			// The document's own formatter: the store's zone, 24-hour, as the Z-report prints it.
			expect(screen.getByTestId('closure-correction-1').textContent).toContain(
				'Sep 12, 2026, 03:00'
			);
		} finally {
			mockSession.store = previous;
		}
	}
);

// Revert: render a stale fallback as current after an online document GET failure, or omit Retry.
it('replaces the online fallback with a document error and a manual retry', () => {
	mockOffline = false;
	mockLoadError = new Error('document refused');
	const view = render(<ClosurePanel row={row} onClose={jest.fn()} />);
	expect(screen.queryByTestId('document')).toBeNull();
	fireEvent.click(screen.getByTestId('closure-paper'));
	expect(screen.getByTestId('closure-document-error').textContent).toContain(
		'Could not load closures'
	);
	fireEvent.click(screen.getByTestId('closure-document-retry'));
	expect(mockRefetch).toHaveBeenCalledTimes(1);
	mockLoadError = null;
	mockRemote = { closure: { ...row, number: 8 } };
	view.rerender(<ClosurePanel row={row} onClose={jest.fn()} />);
	expect(screen.queryByTestId('closure-document-error')).toBeNull();
	expect(screen.getByTestId('document').textContent).toBe('8');
});
// Revert: suppress the offline fallback with the online document error state.
it('keeps the offline document and warning rather than online Retry', () => {
	mockOffline = true;
	mockLoadError = new Error('disconnected');
	render(<ClosurePanel row={row} onClose={jest.fn()} />);
	fireEvent.click(screen.getByTestId('closure-paper'));
	expect(screen.getByTestId('document').textContent).toBe('4');
	expect(screen.queryByTestId('closure-document-retry')).toBeNull();
	expect(screen.getByText('Connect to recount')).toBeTruthy();
});

// Revert: find a server-listed closure only by local primary key, losing the offline print record.
it('resolves the local closure behind a server-listed drill-in', async () => {
	render(<ClosurePanel row={{ ...row, id: 'server' }} onClose={jest.fn()} />);
	const options = mockDocument.mock.calls.at(-1)?.[0] as unknown as {
		getLocalClosure: () => Promise<unknown>;
	};
	await options.getLocalClosure();
	expect(mockCollection.findOne).toHaveBeenCalledWith({
		selector: { $or: [{ id: 'server' }, { server_closure_id: 'server' }] },
	});
});

// Revert: coerce a null store to undefined for the document context or receipt/template hooks.
it('uses store zero context and receipt scope for a null-store closure from another till', () => {
	const previous = mockSession.store;
	mockSession.store = { id: 5, currency: 'GBP', name: 'Current shop', timezone: 'Europe/London' };
	try {
		render(<ClosurePanel row={{ ...row, store_id: null }} onClose={jest.fn()} />);
		expect(mockDocument).toHaveBeenLastCalledWith(
			expect.objectContaining({
				storeId: 0,
				localReport: expect.objectContaining({
					store: expect.objectContaining({ name: 'Tokyo' }),
					order: expect.objectContaining({ currency: 'JPY' }),
				}),
			})
		);
	} finally {
		mockSession.store = previous;
	}
});

// Revert: hide the printer selector, disconnect its selection, or use undersized header controls.
it.each([true, false])(
	'lets the cashier replace a mismatched thermal route with Print Dialog (phone=%s)',
	async (phone) => {
		mockPhone = phone;
		render(<ClosurePanel row={row} onClose={jest.fn()} />);
		fireEvent.click(screen.getByTestId('closure-paper'));
		const selector = screen.getByTestId('receipt-printer-select');
		expect(selector.textContent).toContain('Thermal');
		expect(selector.className).toContain('min-h-12');
		const templateSelector = screen.getByTestId('receipt-template-select');
		expect(templateSelector.parentElement).toBe(selector.parentElement);
		expect(getComputedStyle(selector.parentElement!).flexDirection).toBe('column');
		expect(screen.getByTestId('closure-panel-body').contains(selector)).toBe(true);
		fireEvent.click(screen.getByTestId('closure-reprint'));
		expect(screen.getByTestId('closure-print-sheet')).toBeTruthy();
		expect(screen.getByTestId('print-sheet-print').textContent).toBe('Print closure');
		fireEvent.click(screen.getByTestId('print-sheet-print'));
		await waitFor(() =>
			expect(mockPrint).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'thermal' }))
		);
		const systemOption = screen.getByTestId('receipt-printer-system');
		expect(systemOption.className).toContain('min-h-12');
		fireEvent.click(systemOption);
		expect(selector.textContent).toBe('Print Dialog');
		fireEvent.click(screen.getByTestId('closure-reprint'));
		expect(screen.getByTestId('closure-print-sheet')).toBeTruthy();
		expect(screen.getByTestId('print-sheet-print').textContent).toBe('Print closure');
		fireEvent.click(screen.getByTestId('print-sheet-print'));
		await waitFor(() =>
			expect(mockPrint).toHaveBeenLastCalledWith(
				expect.objectContaining({ id: 'system', connectionType: 'system' })
			)
		);
	}
);

// Revert: enable Recount based only on connectivity and row sync status.
it.each(['loading', 'failed', 'refreshing'])(
	'blocks recount against a stale local document while %s',
	(state) => {
		mockOffline = false;
		mockSyncing = state !== 'failed';
		mockLoadError = state === 'failed' ? new Error('refused') : null;
		mockRemote = state === 'refreshing' ? { closure: row } : null;
		const view = render(<ClosurePanel row={row} onClose={jest.fn()} />);
		expect((screen.getByTestId('closure-recount') as HTMLButtonElement).disabled).toBe(true);
		fireEvent.click(screen.getByTestId('closure-recount'));
		expect(mockRecount).not.toHaveBeenCalled();
		mockSyncing = false;
		mockLoadError = null;
		mockRemote = { closure: row };
		view.rerender(<ClosurePanel row={row} onClose={jest.fn()} />);
		expect((screen.getByTestId('closure-recount') as HTMLButtonElement).disabled).toBe(false);
	}
);

// Revert: let the phone page run under the home indicator.
it('pads the phone page above the bottom safe area', () => {
	render(<ClosurePanel row={row} onClose={jest.fn()} />);
	expect(screen.getByTestId('closure-panel').style.paddingBottom).toBe('34px');
});

// Revert: only schedule refetch, or complete onSaved before its refreshed snapshot write finishes.
it('persists the recounted document before completion even when the panel immediately unmounts', async () => {
	const correction = {
		id: 2,
		type: 'recount',
		actor: { id: 7, name: 'Pat' },
		approver: null,
		reason: 'Found notes',
		created_at: '2026-09-17T12:00:00Z',
		figures: { counted: { cash: '105' } },
	};
	mockRemote = { closure: { ...row, corrections: [] } };
	const refreshed = { closure: { ...row, corrections: [correction] } };
	const localRow = { ...row, receipt_snapshot: JSON.stringify(mockRemote) };
	let respond!: (response: { data: { data: typeof refreshed } }) => void;
	mockGet.mockReturnValueOnce(
		new Promise((resolve) => {
			respond = resolve;
		})
	);
	const completed = jest.fn(() => view.unmount());
	const view = render(
		<ClosurePanel row={localRow} onClose={jest.fn()} onRecountSaved={completed} />
	);
	let finishWrite!: () => void;
	mockPatch.mockImplementationOnce(async (patch) => {
		await new Promise<void>((resolve) => {
			finishWrite = resolve;
		});
		Object.assign(localRow, patch);
	});
	fireEvent.click(screen.getByTestId('closure-recount'));
	const { onSaved } = mockRecount.mock.calls.at(-1)![0];
	let saving!: Promise<void>;
	act(() => {
		saving = onSaved();
	});
	expect(completed).not.toHaveBeenCalled();
	expect(mockGet).toHaveBeenCalledWith('/receipts/0', {
		params: { mode: 'fiscal', document: 'closure:c' },
	});
	await act(async () => {
		respond({ data: { data: refreshed } });
	});
	expect(completed).not.toHaveBeenCalled();
	await act(async () => {
		finishWrite();
		await saving;
	});
	expect(completed).toHaveBeenCalledTimes(1);
	expect(JSON.parse(localRow.receipt_snapshot).closure.corrections).toEqual([correction]);
	mockRemote = null;
	render(<ClosurePanel row={localRow} onClose={jest.fn()} />);
	expect(screen.getByTestId('closure-settled').textContent).toContain(
		'Settled at $105.00 after 1 recount.'
	);
});
