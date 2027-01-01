/** @jest-environment jsdom */
import * as React from 'react';

import { of } from 'rxjs';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';

import { getLogger } from '@wcpos/utils/logger';
import { ORDER_REFRESH_TIMEOUT_MS } from '@wcpos/query/record-readers';

import {
	claimReceiptAutoPrint,
	isReceiptAutoPrintClaimed,
	resetCheckoutMode,
} from '../pos/checkout/checkout-mode';
import { resetSaleReceiptPrints } from './drawer-kick';
import { useReceiptDocument } from './use-receipt-document';
import { RemoteSessionCard, SessionCard } from '../reports/closures/session-card';
import { ReportsDirectoriesProvider } from '../reports/scope';

const mockPrint = jest.fn<Promise<boolean>, []>();
// The receipt page read. jsdom has no network: by default the read never answers (the preview
// stays pending, the print path is unchanged); the cases that need it make it land or fail.
const mockFetch = jest.fn();
let mockFinal = true;
let mockAutoPrint = true;
let mockServerData = true;
let mockReceiptData: object | undefined;
let mockGateway: { settled_order_status?: string | null } | null = null;
jest.mock('../hooks/use-payment-gateways', () => ({
	usePaymentGateways: () => ({ gateway: mockGateway }),
}));
let mockPrinter: { resolvedPrinter: object; isResolving?: boolean; mismatch?: string | null } = {
	resolvedPrinter: { name: 'Till printer' },
};
const order = { uuid: 'paid', payload: { id: 42, currency: 'USD' } } as never;
jest.mock('@wcpos/hooks/use-online-status', () => ({
	useOnlineStatus: () => ({ status: mockOnline ? 'online-website-available' : 'offline' }),
}));
jest.mock('@wcpos/query', () => ({
	useDocField: <T,>(source: T, select: (value: T) => unknown) =>
		source == null ? undefined : select(source),
	useRecordField: <T,>(source: T, select: (value: T) => unknown) =>
		source == null ? undefined : select(source),
}));
// Only the print-counter command is real: it writes through the same fake order the
// cases below assert on.
jest.mock('@wcpos/query/mutations', () => ({
	recordReceiptPrint: (...args: unknown[]) =>
		(
			jest.requireActual('@wcpos/query/mutations') as typeof import('@wcpos/query/mutations')
		).recordReceiptPrint(
			...(args as Parameters<typeof import('@wcpos/query/mutations').recordReceiptPrint>)
		),
}));
let mockPrintOptions: Record<string, unknown> = {};
let mockRendererOptions: Record<string, unknown> = {};
let mockAwaiting: boolean | null = false;
jest.mock('../pos/checkout/use-awaiting-store', () => ({ useAwaitsStore: () => mockAwaiting }));
jest.mock('@wcpos/printer', () => ({
	usePrint: (options: Record<string, unknown>) => {
		mockPrintOptions = options;
		return { print: mockPrint, isPrinting: false };
	},
	isOrderBasedCloudProfile: jest.requireActual('@wcpos/printer/transport/cloud-adapter')
		.isOrderBasedCloudProfile,
	usesSystemPrintDialog: jest.requireActual('@wcpos/printer/transport/device-key')
		.usesSystemPrintDialog,
}));
const mockToast = jest.fn();
jest.mock('@wcpos/components/toast', () => ({
	Toast: { show: (props: unknown) => mockToast(props) },
}));
// A preview loaded from a URL with no rendered HTML: the dialog print reads the loaded frame,
// so auto-print waits for it (#2806). The server's receipt data has arrived by default.
jest.mock('./hooks/use-template-renderer', () => ({
	useTemplateRenderer: (options: Record<string, unknown>) => {
		mockRendererOptions = options;
		return {
			templates: [{ id: 7 }],
			selectedTemplateId: 7,
			renderedHtml: null,
			receiptUrl: 'https://shop.test/receipt',
			receiptData: mockReceiptData,
			hasFinalData: mockFinal,
			receiptDataIsServer: mockServerData,
		};
	},
}));
jest.mock('./hooks/use-resolved-printer', () => ({
	useResolvedPrinter: () => mockPrinter,
}));
jest.mock('./hooks/use-download-receipt-pdf', () => ({
	useDownloadReceiptPdf: () => ({ download: jest.fn() }),
}));
// The session card's print door opens a PrintSheet whose dialog primitive reaches expo-router. The stub
// keeps the door → sheet → Print path: it renders the sheet's Print while open and nothing while shut.
jest.mock('./print-sheet', () => ({
	PrintSheet: ({
		open,
		onPrint,
		testID,
	}: {
		open: boolean;
		onPrint: () => void;
		testID: string;
	}) =>
		open ? (
			<button data-testid={`${testID}-print`} onClick={() => void onPrint()}>
				Print
			</button>
		) : null,
}));
jest.mock('./components/receipt-preview-viewport', () => ({
	getReceiptPreviewPaperWidth: () => 80,
}));
jest.mock('../hooks/use-cloud-enqueue', () => ({ createCloudEnqueueFactory: () => jest.fn() }));
jest.mock('../hooks/use-rest-http-client', () => ({ useRestHttpClient: () => mockHttp }));
const mockCashiers = of([]);
const mockSession = {
	store: { id: 5, currency: 'USD', wc_price_decimals: 2, name: 'Shop', timezone: 'UTC' },
	site: { wcpos_version: 'plugin', populate$: () => mockCashiers },
	wpCredentials: { capabilities: [], populate$: () => mockCashiers, get$: () => mockCashiers },
};
jest.mock('../../../contexts/app-state', () => ({
	useAppState: () => mockSession,
	useStoreSession: () => mockSession,
}));
jest.mock('../../../services/register-session/use-register-session', () => ({
	useRegisterSession: () => ({
		session: null,
		lastClosure: null,
		blind: false,
		binding: { registerId: 'front', registerName: 'Front' },
	}),
}));
jest.mock('../../../services/register-session/use-session-report', () => ({
	useSessionReport: () => ({ print: jest.fn() }),
}));
const mockFindClosure = jest.fn();
jest.mock('@wcpos/query/register-session', () => ({
	...jest.requireActual('@wcpos/query/register-session'),
	readClosure: async (_db: unknown, identity: { id?: string; serverClosureId?: string }) =>
		mockFindClosure({
			selector: {
				$or: [
					{ id: identity.id ?? identity.serverClosureId },
					{ server_closure_id: identity.serverClosureId ?? identity.id },
				],
			},
		}).exec(),
}));
jest.mock('@wcpos/components/text', () => ({ Text: jest.requireActual('react-native').Text }));
jest.mock('@wcpos/components/button', () => ({
	Button: ({
		onPress,
		testID,
		disabled,
		children,
	}: React.PropsWithChildren<{
		onPress: () => void;
		testID: string;
		disabled?: boolean;
	}>) => (
		<button data-testid={testID} disabled={disabled} onClick={onPress}>
			{children}
		</button>
	),
}));
// Stable across renders, as react-i18next's `t` is: the headless deadline effect depends on it.
const mockT = (key: string) => key;
jest.mock('../../../contexts/translations', () => ({ useT: () => mockT }));
jest.mock('../contexts/ui-settings', () => ({
	useUISettings: () => ({ uiSettings: { autoPrintReceipt: mockAutoPrint } }),
}));
jest.mock('../contexts/tax-rates/provider', () => ({ useTaxSettingsOptional: () => null }));

beforeEach(() => {
	global.fetch = mockFetch.mockReset().mockReturnValue(new Promise(() => {}));
	resetCheckoutMode();
	mockPrint.mockReset().mockResolvedValue(true);
	mockToast.mockClear();
	mockFinal = true;
	mockAutoPrint = true;
	mockAwaiting = false;
	mockServerData = true;
	mockReceiptData = undefined;
	mockGateway = null;
	mockPrinter = { resolvedPrinter: { name: 'Till printer' } };
});

it('P1: passes the incomplete closure line to the template renderer and printer', () => {
	const documentLine = 'The store did not confirm these figures.';
	renderHook(() =>
		useReceiptDocument({
			document: 'closure:c',
			templateType: 'closure',
			documentLine,
			autoPrintAllowed: false,
		})
	);
	expect(mockRendererOptions.awaitingStoreLine).toBe(documentLine);
	expect(mockPrintOptions.awaitingStoreLine).toBe(documentLine);
	expect(mockRendererOptions.localOnly).toBe(false);
});

it('P2: a complete closure sends no line to either renderer or printer', () => {
	renderHook(() =>
		useReceiptDocument({ document: 'closure:c', templateType: 'closure', autoPrintAllowed: false })
	);
	expect(mockRendererOptions.awaitingStoreLine).toBeNull();
	expect(mockPrintOptions.awaitingStoreLine).toBeUndefined();
});

it.each([
	{ awaiting: true, line: 'receipt.awaiting_store_line' },
	{ awaiting: false, line: 'receipt.not_saved_line' },
])('P3: $line takes precedence over a document line', ({ awaiting, line }) => {
	mockAwaiting = awaiting;
	renderHook(() =>
		useReceiptDocument({
			order: { uuid: 'local', payload: { currency: 'USD' } } as never,
			documentLine: 'The store did not confirm these figures.',
			autoPrintAllowed: false,
		})
	);
	expect(mockRendererOptions.awaitingStoreLine).toBe(line);
	expect(mockPrintOptions.awaitingStoreLine).toBe(line);
});

it('waits for final data and frame load, then auto-prints once', async () => {
	mockFinal = false;
	const { result, rerender } = renderHook(() =>
		useReceiptDocument({ order, autoPrintAllowed: true })
	);
	await act(async () => result.current.previewProps.handleLoad());
	expect(mockPrint).not.toHaveBeenCalled();
	mockFinal = true;
	await act(async () => rerender());
	expect(mockPrint).toHaveBeenCalledTimes(1);
	expect(result.current.printedTo).toBe('Till printer');
	await act(async () => result.current.previewProps.handleLoad());
	expect(mockPrint).toHaveBeenCalledTimes(1);
});
it('marks an order without a server id as not saved in the renderer', () => {
	const { result } = renderHook(() =>
		useReceiptDocument({
			order: { uuid: 'unsaved', payload: { currency: 'USD' } } as never,
			autoPrintAllowed: false,
		})
	);
	expect(mockRendererOptions.awaitingStoreLine).toBe('receipt.not_saved_line');
	expect(result.current.unsaved).toBe(true);
});

it('marks an order without a server id awaiting the store as not unsaved', () => {
	mockAwaiting = true;
	const { result } = renderHook(() =>
		useReceiptDocument({
			order: { uuid: 'awaiting', payload: { currency: 'USD' } } as never,
			autoPrintAllowed: false,
		})
	);
	expect(mockRendererOptions.awaitingStoreLine).toBe('receipt.awaiting_store_line');
	expect(result.current.unsaved).toBe(false);
});

// ADR 0040 Decided 1 rule 1: one local-only rule; a journal not read yet holds the document.
it('a sale the store has not heard renders locally with its line: no store page, no order cloud print', async () => {
	mockAwaiting = null;
	const { result, rerender } = renderHook(() =>
		useReceiptDocument({ order, autoPrintAllowed: true })
	);
	await act(async () => result.current.previewProps.handleLoad());
	expect(result.current.previewProps.pending).toBe(true);
	expect(result.current.autoPrintPending).toBe(true);
	// A manual print waits too, silently: whether the paper needs the line is not known yet.
	expect(result.current.printHeld).toBe(true);
	await act(async () => {
		expect(await result.current.printAndReport()).toBe(false);
	});
	expect(mockPrint).not.toHaveBeenCalled();
	expect(mockToast).not.toHaveBeenCalled();
	mockAwaiting = true;
	await act(async () => rerender());
	expect(mockRendererOptions).toMatchObject({
		localOnly: true,
		awaitingStoreLine: 'receipt.awaiting_store_line',
	});
	expect(mockRendererOptions.baseReceiptURL).toBeUndefined();
	expect(mockPrintOptions).toMatchObject({ awaitingStoreLine: 'receipt.awaiting_store_line' });
	expect(mockPrintOptions.orderId).toBeUndefined();
	mockAwaiting = false;
	await act(async () => rerender());
	expect(mockRendererOptions).toMatchObject({ localOnly: false, awaitingStoreLine: null });
	expect(mockPrintOptions).toMatchObject({ orderId: 42, awaitingStoreLine: undefined });
});
// The store renders a cloud printer's copy and has not heard the sale: say why, and keep the
// single auto-print attempt for when it has (ADR 0040 Decided 1 rule 1).
it('refuses a cloud print while the sale awaits the store, and auto-prints once it answers', async () => {
	mockAwaiting = true;
	mockPrinter = {
		resolvedPrinter: {
			id: 'c',
			name: 'Cloud',
			connectionType: 'cloud',
			cloudProvider: 'printnode',
		},
	};
	const { result, rerender } = renderHook(() =>
		useReceiptDocument({ order, autoPrintAllowed: true })
	);
	await act(async () => result.current.previewProps.handleLoad());
	expect(mockPrint).not.toHaveBeenCalled();
	await act(async () => {
		expect(await result.current.printAndReport()).toBe(false);
	});
	expect(mockToast).toHaveBeenCalledWith({ title: 'receipt.print_awaiting_store' });
	expect(mockPrint).not.toHaveBeenCalled();
	mockAwaiting = false;
	await act(async () => rerender());
	await act(async () => result.current.previewProps.handleLoad());
	expect(mockPrint).toHaveBeenCalledTimes(1);
});
it('waits for a frame even when final data is ready first', async () => {
	const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
	expect(mockPrint).not.toHaveBeenCalled();
	await act(async () => result.current.previewProps.handleLoad());
	expect(mockPrint).toHaveBeenCalledTimes(1);
});
it('prints to a raw printer without the frame, but only once the printer is resolved', async () => {
	const raw = { id: 'raw', name: 'Counter', connectionType: 'network', address: '10.0.0.5' };
	mockPrinter = { resolvedPrinter: raw, isResolving: true };
	mockReceiptData = { id: 42 };
	const { rerender } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
	expect(mockPrint).not.toHaveBeenCalled();
	mockPrinter = { resolvedPrinter: raw, isResolving: false };
	await act(async () => rerender());
	expect(mockPrint).toHaveBeenCalledTimes(1);
});
it('does not auto-print a local pos-open fallback; prints once the order settles', async () => {
	mockServerData = false;
	const open = { uuid: 'o', payload: { id: 43, status: 'pos-open' } };
	const { result, rerender } = renderHook(
		({ doc }) => useReceiptDocument({ order: doc as never, autoPrintAllowed: true }),
		{ initialProps: { doc: open } }
	);
	await act(async () => result.current.previewProps.handleLoad());
	expect(mockPrint).not.toHaveBeenCalled();
	await act(async () => rerender({ doc: { ...open, payload: { id: 43, status: 'completed' } } }));
	expect(mockPrint).toHaveBeenCalledTimes(1);
});
it.each([
	['pending', true],
	['processing', false],
])(
	'a local fallback at pending auto-prints only for a gateway settling at %s (%s)',
	async (settled, prints) => {
		mockServerData = false;
		mockGateway = { settled_order_status: settled };
		const open = { uuid: 'p', payload: { id: 44, status: 'pos-open', payment_method: 'bacs' } };
		const { result, rerender } = renderHook(
			({ doc }) => useReceiptDocument({ order: doc as never, autoPrintAllowed: true }),
			{ initialProps: { doc: open } }
		);
		await act(async () => result.current.previewProps.handleLoad());
		const pending = { ...open, payload: { ...open.payload, status: 'pending' } };
		await act(async () => rerender({ doc: pending }));
		expect(mockPrint).toHaveBeenCalledTimes(prints ? 1 : 0);
	}
);
describe('finishing while a pos-open fallback waits to settle', () => {
	const open = { uuid: 'h', payload: { id: 45, status: 'pos-open' } };
	const renderOpen = () =>
		renderHook(({ doc }) => useReceiptDocument({ order: doc as never, autoPrintAllowed: true }), {
			initialProps: { doc: open },
		});
	beforeEach(() => {
		jest.useFakeTimers();
		mockServerData = false;
	});
	afterEach(() => jest.useRealTimers());

	it('holds the buttons, then prints once and releases when the order settles', async () => {
		const { result, rerender } = renderOpen();
		await act(async () => result.current.previewProps.handleLoad());
		expect(result.current.autoPrintPending).toBe(true);
		const settled = { ...open, payload: { ...open.payload, status: 'completed' } };
		await act(async () => rerender({ doc: settled }));
		expect(mockPrint).toHaveBeenCalledTimes(1);
		expect(result.current.autoPrintPending).toBe(false);
	});

	it('releases the buttons at the order refresh bound without printing', async () => {
		const { result } = renderOpen();
		await act(async () => result.current.previewProps.handleLoad());
		await act(async () => jest.advanceTimersByTime(9_999));
		expect(result.current.autoPrintPending).toBe(true);
		await act(async () => jest.advanceTimersByTime(1));
		expect(result.current.autoPrintPending).toBe(false);
		expect(mockPrint).not.toHaveBeenCalled();
		expect(mockToast).not.toHaveBeenCalled();
	});
});
it('reports no printer mismatch for a session report the cloud printer hands to the dialog', () => {
	const cloud = { id: 'cloud:1', connectionType: 'cloud', cloudProvider: 'star-cloudprnt' };
	mockPrinter = { resolvedPrinter: cloud, mismatch: 'html-template-cloud-thermal-only' };
	const report = renderHook(() =>
		useReceiptDocument({ autoPrintAllowed: false, templateType: 'report', localReport: {} })
	);
	expect(report.result.current.mismatch).toBeNull();
	// A sale receipt on the same printer goes to the cloud job: the warning stands.
	const sale = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: false }));
	expect(sale.result.current.mismatch).toBe('html-template-cloud-thermal-only');
});
it.each([false, true])(
	'does not auto-print with allowed=%s and auto-print disabled',
	async (autoPrintAllowed) => {
		mockAutoPrint = false;
		const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed }));
		await act(async () => result.current.previewProps.handleLoad());
		expect(mockPrint).not.toHaveBeenCalled();
	}
);
it('never auto-prints in a reprint host but records a successful manual print', async () => {
	const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: false }));
	await act(async () => result.current.previewProps.handleLoad());
	expect(mockPrint).not.toHaveBeenCalled();
	let resolve!: (value: boolean) => void;
	mockPrint.mockReturnValue(
		new Promise<boolean>((done) => {
			resolve = done;
		})
	);
	let printing!: Promise<unknown>;
	act(() => {
		printing = result.current.print();
	});
	expect(result.current.printedTo).toBeNull();
	await act(async () => {
		resolve(true);
		await printing;
	});
	expect(result.current.printedTo).toBe('Till printer');
});
it('does not report a failed print as printed or retry auto-print', async () => {
	mockPrint.mockRejectedValue(new Error('printer offline'));
	const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
	await act(async () => result.current.previewProps.handleLoad());
	await act(async () => result.current.previewProps.handleLoad());
	expect(result.current.printedTo).toBeNull();
	expect(mockPrint).toHaveBeenCalledTimes(1);
});

it('reports a failed autoprint as PRINT101, and a manual print during it on its own terms', async () => {
	let failAutoprint!: (error: Error) => void;
	mockPrint
		.mockImplementationOnce(
			() =>
				new Promise<boolean>((_resolve, reject) => {
					failAutoprint = reject;
				})
		)
		.mockRejectedValueOnce(new Error('Star printer reported status: busy'));
	const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
	await act(async () => result.current.previewProps.handleLoad());
	expect(mockPrint).toHaveBeenCalledTimes(1);

	// A manual Print fails while the autoprint is still in flight: PRINT201, not PRINT101.
	await act(async () => {
		await result.current.printAndReport();
	});
	expect(getLogger([]).error).toHaveBeenCalledWith(
		'Receipt print failed',
		expect.objectContaining({ code: 'PRINT201', showToast: true })
	);

	await act(async () => {
		failAutoprint(new Error('ECONNREFUSED'));
		await Promise.resolve();
	});
	expect(getLogger([]).warn).toHaveBeenCalledWith(
		'Receipt print failed',
		expect.objectContaining({ code: 'PRINT101', showToast: true })
	);
});

it('logs a cancelled report/closure print as debug and a real failure by its classified code, row only', async () => {
	mockPrint
		.mockRejectedValueOnce(new Error('Printing did not complete'))
		.mockRejectedValueOnce(new Error('Star printer reported status: busy'));
	const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: false }));
	const logger = getLogger([]);
	// The logger mock is shared across this file; start from a clean slate.
	[logger.error, logger.warn, logger.debug].forEach((fn) => (fn as jest.Mock).mockClear());
	mockToast.mockClear();

	// The cashier closed the iOS print dialog: no coded row.
	await act(async () => {
		await expect(result.current.print()).rejects.toThrow('Printing did not complete');
	});
	expect(logger.error).not.toHaveBeenCalled();
	expect(logger.warn).not.toHaveBeenCalled();
	expect(logger.debug).toHaveBeenCalledWith(
		'Receipt print failed (cancelled)',
		expect.objectContaining({ context: expect.objectContaining({ event: 'receipt.print_failed' }) })
	);

	// A real failure carries the classifier's code, and the host's inline error is the only UI.
	await act(async () => {
		await expect(result.current.print()).rejects.toThrow('busy');
	});
	expect(logger.error).toHaveBeenCalledWith(
		'Receipt print failed',
		expect.objectContaining({ code: 'PRINT201' })
	);
	expect(logger.error).not.toHaveBeenCalledWith(
		'Receipt print failed',
		expect.objectContaining({ code: 'PRINT999' })
	);
	expect(mockToast).not.toHaveBeenCalled();
});

it('does not auto-print again when a paid tab is revisited', async () => {
	const first = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
	await act(async () => first.result.current.previewProps.handleLoad());
	first.unmount();
	const second = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
	await act(async () => second.result.current.previewProps.handleLoad());
	expect(mockPrint).toHaveBeenCalledTimes(1);
});

it('keeps finishing blocked until the frame settles the auto-print, not just until sync ends', async () => {
	const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
	// Final data is in and the store is not syncing, but the preview frame has not loaded:
	// New sale must still wait, or the configured print never fires.
	expect(result.current.isSyncing).toBeFalsy();
	expect(result.current.autoPrintPending).toBe(true);
	await act(async () => result.current.previewProps.handleLoad());
	expect(mockPrint).toHaveBeenCalledTimes(1);
	expect(result.current.autoPrintPending).toBe(false);
});

it('releases finishing when the frame fails to load', async () => {
	const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
	expect(result.current.autoPrintPending).toBe(true);
	await act(async () => result.current.previewProps.handleError());
	expect(result.current.autoPrintPending).toBe(false);
	expect(mockPrint).not.toHaveBeenCalled();
});

// Android reports a failed URL load as a finish, then the error (react-native-webview 14.0.1);
// the engine marks that error `retractsLoad`. The frame never loaded, so the auto-print waiting
// on it must not fire when the data arrives later.
it('a load the engine retracts does not count as the frame loading', async () => {
	mockFinal = false;
	const { result, rerender } = renderHook(() =>
		useReceiptDocument({ order, autoPrintAllowed: true })
	);
	await act(async () => result.current.previewProps.handleLoad());
	await act(async () =>
		result.current.previewProps.handleError({ nativeEvent: { retractsLoad: true } } as never)
	);
	mockFinal = true;
	await act(async () => rerender());
	expect(mockPrint).not.toHaveBeenCalled();
	expect(result.current.autoPrintPending).toBe(false);
});

it('never blocks finishing in a host that does not auto-print', () => {
	const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: false }));
	expect(result.current.autoPrintPending).toBe(false);
});

it('starts a new order on the same hook instance unattempted and unloaded', async () => {
	const second = { uuid: 'paid-2', payload: { id: 43 } } as never;
	const { result, rerender } = renderHook(
		({ current }: { current: unknown }) =>
			useReceiptDocument({ order: current as never, autoPrintAllowed: true }),
		{ initialProps: { current: order } }
	);
	await act(async () => result.current.previewProps.handleLoad());
	expect(mockPrint).toHaveBeenCalledTimes(1);
	expect(result.current.autoPrintPending).toBe(false);

	// Same template, different order: the guards must not carry over.
	await act(async () => rerender({ current: second }));
	expect(result.current.autoPrintPending).toBe(true);
	await act(async () => result.current.previewProps.handleLoad());
	expect(mockPrint).toHaveBeenCalledTimes(2);
	expect(result.current.autoPrintPending).toBe(false);
});

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockHttp = { get: mockGet, post: mockPost };
let mockOnline = true;
let mockTemplatesSynced = true;
const mockGenericPrint = jest.fn().mockResolvedValue(undefined);
const mockThermalPrint = jest.fn().mockResolvedValue(undefined);
const mockHtmlPrint = jest.fn().mockResolvedValue(undefined);
const mockCloudPrint = jest.fn().mockResolvedValue(undefined);
jest.mock('./hooks/use-active-templates', () => ({
	useActiveTemplatesState: () => ({
		templates: jest.requireMock('./hooks/use-active-templates').useActiveTemplates(),
		synced: mockTemplatesSynced,
	}),
	useActiveTemplates: () => [
		{
			id: 7,
			offline_capable: true,
			engine: 'thermal',
			content:
				'<receipt><text>{{#fiscal.is_reprint}}{{i18n.copy}} {{fiscal.reprint_count}}{{/fiscal.is_reprint}}</text></receipt>',
		},
	],
}));
jest.mock('../hooks/use-order-status-label', () => ({
	useOrderStatusLabel: () => ({ getLabel: (s: string) => s }),
}));
jest.mock('../../../services/register/use-register', () => ({
	useRegister: () => ({ id: 'till-1', name: 'Front till' }),
}));
jest.mock('@wcpos/printer/raster/rasterize-provider', () => ({ useOptionalRasterize: () => null }));
jest.mock('@wcpos/printer/printer-service', () => ({
	PrinterService: jest.fn(() => ({
		setCloudEnqueueFactory: jest.fn(),
		printReceipt: mockGenericPrint,
		printThermalTemplateForPrint: mockThermalPrint,
		printHtml: mockHtmlPrint,
		printOrderViaCloud: mockCloudPrint,
	})),
}));

describe('print intent through checkout and reprint receipt documents', () => {
	beforeEach(() => {
		mockOnline = true;
		mockTemplatesSynced = true;
		mockAutoPrint = false;
		mockPost
			.mockReset()
			.mockResolvedValue({ data: { print_count: 2, last_printed_at_gmt: '2026-09-17 12:00:00' } });
		mockGet.mockReset().mockImplementation((_url, options) =>
			Promise.resolve({
				data: {
					data: {
						order: { id: 42, number: '42', currency: 'USD' },
						closure: { print_count: 1 },
						fiscal: {
							is_reprint: options.params.intent === 'print',
							reprint_count: options.params.intent === 'print' ? 1 : 0,
						},
					},
				},
			})
		);
		mockGenericPrint.mockClear();
		mockThermalPrint.mockClear();
		mockHtmlPrint.mockClear();
		mockCloudPrint.mockClear();
		jest
			.spyOn(jest.requireMock('./hooks/use-template-renderer'), 'useTemplateRenderer')
			.mockImplementation(jest.requireActual('./hooks/use-template-renderer').useTemplateRenderer);
		jest
			.spyOn(jest.requireMock('@wcpos/printer'), 'usePrint')
			.mockImplementation(jest.requireActual('@wcpos/printer/hooks/use-print').usePrint);
	});
	afterEach(() => {
		jest.restoreAllMocks();
		mockOnline = true;
	});

	it('a local report offers only templates the local render path accepts', async () => {
		jest
			.spyOn(jest.requireMock('./hooks/use-resolved-printer'), 'useResolvedPrinter')
			.mockReturnValue({ useSystemDialog: true });
		jest
			.spyOn(jest.requireMock('./hooks/use-active-templates'), 'useActiveTemplates')
			.mockReturnValue([
				{ id: 'php', is_active: true, offline_capable: false, engine: 'legacy-php' },
				// The field absent, or capable without content: the local render path refuses both.
				{ id: 'nofield', is_active: true, engine: 'logicless', content: '<b>x</b>' },
				{ id: 'nocontent', is_active: true, offline_capable: true, engine: 'logicless' },
				{ id: 8, offline_capable: true, engine: 'logicless', content: '<b>{{report.title}}</b>' },
			]);
		const localReport = { report: { title: 'Local Sales' } };
		const { result } = renderHook(() =>
			useReceiptDocument({ autoPrintAllowed: false, templateType: 'report', localReport })
		);
		expect(result.current.templates.map((template) => template.id)).toEqual([8]);
		expect(result.current.selectedTemplateId).toBe(8);
		expect(result.current.previewProps.renderedHtml).toContain('Local Sales');
		await act(async () => {
			expect(await result.current.print()).toBe(true);
		});
		expect(mockHtmlPrint.mock.calls[0][0]).toContain('Local Sales');
		expect(mockGet).not.toHaveBeenCalled();
		expect(mockPost).not.toHaveBeenCalled();
	});

	it('templatesReady waits for the first sync and is true offline', () => {
		mockTemplatesSynced = false;
		jest
			.spyOn(jest.requireMock('./hooks/use-active-templates'), 'useActiveTemplates')
			.mockReturnValue([{ id: 'php', offline_capable: false }]);
		const { result, rerender } = renderHook(() =>
			useReceiptDocument({
				autoPrintAllowed: false,
				templateType: 'report',
				localReport: { report: {} },
			})
		);
		expect(result.current).toMatchObject({ templatesReady: false });
		mockTemplatesSynced = true;
		rerender();
		expect(result.current).toMatchObject({ templatesReady: true, templates: [] });
		mockTemplatesSynced = false;
		mockOnline = false;
		rerender();
		expect(result.current).toMatchObject({ templatesReady: true });
	});

	// Revert: omit the authoritative card's getter or look up only its local id, not the server alias.
	it.each([false, true])(
		'mirrors a ready bound-card reprint into its matching local row (alias: %s)',
		async (alias) => {
			let localRow = { id: 'local', server_closure_id: 'server', print_count: 5, printed_at: null };
			const closure = {
				getLatest: () => localRow,
				incrementalModify: async (update: (row: typeof localRow) => typeof localRow) => {
					localRow = update(localRow);
				},
			};
			mockFindClosure.mockImplementation((query) => ({
				exec: async () =>
					query.selector.$or.some(
						(match: { id?: string; server_closure_id?: string }) =>
							match.id === localRow.id || match.server_closure_id === localRow.server_closure_id
					)
						? closure
						: null,
			}));
			// The closure pane is the reprint door now (#3048 removed the closed-register card): the
			// hook gets the pane's getter, the server identity a local row may hold as an alias.
			const { readClosure } = jest.requireMock('@wcpos/query/register-session');
			const { result } = renderHook(() =>
				useReceiptDocument({
					document: 'closure:server',
					documentReady: true,
					previewEnabled: false,
					templateType: 'closure',
					storeId: 5,
					autoPrintAllowed: false,
					isReprint: true,
					getLocalClosure: () =>
						readClosure(null, alias ? { serverClosureId: 'server' } : { id: 'server' }),
				})
			);
			await act(async () => {
				await result.current.print();
			});
			await waitFor(() => expect(mockPost).toHaveBeenCalledWith('closures/server/print', {}));
			await waitFor(() => expect(localRow.print_count).toBe(6));
			expect(mockThermalPrint).toHaveBeenCalledTimes(1);
		}
	);

	// Revert: eagerly fetch hidden card documents or disable fetchForPrint with the preview.
	it('mounts multiple hidden receipt cards without fetching and reads only once the sheet opens', async () => {
		const session = {
			id: 'bound',
			register_id: 'front',
			store_id: 5,
			status: 'open',
			opened_at_gmt: '2026-09-17 09:00:00',
			opened_by: 7,
		};
		jest
			.spyOn(
				jest.requireMock('../../../services/register-session/use-register-session'),
				'useRegisterSession'
			)
			.mockReturnValue({
				session,
				lastClosure: null,
				blind: false,
				expected: {},
				salesCount: 0,
				binding: { registerId: 'front', registerName: 'Front' },
				movements: [],
			});
		jest
			.spyOn(
				jest.requireMock('../../../services/register-session/use-session-report'),
				'useSessionReport'
			)
			.mockImplementation(
				jest.requireActual('../../../services/register-session/use-session-report').useSessionReport
			);
		render(
			<ReportsDirectoriesProvider>
				<SessionCard summary={{ session: session as never, closure: null, status: 'ready' }} />
				{['a', 'b', 'c'].map((id, index) => (
					<RemoteSessionCard
						key={id}
						register={{ id, name: id }}
						storeId={5}
						summary={{
							status: 'ready',
							session:
								index === 0
									? null
									: ({
											id,
											status: 'open',
											opened_at_gmt: '2026-09-17 09:00:00',
											opened_by: 7,
										} as never),
							closure: index === 0 ? ({ id } as never) : null,
						}}
					/>
				))}
			</ReportsDirectoriesProvider>
		);
		await act(async () => {});
		expect(mockGet).not.toHaveBeenCalled();
		// Card `a` is a closed register and draws no row since #3048; [1] is the open session `b`.
		fireEvent.click(screen.getAllByTestId('reports-session-print')[1]);
		// The door opens the sheet, whose preview reads the document once; Print reuses that read.
		await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
		fireEvent.click(screen.getByTestId('reports-session-print-sheet-print'));
		await waitFor(() => expect(mockThermalPrint).toHaveBeenCalledTimes(1));
		// Two plain reads, as the receipt dialog does today: the preview's and Print's own. Neither
		// carries intent=print, so the server counts no print for either.
		expect(mockGet).toHaveBeenCalledTimes(2);
		expect(mockGet).toHaveBeenLastCalledWith('/receipts/0', {
			params: { document: 'xreport:b', mode: 'fiscal' },
		});
	});

	// Revert: print a default/unmarked template, also count via intent, or hide a mutation failure.
	it('prints the selected closure template with one server mutation and surfaces failure without retry', async () => {
		jest
			.spyOn(jest.requireMock('./hooks/use-active-templates'), 'useActiveTemplates')
			.mockReturnValue([
				{ id: 7, offline_capable: true, engine: 'logicless', content: '<b>Default</b>' },
				{
					id: 8,
					offline_capable: true,
					engine: 'logicless',
					content:
						'<b>Selected {{#fiscal.is_reprint}}COPY {{fiscal.reprint_count}}{{/fiscal.is_reprint}}</b>',
				},
			]);
		jest
			.spyOn(jest.requireMock('./hooks/use-resolved-printer'), 'useResolvedPrinter')
			.mockReturnValue({ useSystemDialog: true });
		let localRow = {
			number: 1,
			print_count: 0,
			printed_at: null as string | null,
			counted: { cash: '99' },
		};
		const localClosure = {
			getLatest: () => localRow,
			incrementalModify: async (update: (row: typeof localRow) => typeof localRow) => {
				localRow = update(localRow);
			},
		};
		const { result, rerender } = renderHook(() =>
			useReceiptDocument({
				autoPrintAllowed: false,
				document: 'closure:c',
				getLocalClosure: async () => localClosure as never,
				templateType: 'closure',
				localReport: { order: { currency: 'USD' }, closure: { number: 1 } },
			})
		);
		await act(async () => result.current.setSelectedTemplateId(8));
		await act(async () => {
			expect(await result.current.print()).toBe(true);
		});
		expect(mockPost).toHaveBeenCalledTimes(1);
		expect(mockPost).toHaveBeenCalledWith('closures/c/print', {});
		expect(mockGet.mock.calls.every(([, options]) => !options.params.intent)).toBe(true);
		expect(mockHtmlPrint.mock.calls[0][0]).toContain('Selected COPY 1');
		expect(localRow).toEqual({
			number: 1,
			print_count: 2,
			printed_at: '2026-09-17T12:00:00.000Z',
			counted: { cash: '99' },
		});
		// Revert: ignore the higher local counter when projecting a copy or mirroring its dispatch.
		localRow.print_count = 5;
		await act(async () => {
			expect(await result.current.print()).toBe(true);
		});
		expect(localRow.print_count).toBe(6);
		expect(mockHtmlPrint.mock.calls[1][0]).toContain('Selected COPY 5');
		expect(localRow.printed_at).toBe('2026-09-17T12:00:00.000Z');
		mockPost.mockRejectedValueOnce(new Error('refused'));
		await act(async () => {
			expect(await result.current.print()).toBe(true);
		});
		expect(mockPost).toHaveBeenCalledTimes(3);
		expect(localRow.print_count).toBe(6);
		expect(mockHtmlPrint).toHaveBeenCalledTimes(3);
		expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'refused' }));
		mockOnline = false;
		rerender();
		await act(async () => {
			expect(await result.current.print()).toBe(true);
		});
		expect(mockHtmlPrint.mock.calls.at(-1)?.[0]).toContain('Selected COPY 6');
		expect(localRow.print_count).toBe(7);
		expect(mockPost).toHaveBeenCalledTimes(3);
	});
	it('writes one uncoded info row when a closure print is refused for its template', async () => {
		jest
			.spyOn(jest.requireMock('./hooks/use-active-templates'), 'useActiveTemplates')
			.mockReturnValue([
				{ id: 'php', is_active: true, offline_capable: false, engine: 'legacy-php' },
			]);
		const logger = getLogger([]);
		[logger.error, logger.warn, logger.info].forEach((fn) => (fn as jest.Mock).mockClear());
		const { result } = renderHook(() =>
			useReceiptDocument({
				autoPrintAllowed: false,
				document: 'closure:c',
				templateType: 'closure',
			})
		);
		await act(async () => result.current.setSelectedTemplateId('php'));
		await act(async () => {
			await expect(result.current.print()).rejects.toThrow('reports.closure_template_required');
		});
		const refusals = (logger.info as jest.Mock).mock.calls.filter(
			([message]) =>
				message === 'Report print refused: the selected template cannot print this document'
		);
		expect(refusals).toHaveLength(1);
		expect(refusals[0][1]).not.toHaveProperty('code');
		expect(refusals[0][1].context).toMatchObject({
			event: 'receipt.print_refused',
			document: 'closure:c',
			templateId: 'php',
			reason: 'not-offline-capable',
		});
		expect(logger.error).not.toHaveBeenCalled();
		expect(logger.warn).not.toHaveBeenCalled();
	});
	// Revert: drop useReceiptData.error at either renderer or document-hook boundary.
	it('exposes an authoritative document GET failure and clears it on manual retry', async () => {
		mockGet.mockRejectedValueOnce(new Error('document unavailable'));
		const { result } = renderHook(() =>
			useReceiptDocument({
				autoPrintAllowed: false,
				document: 'closure:c',
				templateType: 'closure',
				localReport: { order: { currency: 'USD' }, closure: { number: 1 } },
			})
		);
		await waitFor(() =>
			expect(
				(result.current as typeof result.current & { documentError?: Error }).documentError?.message
			).toBe('document unavailable')
		);
		act(() => result.current.refetch());
		await waitFor(() => expect(result.current.serverReceiptData).not.toBeNull());
		expect(
			(result.current as typeof result.current & { documentError?: Error | null }).documentError
		).toBeNull();
	});
	// Revert: POST the closure count before printer dispatch succeeds.
	it('does not count a closure when dispatch fails', async () => {
		mockThermalPrint.mockRejectedValueOnce(new Error('printer unavailable'));
		const { result } = renderHook(() =>
			useReceiptDocument({
				autoPrintAllowed: false,
				document: 'closure:c',
				templateType: 'closure',
			})
		);
		await act(async () => {
			await expect(result.current.print()).rejects.toThrow('printer unavailable');
		});
		expect(mockPost).not.toHaveBeenCalled();
	});
	// Revert: skip local closure counting, mutate recorded figures, or post offline.
	it('marks offline closure copies and commits only the local count after dispatch', async () => {
		mockOnline = false;
		let row = { number: 1, print_count: 1, printed_at: 'first', counted: { cash: '99' } };
		const closure = {
			getLatest: () => row,
			incrementalModify: async (fn: (r: typeof row) => typeof row) => {
				row = fn(row);
			},
		};
		const { result } = renderHook(() =>
			useReceiptDocument({
				autoPrintAllowed: false,
				document: 'closure:c',
				templateType: 'closure',
				...{ getLocalClosure: async () => closure as never },
				localReport: {
					order: { currency: 'USD' },
					closure: { number: 1, counted: { cash: '99' } },
					fiscal: { document_type: 'closure' },
				},
			})
		);
		await act(async () => {
			expect(await result.current.print()).toBe(true);
		});
		expect(mockThermalPrint.mock.calls[0][0].fiscal).toMatchObject({
			is_reprint: true,
			reprint_count: 1,
		});
		expect(row).toEqual({
			number: 1,
			print_count: 2,
			printed_at: 'first',
			counted: { cash: '99' },
		});
		expect(mockPost).not.toHaveBeenCalled();
		expect(mockGet).not.toHaveBeenCalled();
	});

	// Revert: read the paper's number after the dispatch, or leave it out of `recordClosurePrint`.
	it('#4482 S9: a refusal during the print leaves the number that was printed on the row', async () => {
		mockOnline = false;
		let row = { print_count: 0, printed_at: null as string | null, number: 5 };
		const closure = {
			getLatest: () => row,
			incrementalModify: async (fn: (r: typeof row) => typeof row) => {
				row = fn(row);
			},
		};
		mockThermalPrint.mockImplementationOnce(async () => {
			row = { ...row, number: 9 };
		});
		const { result } = renderHook(() =>
			useReceiptDocument({
				autoPrintAllowed: false,
				document: 'closure:c',
				templateType: 'closure',
				getLocalClosure: async () => closure as never,
				localReport: {
					order: { currency: 'USD' },
					closure: { number: 5 },
					fiscal: { document_type: 'closure' },
				},
			})
		);
		await act(async () => {
			expect(await result.current.print()).toBe(true);
		});
		expect(row).toMatchObject({ number: 9, printed_number: 5, print_count: 1 });
	});

	// Revert: take the paper's number from the row when printing starts, not from the document.
	it('#4482 O4: a refusal the document has not shown yet leaves the paper’s number on the row', async () => {
		mockOnline = false;
		let row = { print_count: 0, printed_at: null as string | null, number: 9 };
		const closure = {
			getLatest: () => row,
			incrementalModify: async (fn: (r: typeof row) => typeof row) => {
				row = fn(row);
			},
		};
		const { result } = renderHook(() =>
			useReceiptDocument({
				autoPrintAllowed: false,
				document: 'closure:c',
				templateType: 'closure',
				getLocalClosure: async () => closure as never,
				localReport: {
					order: { currency: 'USD' },
					closure: { number: 5 },
					fiscal: { document_type: 'closure' },
				},
			})
		);
		await act(async () => {
			expect(await result.current.print()).toBe(true);
		});
		expect(row).toMatchObject({ number: 9, printed_number: 5, print_count: 1 });
	});

	// Revert: let legacy URL printing bypass copy marking or print a generic order receipt without a closure template.
	it.each([
		{ document: 'closure:c', templates: [] },
		{ document: 'closure:c', templates: [{ id: 7, engine: 'legacy-php', offline_capable: false }] },
		{ document: 'xreport:s', templates: [] },
		{ document: 'handover:s', templates: [] },
		{
			document: 'handover:s',
			templates: [{ id: 7, engine: 'legacy-php', offline_capable: false }],
		},
		{ document: 'xreport:s', templates: [{ id: 7, engine: 'legacy-php', offline_capable: false }] },
	])(
		'refuses $document printing without a renderable selected template',
		async ({ document, templates }) => {
			jest
				.spyOn(jest.requireMock('./hooks/use-active-templates'), 'useActiveTemplates')
				.mockReturnValue(templates);
			const { result } = renderHook(() =>
				useReceiptDocument({
					autoPrintAllowed: false,
					document,
					templateType: 'closure',
					localReport: { order: { currency: 'USD' }, closure: { number: 1 } },
				})
			);
			await act(async () => {
				await expect(result.current.print()).rejects.toThrow('reports.closure_template_required');
			});
			expect(mockPost).not.toHaveBeenCalled();
			expect(mockThermalPrint).not.toHaveBeenCalled();
			expect(mockGenericPrint).not.toHaveBeenCalled();
			expect(result.current.printedTo).toBeNull();
		}
	);

	// Revert: mark the close-session flow's very first print as a copy.
	it('keeps the first close-session print original while counting it locally', async () => {
		mockOnline = false;
		let row = { number: 1, print_count: 0, printed_at: null as string | null };
		const closure = {
			getLatest: () => row,
			incrementalModify: async (fn: (r: typeof row) => typeof row) => {
				row = fn(row);
			},
		};
		const { result } = renderHook(() =>
			useReceiptDocument({
				autoPrintAllowed: false,
				document: 'closure:c',
				templateType: 'closure',
				getLocalClosure: async () => closure as never,
				localReport: {
					order: { currency: 'USD' },
					closure: { number: 1 },
					fiscal: { document_type: 'closure' },
				},
			})
		);
		await act(async () => {
			await result.current.print();
		});
		expect(mockThermalPrint.mock.calls[0][0].fiscal).toMatchObject({
			is_reprint: false,
			reprint_count: 0,
		});
		expect(row.print_count).toBe(1);
	});
	it.each([true, false])(
		'fetches print intent and prints its returned marking (checkout=%s)',
		async (autoPrintAllowed) => {
			const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed }));
			await waitFor(() => expect(result.current.hasFinalData).toBe(true));
			expect(mockGet).toHaveBeenLastCalledWith('/receipts/42', { params: { mode: 'live' } });
			await act(async () => {
				await result.current.print();
			});
			expect(mockGet).toHaveBeenLastCalledWith('/receipts/42', {
				params: { mode: 'live', intent: 'print' },
			});
			expect(mockThermalPrint.mock.calls[0][0].fiscal).toMatchObject({
				is_reprint: true,
				reprint_count: 1,
			});
		}
	);

	it('prints fresh HTML rather than the unmarked system-dialog preview', async () => {
		jest
			.spyOn(jest.requireMock('./hooks/use-resolved-printer'), 'useResolvedPrinter')
			.mockReturnValue({ useSystemDialog: true });
		const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: false }));
		await waitFor(() => expect(result.current.hasFinalData).toBe(true));
		expect(result.current.previewProps.renderedHtml).not.toContain('COPY 1');
		await act(async () => {
			await result.current.print();
		});
		expect(mockHtmlPrint.mock.calls[0][0]).toContain('COPY 1');
	});

	it('auto-prints checkout using counted data after the frame loads', async () => {
		mockAutoPrint = true;
		const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
		await waitFor(() => expect(result.current.hasFinalData).toBe(true));
		await act(async () => {
			result.current.previewProps.handleLoad();
		});
		await waitFor(() => expect(mockThermalPrint).toHaveBeenCalledTimes(1));
		expect(mockGet).toHaveBeenLastCalledWith('/receipts/42', {
			params: { mode: 'live', intent: 'print' },
		});
	});

	it('leaves counting to the order-based cloud job rather than counting twice', async () => {
		jest
			.spyOn(jest.requireMock('./hooks/use-resolved-printer'), 'useResolvedPrinter')
			.mockReturnValue({
				resolvedPrinter: { connectionType: 'cloud', cloudProvider: 'printnode' },
			});
		const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: false }));
		await waitFor(() => expect(result.current.hasFinalData).toBe(true));
		await act(async () => {
			await result.current.print();
		});
		expect(mockCloudPrint).toHaveBeenCalledWith(
			expect.objectContaining({ cloudProvider: 'printnode' }),
			42,
			'7'
		);
		expect(mockGet.mock.calls.map(([, options]) => options.params)).toEqual([{ mode: 'live' }]);
	});

	// Revert: require localReport before treating remote closure templates as reports.
	it.each(
		['epson-sdp', 'printnode', 'star-cloudprnt'].flatMap((provider) =>
			[true, false].map((local) => [provider, local] as const)
		)
	)(
		'prints orderless reports via system HTML instead of %s cloud (local=%s)',
		async (cloudProvider, local) => {
			jest
				.spyOn(jest.requireMock('./hooks/use-resolved-printer'), 'useResolvedPrinter')
				.mockReturnValue({
					resolvedPrinter: { name: 'Cloud', connectionType: 'cloud', cloudProvider },
				});
			for (const document of ['xreport:s', 'closure:winner']) {
				const view = renderHook(() =>
					useReceiptDocument({
						autoPrintAllowed: false,
						document,
						documentReady: true,
						localReport: local ? { title: 'Report' } : undefined,
						templateType: 'closure',
					})
				);
				await act(async () => {
					await view.result.current.print();
				});
				expect(mockHtmlPrint.mock.calls.at(-1)?.[0]).toContain(
					document.startsWith('closure:') ? 'COPY 1' : '<html'
				);
				expect(view.result.current.printedTo).toBe('receipt.print_dialog');
				view.unmount();
			}
			expect(mockCloudPrint).not.toHaveBeenCalled();
			expect(mockToast).toHaveBeenCalledWith({ title: 'register.report_system_print' });
		}
	);

	it('preserves uncounted legacy URL printing when marked JSON cannot be rendered', async () => {
		jest
			.spyOn(jest.requireMock('./hooks/use-active-templates'), 'useActiveTemplates')
			.mockReturnValue([{ id: 7, offline_capable: false, engine: 'legacy-php' }]);
		jest
			.spyOn(jest.requireMock('./hooks/use-resolved-printer'), 'useResolvedPrinter')
			.mockReturnValue({ useSystemDialog: true });
		const legacyOrder = {
			uuid: 'legacy',
			payload: {
				id: 42,
				currency: 'USD',
				links: { receipt: [{ href: 'https://example.test/receipt' }] },
			},
		} as never;
		const { result } = renderHook(() =>
			useReceiptDocument({ order: legacyOrder, autoPrintAllowed: false })
		);
		await waitFor(() => expect(result.current.hasFinalData).toBe(true));
		const iframe = document.createElement('iframe');
		document.body.append(iframe);
		iframe.contentDocument!.body.textContent = 'Legacy receipt';
		result.current.previewProps.iframeRef.current = iframe;
		try {
			await act(async () => {
				await result.current.print();
			});
			expect(mockHtmlPrint.mock.calls[0][0]).toContain('Legacy receipt');
			expect(mockGet.mock.calls.map(([, options]) => options.params)).toEqual([{ mode: 'live' }]);
		} finally {
			iframe.remove();
		}
	});

	// Run 39803114058: the receipt page was requested six times for one sale on a 12 s host.
	describe('the receipt page is read once per sale', () => {
		const pageOrder = {
			uuid: 'page',
			payload: {
				id: 42,
				currency: 'USD',
				links: { receipt: [{ href: 'https://shop.test/r?key=k' }] },
			},
		} as never;
		const templated = 'https://shop.test/r?key=k&mode=live&template=7';
		const pageReads = () =>
			mockFetch.mock.calls.filter(([url]) => String(url).startsWith('https://shop.test/r'));
		beforeEach(() => {
			mockFetch.mockResolvedValue({ ok: true, text: async () => '<p>Server receipt</p>' });
			jest
				.spyOn(jest.requireMock('./hooks/use-resolved-printer'), 'useResolvedPrinter')
				.mockReturnValue({ useSystemDialog: true });
		});

		it('previews the templated page from one read and prints it without a second', async () => {
			jest
				.spyOn(jest.requireMock('./hooks/use-active-templates'), 'useActiveTemplates')
				.mockReturnValue([{ id: 7, offline_capable: false, engine: 'legacy-php' }]);
			const { result } = renderHook(() =>
				useReceiptDocument({ order: pageOrder, autoPrintAllowed: false })
			);
			expect(result.current.previewProps.pending).toBe(true);
			await waitFor(() =>
				expect(result.current.previewProps.renderedHtml).toBe('<p>Server receipt</p>')
			);
			expect(result.current.previewProps).toMatchObject({ pending: false, pageBase: templated });
			await act(async () => {
				await result.current.print();
			});
			// The dialog loads the HTML from a data: URL, so it carries the page URL as its base.
			expect(mockHtmlPrint.mock.calls[0][0]).toContain(
				'<base href="https://shop.test/r?key=k&amp;mode=live&amp;template=7"><p>Server receipt</p>'
			);
			expect(pageReads().map(([url]) => url)).toEqual([templated]);
			// Uncounted, as the URL print always was: no intent=print request.
			expect(mockGet.mock.calls.map(([, options]) => options.params)).toEqual([{ mode: 'live' }]);
		});

		it("prints the frame's rendered document once it has a body, not the page source", async () => {
			jest
				.spyOn(jest.requireMock('./hooks/use-active-templates'), 'useActiveTemplates')
				.mockReturnValue([{ id: 7, offline_capable: false, engine: 'legacy-php' }]);
			const { result } = renderHook(() =>
				useReceiptDocument({ order: pageOrder, autoPrintAllowed: false })
			);
			await waitFor(() =>
				expect(result.current.previewProps.renderedHtml).toBe('<p>Server receipt</p>')
			);
			// A script in the page filled the body after load and drew a barcode on a canvas; the
			// source still reads empty. The frame has its own origin, so its copy comes by message
			// (the web WebView's requestRenderedHtml), the canvas already turned into an image.
			const requestRenderedHtml = jest.fn(
				async () =>
					'<html><body><p>Scripted total</p><img src="data:image/png;base64,QkFSQ09ERQ=="></body></html>'
			);
			(result.current.previewProps.iframeRef as React.MutableRefObject<unknown>).current = {
				requestRenderedHtml,
			};
			await act(async () => {
				await result.current.print();
			});
			expect(requestRenderedHtml).toHaveBeenCalledTimes(1);
			expect(mockHtmlPrint.mock.calls[0][0]).toContain('<p>Scripted total</p>');
			expect(mockHtmlPrint.mock.calls[0][0]).toContain('data:image/png;base64,QkFSQ09ERQ==');
			expect(mockHtmlPrint.mock.calls[0][0]).not.toContain('Server receipt');
			expect(pageReads().map(([url]) => url)).toEqual([templated]);
		});

		// Revert: print a fetched page from the frame's document, which only an app-origin frame exposes.
		it('printing a fetched page does not read the frame document', async () => {
			jest
				.spyOn(jest.requireMock('./hooks/use-active-templates'), 'useActiveTemplates')
				.mockReturnValue([{ id: 7, offline_capable: false, engine: 'legacy-php' }]);
			const { result } = renderHook(() =>
				useReceiptDocument({ order: pageOrder, autoPrintAllowed: false })
			);
			await waitFor(() =>
				expect(result.current.previewProps.renderedHtml).toBe('<p>Server receipt</p>')
			);
			const frameDocumentRead = jest.fn(() => ({
				body: { childElementCount: 1 },
				documentElement: { outerHTML: '<html><body><p>Frame DOM</p></body></html>' },
			}));
			// No rendered copy came back (too large or too late): the page source, never the frame.
			(result.current.previewProps.iframeRef as React.MutableRefObject<unknown>).current =
				Object.defineProperty({ requestRenderedHtml: async () => null }, 'contentDocument', {
					get: frameDocumentRead,
				});
			await act(async () => {
				await result.current.print();
			});
			expect(frameDocumentRead).not.toHaveBeenCalled();
			expect(mockHtmlPrint.mock.calls[0][0]).toContain(
				'<base href="https://shop.test/r?key=k&amp;mode=live&amp;template=7"><p>Server receipt</p>'
			);
			expect(mockHtmlPrint.mock.calls[0][0]).not.toContain('Frame DOM');
			expect(pageReads().map(([url]) => url)).toEqual([templated]);
		});

		it('loads nothing while the templates are still arriving, then the fallback link once', async () => {
			mockTemplatesSynced = false;
			jest
				.spyOn(jest.requireMock('./hooks/use-active-templates'), 'useActiveTemplates')
				.mockReturnValue([]);
			const { result, rerender } = renderHook(() =>
				useReceiptDocument({ order: pageOrder, autoPrintAllowed: false })
			);
			expect(result.current.previewProps).toMatchObject({ pending: true, receiptUrl: null });
			expect(result.current.previewProps.baseReceiptURL).toBeUndefined();
			expect(pageReads()).toHaveLength(0);
			mockTemplatesSynced = true;
			rerender();
			await waitFor(() =>
				expect(result.current.previewProps.renderedHtml).toBe('<p>Server receipt</p>')
			);
			expect(pageReads().map(([url]) => url)).toEqual(['https://shop.test/r?key=k']);
		});

		it('settles a read that never answers to the URL at the deadline', async () => {
			jest.useFakeTimers();
			try {
				jest
					.spyOn(jest.requireMock('./hooks/use-active-templates'), 'useActiveTemplates')
					.mockReturnValue([{ id: 7, offline_capable: false, engine: 'legacy-php' }]);
				mockFetch.mockReturnValue(new Promise(() => {}));
				const { result } = renderHook(() =>
					useReceiptDocument({ order: pageOrder, autoPrintAllowed: false })
				);
				await act(async () => {
					await jest.advanceTimersByTimeAsync(19_999);
				});
				expect(result.current.previewProps.pending).toBe(true);
				await act(async () => {
					await jest.advanceTimersByTimeAsync(1);
				});
				expect(pageReads()).toHaveLength(1);
				expect(pageReads()[0][1].signal.aborted).toBe(true);
				expect(result.current.previewProps).toMatchObject({
					pending: false,
					renderedHtml: null,
					receiptUrl: templated,
					pageBase: undefined,
				});
			} finally {
				jest.useRealTimers();
			}
		});

		it('falls back to the frame loading the URL when the read fails', async () => {
			mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));
			jest
				.spyOn(jest.requireMock('./hooks/use-active-templates'), 'useActiveTemplates')
				.mockReturnValue([{ id: 7, offline_capable: false, engine: 'legacy-php' }]);
			const { result } = renderHook(() =>
				useReceiptDocument({ order: pageOrder, autoPrintAllowed: false })
			);
			await waitFor(() => expect(result.current.previewProps.pending).toBe(false));
			expect(result.current.previewProps).toMatchObject({
				renderedHtml: null,
				receiptUrl: templated,
			});
		});
	});

	it.each([undefined, 42])(
		'marks a second local print across remounts (server id=%s)',
		async (id) => {
			mockOnline = false;
			let data = {
				uuid: 'offline',
				payload: { id, currency: 'USD' },
				local: { dirty: false, pendingMutationIds: [] },
			};
			const localOrder = {
				...data,
				getLatest: () => data,
				incrementalModify: async (modify: (value: typeof data) => typeof data) => {
					data = modify(data);
					return data;
				},
			} as never;
			const first = renderHook(() =>
				useReceiptDocument({ order: localOrder, autoPrintAllowed: false })
			);
			await act(async () => {
				await first.result.current.print();
			});
			expect(mockThermalPrint.mock.calls[0][0].fiscal).toMatchObject({
				is_reprint: false,
				reprint_count: 0,
			});
			first.unmount();
			const second = renderHook(() =>
				useReceiptDocument({ order: localOrder, autoPrintAllowed: false })
			);
			await act(async () => {
				await second.result.current.print();
			});
			expect(mockThermalPrint.mock.calls[1][0].fiscal).toMatchObject({
				is_reprint: true,
				reprint_count: 1,
			});
			expect(data.local).toMatchObject({
				receiptPrintCount: 2,
				dirty: false,
				pendingMutationIds: [],
			});
			expect(data.payload).not.toHaveProperty('receiptPrintCount');
			expect(mockGet.mock.calls.every(([, options]) => options.params.intent === undefined)).toBe(
				true
			);
		}
	);

	it.each([
		[undefined, 1],
		[3, 4],
	] as const)(
		'prepares offline count %s without writing, then commits the exact count',
		async (initialCount, prospective) => {
			mockOnline = false;
			let data = {
				uuid: 'offline-prepare',
				payload: { currency: 'USD' },
				local: {
					dirty: true,
					pendingMutationIds: ['pending'],
					receiptPrintCount: initialCount as number | undefined,
				},
			};
			const incrementalModify = jest.fn(async (modify: (value: typeof data) => typeof data) => {
				data = modify(data);
				return data;
			});
			const localOrder = { ...data, getLatest: () => data, incrementalModify };
			let prepare!: NonNullable<
				Parameters<typeof import('@wcpos/printer').usePrint>[0]['preparePrint']
			>;
			jest
				.spyOn(jest.requireMock<typeof import('@wcpos/printer')>('@wcpos/printer'), 'usePrint')
				.mockImplementation((options: Parameters<typeof import('@wcpos/printer').usePrint>[0]) => {
					prepare = options.preparePrint!;
					return { print: mockPrint, isPrinting: false };
				});
			renderHook(() => useReceiptDocument({ order: localOrder as never, autoPrintAllowed: false }));
			const first = await prepare();
			const second = await prepare();
			expect(incrementalModify).not.toHaveBeenCalled();
			expect(data.local.receiptPrintCount).toBe(initialCount);
			expect(first.receiptData?.fiscal).toMatchObject({ reprint_count: prospective - 1 });
			expect(second.receiptData).toEqual(first.receiptData);
			expect(second.html).toBe(first.html);
			await first.commit!();
			await first.commit!();
			expect(data.local).toEqual({
				dirty: true,
				pendingMutationIds: ['pending'],
				receiptPrintCount: prospective,
			});
			const next = await prepare();
			expect(next.receiptData?.fiscal).toMatchObject({
				is_reprint: true,
				reprint_count: prospective,
			});
			await next.commit!();
			await second.commit!();
			expect(data.local.receiptPrintCount).toBe(prospective + 1);
		}
	);

	it('does not attach a local commit to server-counted preparation', async () => {
		let prepare!: NonNullable<
			Parameters<typeof import('@wcpos/printer').usePrint>[0]['preparePrint']
		>;
		jest
			.spyOn(jest.requireMock<typeof import('@wcpos/printer')>('@wcpos/printer'), 'usePrint')
			.mockImplementation((options: Parameters<typeof import('@wcpos/printer').usePrint>[0]) => {
				prepare = options.preparePrint!;
				return { print: mockPrint, isPrinting: false };
			});
		const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: false }));
		await waitFor(() => expect(result.current.hasFinalData).toBe(true));
		const prepared = await prepare();
		expect(prepared.commit).toBeUndefined();
		expect(prepared.receiptData?.fiscal).toMatchObject({ is_reprint: true, reprint_count: 1 });
	});
});
// The service boundary is mocked above; no physical encoder is needed in jsdom.
jest.mock('@point-of-sale/receipt-printer-encoder', () => jest.fn());

it('withholds sale cloud identifiers and the raw sale preview URL for a refund', () => {
	const printer = jest.spyOn(
		jest.requireMock<typeof import('@wcpos/printer')>('@wcpos/printer'),
		'usePrint'
	);
	printer.mockReturnValue({ print: mockPrint, isPrinting: false });
	try {
		const refundOrder = {
			uuid: 'paid',
			payload: { id: 42, links: { receipt: [{ href: 'https://store.test/sale' }] } },
		};
		const { result } = renderHook(() =>
			useReceiptDocument({
				order: refundOrder as never,
				autoPrintAllowed: false,
				document: 'refund:12',
			})
		);
		expect(printer).toHaveBeenLastCalledWith(
			expect.objectContaining({ orderId: undefined, templateId: undefined })
		);
		expect(result.current.previewProps.baseReceiptURL).toBeUndefined();
	} finally {
		printer.mockRestore();
	}
});

it('does not mark a silent print failure as printed and returns no success signal', async () => {
	mockPrint.mockResolvedValueOnce(undefined as never);
	const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: false }));
	await act(async () => {
		await expect(result.current.print()).resolves.toBe(false);
	});
	expect(result.current.printedTo).toBeNull();
});

it('returns an explicit success signal after print dispatch', async () => {
	const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: false }));
	await act(async () => {
		await expect(result.current.print()).resolves.toBe(true);
	});
});

// Revert: only suppress automatic drawer opening when a local report fallback exists.
it('never opens the till drawer for an online-only remote session report', () => {
	const printer = jest
		.spyOn(jest.requireMock('./hooks/use-resolved-printer'), 'useResolvedPrinter')
		.mockReturnValue({ resolvedPrinter: { name: 'Till', autoOpenDrawer: true } });
	const dispatch = jest
		.spyOn(jest.requireMock('@wcpos/printer'), 'usePrint')
		.mockReturnValue({ print: mockPrint, isPrinting: false });
	renderHook(() =>
		useReceiptDocument({
			autoPrintAllowed: false,
			document: 'xreport:remote',
			documentReady: true,
			templateType: 'closure',
		})
	);
	expect(dispatch).toHaveBeenCalledWith(
		expect.objectContaining({ printerProfile: expect.objectContaining({ autoOpenDrawer: false }) })
	);
	printer.mockRestore();
	dispatch.mockRestore();
});

describe('a headless auto-print (no receipt on screen)', () => {
	const reprint = { label: 'receipt.reprint', onClick: jest.fn() };
	// RECEIPT_PAGE_READ_TIMEOUT_MS (20 s, not exported) + HEADLESS_PRINT_GRACE_MS: the deadline
	// waits out the page read's own bound, the longest wait a headless print may hold on.
	const HEADLESS_DEADLINE_MS = 20_000 + 5_000;
	const pageAnswers = () =>
		mockFetch.mockResolvedValue({ ok: true, text: async () => '<p>Server receipt</p>' });
	const renderHeadless = () =>
		renderHook(() =>
			useReceiptDocument({
				order,
				autoPrintAllowed: true,
				headless: true,
				failureToastAction: reprint,
			})
		);
	beforeEach(() => {
		const logger = getLogger([]);
		[logger.error, logger.warn, logger.debug].forEach((fn) => (fn as jest.Mock).mockClear());
	});

	it('headless does not wait for a frame', async () => {
		// The same URL preview: a visible host waits for its frame to load before printing.
		const visible = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
		await act(async () => {});
		expect(mockPrint).not.toHaveBeenCalled();
		visible.unmount();
		resetCheckoutMode();
		// Headless, it prints once the page read has settled, with no frame ever loading.
		pageAnswers();
		const { result } = renderHeadless();
		await waitFor(() => expect(mockPrint).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(result.current.autoPrintSettled).toBe(true));
	});

	it('autoPrintSettled turns true when the print fails', async () => {
		let fail!: (error: Error) => void;
		mockPrint.mockImplementationOnce(
			() =>
				new Promise<boolean>((_resolve, reject) => {
					fail = reject;
				})
		);
		pageAnswers();
		const { result } = renderHeadless();
		await waitFor(() => expect(mockPrint).toHaveBeenCalledTimes(1));
		// In flight: the host stays mounted until the print settles.
		expect(result.current.autoPrintSettled).toBe(false);
		await act(async () => {
			fail(new Error('ECONNREFUSED'));
			await Promise.resolve();
		});
		expect(result.current.autoPrintSettled).toBe(true);
		expect(getLogger([]).warn).toHaveBeenCalledWith(
			'Receipt print failed',
			expect.objectContaining({
				code: 'PRINT101',
				showToast: true,
				toast: expect.objectContaining({ action: reprint }),
			})
		);
	});

	it('autoPrintSettled turns true and reports when the gate never passes', async () => {
		jest.useFakeTimers();
		try {
			mockFinal = false;
			const { result, rerender } = renderHeadless();
			await act(async () => jest.advanceTimersByTime(HEADLESS_DEADLINE_MS - 1));
			expect(result.current.autoPrintSettled).toBe(false);
			expect(getLogger([]).warn).not.toHaveBeenCalled();
			await act(async () => jest.advanceTimersByTime(1));
			expect(result.current.autoPrintSettled).toBe(true);
			expect(getLogger([]).warn).toHaveBeenCalledTimes(1);
			expect(getLogger([]).warn).toHaveBeenCalledWith(
				'Receipt print failed',
				expect.objectContaining({
					code: 'PRINT101',
					showToast: true,
					toast: expect.objectContaining({ action: reprint }),
				})
			);
			// Reported once and given up: data that lands later prints nothing behind the toast.
			mockFinal = true;
			await act(async () => rerender());
			expect(mockPrint).not.toHaveBeenCalled();
		} finally {
			jest.useRealTimers();
		}
	});

	it('a print another host holds settles at the deadline, unreported', async () => {
		jest.useFakeTimers();
		try {
			expect(claimReceiptAutoPrint('paid')).toBe(true);
			const { result } = renderHeadless();
			await act(async () => jest.advanceTimersByTime(HEADLESS_DEADLINE_MS - 1));
			expect(mockPrint).not.toHaveBeenCalled();
			expect(result.current.autoPrintSettled).toBe(false);
			await act(async () => jest.advanceTimersByTime(1));
			expect(result.current.autoPrintSettled).toBe(true);
			expect(mockPrint).not.toHaveBeenCalled();
			expect(getLogger([]).warn).not.toHaveBeenCalled();
		} finally {
			jest.useRealTimers();
		}
	});

	const dialogPrinter = () =>
		jest
			.spyOn(jest.requireMock('./hooks/use-resolved-printer'), 'useResolvedPrinter')
			.mockReturnValue({ useSystemDialog: true });

	it('waits for the templates, then prints to the printer resolved for the template', async () => {
		// A store with no cached templates: until they arrive the printer resolves empty, to the dialog.
		let templates: { id: number }[] = [];
		const renderer = jest
			.spyOn(jest.requireMock('./hooks/use-template-renderer'), 'useTemplateRenderer')
			.mockImplementation(() => ({
				templates,
				templatesSynced: false,
				selectedTemplateId: templates[0]?.id ?? null,
				renderedHtml: null,
				receiptData: { lines: [] },
				hasFinalData: true,
				receiptDataIsServer: true,
			}));
		const printer = jest
			.spyOn(jest.requireMock('./hooks/use-resolved-printer'), 'useResolvedPrinter')
			.mockImplementation((options) =>
				(options as { template: { id: string } | null }).template?.id === '7'
					? { resolvedPrinter: { name: 'Kitchen printer', connectionType: 'network' } }
					: { useSystemDialog: true }
			);
		try {
			const { result, rerender } = renderHeadless();
			await act(async () => {});
			expect(mockPrint).not.toHaveBeenCalled();
			// The single claim is not spent on the dialog.
			expect(isReceiptAutoPrintClaimed('paid')).toBe(false);
			templates = [{ id: 7 }];
			await act(async () => rerender());
			expect(mockPrint).toHaveBeenCalledTimes(1);
			expect(mockPrintOptions.printerProfile).toMatchObject({ name: 'Kitchen printer' });
			expect(result.current.printedTo).toBe('Kitchen printer');
		} finally {
			renderer.mockRestore();
			printer.mockRestore();
		}
	});

	it('a dialog print waits for the page read, then prints it without reading it again', async () => {
		let answer!: (response: unknown) => void;
		mockFetch.mockReturnValue(
			new Promise((resolve) => {
				answer = resolve;
			})
		);
		const printer = dialogPrinter();
		try {
			renderHeadless();
			await act(async () => {});
			expect(mockPrint).not.toHaveBeenCalled();
			expect(isReceiptAutoPrintClaimed('paid')).toBe(false);
			await act(async () => answer({ ok: true, text: async () => '<p>Server receipt</p>' }));
			await waitFor(() => expect(mockPrint).toHaveBeenCalledTimes(1));
			expect(mockPrintOptions.html).toBe('<p>Server receipt</p>');
			expect(mockFetch).toHaveBeenCalledTimes(1);
		} finally {
			printer.mockRestore();
		}
	});

	it('a failed page read releases a dialog print', async () => {
		mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));
		const printer = dialogPrinter();
		try {
			renderHeadless();
			await waitFor(() => expect(mockPrint).toHaveBeenCalledTimes(1));
		} finally {
			printer.mockRestore();
		}
	});

	it('a thermal print from receipt data does not wait for the page read', async () => {
		mockReceiptData = { lines: [] };
		mockPrinter = { resolvedPrinter: { name: 'Kitchen printer', connectionType: 'network' } };
		const { result } = renderHeadless();
		await act(async () => {});
		expect(result.current.previewProps.pending).toBe(true);
		expect(mockPrint).toHaveBeenCalledTimes(1);
	});

	it('does not report a page read still inside its bound', async () => {
		jest.useFakeTimers();
		const printer = dialogPrinter();
		try {
			const { result } = renderHeadless();
			// Past the settled-data bound plus the grace: the read is pending, so nothing is reported.
			await act(async () => {
				await jest.advanceTimersByTimeAsync(ORDER_REFRESH_TIMEOUT_MS + 5_000);
			});
			expect(mockPrint).not.toHaveBeenCalled();
			expect(result.current.autoPrintSettled).toBe(false);
			expect(getLogger([]).warn).not.toHaveBeenCalled();
			// The read's own bound settles it, and the print starts from the URL, unreported.
			await act(async () => {
				await jest.advanceTimersByTimeAsync(20_000 - ORDER_REFRESH_TIMEOUT_MS - 5_000);
			});
			expect(mockPrint).toHaveBeenCalledTimes(1);
			await act(async () => {
				await jest.advanceTimersByTimeAsync(HEADLESS_DEADLINE_MS);
			});
			expect(result.current.autoPrintSettled).toBe(true);
			expect(getLogger([]).warn).not.toHaveBeenCalled();
		} finally {
			printer.mockRestore();
			jest.useRealTimers();
		}
	});
});

// #4094: without open_woocommerce_pos_drawer, only the sale's own first receipt opens the drawer.
describe('the auto-open drawer on a print that is not the sale', () => {
	const seen: unknown[] = [];
	const asCashier = (version: string, capabilities: string[]) => {
		mockSession.site.wcpos_version = version;
		mockSession.wpCredentials.capabilities = capabilities as never[];
	};
	const printTwice = async (result: { current: ReturnType<typeof useReceiptDocument> }) => {
		await act(async () => void (await result.current.print()));
		await act(async () => void (await result.current.print()));
	};
	beforeEach(() => {
		seen.length = 0;
		mockAutoPrint = false;
		mockPrinter = { resolvedPrinter: { name: 'Till printer', autoOpenDrawer: true } };
		mockPrint.mockImplementation(async () => {
			seen.push((mockPrintOptions.printerProfile as { autoOpenDrawer?: boolean })?.autoOpenDrawer);
			return true;
		});
		asCashier('2.1.0', []);
		resetSaleReceiptPrints();
	});
	afterEach(() => asCashier('plugin', []));
	const printOnce = async (result: { current: ReturnType<typeof useReceiptDocument> }) => {
		await act(async () => void (await result.current.print()));
	};
	const otherSale = { uuid: 'paid-other', payload: { id: 43, currency: 'USD' } } as never;

	it("denied: the checkout's first Print opens it, the second does not", async () => {
		const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
		await printTwice(result);
		expect(seen).toEqual([true, false]);
	});

	// The allowance belongs to the sale, not the mount (#4105).
	it("denied: a remount of the same sale's receipt does not open it again", async () => {
		const first = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
		await printOnce(first.result);
		first.unmount();
		const second = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
		await printOnce(second.result);
		expect(seen).toEqual([true, false]);
	});

	it('denied: a second receipt view of the same sale does not open it again', async () => {
		const a = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
		let bRenders = 0;
		const b = renderHook(() => {
			bRenders++;
			return useReceiptDocument({ order, autoPrintAllowed: true });
		});
		const before = bRenders;
		await printOnce(a.result);
		// B hears the sale's mark by itself (#4105), and so renders last for the print mock.
		expect(bRenders).toBeGreaterThan(before);
		await printOnce(b.result);
		expect(seen).toEqual([true, false]);
	});

	it("denied: another sale's first receipt still opens it", async () => {
		const x = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
		await printOnce(x.result);
		x.unmount();
		const y = renderHook(() => useReceiptDocument({ order: otherSale, autoPrintAllowed: true }));
		await printOnce(y.result);
		expect(seen).toEqual([true, true]);
	});

	it('allowed: a remount still opens it on every sale print', async () => {
		asCashier('2.1.0', ['open_woocommerce_pos_drawer']);
		const first = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
		await printOnce(first.result);
		first.unmount();
		const second = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
		await printOnce(second.result);
		expect(seen).toEqual([true, true]);
	});

	it('denied: the auto-print opens it, a manual print after it does not', async () => {
		mockAutoPrint = true;
		const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: true }));
		await act(async () => result.current.previewProps.handleLoad());
		await waitFor(() => expect(seen).toEqual([true]));
		await act(async () => void (await result.current.print()));
		expect(seen).toEqual([true, false]);
	});

	it.each([
		['denied: never opens it', '2.1.0', [], false],
		['a registry holder: keeps auto-open', '2.1.0', ['open_woocommerce_pos_drawer'], true],
		['pre-registry (flag off): keeps auto-open', '2.0.5', [], true],
	])('a reprint, %s', async (_label, version, capabilities, opens) => {
		asCashier(version, capabilities);
		const { result } = renderHook(() => useReceiptDocument({ order, autoPrintAllowed: false }));
		await printTwice(result);
		expect(seen).toEqual([opens, opens]);
	});

	it('denied: a session report still never opens it, even first', async () => {
		const { result } = renderHook(() =>
			useReceiptDocument({ autoPrintAllowed: true, templateType: 'report', localReport: {} })
		);
		await act(async () => void (await result.current.print()));
		expect(seen).toEqual([false]);
	});
});
