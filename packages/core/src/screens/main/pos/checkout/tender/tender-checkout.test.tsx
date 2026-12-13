/**
 * @jest-environment jsdom
 */
import * as React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import type { EngineRecord } from '@wcpos/query';
import type { PaymentMethodDescriptor } from '@wcpos/order-math';

import { enterCheckout, getCheckoutModeSnapshot, resetCheckoutMode } from '../checkout-mode';
import { TenderCheckout } from './tender-checkout';
import { initialTenderState } from './tender-state';
import { splitWith, withFigures } from './tender-figures.test-utils';

import type { TenderFlow } from './use-tender-flow';

// Keep the real date formatter; locale lookup must not hydrate an app/database in jsdom.
jest.mock('../../../../../hooks/use-locale', () => ({ useLocale: () => ({ shortCode: 'en' }) }));

jest.mock('uniwind', () => ({
	useCSSVariable: (name: string) =>
		name === '--spacing-tile' ? 64 : name === '--spacing-ctl' ? 44 : 'currentColor',
}));
jest.mock('react-native-svg', () => ({ __esModule: true, default: 'svg', Circle: 'circle' }));

const mockPickMethod = jest.fn();
const mockBack = jest.fn();
const mockFinishSale = jest.fn();
let mockStage = 'checkout';
let mockAutoShow = true;
let mockOnClose: (() => void) | undefined;
let mockScreenSize: 'sm' | 'md' | 'lg' = 'lg';
let mockFlow: TenderFlow;
let mockNumber = '1187';
let mockLineItems: NonNullable<import('@wcpos/database').OrderDocument['line_items']> = [];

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

jest.mock('../../../contexts/ui-settings', () => ({
	useUISettings: () => ({ uiSettings: { autoShowReceipt: mockAutoShow } }),
}));

jest.mock('../checkout-mode', () => ({
	...jest.requireActual('../checkout-mode'),
	useOrderCheckoutStage: () => mockStage,
}));
jest.mock('../receipt-stage/receipt-stage', () => ({
	ReceiptStage: () => <div data-testid="checkout-receipt-stage" />,
}));
const mockUseFinishSale = jest.fn((..._args: unknown[]) => mockFinishSale);
jest.mock('../receipt-stage/use-finish-sale', () => ({
	useFinishSale: (...args: unknown[]) => mockUseFinishSale(...args),
}));
jest.mock('./reader-connection', () => ({ ReaderConnection: () => null }));
jest.mock('./use-tender-flow', () => ({ useTenderFlow: () => mockFlow }));
jest.mock('./legacy-tab', () => ({ LegacyTab: () => <div data-testid="legacy-tab" /> }));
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
	useIsPhone: () => mockScreenSize === 'sm',
}));
jest.mock('../../../../../contexts/translations', () => ({ useT: () => (key: string) => key }));
jest.mock('expo-router', () => ({ useRouter: () => ({ back: mockBack }) }));
// The covered sale's unanswered-attempt line formats its send time; its focus hook stays out of jsdom.
jest.mock('../../../hooks/use-date-format', () => ({ useDateFormat: () => 'Oct 8, 10:35 PM' }));
jest.mock('@wcpos/query', () => ({
	useRecordField: (_order: unknown, select: (record: unknown) => unknown) =>
		select({
			payload: { id: 1187, number: mockNumber, currency_symbol: '$', line_items: mockLineItems },
		}),
}));

// Chrome only: the assertions are about which pane renders, not how a modal or a
// tab strip paints. Everything that carries a testID stays real.
jest.mock('@wcpos/components/dialog', () => ({
	Dialog: ({ children, onClose }: { children?: React.ReactNode; onClose?: () => void }) => {
		mockOnClose = onClose;
		return <div>{children}</div>;
	},
	DialogContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
	DialogHeader: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
	DialogTitle: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
	// Records its content container style, the one layout prop the checkout sets per body.
	DialogBody: ({
		children,
		contentContainerStyle,
	}: {
		children?: React.ReactNode;
		contentContainerStyle?: unknown;
	}) => <div data-content-style={JSON.stringify(contentContainerStyle)}>{children}</div>,
}));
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
// Terminal rendering/animations have their own suite; this marker only verifies pane ownership.
jest.mock('./terminal-leg-view', () => ({
	TerminalLegView: () => <div data-testid="terminal-leg-view" />,
}));
jest.mock('@wcpos/components/loader', () => ({ Loader: () => null }));
jest.mock('@wcpos/components/icon', () => ({ Icon: () => null }));
// The declared-fields helpers draw host controls; their native deps stay out of jsdom.
type MockCheckboxProps = {
	testID?: string;
	checked?: boolean;
	disabled?: boolean;
	onCheckedChange?: (next: boolean) => void;
};
type MockInputProps = {
	testID?: string;
	value?: string;
	editable?: boolean;
	onChangeText?: (next: string) => void;
};
type MockSelectProps = {
	options: { value: string; label: string }[];
	value?: string;
	placeholder: string;
	onChange?: (next: string) => void;
};
jest.mock('@wcpos/components/checkbox', () => ({
	Checkbox: ({ testID, checked, onCheckedChange, disabled }: MockCheckboxProps) => (
		<input
			type="checkbox"
			data-testid={testID}
			checked={!!checked}
			disabled={disabled}
			onChange={(event) => onCheckedChange?.(event.target.checked)}
		/>
	),
}));
jest.mock('@wcpos/components/input', () => ({
	Input: ({ testID, value, onChangeText, editable }: MockInputProps) => (
		<input
			data-testid={testID}
			value={value ?? ''}
			disabled={editable === false}
			onChange={(event) => onChangeText?.(event.target.value)}
		/>
	),
}));
jest.mock('@wcpos/components/select', () => ({
	OptionSelect: ({ options, value, onChange, placeholder }: MockSelectProps) => (
		<select value={value ?? ''} onChange={(event) => onChange?.(event.target.value)}>
			<option value="">{placeholder}</option>
			{options.map((option) => (
				<option key={option.value} value={option.value}>
					{option.label}
				</option>
			))}
		</select>
	),
}));
jest.mock('@wcpos/components/text', () => ({
	// The real context: a real Chip below provides its ink through it.
	TextClassContext: jest.requireActual('@wcpos/components/text').TextClassContext,
	Text: ({ children, testID }: { children?: React.ReactNode; testID?: string }) => (
		<span data-testid={testID}>{children}</span>
	),
}));
jest.mock('@wcpos/components/vstack', () => ({
	VStack: ({ children, testID }: { children?: React.ReactNode; testID?: string }) => (
		<div data-testid={testID}>{children}</div>
	),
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
			pickReader: jest.fn(),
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
		tiles: [
			{ method: method(), disabled: false, reason: null, worksOffline: true, settlesLater: false },
		],
		legacyMethods: [],
		method: null,
		busy: false,
		saveState: null,
		terminalLeg: null,
		hasLiveTerminalLeg: false,
		...overrides,
	} as TenderFlow);
}

describe('TenderCheckout', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockNumber = '1187';
		mockScreenSize = 'lg';
		mockStage = 'checkout';
		mockAutoShow = true;
		mockOnClose = undefined;
		mockLineItems = [];
		mockFlow = makeFlow();
	});

	it('shows the whole-bill restriction only while a payment leg is live', () => {
		const { rerender } = render(<TenderCheckout order={order} />);
		expect(screen.queryByTestId('checkout-legacy-whole-bill')).toBeNull();
		mockFlow = makeFlow({ hasLiveLeg: true });
		rerender(<TenderCheckout order={order} />);
		expect(screen.getByTestId('checkout-legacy-whole-bill').textContent).toBe(
			'pos_checkout.whole_bill_only'
		);
		mockFlow = makeFlow();
		rerender(<TenderCheckout order={order} />);
		expect(screen.queryByTestId('checkout-legacy-whole-bill')).toBeNull();
	});

	it('replaces the phone tenders with the receipt and finishes on close', () => {
		mockStage = 'receipt';
		mockScreenSize = 'sm';
		mockFlow = makeFlow({ hasLiveLeg: true });
		render(<TenderCheckout order={order} />);
		expect(screen.getByTestId('checkout-receipt-stage')).not.toBeNull();
		expect(screen.queryByTestId('checkout-cancel-payment')).toBeNull();
		expect(screen.queryByTestId('checkout-balance-bar')).toBeNull();
		mockOnClose?.();
		expect(mockFinishSale).toHaveBeenCalledTimes(1);
		expect(mockBack).not.toHaveBeenCalled();
	});

	it('keeps the phone tender at receipt stage when receipts do not show automatically', () => {
		mockStage = 'receipt';
		mockAutoShow = false;
		mockScreenSize = 'sm';
		render(<TenderCheckout order={order} />);
		expect(screen.queryByTestId('checkout-receipt-stage')).toBeNull();
		expect(screen.getByTestId('checkout-label')).not.toBeNull();
	});

	it('finishes a wide sale from the routed modal it was opened in, never by width', () => {
		// A standalone checkout is this modal on a wide screen too: New sale must leave it.
		mockStage = 'receipt';
		render(<TenderCheckout order={order} />);
		expect(mockUseFinishSale).toHaveBeenCalledWith(order.uuid, 'modal');
	});

	it('bounds the dialog body to the dialog only for the tender pane', () => {
		const bodyStyle = () =>
			JSON.parse(
				document.querySelector('[data-content-style]')!.getAttribute('data-content-style')!
			);
		const pane = render(<TenderCheckout order={order} />);
		expect(bodyStyle()).toEqual({ height: '100%' });
		pane.unmount();
		for (const overrides of [
			{ unansweredCommand: true },
			{ hasLiveLeg: true, state: { ...initialTenderState, view: 'cancel' as const } },
			{ state: { ...initialTenderState, tab: 'legacy' as const } },
		]) {
			mockFlow = makeFlow(overrides);
			const other = render(<TenderCheckout order={order} />);
			expect(bodyStyle()).toEqual({ flexGrow: 1 });
			other.unmount();
		}
	});

	it('shows the ledger pane beside the tenders on a wide screen', () => {
		render(<TenderCheckout order={order} />);

		expect(screen.getByTestId('checkout-server-order-id').textContent).toBe('1187');
		expect(screen.getByTestId('checkout-order-total').textContent).toBe('$92.95');
		expect(screen.queryByTestId('checkout-balance-bar')).toBeNull();
	});

	// Codex r4616007943 on #3618: the pane is bounded to the dialog, so a tall ledger scrolls itself.
	it('scrolls the ledger column on its own on a wide screen', () => {
		render(<TenderCheckout order={order} />);

		const ledger = screen.getByTestId('checkout-ledger-scroll');
		expect(ledger.contains(screen.getByTestId('checkout-order-total'))).toBe(true);
		// Pinned at its width: a ScrollView's base flexGrow would take half the tender pane's room.
		expect([ledger.style.flexGrow, ledger.style.flexShrink]).toEqual(['0', '0']);
	});

	it('keeps an offline line paid mark after the server assigns a numeric ID', () => {
		mockLineItems = [
			{
				id: 123,
				name: 'Coffee',
				quantity: 1,
				total: '10.00',
				meta_data: [{ key: '_woocommerce_pos_uuid', value: 'line-local' }],
			},
		];
		mockFlow = makeFlow({
			split: splitWith({ paidUnits: { 'line-local': { units: 1, methods: ['Cash'] } } }),
		});

		render(<TenderCheckout order={order} />);

		expect(document.body.textContent).toContain('pos_checkout.units_paid_of');
	});

	it("drops the ledger on a phone; the pane's own label row carries the balance", () => {
		mockScreenSize = 'sm';

		render(<TenderCheckout order={order} />);

		expect(screen.queryByTestId('checkout-balance-bar')).toBeNull();
		expect(screen.queryByTestId('checkout-order-total')).toBeNull();
		expect(screen.getByTestId('checkout-label').textContent).toContain('$92.95');
	});

	it('renders an undrivable method disabled, with the reason, rather than hiding it', () => {
		mockFlow = makeFlow({
			tiles: [
				{
					method: method({ id: 'square_terminal', title: 'Square Terminal' }),
					disabled: true,
					reason: 'unsupported_mode',
					worksOffline: false,
					settlesLater: false,
				},
			],
		});

		render(<TenderCheckout order={order} />);

		// Undrivable methods are not pills: they sit in the folded "not available" list.
		expect(screen.queryByTestId('checkout-method-square_terminal')).toBeNull();
		fireEvent.click(screen.getByTestId('checkout-unavailable-toggle'));
		const row = screen.getByTestId('checkout-unavailable-square_terminal');
		expect(row.textContent).toContain('Square Terminal');
		expect(row.textContent).toContain('pos_checkout.update_app_to_use');
		expect(mockPickMethod).not.toHaveBeenCalled();
	});

	it('offers Cancel payment only once the ledger holds live money', () => {
		const empty = render(<TenderCheckout order={order} />);
		expect(screen.queryByTestId('checkout-cancel-payment')).toBeNull();
		empty.unmount();

		mockFlow = makeFlow({ hasLiveLeg: true, paidMinor: 5000, balanceMinor: 4295 });
		render(<TenderCheckout order={order} />);

		expect(screen.queryByTestId('checkout-cancel-payment')).not.toBeNull();
	});

	it('holds Cancel payment disabled while the payment is in progress, enabled after', () => {
		mockFlow = makeFlow({ hasLiveLeg: true, busy: true });
		const inProgress = render(<TenderCheckout order={order} />);
		expect((screen.getByTestId('checkout-cancel-payment') as HTMLButtonElement).disabled).toBe(
			true
		);
		inProgress.unmount();

		mockFlow = makeFlow({ hasLiveLeg: true, busy: false });
		render(<TenderCheckout order={order} />);
		expect((screen.getByTestId('checkout-cancel-payment') as HTMLButtonElement).disabled).toBe(
			false
		);
	});

	// Live pass on #4166 (order 375211): under the unanswered notice, Cancel payment opened a view
	// the notice hides, and the button vanished. Try again is the only action there. (X still asks
	// to cancel under the gate, as pinned by D7 in checkout-body-close.test.ts.)
	it('offers no Cancel payment while a command is unanswered', () => {
		mockFlow = makeFlow({ hasLiveLeg: true, unansweredCommand: true });
		render(<TenderCheckout order={order} />);
		expect(screen.queryByTestId('checkout-cancel-payment')).toBeNull();
	});

	// Live pass on #4166 (order 375247): the void the cancel view asked about landed elsewhere;
	// the view must not outlive it.
	it('closes the cancel view once nothing is left to cancel', () => {
		mockFlow = makeFlow({ hasLiveLeg: false, state: { ...initialTenderState, view: 'cancel' } });
		render(<TenderCheckout order={order} />);
		expect(mockFlow.commands.dispatch).toHaveBeenCalledWith({ type: 'back' });
	});

	it('does not close a live payment while its cancellation view is open', () => {
		mockFlow = makeFlow({
			hasLiveLeg: true,
			state: { ...initialTenderState, view: 'cancel' },
		});
		render(<TenderCheckout order={order} />);
		expect(screen.getByTestId('checkout-cancel-confirm')).not.toBeNull();

		mockOnClose?.();

		expect(mockBack).not.toHaveBeenCalled();
		expect(mockFlow.commands.dispatch).not.toHaveBeenCalled();
	});

	it('keeps the terminal pane mounted when the leg finishes on the Legacy tab', () => {
		mockFlow = makeFlow({
			state: { ...initialTenderState, tab: 'legacy' },
			terminalLeg: { phase: 'final' } as TenderFlow['terminalLeg'],
		});

		render(<TenderCheckout order={order} />);

		expect(screen.getByTestId('terminal-leg-view')).not.toBeNull();
		expect(screen.queryByTestId('legacy-tab')).toBeNull();
	});

	it.each(['sm', 'lg'] as const)(
		'leaves and closes the sheet from the offline state (%s)',
		(size) => {
			const offline = (id: string) => ({
				method: method({ id }),
				disabled: true,
				reason: 'offline' as const,
				worksOffline: false,
				settlesLater: false,
			});
			mockScreenSize = size;
			resetCheckoutMode();
			enterCheckout('order-1');
			mockFlow = makeFlow({
				online: false,
				tiles: [offline('pos_cash'), offline('other')],
			});
			render(<TenderCheckout order={order} />);
			fireEvent.click(screen.getByTestId('checkout-offline-leave'));
			expect(mockBack).toHaveBeenCalledTimes(1);
			expect(getCheckoutModeSnapshot().checkoutOrders.has('order-1')).toBe(false);
			expect(mockFlow.commands.dispatch).not.toHaveBeenCalled();
		}
	);

	it('offers a completion action for a zero-total order', () => {
		const takeTender = jest.fn();
		mockFlow = makeFlow({ totalMinor: 0, balanceMinor: 0, commands: { takeTender } });
		render(<TenderCheckout order={order} />);

		fireEvent.click(screen.getByTestId('checkout-complete-order'));

		expect(takeTender).toHaveBeenCalledTimes(1);
	});

	it('tries Done on the first X and leaves the paid sale on the second X', () => {
		mockFlow = makeFlow({
			...reopenedPaid,
			hasLiveLeg: true,
			liveRows: reopenedPaid.rows,
			retainedRows: reopenedPaid.rows,
		});
		render(<TenderCheckout order={order} />);
		mockOnClose?.();
		expect(mockFlow.commands.takeTender).toHaveBeenCalledTimes(1);
		expect(mockBack).not.toHaveBeenCalled();
		mockOnClose?.();
		expect(mockFlow.commands.takeTender).toHaveBeenCalledTimes(1);
		expect(mockBack).toHaveBeenCalledTimes(1);
		expect(mockFlow.commands.dispatch).not.toHaveBeenCalled();
	});

	// A paid sale re-opened from Orders: its captured payments cover it, so Done completes it.
	it('offers the completion action for a re-opened sale its payments cover', () => {
		const takeTender = jest.fn();
		mockFlow = makeFlow({ ...reopenedPaid, commands: { takeTender } });
		render(<TenderCheckout order={order} />);

		expect(screen.queryByTestId('checkout-commit')).toBeNull();
		fireEvent.click(screen.getByTestId('checkout-complete-order'));

		expect(takeTender).toHaveBeenCalledTimes(1);
	});

	// The covered sale's unanswered attempt is cleared in the pane first, then the sale completes.
	it('keeps the pane for a covered sale with an unanswered attempt', () => {
		mockFlow = makeFlow({ ...reopenedPaid, unansweredAttempt: strandedAttempt });
		render(<TenderCheckout order={order} />);

		expect(screen.queryByTestId('checkout-complete-order')).toBeNull();
		expect(screen.getByTestId('checkout-commit')).not.toBeNull();
	});

	// C5-S1: Done spins only for the press, never for another command holding the gate.
	it.each([
		['takeTender', true],
		['cancelPayment', false],
	] as const)('a zero-total Done while %s holds the gate spins: %s', (running, spins) => {
		mockFlow = makeFlow({ totalMinor: 0, balanceMinor: 0, busy: true, running });
		render(<TenderCheckout order={order} />);
		const done = screen.getByTestId('checkout-complete-order');
		expect(done.hasAttribute('data-loading')).toBe(spins);
		expect(done.hasAttribute('disabled')).toBe(true);
	});

	// Codex 4346411060 on #2837: an unanswered close gates the checkout before the Done shortcut.
	// Codex 4346556708 on #2837: and before the Legacy tab.
	it.each([
		['a zero-total order', { totalMinor: 0, balanceMinor: 0 }],
		['the Legacy tab', { state: { ...initialTenderState, tab: 'legacy' as const } }],
	])('%s with an unanswered command offers only Try again', (_, overrides) => {
		const retryCommand = jest.fn(async () => undefined);
		mockFlow = makeFlow({ ...overrides, unansweredCommand: true, commands: { retryCommand } });
		render(<TenderCheckout order={order} />);
		expect(screen.queryByTestId('checkout-complete-order')).toBeNull();
		expect(screen.queryByTestId('legacy-tab')).toBeNull();
		fireEvent.click(screen.getByTestId('checkout-unanswered-retry'));
		expect(retryCommand).toHaveBeenCalledTimes(1);
	});
});

it('closing a live terminal leg leaves without a whole-order cancel prompt', () => {
	mockFlow = makeFlow({ hasLiveLeg: true, hasLiveTerminalLeg: true });
	render(<TenderCheckout order={order} />);
	mockOnClose?.();
	expect(mockBack).toHaveBeenCalledTimes(1);
	expect(mockFlow.commands.dispatch).not.toHaveBeenCalled();
	expect(screen.queryByTestId('checkout-cancel-payment')).toBeNull();
});
it('reader chips require an explicit choice when there is no default', () => {
	const server = method({
		capture: { mode: 'server', provider: null, hardware: null, webview_available: false },
	});
	mockFlow = makeFlow({
		method: server,
		state: { ...initialTenderState, view: 'amount', methodId: server.id, entryMinor: 500 },
		terminal: {
			readers: [
				{ id: 'free', label: 'Front', isDefault: false, inUseBy: null },
				{ id: 'busy', label: 'Back', isDefault: false, inUseBy: '123' },
			],
		},
	});
	render(<TenderCheckout order={order} />);
	expect((screen.getByTestId('checkout-commit') as HTMLButtonElement).disabled).toBe(true);
	expect((screen.getByTestId('checkout-reader-busy') as HTMLButtonElement).disabled).toBe(true);
	// The reader chooser sits above the keys now, not inside them.
	expect(document.body.textContent).toContain('pos_checkout.choose_a_terminal');
	fireEvent.click(screen.getByTestId('checkout-reader-free'));
	expect(mockFlow.terminal.pickReader).toHaveBeenCalledWith('free');
});
it('the single default reader is a locked line, not a chip', () => {
	mockFlow = makeFlow({
		method: method({
			capture: { mode: 'server', provider: null, hardware: null, webview_available: false },
		}),
		terminal: { readers: [{ id: 'reader', label: 'Front', isDefault: true, inUseBy: null }] },
	});
	render(<TenderCheckout order={order} />);
	expect(screen.getByTestId('checkout-reader-locked').textContent).toBe('pos_checkout.reader_line');
	expect(screen.queryByTestId('checkout-reader-reader')).toBeNull();
});

// Notice links out through the native URL boundary; keep that boundary inert in jsdom.
jest.mock('@wcpos/utils/open-external-url', () => ({ openExternalURL: jest.fn() }));
