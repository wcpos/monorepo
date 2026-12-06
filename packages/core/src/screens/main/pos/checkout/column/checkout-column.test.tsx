/**
 * @jest-environment jsdom
 */
import * as React from 'react';
import { BackHandler, Platform } from 'react-native';

import { fireEvent, render, renderHook, screen } from '@testing-library/react';

import type { EngineRecord } from '@wcpos/query';
import type { PaymentMethodDescriptor } from '@wcpos/order-math';

import { useCheckoutBack } from './use-checkout-back';
import { CheckoutColumn } from './checkout-column';
import { enterCheckout, getCheckoutModeSnapshot, resetCheckoutMode } from '../checkout-mode';
import { LedgerLegs } from '../tender/ledger-pane';
import { initialTenderState } from '../tender/tender-state';
import { withFigures } from '../tender/tender-figures.test-utils';

import type { LedgerView } from '../tender/use-ledger-view';
import type { TenderFlow } from '../tender/use-tender-flow';

jest.mock('expo-haptics', () => ({
	impactAsync: jest.fn(),
	ImpactFeedbackStyle: { Light: 'light' },
}));

const mockPickMethod = jest.fn();
const mockBack = jest.fn();
const mockSetCurrentOrderID = jest.fn();
let mockFlow: TenderFlow;
let mockNumber = '1187';
const mockUseFlow = jest.fn(() => mockFlow);
const mockLegacyTab = jest.fn();

const method = (overrides: Partial<PaymentMethodDescriptor> = {}): PaymentMethodDescriptor => ({
	schema: 1,
	id: 'pos_cash',
	title: 'Cash',
	kind: 'cash',
	pos_enabled: true,
	order: 1,
	capture: { mode: 'manual', provider: null, hardware: null, webview_available: false },
	capabilities: {
		amount: { partial: true },
		change: true,
		refunds: { via: 'manual', partial: true },
		tips: 'none',
		offline: 'record',
		void: false,
	},
	defaults: { order_status: 'completed', rounding: null, open_drawer: true },
	provider_data: {},
	...overrides,
});

jest.mock('@wcpos/hooks/use-online-status', () => ({
	useOnlineStatus: () => ({ status: 'online-website-available' }),
}));
jest.mock('../tender/use-ledger-view', () => ({
	useLedgerView: () => ({ ...mockFlow, format: (minor: number) => `$${(minor / 100).toFixed(2)}` }),
}));
jest.mock('../tender/use-tender-flow', () => ({ useTenderFlow: () => mockUseFlow() }));
jest.mock('../tender/legacy-tab', () => ({
	LegacyTab: (props: unknown) => {
		mockLegacyTab(props);
		return <div data-testid="legacy-tab" />;
	},
}));
jest.mock('../../cart/totals-changed-banner', () => ({ TotalsChangedBanner: () => null }));
jest.mock('../../../hooks/use-storage-health', () => ({
	useStorageDegraded: () => false,
	useStorageMoneyPathGuard: () => ({ storageDegraded: false, blockIfDegraded: () => false }),
}));
jest.mock('../../../hooks/use-currency-format', () => ({
	useCurrencyFormat: () => ({ format: (value: number) => `$${value.toFixed(2)}` }),
}));
jest.mock('@wcpos/components/lib/device', () => ({
	...jest.requireActual('@wcpos/components/lib/device'),
	useIsPhone: () => false,
}));
jest.mock('../../../../../contexts/translations', () => ({ useT: () => (key: string) => key }));
jest.mock('expo-router', () => ({ useRouter: () => ({ back: mockBack }) }));
// The covered sale's unanswered-attempt line formats its send time; its date hooks stay out of jsdom.
jest.mock('../../../hooks/use-date-format', () => ({ useDateFormat: () => 'Oct 8, 10:35 PM' }));
// The receipt stage's finishing-error notice links to docs; keep expo-linking out of jsdom.
jest.mock('@wcpos/utils/open-external-url', () => ({ openExternalURL: jest.fn() }));
jest.mock('../../contexts/current-order/context', () => ({ useCurrentOrder: jest.fn() }));
jest.mock('../../contexts/current-order', () => ({
	useCurrentOrderActions: () => ({ setCurrentOrderID: mockSetCurrentOrderID }),
}));
let mockLineItems: unknown[] = [];
let mockTaxDisplayCart: 'excl' | 'incl' = 'excl';
jest.mock('@wcpos/query', () => ({
	useRecordField: (_order: unknown, select: (record: unknown) => unknown) =>
		select({
			payload: { id: 1187, number: mockNumber, currency_symbol: '$', line_items: mockLineItems },
		}),
	useDocField: (_doc: unknown, select: (value: unknown) => unknown) =>
		select({ tax_display_cart: mockTaxDisplayCart }),
}));
// The ledger reads the store's tax display through app-state; the real provider pulls
// expo-crypto (ESM) into jest, so it is stubbed here as tab-chip.test.tsx does.
jest.mock('../../../../../contexts/app-state', () => ({
	useAppState: () => ({ store: {} }),
}));

// Chrome only: the assertions are about which pane renders, not how a modal or a
// tab strip paints. Everything that carries a testID stays real.
jest.mock('@wcpos/components/tabs', () => ({
	Tabs: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
	TabsList: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
	TabsTrigger: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('@wcpos/components/collapsible', () => ({
	Collapsible: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
	CollapsibleTrigger: ({ children, testID }: { children?: React.ReactNode; testID?: string }) => (
		<button data-testid={testID}>{children}</button>
	),
	CollapsibleContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('@wcpos/components/status-badge', () => ({
	StatusBadge: ({ label }: { label: string }) => <span>{label}</span>,
}));
// Keep the real terminal cancel action; only its UI-thread animation runtime is mocked.
jest.mock('react-native-reanimated', () => ({
	__esModule: true,
	default: { View: jest.requireActual('react-native').View },
	useReducedMotion: () => false,
	useSharedValue: (value: number) => React.useRef({ value }).current,
	useAnimatedStyle: (style: () => object) => style(),
	withTiming: (value: number) => value,
	withSpring: (value: number) => value,
	withDelay: (_delay: number, value: number) => value,
	withSequence: (...steps: number[]) => steps.at(-1),
	withRepeat: (value: number) => value,
	cancelAnimation: jest.fn(),
	ReduceMotion: { System: 'system' },
	Keyframe: jest.fn(() => ({ duration: jest.fn() })),
	Easing: {
		bezier: jest.fn(),
		linear: (value: number) => value,
		inOut: (easing: unknown) => easing,
		cubic: (value: number) => value,
	},
}));
jest.mock('@wcpos/components/loader', () => ({ Loader: () => null }));
// The shared table module's pulse row pulls worklets into jest; only its header recipe is read here.
jest.mock('@wcpos/components/table', () => ({ TABLE_HEAD_TEXT: 'table-head-text' }));
jest.mock('@wcpos/components/icon', () => ({ Icon: () => null }));
// The tender pane's declared-fields helpers draw host controls; their native deps stay out of jsdom.
jest.mock('@wcpos/components/checkbox', () => ({ Checkbox: () => null }));
jest.mock('@wcpos/components/input', () => ({ Input: () => null }));
jest.mock('@wcpos/components/select', () => ({ OptionSelect: () => null }));
jest.mock('@wcpos/components/text', () => ({
	// The real context: a real Chip below provides its ink through it.
	TextClassContext: jest.requireActual('@wcpos/components/text').TextClassContext,
	Text: ({ children, testID }: { children?: React.ReactNode; testID?: string }) => (
		<span data-testid={testID}>{children}</span>
	),
}));
jest.mock('@wcpos/components/vstack', () => ({
	VStack: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('@wcpos/components/hstack', () => ({
	HStack: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('@wcpos/components/button', () => ({
	Button: ({
		children,
		testID,
		disabled,
		loading,
		onPress,
	}: {
		children?: React.ReactNode;
		testID?: string;
		disabled?: boolean;
		loading?: boolean;
		onPress?: () => void;
	}) => (
		<button
			data-testid={testID}
			data-loading={loading ? 'true' : undefined}
			disabled={!!disabled}
			onClick={onPress}
		>
			{children}
		</button>
	),
	ButtonText: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));

const order = { uuid: 'order-1' } as EngineRecord<'orders'>;

type FlowOverrides = Partial<Omit<TenderFlow, 'terminal' | 'commands'>> & {
	terminal?: Partial<TenderFlow['terminal']>;
	commands?: Partial<TenderFlow['commands']>;
};
function makeFlow({ terminal, commands, ...overrides }: FlowOverrides = {}): TenderFlow {
	return withFigures({
		state: initialTenderState,
		terminal: {
			readers: [],
			lockToDefault: false,
			deviceReady: false,
			...terminal,
		},
		commands: {
			dispatch: jest.fn(),
			pickMethod: mockPickMethod,
			takeTender: jest.fn(),
			cancelPayment: jest.fn(),
			...commands,
		},
		dp: 2,
		totalMinor: 9295,
		paidMinor: 0,
		planLabel: null,
		discountMinor: 0,
		balanceMinor: 9295,
		rows: [],
		liveRows: [],
		retainedRows: [],
		hasLiveLeg: false,
		online: true,
		tiles: [{ method: method(), disabled: false, reason: null, worksOffline: true }],
		legacyMethods: [],
		method: null,
		busy: false,
		saveState: null,
		...overrides,
	} as TenderFlow);
}

const reopenedPaid = {
	totalMinor: 1683,
	balanceMinor: 0,
	paidMinor: 1683,
	rows: [
		{ id: 'r1', method_id: 'pos_cash', amount: '16.83', status: 'captured', kind: 'cash' },
	] as TenderFlow['rows'],
};
const strandedAttempt = {
	id: 'attempt-9',
	methodId: 'wcpos_email_invoice',
	cashierId: 7,
	sentAtGmt: '2026-10-08T10:35:00.000Z',
	awaiting: null,
	flagged: false,
	title: 'Email Invoice',
} as TenderFlow['unansweredAttempt'];
function mountColumn() {
	return render(<CheckoutColumn order={order} />);
}
beforeEach(() => {
	jest.clearAllMocks();
	mockNumber = '1187';
	mockLineItems = [];
	mockTaxDisplayCart = 'excl';
	resetCheckoutMode();
	enterCheckout('order-1');
	mockFlow = makeFlow();
	mockFlow satisfies LedgerView;
});
it('shows the whole-bill restriction only while a payment leg is live', () => {
	const { rerender } = render(<CheckoutColumn order={order} />);
	expect(screen.queryByTestId('checkout-legacy-whole-bill')).toBeNull();
	mockFlow = makeFlow({ hasLiveLeg: true });
	rerender(<CheckoutColumn order={order} />);
	expect(screen.getByTestId('checkout-legacy-whole-bill').textContent).toBe(
		'pos_checkout.whole_bill_only'
	);
	mockFlow = makeFlow();
	rerender(<CheckoutColumn order={order} />);
	expect(screen.queryByTestId('checkout-legacy-whole-bill')).toBeNull();
});

// Codex 4346411060 on #2837: an unanswered close gates the checkout before the Done shortcut.
// Codex 4346556708 on #2837: and before the Legacy tab.
it.each([
	['a zero-total order', { totalMinor: 0, balanceMinor: 0 }],
	['the Legacy tab', { state: { ...initialTenderState, tab: 'legacy' as const } }],
])('%s with an unanswered command offers only Try again', (_, overrides) => {
	const retryCommand = jest.fn(async () => undefined);
	mockFlow = makeFlow({ ...overrides, unansweredCommand: true, commands: { retryCommand } });
	mountColumn();
	expect(screen.queryByTestId('checkout-complete-order')).toBeNull();
	expect(mockLegacyTab).not.toHaveBeenCalled();
	fireEvent.click(screen.getByTestId('checkout-unanswered-retry'));
	expect(retryCommand).toHaveBeenCalledTimes(1);
});
// C5-S1: Done spins only for the press, never for another command holding the gate.
it.each([
	['takeTender', true],
	['cancelPayment', false],
] as const)('a zero-total Done while %s holds the gate spins: %s', (running, spins) => {
	mockFlow = makeFlow({ totalMinor: 0, balanceMinor: 0, busy: true, running });
	mountColumn();
	const done = screen.getByTestId('checkout-complete-order');
	expect(done.hasAttribute('data-loading')).toBe(spins);
	expect(done.hasAttribute('disabled')).toBe(true);
});
// A paid sale re-opened from Orders: its captured payments cover it, so Done completes it.
it('tries Done on the first X and leaves the paid sale on the second X', () => {
	mockFlow = makeFlow({
		...reopenedPaid,
		hasLiveLeg: true,
		liveRows: reopenedPaid.rows,
		retainedRows: reopenedPaid.rows,
	});
	mountColumn();
	const close = screen.getByTestId('checkout-close');
	fireEvent.click(close);
	expect(mockFlow.commands.takeTender).toHaveBeenCalledTimes(1);
	expect(mockSetCurrentOrderID).not.toHaveBeenCalled();
	expect(getCheckoutModeSnapshot().checkoutOrders.has('order-1')).toBe(true);
	fireEvent.click(close);
	expect(mockFlow.commands.takeTender).toHaveBeenCalledTimes(1);
	expect(mockSetCurrentOrderID).toHaveBeenCalledTimes(1);
	expect(mockSetCurrentOrderID).toHaveBeenCalledWith('');
	expect(getCheckoutModeSnapshot().checkoutOrders.has('order-1')).toBe(true);
	expect(mockFlow.commands.dispatch).not.toHaveBeenCalled();
});
it('offline, X on a paid Done body moves to a new order and keeps the paid tab', () => {
	mockFlow = makeFlow({
		...reopenedPaid,
		hasLiveLeg: true,
		liveRows: reopenedPaid.rows,
		retainedRows: reopenedPaid.rows,
		online: false,
	});
	mountColumn();
	fireEvent.click(screen.getByTestId('checkout-close'));
	expect(mockFlow.commands.takeTender).not.toHaveBeenCalled();
	expect(mockSetCurrentOrderID).toHaveBeenCalledWith('');
	expect(getCheckoutModeSnapshot().checkoutOrders.has('order-1')).toBe(true);
	expect(mockFlow.commands.dispatch).not.toHaveBeenCalled();
});
it('a refused close then X moves to a new order', () => {
	mockFlow = makeFlow({
		...reopenedPaid,
		hasLiveLeg: true,
		liveRows: reopenedPaid.rows,
		retainedRows: reopenedPaid.rows,
	});
	const { rerender } = mountColumn();
	fireEvent.click(screen.getByTestId('checkout-close'));
	expect(mockFlow.commands.takeTender).toHaveBeenCalledTimes(1);
	expect(mockSetCurrentOrderID).not.toHaveBeenCalled();
	mockFlow = {
		...mockFlow,
		saveState: {
			kind: 'rejected',
			status: 422,
			reason: 'wcpos_order_close_refused',
			message: null,
			refused: null,
			parked: false,
		},
	};
	rerender(<CheckoutColumn order={order} />);
	fireEvent.click(screen.getByTestId('checkout-close'));
	expect(mockFlow.commands.takeTender).toHaveBeenCalledTimes(1);
	expect(mockSetCurrentOrderID).toHaveBeenCalledWith('');
});
it('without a live payment, X leaves checkout as before', () => {
	mountColumn();
	fireEvent.click(screen.getByTestId('checkout-close'));
	expect(getCheckoutModeSnapshot().checkoutOrders.has('order-1')).toBe(false);
	expect(mockSetCurrentOrderID).not.toHaveBeenCalled();
});
it('offers the completion action for a re-opened sale its payments cover', () => {
	const takeTender = jest.fn();
	mockFlow = makeFlow({ ...reopenedPaid, commands: { takeTender } });
	mountColumn();
	expect(screen.queryByTestId('checkout-commit')).toBeNull();
	fireEvent.click(screen.getByTestId('checkout-complete-order'));
	expect(takeTender).toHaveBeenCalledTimes(1);
});
// The covered sale's unanswered attempt is cleared in the pane first, then the sale completes.
it('keeps the pane for a covered sale with an unanswered attempt', () => {
	mockFlow = makeFlow({ ...reopenedPaid, unansweredAttempt: strandedAttempt });
	mountColumn();
	expect(screen.queryByTestId('checkout-complete-order')).toBeNull();
	expect(screen.getByTestId('checkout-commit')).not.toBeNull();
});
it('hosts the Legacy tab with the in-pane receipt (receiptHost="stage")', () => {
	mockFlow = makeFlow({ state: { ...initialTenderState, tab: 'legacy' } });
	mountColumn();
	expect(mockLegacyTab).toHaveBeenLastCalledWith(expect.objectContaining({ receiptHost: 'stage' }));
});
it.each([false, true])('Cart protects a live leg: %s', (live) => {
	mockFlow = makeFlow({ hasLiveLeg: live });
	mountColumn();
	fireEvent.click(screen.getByTestId('checkout-close'));
	expect(getCheckoutModeSnapshot().checkoutOrders.has('order-1')).toBe(live);
	if (live) expect(mockFlow.commands.dispatch).toHaveBeenCalledWith({ type: 'request-cancel' });
});
it.each([false, true])('Escape uses the same back action: live %s', (live) => {
	mockFlow = makeFlow({ hasLiveLeg: live });
	mountColumn();
	fireEvent.keyDown(document, { key: 'Escape' });
	expect(getCheckoutModeSnapshot().checkoutOrders.has('order-1')).toBe(live);
	if (live) expect(mockFlow.commands.dispatch).toHaveBeenCalledWith({ type: 'request-cancel' });
});
// The shared back decision (checkout-body): with the cancel view already open, back stays put.
it('does not re-request cancel while the cancel view is open', () => {
	mockFlow = makeFlow({ hasLiveLeg: true, state: { ...initialTenderState, view: 'cancel' } });
	mountColumn();
	expect(screen.getByTestId('checkout-cancel-confirm')).not.toBeNull();
	fireEvent.click(screen.getByTestId('checkout-close'));
	expect(getCheckoutModeSnapshot().checkoutOrders.has('order-1')).toBe(true);
	expect(mockFlow.commands.dispatch).not.toHaveBeenCalled();
});
it('leaves Escape to dialogs and editable fields', () => {
	mountColumn();
	const dialog = document.createElement('div');
	dialog.setAttribute('role', 'dialog');
	document.body.append(dialog);
	fireEvent.keyDown(document, { key: 'Escape' });
	dialog.remove();
	for (const tag of ['input', 'textarea', 'div']) {
		const target = document.createElement(tag);
		if (tag === 'div') target.setAttribute('contenteditable', 'true');
		document.body.append(target);
		fireEvent.keyDown(target, { key: 'Escape' });
		target.remove();
	}
	expect(getCheckoutModeSnapshot().checkoutOrders.has('order-1')).toBe(true);
});
it('ignores already handled Escape and unregisters on unmount', () => {
	const { unmount } = mountColumn();
	const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
	event.preventDefault();
	document.dispatchEvent(event);
	expect(getCheckoutModeSnapshot().checkoutOrders.has('order-1')).toBe(true);
	unmount();
	fireEvent.keyDown(document, { key: 'Escape' });
	expect(getCheckoutModeSnapshot().checkoutOrders.has('order-1')).toBe(true);
});

jest.mock('../../../hooks/use-customer-name-format', () => ({
	useCustomerNameFormat: () => ({ format: () => 'Guest' }),
}));
jest.mock('@wcpos/components/card', () => ({
	Card: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
	CardContent: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));
it('reads the stilled totals independently, with balance only in the tender header', () => {
	mockFlow = makeFlow({ paidMinor: 5000, balanceMinor: 4295 });
	render(
		<>
			<CheckoutColumn order={order} />
			<LedgerLegs view={mockFlow} format={(minor) => `$${(minor / 100).toFixed(2)}`} closing />
		</>
	);
	expect(mockUseFlow).toHaveBeenCalledTimes(1);
	expect(screen.getAllByTestId('checkout-balance')).toHaveLength(1);
	expect(screen.getByTestId('checkout-balance').textContent).toBe('$42.95');
	expect(screen.getAllByTestId('checkout-label')).toHaveLength(1);
	expect(screen.getByTestId('checkout-label').textContent).toContain('$42.95');
	expect(screen.getByTestId('checkout-ledger-remaining').textContent).toBe('$42.95');
	expect(screen.getByTestId('checkout-ledger-totals').textContent).toContain('$50.00');
});
it('owns Android hardware back only while mounted', () => {
	const os = jest.replaceProperty(Platform, 'OS', 'android');
	let back: Parameters<typeof BackHandler.addEventListener>[1] | undefined;
	const remove = jest.fn();
	const listener = jest
		.spyOn(BackHandler, 'addEventListener')
		.mockImplementation((_event, handler) => {
			back = handler;
			return { remove };
		});
	const { unmount } = mountColumn();
	expect(back?.({ type: 'hardwareBackPress', timeStamp: 0 })).toBe(true);
	expect(getCheckoutModeSnapshot().checkoutOrders.has('order-1')).toBe(false);
	unmount();
	expect(remove).toHaveBeenCalled();
	listener.mockRestore();
	os.restore();
});

it('does not silently finish a receipt on Escape', () => {
	const finishSale = jest.fn();
	renderHook(() => useCheckoutBack(finishSale, { escape: false }));
	fireEvent.keyDown(document, { key: 'Escape' });
	expect(finishSale).not.toHaveBeenCalled();
});

it.each([true, false])('holds Cancel payment disabled while busy: %s', (busy) => {
	mockFlow = makeFlow({ hasLiveLeg: true, busy });
	mountColumn();
	expect((screen.getByTestId('checkout-cancel-payment') as HTMLButtonElement).disabled).toBe(busy);
});

it('leaves a live terminal leg without whole-order cancellation', () => {
	mockFlow = makeFlow({ hasLiveLeg: true, hasLiveTerminalLeg: true });
	mountColumn();
	fireEvent.click(screen.getByTestId('checkout-close'));
	expect(mockSetCurrentOrderID).toHaveBeenCalledWith('');
	expect(getCheckoutModeSnapshot().checkoutOrders.has('order-1')).toBe(true);
	expect(mockFlow.commands.dispatch).not.toHaveBeenCalled();
	expect(screen.queryByTestId('checkout-cancel-payment')).toBeNull();
});
it('offers whole-order cancellation after a final terminal result, not while live', () => {
	mockFlow = makeFlow({
		state: { ...initialTenderState, view: 'cancel' },
		terminalLeg: {
			phase: 'final',
			outcome: 'failed',
			row: { method_id: 'card', amount: '5.00', provider_refs: {} },
			clientEvents: [],
		} as unknown as NonNullable<TenderFlow['terminalLeg']>,
	});
	const { rerender } = mountColumn();
	expect(screen.getByTestId('checkout-cancel-confirm')).not.toBeNull();
	mockFlow = {
		...mockFlow,
		terminalLeg: { ...mockFlow.terminalLeg!, phase: 'polling', outcome: null },
		hasLiveTerminalLeg: true,
	};
	rerender(<CheckoutColumn order={order} />);
	expect(screen.queryByTestId('checkout-cancel-confirm')).toBeNull();
	expect(screen.getByTestId('checkout-terminal-cancel')).not.toBeNull();
});
// Ledger line 23: the column hosts the Legacy tab like the modal, so a terminal leg on
// screen keeps the pane when the cashier picks Legacy.
// A final leg is no longer live but still on screen, so the guard reads terminalLeg, as the modal's does.
it.each([
	['polling', null, true],
	['final', 'failed', false],
] as const)(
	'keeps the %s terminal leg on screen when the Legacy tab is picked',
	(phase, outcome, live) => {
		mockFlow = makeFlow({
			state: { ...initialTenderState, tab: 'legacy' },
			hasLiveLeg: live,
			hasLiveTerminalLeg: live,
			terminalLeg: {
				phase,
				outcome,
				row: { method_id: 'card', amount: '5.00', provider_refs: {} },
				clientEvents: [],
			} as unknown as NonNullable<TenderFlow['terminalLeg']>,
		});
		mountColumn();
		expect(screen.getByTestId('checkout-terminal-leg')).not.toBeNull();
		expect(screen.queryByTestId('legacy-tab')).toBeNull();
	}
);

it('shows a title skeleton while saving an unnumbered order', () => {
	mockNumber = '';
	mockFlow = makeFlow({ saveState: { kind: 'saving' } });
	const { rerender } = render(<CheckoutColumn order={order} />);
	expect(screen.getByTestId('checkout-title-skeleton')).not.toBeNull();
	mockFlow = makeFlow();
	rerender(<CheckoutColumn order={order} />);
	expect(screen.queryByTestId('checkout-title-skeleton')).toBeNull();
});

// The real control renders; its props are recorded so the header's `hug` is pinned.
const mockSegmentedProps: { hug?: boolean; value?: string }[] = [];
jest.mock('@wcpos/components/segmented-control', () => {
	const actual = jest.requireActual('@wcpos/components/segmented-control');
	const react = jest.requireActual<typeof import('react')>('react');
	return {
		...actual,
		SegmentedControl: (props: { hug?: boolean; value?: string }) => {
			mockSegmentedProps.push(props);
			return react.createElement(actual.SegmentedControl, props);
		},
	};
});

// Yoga hands an auto-width control with growing segments the whole row: without `hug` the
// Payments | Legacy switch filled the header and hid the close (owner, iPad, 2026-11-08).
it("the header's segmented control hugs, so the close stays on screen", () => {
	mockSegmentedProps.length = 0;
	mountColumn();
	expect(mockSegmentedProps.at(-1)?.hug).toBe(true);
	expect(screen.getByTestId('checkout-close')).toBeTruthy();
});

it('keeps both segment selectors and removes the redundant order title', () => {
	mountColumn();
	expect(screen.getByTestId('checkout-tab-payments')).toBeTruthy();
	fireEvent.click(screen.getByTestId('checkout-tab-legacy'));
	expect(mockFlow.commands.dispatch).toHaveBeenCalledWith({ type: 'set-tab', tab: 'legacy' });
	expect(screen.queryByText('pos_checkout.checkout_order')).toBeNull();
});

jest.mock('uniwind', () => ({
	useCSSVariable: (name: string) =>
		name === '--spacing-tile' ? 64 : name === '--spacing-ctl' ? 44 : 'currentColor',
}));
jest.mock('react-native-svg', () => ({ __esModule: true, default: 'svg', Circle: 'circle' }));
jest.mock('../../../../../hooks/use-local-date', () => ({
	useLocalDate: () => ({ formatDate: () => '14:04' }),
}));

it('leaves checkout from the offline state, keeping nothing but the order', () => {
	const offline = (id: string) => ({
		method: method({ id }),
		disabled: true,
		reason: 'offline' as const,
		worksOffline: false,
		settlesLater: false,
	});
	mockFlow = makeFlow({
		online: false,
		tiles: [offline('pos_cash'), offline('other')],
	});
	mountColumn();
	expect(getCheckoutModeSnapshot().checkoutOrders.has('order-1')).toBe(true);
	fireEvent.click(screen.getByTestId('checkout-offline-leave'));
	expect(getCheckoutModeSnapshot().checkoutOrders.has('order-1')).toBe(false);
	expect(mockFlow.commands.dispatch).not.toHaveBeenCalled();
});
