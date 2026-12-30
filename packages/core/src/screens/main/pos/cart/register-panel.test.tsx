/** @jest-environment jsdom */
import * as React from 'react';

import {
	act,
	fireEvent,
	render as renderUI,
	screen,
	waitFor,
	within,
} from '@testing-library/react';
import { of } from 'rxjs';

import { ClosureReleaseError, type ReleaseItem } from '@wcpos/query/register-session';
import { OverlayHostProvider } from '@wcpos/components/lib/overlay-host';

import { RegisterPanel } from './register-panel';

import type { ReleaseClosureDialog } from './release-closure-dialog';

// The panel is the till's: it sits under the till's `pos` host unless a test names another.
const render = (ui: React.ReactElement) =>
	renderUI(ui, {
		wrapper: ({ children }) => <OverlayHostProvider name="pos">{children}</OverlayHostProvider>,
	});
/** The host the panel sits under: a page's `scene`, or the root (`null`). */
function Host({ name, children }: React.PropsWithChildren<{ name: string | null }>) {
	return <OverlayHostProvider name={name ?? undefined}>{children}</OverlayHostProvider>;
}

// React Native Web drops className without Uniwind; retain the fold's classes in this harness.
jest.mock('react-native', () => ({
	...jest.requireActual('react-native'),
	View: ({
		children,
		testID,
		className,
		role,
	}: React.ComponentProps<typeof import('react-native').View>) => (
		<div data-testid={testID} className={className} role={role}>
			{children}
		</div>
	),
}));

// Keep FormLabel and its form context real; the native primitive ships unbound JSX in Jest.
jest.mock('@rn-primitives/label', () => ({
	Text: ({ children, nativeID }: React.PropsWithChildren<{ nativeID?: string }>) => (
		<span id={nativeID}>{children}</span>
	),
}));
jest.mock('@wcpos/components/table', () => ({ TABLE_HEAD_TEXT: 'text-muted-foreground' }));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@wcpos/components/icon', () => ({ Icon: () => null }));
let mockPhone = false;
jest.mock('@wcpos/components/lib/device', () => ({
	...jest.requireActual('@wcpos/components/lib/device'),
	useIsPhone: () => mockPhone,
}));

jest.mock('@wcpos/query', () => ({
	useDocField: jest.requireActual('@wcpos/core-test/mock-use-doc-field').mockUseDocField,
}));
let mockRegisters = [{ id: 'front' }, { id: 'back' }];
jest.mock('../../../../services/register/use-register-binding', () => ({
	useRegisterBinding: () => ({ registers: mockRegisters }),
}));
let mockOverdue = false;
let mockCanManageCash = true;
const mockReadRelease = jest.fn();
const mockRelease = jest.fn(async () => undefined);
let mockReleaseProps: React.ComponentProps<typeof ReleaseClosureDialog>;
jest.mock('./release-closure-dialog', () => ({
	ReleaseClosureDialog: (props: typeof mockReleaseProps) => {
		mockReleaseProps = props;
		return (
			<button
				data-testid="release-dialog"
				onClick={() => props.releaseClosure(props.id, props.items).finally(props.onClose)}
			/>
		);
	},
}));
let mockReleasable: { session_id: string; number: number } | null;
let mockCanOpenDrawer = true;
let mockOpenOnMovement = false;
jest.mock('../../contexts/ui-settings', () => ({
	useUISettings: () => ({ uiSettings: { openDrawerOnMovement: mockOpenOnMovement } }),
}));
let mockRefusedClose = false;
let mockUnreachable = false;
const mockSetAside = jest.fn(async () => undefined);
let mockHasClosure = true;
let mockWaitsForStore = false;
let mockClosureOverrides: Record<string, unknown> = {};
jest.mock('../../reports/closures/closure-panel', () => ({
	ClosurePanel: ({
		row,
		onBack,
		onClose,
	}: {
		row: { id: string };
		onBack: () => void;
		onClose: () => void;
	}) => (
		<div data-testid="closure-panel">
			{row.id}
			<button data-testid="closure-back" onClick={onBack} />
			<button data-testid="closure-close" onClick={onClose} />
		</div>
	),
}));
let blind = false;
let currentFiguresPending = false;
let expected: Record<string, string> = { cash: '155', card: '30' };
const baseTerms = {
	float: '100',
	cashSales: { amount: '62', count: 2 },
	paidIn: [] as { amount: string; note?: string }[],
	paidOut: { amount: '7', count: 1, note: 'Milk' },
	cashRefunds: { amount: '0', count: 0 },
	cashCorrections: '0',
	noSales: 0,
	voids: 0,
	expected: '155',
};
let terms: typeof baseTerms | undefined = baseTerms;
let capabilities: string[] | undefined;
let movements: Record<string, unknown>[] = [];
let refusedMovements: Record<string, unknown>[] = [];
let currentSession: Record<string, unknown> | null = null;
let currentLoaded = true;
let serverNumber: number | null = null;
let syncStatus = 'pending';
let syncedRowsAt: string | null = null;
const voidMovement = jest.fn(async () => undefined);
const recordMovement = jest.fn(async () => ({ id: 'movement' }));
const retryMovement = jest.fn(async () => undefined);
const startCounting = jest.fn(async () => undefined);
const print = jest.fn(async () => undefined);
const openDrawer = jest.fn(async () => undefined);
const showToast = jest.fn();
const mockRefusedOrderIds = new Set<string>();
jest.mock('../../../../services/register-session/use-refused-order-ids', () => ({
	useRefusedOrderIds: () => mockRefusedOrderIds,
}));
const mockUnansweredOrderIds = new Map<string, 'unanswered' | 'refused'>();
jest.mock('../../../../services/register-session/use-unanswered-order-ids', () => ({
	useUnansweredOrderIds: () => mockUnansweredOrderIds,
}));
jest.mock('../../../../services/register-session/use-register-session', () => ({
	useRegisterSession: () => ({
		blind,
		// As the hook does: the closure pane follows Reports, not expected cash.
		reportsDenied: !capabilities?.includes('view_woocommerce_pos_reports'),
		countingHere: mockCountingHere,
		refusedClose: mockRefusedClose,
		sessionUnreachable: mockUnreachable,
		canManageCash: mockCanManageCash,
		canManageClosures: capabilities?.includes('manage_woocommerce_pos_closures'),
		releasableClosure: mockReleasable,
		canOpenDrawer: mockCanOpenDrawer,
		allowed: jest
			.requireActual('../../../../services/register-session/register-state')
			.deriveRegisterAllowed({
				binding: { status: 'bound' },
				session: currentSession,
				countingHere: mockCountingHere,
				refusedClose: mockRefusedClose,
				canManageCash: mockCanManageCash,
				figuresPending: currentFiguresPending,
				sessionUnreachable: mockUnreachable,
			}),
		overdue: mockOverdue,
		closeTime: '17:30',
		figuresPending: currentFiguresPending,
		session: currentSession,
		loaded: currentLoaded,
		binding: { registerName: 'Front', registerId: 'front' },
		expected,
		terms,
		salesCount: 2,
		movements,
		refusedMovements,
		refusedCash: [],
		heldClosureOrderIds: mockHasClosure && syncStatus === 'pending' ? ['a', 'b'] : [],
		closureWaitsForStore: mockWaitsForStore,
		lastClosure: mockHasClosure
			? {
					id: 'c',
					number: 1,
					server_number: serverNumber,
					sync_status: syncStatus,
					server_closure_id: 'winner',
					sync_error: 'movement_refused',
					counted: { cash: '570' },
					till_expected: { cash: '570' },
					variance: { cash: '0' },
					opened_at: '2026-09-09T23:00:00Z',
					closed_at: '2026-09-10T17:00:00Z',
					synced_rows_at: syncedRowsAt,
					server_findings: { gap: true },
					business_day: '2026-09-10',
					...mockClosureOverrides,
				}
			: null,
		actions: {
			readClosureRelease: mockReadRelease,
			releaseClosure: mockRelease,
			voidMovement,
			recordMovement,
			retryMovement,
			startCounting,
			backToSelling: mockBackToSelling,
			closeSession: mockCloseSession,
			setAsideSession: mockSetAside,
		},
	}),
}));
const mockSite = {
	uuid: 'site',
	populateResource: () => null,
	populate$: () => of([{ id: 7, display_name: 'Alex' }]),
};
jest.mock('../../../../contexts/app-state', () => ({
	useAppState: () => ({ store: { name: 'Shop', currency: 'GBP' }, site: {} }),
	useStoreSession: () => ({
		store: { id: 1, name: 'Shop' },
		site: mockSite,
		wpCredentials: { capabilities },
	}),
}));
jest.mock('../../../../hooks/use-store-day', () => ({
	...jest.requireActual('../../../../hooks/use-store-day'),
	useStoreDay: () => ({ timezone: 'UTC' }),
	useViewedStore: () => ({ name: 'Shop', currency: 'GBP' }),
}));
jest.mock('../../../../hooks/use-locale', () => ({
	useLocale: () => ({ code: 'en-GB', shortCode: 'en' }),
}));
jest.mock('observable-hooks', () => ({
	...jest.requireActual('observable-hooks'),
	useObservableSuspense: () => [{ id: 7, display_name: 'Alex' }],
}));
jest.mock('../../../../contexts/translations', () => ({
	useT: () =>
		mockOpenOnMovement
			? jest.requireActual('../../../../../jest/translate').createTestT()
			: (key: string, values?: Record<string, unknown>) =>
					`${key}${values ? ` ${Object.values(values).join(' ')}` : ''}`,
}));
jest.mock('../../hooks/use-currency-format', () => ({
	useCurrencyFormat: () => ({ currencySymbol: '£', format: (v: number) => `£${v.toFixed(2)}` }),
}));
// Cart panels open on the left here (products on the left), so a right panel proves it ignores
// the products' position.
jest.mock('../contexts/overlay-side', () => ({ usePanelSide: () => 'left' }));
jest.mock('../../receipt/use-receipt-document', () => ({
	useReceiptDocument: () => ({
		printedTo: null,
		printHeld: false,
		isPrinting: false,
		isSyncing: false,
		templates: [],
		selectedTemplateId: null,
		setSelectedTemplateId: jest.fn(),
		isOffline: false,
		allPrinters: [],
		printerSelection: { type: 'auto' },
		setPrinterSelection: jest.fn(),
		mismatch: null,
		previewProps: { renderedHtml: '', previewPaperWidth: 'a4' },
		print,
		resolvedPrinter: { autoOpenDrawer: true },
	}),
}));
jest.mock('@wcpos/printer', () => ({
	usePrint: () => ({ print }),
	PrinterService: class {
		openDrawer = openDrawer;
	},
}));
jest.mock('../../receipt/hooks/use-resolved-printer', () => ({
	useResolvedPrinter: ({ template }: { template: unknown }) => ({
		resolvedPrinter: template ? { autoOpenDrawer: true } : null,
	}),
}));
jest.mock('@wcpos/components/toast', () => ({
	Toast: { show: (props: unknown) => showToast(props) },
}));
// The refused band is a Notice; the stand-in keeps its testID, title and action buttons.
jest.mock('@wcpos/components/notice', () => ({
	Notice: ({
		testID,
		title,
		actions,
		docs,
	}: {
		testID?: string;
		title: string;
		actions?: { label: string; onPress: () => void; testID?: string }[];
		docs?: { href: string };
	}) => (
		<div data-testid={testID} data-docs={docs?.href}>
			{title}
			{actions?.map((action) => (
				<button key={action.label} data-testid={action.testID} onClick={action.onPress}>
					{action.label}
				</button>
			))}
		</div>
	),
}));
jest.mock('@wcpos/components/button', () => ({
	ButtonText: ({ children }: { children: React.ReactNode }) => <>{children}</>,
	Button: ({
		children,
		onPress,
		testID,
		disabled,
	}: {
		children: React.ReactNode;
		onPress: () => void;
		testID: string;
		disabled?: boolean;
	}) => (
		<button data-testid={testID} disabled={disabled} onClick={onPress}>
			{children}
		</button>
	),
}));
jest.mock('@wcpos/components/icon-button', () => ({
	IconButton: ({ onPress, testID }: { onPress: () => void; testID: string }) => (
		<button data-testid={testID} onClick={onPress} />
	),
}));
jest.mock('@wcpos/components/input', () => {
	function Field({
		value,
		onChangeText,
		testID,
		nativeID,
		'aria-invalid': invalid,
		'aria-describedby': describedBy,
	}: {
		value: string;
		onChangeText: (v: string) => void;
		testID: string;
		nativeID?: string;
	} & Pick<React.ComponentProps<'input'>, 'aria-invalid' | 'aria-describedby'>) {
		return (
			<input
				id={nativeID}
				value={value}
				data-testid={testID}
				aria-invalid={invalid}
				aria-describedby={describedBy}
				onChange={(e) => onChangeText(e.target.value)}
			/>
		);
	}
	function Wrap({ children }: { children?: React.ReactNode }) {
		return <div>{children}</div>;
	}
	// The movement amount is one framed figure: Input.Root / InputField.
	return {
		Input: Object.assign(Field, { Root: Wrap, Left: Wrap, Right: Wrap, InputField: Field }),
	};
});
jest.mock('@wcpos/components/chip', () => ({
	Chip: ({
		label,
		on,
		onPress,
		testID,
	}: {
		label: string;
		on?: boolean;
		onPress: () => void;
		testID: string;
	}) => (
		<button data-testid={testID} aria-pressed={on} onClick={onPress}>
			{label}
		</button>
	),
}));
jest.mock('@wcpos/components/keypad', () => ({
	...jest.requireActual('@wcpos/components/keypad'),
	Keypad: ({
		rows,
		onPress,
		testID,
	}: {
		rows: { name: string; label: string }[][];
		onPress: (name: string) => void;
		testID: string;
	}) => (
		<div>
			{rows.flat().map((key) => (
				<button
					key={key.name}
					data-testid={`${testID}-key-${key.name}`}
					onClick={() => onPress(key.name)}
				>
					{key.label}
				</button>
			))}
		</div>
	),
}));
jest.mock('@wcpos/components/text', () => ({
	Text: ({
		children,
		testID,
		className,
		nativeID,
	}: {
		children: React.ReactNode;
		testID?: string;
		className?: string;
		nativeID?: string;
	}) => (
		<span id={nativeID} data-testid={testID} data-classes={className}>
			{children}
		</span>
	),
	// The real MenuRow wraps its row in the text recipe's provider.
	TextClassContext: { Provider: ({ children }: { children: React.ReactNode }) => <>{children}</> },
}));
jest.mock('@wcpos/components/dialog', () => ({
	DismissIsClose: jest.requireActual('../../../../../jest/footer.test-utils').DismissIsClose,
	Dialog: ({
		children,
		open,
		onOpenChange,
	}: {
		children: React.ReactNode;
		open: boolean;
		onOpenChange: (open: boolean) => void;
	}) =>
		open ? (
			<>
				<button data-testid="panel-x" onClick={() => onOpenChange(false)} />
				{children}
			</>
		) : null,
	DialogContent: function Content({
		children,
		testID,
		side,
		portalHost,
	}: {
		children: React.ReactNode;
		testID?: string;
		side?: 'left' | 'right';
		portalHost?: string | null;
	}) {
		// The host DialogContent resolves: a named one (`null` the root), else the nearest provided.
		const ambient = jest.requireActual('@wcpos/components/lib/overlay-host').useOverlayHost();
		const host = portalHost === undefined ? (ambient ?? null) : portalHost;
		return (
			<div
				data-testid={testID}
				data-side={side}
				data-portal={String(host)}
				data-host={host ?? undefined}
			>
				{children}
			</div>
		);
	},
	DialogTitle: ({ children, testID }: { children: React.ReactNode; testID?: string }) => (
		<h2 data-testid={testID}>{children}</h2>
	),
	DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
	DialogDescription: ({ children, testID }: { children: React.ReactNode; testID?: string }) => (
		<p data-testid={testID}>{children}</p>
	),
	DialogBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
	DialogFooter: (
		props: React.ComponentProps<typeof import('@wcpos/components/dialog').DialogFooter>
	) => {
		const Footer = jest.requireActual('../../../../../jest/footer.test-utils').DialogFooter;
		return (
			<footer>
				<Footer {...props} />
			</footer>
		);
	},
}));
jest.mock('../../hooks/use-payment-methods', () => ({
	usePaymentMethods: () => ({
		byId: new Map([['stripe_terminal_for_woocommerce', { title: 'Stripe Terminal' }]]),
	}),
}));
const confirmButton = () => screen.getByTestId('movement-confirm') as HTMLButtonElement;
beforeEach(() => {
	mockPhone = false;
	currentLoaded = true;
	mockRefusedClose = false;
	mockUnreachable = false;
	mockCanManageCash = true;
	mockCanOpenDrawer = true;
	mockOpenOnMovement = false;
	currentFiguresPending = false;
	blind = false;
	expected = { cash: '155', card: '30' };
	terms = baseTerms;
	capabilities = ['view_woocommerce_pos_reports'];
	currentSession = {
		id: 'session',
		status: 'open',
		opened_by: 7,
		opened_at_gmt: '2026-09-11T09:02:00Z',
	};
	movements = [{ id: 'old', type: 'paid_out', amount: '7', reason: 'Milk', sync_status: 'synced' }];
	refusedMovements = [];
	syncedRowsAt = null;
	serverNumber = null;
	syncStatus = 'pending';
	mockRefusedOrderIds.clear();
	mockUnansweredOrderIds.clear();
	mockWaitsForStore = false;
	mockReleasable = null;
	jest.clearAllMocks();
});
it('lists a non-cash tender only while it holds money; cash is the derivation, not a tender', () => {
	expected = { cash: '0.0000', card: '0.0000', stripe_terminal_for_woocommerce: '-5.0000' };
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.queryByText('Cash')).toBeNull();
	expect(screen.queryByText('Card')).toBeNull();
	fireEvent.click(screen.getByTestId('register-panel-other-tenders'));
	expect(screen.getByText('Stripe Terminal')).toBeTruthy();
});

it("the body folds the drawer's derivation under Expected", () => {
	const view = render(<RegisterPanel open onOpenChange={jest.fn()} />);
	const ledger = screen.getByTestId('register-panel-ledger');
	expect(
		within(ledger)
			.getAllByRole('listitem')
			.map((row) => row.textContent)
	).toEqual([
		'register.opened_suffix 09:02register.float£100.00',
		'register.term_count register.cash_sales 2register.taken£62.00',
		'register.term_count register.paid_out 1−£7.00Milk−£7.00register.void',
	]);
	expect(screen.getByTestId('register-panel-expected').textContent).toContain('£155.00');
	// No session: no derivation, only the closure.
	terms = undefined;
	view.rerender(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.queryByTestId('register-panel-expected')).toBeNull();
	expect(screen.getByTestId('register-panel-last-closure')).toBeTruthy();
});

it('the ledger folds under Expected and resets after the panel closes and reopens', () => {
	const onOpenChange = jest.fn();
	const view = render(<RegisterPanel open onOpenChange={onOpenChange} />);
	expect(screen.getByTestId('register-panel-ledger').className).toContain('hidden');
	fireEvent.click(screen.getByTestId('register-panel-expected'));
	expect(screen.getByTestId('register-panel-ledger').className).not.toContain('hidden');
	fireEvent.click(screen.getByTestId('register-panel-expected'));
	expect(screen.getByTestId('register-panel-ledger').className).toContain('hidden');
	fireEvent.click(screen.getByTestId('register-panel-expected'));
	fireEvent.click(screen.getByTestId('panel-x'));
	expect(onOpenChange).toHaveBeenCalledWith(false);
	view.rerender(<RegisterPanel open={false} onOpenChange={onOpenChange} />);
	view.rerender(<RegisterPanel open onOpenChange={onOpenChange} />);
	expect(screen.getByTestId('register-panel-ledger').className).toContain('hidden');
});

it('Other tenders folds with its total on the row', () => {
	expected = { cash: '155', card: '30', stripe_terminal_for_woocommerce: '-5' };
	const onOpenChange = jest.fn();
	const view = render(<RegisterPanel open onOpenChange={onOpenChange} />);
	const trigger = screen.getByTestId('register-panel-other-tenders');
	expect(trigger.textContent).toBe('register.other_tenders£25.00');
	for (const label of ['Card', 'Stripe Terminal']) {
		expect(screen.getByText(label).parentElement?.className).toContain('hidden');
	}
	fireEvent.click(trigger);
	for (const label of ['Card', 'Stripe Terminal']) {
		expect(screen.getByText(label).parentElement?.className).not.toContain('hidden');
	}
	expect(screen.getByText('Card').parentElement?.textContent).toContain('£30.00');
	expect(screen.getByText('Stripe Terminal').parentElement?.textContent).toContain('£-5.00');
	fireEvent.click(trigger);
	expect(screen.getByText('Card').parentElement?.className).toContain('hidden');
	fireEvent.click(trigger);
	fireEvent.click(screen.getByTestId('panel-x'));
	view.rerender(<RegisterPanel open={false} onOpenChange={onOpenChange} />);
	view.rerender(<RegisterPanel open onOpenChange={onOpenChange} />);
	expect(screen.getByText('Card').parentElement?.className).toContain('hidden');
});

it('hides every amount and the X report for blind cashiers', () => {
	blind = true;
	jest.useFakeTimers();
	jest.setSystemTime(new Date('2026-09-11T12:22:00Z'));
	try {
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.queryByTestId('register-panel-drawer')).toBeNull();
		expect(screen.getByTestId('register-panel').textContent).not.toMatch(/£|155|570/);
		expect((screen.getByTestId('register-panel-print') as HTMLButtonElement).disabled).toBe(true);
	} finally {
		jest.useRealTimers();
	}
});
// Revert: stringify the session-report failure instead of translating it in this caller too.
it('translates a failed X-report dispatch in the register panel', async () => {
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	fireEvent.click(screen.getByTestId('register-panel-print'));
	expect(screen.getByTestId('register-panel-print-sheet').getAttribute('data-host')).toBe('pos');
	expect(print).not.toHaveBeenCalled();
	expect(screen.getByTestId('print-sheet-print').textContent).toBe('register.print_x_report');
	fireEvent.click(screen.getByTestId('print-sheet-print'));
	expect(print).toHaveBeenCalledTimes(1);
	await waitFor(() =>
		expect(screen.getByTestId('print-sheet-error').textContent).toBe('reports.reprint_failed')
	);
});
it('records paid out and Undo inserts a void', async () => {
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.getByTestId('register-panel-drawer').textContent).toContain('£155.00');
	fireEvent.click(screen.getByTestId('register-panel-paid-out'));
	fireEvent.change(screen.getByTestId('movement-amount'), { target: { value: '20' } });
	fireEvent.change(screen.getByTestId('movement-reason'), { target: { value: 'Milk' } });
	fireEvent.click(screen.getByTestId('movement-confirm'));
	await waitFor(() =>
		expect(recordMovement).toHaveBeenCalledWith({ type: 'paid_out', amount: '20', reason: 'Milk' })
	);
	await waitFor(() => expect(showToast).toHaveBeenCalled());
	render(showToast.mock.calls[0][0].action);
	fireEvent.click(screen.getByTestId('toast-undo'));
	await waitFor(() => expect(voidMovement).toHaveBeenCalledWith('movement'));
});
async function payInWithDrawer() {
	mockOpenOnMovement = true;
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	fireEvent.click(screen.getByTestId('register-panel-paid-in'));
	fireEvent.change(screen.getByTestId('movement-amount'), { target: { value: '10' } });
	fireEvent.change(screen.getByTestId('movement-reason'), { target: { value: 'Change' } });
	await act(async () => {
		fireEvent.click(screen.getByTestId('movement-confirm'));
	});
}
it('a movement whose drawer opened says so in the toast', async () => {
	await payInWithDrawer();
	expect(showToast.mock.calls[0][0].title).toBe('Paid in £10.00 · drawer opened');
	render(showToast.mock.calls[0][0].action);
	fireEvent.click(screen.getByTestId('toast-undo'));
	expect(voidMovement).toHaveBeenCalledWith('movement');
});
it('a movement whose drawer did not open shows a warning with Open drawer and Undo', async () => {
	openDrawer.mockRejectedValueOnce(new Error('jammed'));
	await payInWithDrawer();
	const notice = screen.getByTestId('register-panel-drawer-failed');
	expect(notice.textContent).toContain('Paid in £10.00 · the drawer did not open');
	expect(showToast).not.toHaveBeenCalled();
	expect(within(notice).getByText('Undo')).toBeTruthy();
	fireEvent.click(within(notice).getByText('Open drawer'));
	expect(openDrawer).toHaveBeenCalledTimes(2);
	await waitFor(() => expect(screen.queryByTestId('register-panel-drawer-failed')).toBeNull());
});
// Paul's decision 1A (payout-over-drawer): warn, then ask once more; nothing is refused.
describe('a paid out larger than the drawer', () => {
	const move = (opener: 'paid-out' | 'paid-in', value: string) => {
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		fireEvent.click(screen.getByTestId(`register-panel-${opener}`));
		fireEvent.change(screen.getByTestId('movement-amount'), { target: { value } });
		fireEvent.change(screen.getByTestId('movement-reason'), { target: { value: 'Milk' } });
	};
	const recordsOnce = async (type: string, amount: string) => {
		await waitFor(() => expect(recordMovement).toHaveBeenCalledTimes(1));
		expect(recordMovement).toHaveBeenCalledWith({ type, amount, reason: 'Milk' });
	};
	// Lets the exclusive confirm settle before the next assertion.
	const tap = async () => {
		await act(async () => {
			fireEvent.click(confirmButton());
		});
	};

	it('warns and records only on the second tap', async () => {
		move('paid-out', '200');
		expect(screen.getByTestId('movement-after-figure').getAttribute('data-classes')).toContain(
			'text-bad'
		);
		expect(screen.getByTestId('movement-over-drawer').textContent).toContain(
			'register.more_than_drawer_holds £155.00'
		);
		await tap();
		expect(recordMovement).not.toHaveBeenCalled();
		expect(confirmButton().textContent).toContain('register.take_out_anyway £200.00');
		await tap();
		await recordsOnce('paid_out', '200');
	});

	it('an amount edit takes the second ask back', async () => {
		move('paid-out', '200');
		await tap();
		fireEvent.change(screen.getByTestId('movement-amount'), { target: { value: '300' } });
		expect(confirmButton().textContent).not.toContain('take_out_anyway');
		await tap();
		expect(recordMovement).not.toHaveBeenCalled();
		await tap();
		await recordsOnce('paid_out', '300');
	});

	it('the whole drawer is not over it', async () => {
		move('paid-out', '155');
		expect(screen.queryByTestId('movement-over-drawer')).toBeNull();
		expect(screen.getByTestId('movement-after-figure').getAttribute('data-classes')).not.toContain(
			'text-bad'
		);
		await tap();
		await recordsOnce('paid_out', '155');
	});

	it('a blind cashier takes it out with one tap and sees no figure', async () => {
		blind = true;
		move('paid-out', '200');
		expect(screen.queryByTestId('movement-over-drawer')).toBeNull();
		expect(screen.queryByTestId('movement-after')).toBeNull();
		expect(confirmButton().textContent).not.toContain('take_out_anyway');
		await tap();
		await recordsOnce('paid_out', '200');
	});

	it('pending figures take it out with one tap', async () => {
		currentFiguresPending = true;
		move('paid-out', '200');
		expect(screen.queryByTestId('movement-over-drawer')).toBeNull();
		await tap();
		await recordsOnce('paid_out', '200');
	});

	it('a paid in never asks', async () => {
		// The drawer is still below zero after it.
		expected = { cash: '-50', card: '30' };
		move('paid-in', '20');
		expect(screen.queryByTestId('movement-over-drawer')).toBeNull();
		await tap();
		await recordsOnce('paid_in', '20');
	});
});
const movementButtons = () =>
	['paid-in', 'paid-out', 'no-sale'].filter((type) =>
		screen.queryByTestId(`register-panel-${type}`)
	);

it('without open_woocommerce_pos_drawer there is no No sale; Paid in and Paid out stay', () => {
	mockCanOpenDrawer = false;
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(movementButtons()).toEqual(['paid-in', 'paid-out']);
});

it('with the drawer but without manage cash, only No sale shows', () => {
	mockCanManageCash = false;
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(movementButtons()).toEqual(['no-sale']);
});

it('with the drawer and manage cash, all three movements show', () => {
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(movementButtons()).toEqual(['paid-in', 'paid-out', 'no-sale']);
});

it('no sale hides amount and opens the resolved drawer', async () => {
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	fireEvent.click(screen.getByTestId('register-panel-no-sale'));
	expect(screen.queryByTestId('movement-amount')).toBeNull();
	fireEvent.change(screen.getByTestId('movement-reason'), { target: { value: 'Wrong change' } });
	fireEvent.click(screen.getByTestId('movement-confirm'));
	await waitFor(() => expect(openDrawer).toHaveBeenCalled());
	expect(recordMovement).toHaveBeenCalledWith({
		type: 'no_sale',
		amount: '0',
		reason: 'Wrong change',
	});
});

it('a no sale whose drawer refused records once: the retry only opens the drawer', async () => {
	openDrawer.mockRejectedValueOnce(new Error('drawer offline'));
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	fireEvent.click(screen.getByTestId('register-panel-no-sale'));
	fireEvent.change(screen.getByTestId('movement-reason'), { target: { value: 'Wrong change' } });
	fireEvent.click(screen.getByTestId('movement-confirm'));
	await waitFor(() => expect(screen.getByText('Error: drawer offline')).toBeTruthy());
	fireEvent.click(screen.getByTestId('movement-confirm'));
	await waitFor(() => expect(openDrawer).toHaveBeenCalledTimes(2));
	await waitFor(() => expect(screen.queryByTestId('movement-confirm')).toBeNull());
	// Catches the retry minting a second no-sale row and a second Undo toast.
	expect(recordMovement).toHaveBeenCalledTimes(1);
	expect(showToast).toHaveBeenCalledTimes(1);
});

// The retry-only guard lasts one sheet: a later no sale is a new drawer opening and its own audit row.
// The panel unmounts the sheet on close, so this also holds without the sheet's own resets (#2001).
it('a no sale after the refused one was closed records its own row', async () => {
	openDrawer.mockRejectedValueOnce(new Error('drawer offline'));
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	const noSale = () => {
		fireEvent.click(screen.getByTestId('register-panel-no-sale'));
		fireEvent.change(screen.getByTestId('movement-reason'), { target: { value: 'Wrong change' } });
		fireEvent.click(screen.getByTestId('movement-confirm'));
	};
	noSale();
	await waitFor(() => expect(screen.getByText('Error: drawer offline')).toBeTruthy());
	// The sheet's own ×: the last one, inside the panel's.
	const closers = screen.getAllByTestId('panel-x');
	fireEvent.click(closers[closers.length - 1]);
	expect(screen.queryByTestId('movement-confirm')).toBeNull();
	noSale();
	await waitFor(() => expect(screen.queryByTestId('movement-confirm')).toBeNull());
	expect(recordMovement).toHaveBeenCalledTimes(2);
	expect(openDrawer).toHaveBeenCalledTimes(2);
});

it('the keypad decimal key stores a canonical point whatever the locale shows', () => {
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	fireEvent.click(screen.getByTestId('register-panel-paid-out'));
	fireEvent.click(screen.getByTestId('movement-reason-supplier'));
	fireEvent.click(screen.getByTestId('movement-key-7'));
	fireEvent.click(screen.getByTestId('movement-key-decimal'));
	fireEvent.click(screen.getByTestId('movement-key-5'));
	fireEvent.click(screen.getByTestId('movement-key-0'));
	fireEvent.click(screen.getByTestId('movement-key-0'));
	expect((screen.getByTestId('movement-confirm') as HTMLButtonElement).disabled).toBe(false);
});

it('a reason chip fills the reason and the verb names the amount', () => {
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	fireEvent.click(screen.getByTestId('register-panel-paid-out'));
	expect(confirmButton().textContent).toBe('register.take_cash_out');
	fireEvent.click(screen.getByTestId('movement-reason-supplier'));
	fireEvent.click(screen.getByTestId('movement-key-7'));
	expect(confirmButton().textContent).toBe('register.take_out £7.00');
	// The mocked translator returns keys, so the chip's label is its key.
	expect((screen.getByTestId('movement-reason') as HTMLInputElement).value).toBe(
		'register.reason_supplier'
	);
	expect(screen.getByTestId('movement-reason-supplier').getAttribute('aria-pressed')).toBe('true');
	expect(confirmButton().disabled).toBe(false);
});

it('the keypad sits under the amount and the reasons are a three-column grid', () => {
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	fireEvent.click(screen.getByTestId('register-panel-paid-out'));
	const amount = screen.getByTestId('movement-amount');
	const key = screen.getByTestId('movement-key-1');
	const supplier = screen.getByTestId('movement-reason-supplier');
	expect(amount.compareDocumentPosition(key) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	expect(key.compareDocumentPosition(supplier) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	const grid = supplier.parentElement!.parentElement!.parentElement!;
	expect(grid.children).toHaveLength(2);
	for (const row of Array.from(grid.children)) {
		expect(row.children).toHaveLength(3);
		expect(within(row as HTMLElement).getAllByTestId(/^movement-reason-/)).toHaveLength(3);
	}
});

it('the reasons are a two-column grid on the phone', () => {
	mockPhone = true;
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	fireEvent.click(screen.getByTestId('register-panel-paid-out'));
	const supplier = screen.getByTestId('movement-reason-supplier');
	const grid = supplier.parentElement!.parentElement!.parentElement!;
	expect(grid.children).toHaveLength(3);
	for (const row of Array.from(grid.children)) {
		expect(row.children).toHaveLength(2);
		expect(within(row as HTMLElement).getAllByTestId(/^movement-reason-/)).toHaveLength(2);
	}
});

it('the reason why the button is held sits beside it', () => {
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	fireEvent.click(screen.getByTestId('register-panel-paid-in'));
	expect(confirmButton().disabled).toBe(true);
	const footer = confirmButton().closest('footer')!;
	expect(within(footer).getByTestId('movement-invalid').textContent).toContain('amount');
	const invalidId = within(footer).getByTestId('movement-invalid').id;
	expect(invalidId).toBeTruthy();
	const amount = screen.getByTestId('movement-amount');
	const reason = screen.getByTestId('movement-reason');
	expect(amount.getAttribute('aria-invalid')).toBe('true');
	expect(amount.getAttribute('aria-describedby')).toBe(invalidId);
	expect(reason.getAttribute('aria-invalid')).toBe('false');
	expect(reason.hasAttribute('aria-describedby')).toBe(false);
	fireEvent.change(amount, { target: { value: '20' } });
	expect(confirmButton().disabled).toBe(true);
	expect(within(footer).getByTestId('movement-invalid').textContent).toContain('reason');
	expect(within(footer).getByTestId('movement-invalid').id).toBe(invalidId);
	expect(reason.getAttribute('aria-invalid')).toBe('true');
	expect(reason.getAttribute('aria-describedby')).toBe(invalidId);
	expect(amount.getAttribute('aria-invalid')).toBe('false');
	expect(amount.hasAttribute('aria-describedby')).toBe(false);
});

it('the consequence line says what is left after a paid out', () => {
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	fireEvent.click(screen.getByTestId('register-panel-paid-out'));
	expect(screen.getByTestId('movement-after').textContent).toContain(
		'register.drawer_holds £155.00'
	);
	fireEvent.click(screen.getByTestId('movement-key-7'));
	expect(screen.getByTestId('movement-after').textContent).toContain('£148.00');
});

it('will not record a movement the server would refuse for a blank reason', () => {
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	fireEvent.click(screen.getByTestId('register-panel-paid-in'));
	fireEvent.change(screen.getByTestId('movement-amount'), { target: { value: '20' } });
	// The server requires a reason on every non-void movement; a blank one 400s after the
	// cash is already in the drawer.
	expect(confirmButton().disabled).toBe(true);
	expect(screen.getByTestId('movement-invalid').textContent).toContain('reason');
	fireEvent.change(screen.getByTestId('movement-reason'), { target: { value: 'Change' } });
	expect(confirmButton().disabled).toBe(false);
});

it('will not open the drawer for a no sale the server would refuse', () => {
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	fireEvent.click(screen.getByTestId('register-panel-no-sale'));
	// No amount to gate on, so today this button is never disabled and every no-sale 400s.
	expect(confirmButton().disabled).toBe(true);
	fireEvent.click(screen.getByTestId('movement-confirm'));
	expect(recordMovement).not.toHaveBeenCalled();
	expect(openDrawer).not.toHaveBeenCalled();
});

it.each([
	['10,50', '10.50'],
	['10.', '10'],
	['.5', '0.5'],
	[' 10 ', '10'],
])('normalises %s to the amount grammar the server accepts', async (typed, sent) => {
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	fireEvent.click(screen.getByTestId('register-panel-paid-in'));
	fireEvent.change(screen.getByTestId('movement-amount'), { target: { value: typed } });
	fireEvent.change(screen.getByTestId('movement-reason'), { target: { value: 'Change' } });
	expect(confirmButton().disabled).toBe(false);
	fireEvent.click(screen.getByTestId('movement-confirm'));
	await waitFor(() =>
		expect(recordMovement).toHaveBeenCalledWith({
			type: 'paid_in',
			amount: sent,
			reason: 'Change',
		})
	);
});

it.each(['1e2', '1 0', '10.50.1', '0'])(
	'keeps confirm dead for %s, which the server would refuse',
	(typed) => {
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		fireEvent.click(screen.getByTestId('register-panel-paid-in'));
		fireEvent.change(screen.getByTestId('movement-amount'), { target: { value: typed } });
		fireEvent.change(screen.getByTestId('movement-reason'), { target: { value: 'Change' } });
		expect(confirmButton().disabled).toBe(true);
		expect(screen.getByTestId('movement-invalid').textContent).toContain('amount');
	}
);

const lost = {
	id: 'lost',
	type: 'paid_in',
	amount: '20',
	reason: 'Change',
	sync_status: 'failed',
	sync_error: 'rest_invalid_param',
};

it('shows refused movements at the top of the pane and offers a retry', async () => {
	movements = [
		{ id: 'old', type: 'paid_out', amount: '7', reason: 'Milk', sync_status: 'synced' },
		lost,
	];
	refusedMovements = [lost];
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	// Today nothing in the register UI reads sync_status, so this row is indistinguishable
	// from a delivered one and the cash goes missing silently.
	expect(screen.getByTestId('register-panel-refused').textContent).toContain('1');
	fireEvent.click(screen.getByTestId('register-panel-retry-refused'));
	await waitFor(() => expect(retryMovement).toHaveBeenCalledWith('lost'));
});

it('keeps the refused banner and its retry after the session has closed', async () => {
	// The close succeeds and the session stops being current. The cash still moved, and the
	// server still accepts a movement recorded before counting started — so both the record
	// and the way to send it have to survive the transition.
	currentSession = null;
	movements = [];
	refusedMovements = [lost];
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.getByTestId('register-panel-refused').textContent).toContain('1');
	fireEvent.click(screen.getByTestId('register-panel-retry-refused'));
	await waitFor(() => expect(retryMovement).toHaveBeenCalledWith('lost'));
});

it('says nothing about refused movements when every row is delivered', () => {
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.queryByTestId('register-panel-refused')).toBeNull();
});
it('Close register starts the count and pushes the count pane', async () => {
	const onOpenChange = jest.fn();
	render(<RegisterPanel open onOpenChange={onOpenChange} />);
	fireEvent.click(screen.getByTestId('register-panel-close-register'));
	await waitFor(() => expect(screen.getByTestId('count-amount')).toBeTruthy());
	expect(onOpenChange).not.toHaveBeenCalled();
	expect(startCounting).toHaveBeenCalled();
});

it('coalesces same-tick movement taps before React renders saving state', () => {
	recordMovement.mockImplementationOnce(() => new Promise(() => {}));
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	fireEvent.click(screen.getByTestId('register-panel-paid-out'));
	fireEvent.change(screen.getByTestId('movement-amount'), { target: { value: '20' } });
	fireEvent.change(screen.getByTestId('movement-reason'), { target: { value: 'Milk' } });
	act(() => {
		fireEvent.click(screen.getByTestId('movement-confirm'));
		fireEvent.click(screen.getByTestId('movement-confirm'));
	});
	expect(recordMovement).toHaveBeenCalledTimes(1);
});

it('P1: a refused sale explains the wait alongside the Unsynced badge', () => {
	mockRefusedOrderIds.add('b');
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	const closure = within(screen.getByTestId('register-panel-last-closure'));
	expect(closure.getByTestId('register-panel-closure-waiting').textContent).toBe(
		'register.closure_waits_for_sale'
	);
	expect(closure.getByTestId('register-panel-closure-result').textContent).toBe(
		'register.unsynced'
	);
});

it('P2: a pending closure without a refused order has no waiting line', () => {
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.queryByTestId('register-panel-closure-waiting')).toBeNull();
});

it('P3: an unrelated refused order does not explain the wait', () => {
	mockRefusedOrderIds.add('other');
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.queryByTestId('register-panel-closure-waiting')).toBeNull();
});

it('P4: a blind cashier sees the waiting line and no money', () => {
	blind = true;
	mockRefusedOrderIds.add('a');
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.getByTestId('register-panel-closure-waiting').textContent).toBe(
		'register.closure_waits_for_sale'
	);
	expect(screen.getByTestId('register-panel').textContent).not.toContain('£');
});

it('P10: a closure that waits for the store says so beside the Unsynced badge', () => {
	mockWaitsForStore = true;
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	const closure = within(screen.getByTestId('register-panel-last-closure'));
	expect(closure.getByTestId('register-panel-closure-waiting').textContent).toBe(
		'register.closure_waits_for_store'
	);
	expect(closure.getByTestId('register-panel-closure-result').textContent).toBe(
		'register.unsynced'
	);
});

it('P11: a refused sale wins over the wait for the store', () => {
	mockWaitsForStore = true;
	mockRefusedOrderIds.add('b');
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.getByTestId('register-panel-closure-waiting').textContent).toBe(
		'register.closure_waits_for_sale'
	);
});

it('P12: a blind cashier sees the wait for the store and no money', () => {
	blind = true;
	mockWaitsForStore = true;
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.getByTestId('register-panel-closure-waiting').textContent).toBe(
		'register.closure_waits_for_store'
	);
	expect(screen.getByTestId('register-panel').textContent).not.toContain('£');
});

it.each([
	{ manager: false, sale: false, held: true, offer: false },
	{ manager: true, sale: true, held: true, offer: false },
	{ manager: true, sale: false, held: false, offer: false },
	{ manager: true, sale: false, held: true, offer: true },
])(
	'release offer for manager=$manager, sale=$sale, held=$held',
	({ manager, sale, held, offer }) => {
		if (manager) capabilities?.push('manage_woocommerce_pos_closures');
		if (sale) mockRefusedOrderIds.add('b');
		if (held) mockReleasable = { session_id: 'earlier', number: 7 };
		mockUnansweredOrderIds.set('a', 'unanswered');
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(!!screen.queryByTestId('register-panel-release-closure')).toBe(offer);
	}
);

it('asks about the earlier closure and shows a failed read in the panel', async () => {
	capabilities?.push('manage_woocommerce_pos_closures');
	mockOpenOnMovement = true;
	mockReleasable = { session_id: 'earlier', number: 7 };
	mockUnansweredOrderIds.set('a', 'refused');
	mockReadRelease.mockRejectedValueOnce(new ClosureReleaseError('no_answer'));
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.getByTestId('register-panel-closure-waiting').textContent).toBe(
		'The store refused a payment. This sends once the order is updated from the store, or a manager can release it.'
	);
	const button = screen.getByTestId('register-panel-release-closure');
	expect(button.textContent).toBe('Release closure 7');
	fireEvent.click(button);
	expect(mockReadRelease).toHaveBeenCalledWith('earlier');
	await screen.findByText('The store did not answer, so nothing was released. Try again.');
});

describe('releasing a held closure', () => {
	const items: ReleaseItem[] = [
		{
			command_id: 'cash',
			payment_id: 'cash',
			kind: 'payment',
			order_uuid: 'a',
			order_number: 'N',
			amount: '1.09',
			currency: 'USD',
			counted: false,
		},
	];

	beforeEach(() => {
		capabilities?.push('manage_woocommerce_pos_closures');
		mockOpenOnMovement = true;
		mockReleasable = { session_id: 'earlier', number: 7 };
		mockUnansweredOrderIds.set('a', 'refused');
		mockReadRelease.mockResolvedValueOnce(items);
	});

	it('a manager releases the earlier closure with the items the store check gave', async () => {
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		fireEvent.click(screen.getByTestId('register-panel-release-closure'));
		const dialog = await screen.findByTestId('release-dialog');
		expect(mockReadRelease).toHaveBeenCalledWith('earlier');
		expect(mockReleaseProps).toMatchObject({ id: 'earlier', n: 7, items });
		expect(mockRelease).not.toHaveBeenCalled();
		fireEvent.click(dialog);
		await waitFor(() => expect(screen.queryByTestId('release-dialog')).toBeNull());
		expect(mockRelease).toHaveBeenCalledTimes(1);
		expect(mockRelease).toHaveBeenCalledWith('earlier', items);
	});

	it.each([
		{
			code: 'changed',
			message: 'The payment changed, so nothing was released. Check the closure again.',
		},
		{
			code: 'busy',
			message: 'The till is asking the store about this payment now. Try again in a minute.',
		},
	] as const)('closes the dialog and shows the $code error', async ({ code, message }) => {
		mockRelease.mockRejectedValueOnce(new ClosureReleaseError(code));
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		fireEvent.click(screen.getByTestId('register-panel-release-closure'));
		fireEvent.click(await screen.findByTestId('release-dialog'));
		await waitFor(() => expect(screen.queryByTestId('release-dialog')).toBeNull());
		await screen.findByText(message);
	});
});

it('P5: an unanswered payment on a held closure explains the wait', () => {
	mockUnansweredOrderIds.set('a', 'unanswered');
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.getByTestId('register-panel-closure-waiting').textContent).toBe(
		'register.closure_waits_for_payment'
	);
});

it('P6: a refused sale takes the only waiting line ahead of an unanswered payment', () => {
	mockRefusedOrderIds.add('b');
	mockUnansweredOrderIds.set('a', 'unanswered');
	mockUnansweredOrderIds.set('b', 'refused');
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	const lines = screen.getAllByTestId('register-panel-closure-waiting');
	expect(lines).toHaveLength(1);
	expect(lines[0].textContent).toBe('register.closure_waits_for_sale');
});

it('P7: an unanswered payment on another order shows no waiting line', () => {
	mockUnansweredOrderIds.set('other', 'unanswered');
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.queryByTestId('register-panel-closure-waiting')).toBeNull();
});

it('P8: a refused payment shows only the refusal line', () => {
	mockUnansweredOrderIds.set('a', 'refused');
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.getByTestId('register-panel-closure-waiting').textContent).toBe(
		'register.closure_waits_for_refused_payment'
	);
});

it('P9: a refused payment takes precedence over an unanswered payment', () => {
	mockUnansweredOrderIds.set('a', 'unanswered');
	mockUnansweredOrderIds.set('b', 'refused');
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.getByTestId('register-panel-closure-waiting').textContent).toBe(
		'register.closure_waits_for_refused_payment'
	);
});

it('shows the dead-lettered closure movement error', () => {
	syncStatus = 'failed';
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.getByTestId('closure-sync-error').textContent).toBe('movement_refused');
});

it('#3753: a set-aside closure names set aside in words, not its code', () => {
	syncStatus = 'failed';
	mockClosureOverrides = { sync_error: 'set_aside:wcpos_session_not_found' };
	try {
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		const line = screen.getByTestId('closure-sync-error').textContent;
		expect(line).toBe('register.set_aside_history');
		expect(line).not.toContain('set_aside:wcpos_session_not_found');
	} finally {
		mockClosureOverrides = {};
	}
});

it('#3753: a movement refused for a vanished session offers Set aside, not Retry', async () => {
	const vanished = { ...lost, sync_error: 'wcpos_session_not_found' };
	movements = [vanished];
	refusedMovements = [vanished];
	mockUnreachable = true;
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.getByTestId('register-panel-refused')).toBeTruthy();
	expect(screen.queryByTestId('register-panel-retry-refused')).toBeNull();
	await act(async () => fireEvent.click(screen.getByTestId('register-panel-set-aside')));
	expect(mockSetAside).toHaveBeenCalledTimes(1);
	expect(retryMovement).not.toHaveBeenCalled();
});

it('#3753: an open session the store answered 404 for offers Set aside and no Retry', async () => {
	currentSession = { id: 'session', status: 'open', opened_at_gmt: '2026-10-28T13:05:00Z' };
	mockUnreachable = true;
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.queryByTestId('register-panel-retry-close')).toBeNull();
	expect(screen.queryByTestId('register-panel-retry-refused')).toBeNull();
	await act(async () => fireEvent.click(screen.getByTestId('register-panel-set-aside')));
	expect(mockSetAside).toHaveBeenCalledTimes(1);
});

// Revert: leave the disabled closure control unexplained, hold it on expected cash, or blame
// blind counting for a cashier who is not blind.
it.each([
	['expected cash without Reports', false, [], true, 'register.closure_reports_restricted'],
	[
		'Reports without expected cash (blind)',
		true,
		['view_woocommerce_pos_reports'],
		false,
		'register.closure_blind_restricted',
	],
	[
		'neither Reports nor expected cash (blind)',
		true,
		[],
		true,
		'register.closure_blind_restricted',
	],
	['both', false, ['view_woocommerce_pos_reports'], false, null],
])('the closure row follows Reports, not expected cash: %s', (_, isBlind, value, denied, text) => {
	blind = isBlind;
	capabilities = value;
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	const row = screen.getByTestId('register-panel-open-closure') as HTMLButtonElement;
	expect(row.disabled).toBe(denied);
	const note = screen.queryByTestId('register-panel-closure-restricted');
	if (text) expect(note?.textContent).toBe(text);
	else expect(note).toBeNull();
});

it.each([[undefined], [[]]])(
	'a closure row without Reports never opens the amount-bearing pane (%j)',
	(value) => {
		const previousBlind = blind,
			previousCapabilities = capabilities;
		try {
			blind = true;
			capabilities = value;
			render(<RegisterPanel open onOpenChange={jest.fn()} />);
			const row = screen.getByTestId('register-panel-open-closure') as HTMLButtonElement;
			expect(row.disabled).toBe(true);
			expect(row.textContent).not.toContain('£');
			fireEvent.click(row);
			expect(screen.queryByTestId('closure-panel')).toBeNull();
			expect(screen.getByTestId('register-panel-closure-restricted')).toBeTruthy();
		} finally {
			blind = previousBlind;
			capabilities = previousCapabilities;
		}
	}
);

it('says the figures are still to come on a seeded session and will not close the register', () => {
	currentSession = {
		...currentSession,
		counted_float: null,
		expected_float: null,
		server_expected_at: null,
	};
	currentFiguresPending = true;
	terms = { ...baseTerms, float: '0' };
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.getByTestId('register-panel-figures-pending').textContent).toContain(
		'register.figures_after_sync'
	);
	const floatRow = screen.getByTestId('register-panel-float');
	expect(floatRow?.textContent).toContain('—');
	expect(floatRow?.textContent).not.toContain('£0.00');
	expect(screen.getByTestId('register-panel-drawer').textContent).toContain('—');
	expect(screen.getByTestId('register-panel-expected').textContent).toContain('—');
	expect(screen.getByTestId('register-panel-expected').textContent).not.toContain('£');
	const close = screen.getByTestId('register-panel-close-register');
	expect(close.hasAttribute('disabled')).toBe(true);
	fireEvent.click(close);
	expect(startCounting).not.toHaveBeenCalled();
});

it('the header is the recipe: disc, register name, store · open since · live age · opener', () => {
	jest.useFakeTimers();
	jest.setSystemTime(new Date('2026-09-11T12:22:00Z'));
	try {
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('register-panel-disc')).toBeTruthy();
		expect(screen.getByRole('heading').textContent).toBe('Front');
		expect(screen.getByTestId('register-panel-description').textContent).toBe(
			'Shop · register.open_since 09:02 · register.age_h_m 3 20 · Alex'
		);
		act(() => jest.advanceTimersByTime(60_000));
		expect(screen.getByTestId('register-panel-description').textContent).toContain(
			'register.age_h_m 3 21'
		);
	} finally {
		jest.useRealTimers();
	}
});
it('a sole register is titled Register and an age below an hour reads minutes', () => {
	const previous = mockRegisters;
	jest.useFakeTimers();
	jest.setSystemTime(new Date('2026-09-11T09:22:00Z'));
	try {
		mockRegisters = [{ id: 'front' }];
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByRole('heading').textContent).toBe('register.register');
		expect(screen.getByTestId('register-panel-description').textContent).toContain(
			'register.age_m 20'
		);
	} finally {
		mockRegisters = previous;
		jest.useRealTimers();
	}
});
it('the drawer hero separates drawer money from the net sales line across every tender', () => {
	const previousExpected = expected,
		previousTerms = terms;
	try {
		expected = { cash: '345.03', card: '30', other: '-5' };
		terms = { ...baseTerms, cashRefunds: { amount: '2', count: 1 } };
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('register-panel-drawer').textContent).toBe(
			'register.in_the_drawer£345.03'
		);
		expect(screen.getByTestId('register-panel-session-sales').textContent).toBe(
			'register.session_sales £85.00 · register.sales_count 2'
		);
	} finally {
		expected = previousExpected;
		terms = previousTerms;
	}
});
it('draws a Corrections step for a non-zero cash correction and none for zero', () => {
	const { unmount } = render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.queryByTestId('register-panel-corrections')).toBeNull();
	unmount();
	terms = { ...baseTerms, cashCorrections: '-10' }; // beforeEach restores baseTerms
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	const step = screen.getByTestId('register-panel-corrections').textContent;
	expect(step).toContain('register.cash_corrections');
	expect(step).toContain('register.tender_changed');
	expect(step).toContain('−£10.00');
	expect(screen.getByTestId('register-panel-session-sales').textContent).toBe(
		'register.session_sales £82.00 · register.sales_count 2'
	);
});
it('a baseline without server terms (older plugin): Session sales is the count, no money', () => {
	currentSession = {
		...currentSession,
		server_expected_at: '2026-09-11T10:00:00Z',
		server_expected: { cash: '155', card: '30' },
	};
	render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.getByTestId('register-panel-session-sales').textContent).toBe(
		'register.session_sales · register.sales_count 2'
	);
	expect(screen.getByTestId('register-panel-drawer').textContent).toBe(
		'register.in_the_drawer£155.00'
	);
});
it('a blind cashier gets the sales count line and no money', () => {
	const previous = blind;
	try {
		blind = true;
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.queryByTestId('register-panel-drawer')).toBeNull();
		expect(screen.getByTestId('register-panel-session-sales').textContent).toBe(
			'register.session_sales · register.sales_count 2'
		);
		expect(screen.getByTestId('register-panel').textContent).not.toContain('£');
	} finally {
		blind = previous;
	}
});
it('a seeded session: the drawer hero and sales line read — with the sync note', () => {
	const previous = currentFiguresPending;
	try {
		currentFiguresPending = true;
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('register-panel-drawer').textContent).toBe(
			'register.in_the_drawer—register.figures_after_sync'
		);
		expect(screen.getByTestId('register-panel-session-sales').textContent).toBe(
			'register.session_sales — · register.figures_after_sync'
		);
		// The other-tender rows are a part of the session until the baseline arrives: no total yet.
		const others = screen.queryByTestId('register-panel-other-tenders');
		if (others) expect(others.textContent).toBe('register.other_tenders—');
	} finally {
		currentFiguresPending = previous;
	}
});

it('zero terms are not drawn; a voided movement step disappears', () => {
	const previousTerms = terms,
		previousMovements = movements;
	try {
		terms = {
			...baseTerms,
			cashSales: { amount: '0', count: 0 },
			paidOut: { amount: '0', count: 0, note: '' },
		};
		movements = [
			{ id: 'old', type: 'paid_out', amount: '7', voided_by: 'void' },
			{ id: 'void', type: 'void', voids: 'old' },
		];
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		const ledger = screen.getByTestId('register-panel-ledger');
		expect(within(ledger).getAllByRole('listitem')).toHaveLength(1);
		expect(ledger.textContent).not.toMatch(/paid_in|paid_out|cash_sales|cash_refunds|no_sale/);
		expect(screen.getByTestId('register-panel-expected').textContent).toContain('£155.00');
	} finally {
		terms = previousTerms;
		movements = previousMovements;
	}
});
it('a refused movement is a bad sub-line with Refused and still offers Void', async () => {
	const previous = movements;
	try {
		movements = [lost];
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(
			within(screen.getByTestId('movement-row-lost'))
				.getByText('Change')
				.getAttribute('data-classes')
		).toContain('text-bad');
		expect(screen.getByTestId('movement-row-lost').textContent).toContain('register.refused_row');
		expect(screen.getByTestId('movement-row-lost').textContent).toContain('£20.00');
		fireEvent.click(screen.getByTestId('movement-void-lost'));
		await waitFor(() => expect(voidMovement).toHaveBeenCalledWith('lost'));
	} finally {
		movements = previous;
	}
});
it('server-baseline movements still draw a step without local sub-lines', () => {
	const previousTerms = terms,
		previousMovements = movements;
	try {
		movements = [];
		terms = { ...baseTerms, paidIn: [{ amount: '10' }] };
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('register-panel-paid-in-row').textContent).toContain('£10.00');
		expect(screen.getByTestId('register-panel-movements').textContent).toContain('−£7.00');
		expect(screen.queryByTestId('movement-void-old')).toBeNull();
	} finally {
		terms = previousTerms;
		movements = previousMovements;
	}
});
it('no-sale sub-lines carry a reason and Void but never an amount', () => {
	const previousTerms = terms,
		previousMovements = movements;
	try {
		terms = { ...baseTerms, noSales: 1 };
		movements = [{ id: 'no-sale', type: 'no_sale', amount: '0', reason: 'Wrong change' }];
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('register-panel-no-sales').textContent).toContain(
			'register.term_count register.no_sale 1'
		);
		expect(screen.getByTestId('movement-row-no-sale').textContent).toBe(
			'Wrong changeregister.void'
		);
	} finally {
		terms = previousTerms;
		movements = previousMovements;
	}
});

it.each([
	['0', 'synced', 0, 'reports.exact'],
	['2', 'synced', 0, '£2.00 register.over'],
	['-2', 'synced', 0, '£2.00 register.short'],
	['2', null, 1, 'register.unsynced'],
	['-2', 'synced', 1, 'reports.corrected'],
])(
	'the closure row names the closure, day, time and counted cash with its result (%s, %s, %s)',
	(variance, synced, corrections, badge) => {
		const previous = mockClosureOverrides;
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-09-11T12:00:00Z'));
		try {
			mockClosureOverrides = {
				server_number: 4,
				variance: { cash: variance },
				synced_rows_at: synced,
				corrections_count: corrections,
			};
			render(<RegisterPanel open onOpenChange={jest.fn()} />);
			expect(screen.getByTestId('register-panel-open-closure').textContent).toBe(
				`reports.closure_n 4 · common.yesterday 17:00 · £570.00${badge}`
			);
			expect(screen.queryByTestId('closure-reprint')).toBeNull();
		} finally {
			mockClosureOverrides = previous;
			jest.useRealTimers();
		}
	}
);
it('pressing the closure row pushes the closure pane; back returns to the register', () => {
	const onOpenChange = jest.fn();
	render(<RegisterPanel open onOpenChange={onOpenChange} />);
	fireEvent.click(screen.getByTestId('register-panel-open-closure'));
	expect(screen.getByTestId('closure-panel').textContent).toBe('c');
	expect(screen.queryByTestId('register-panel-ledger')).toBeNull();
	expect(onOpenChange).not.toHaveBeenCalled();
	fireEvent.click(screen.getByTestId('closure-back'));
	expect(screen.getByTestId('register-panel-ledger')).toBeTruthy();
	expect(screen.queryByTestId('closure-panel')).toBeNull();
});
it('closing the pushed pane dismisses the panel and reopening starts at the register', () => {
	const onOpenChange = jest.fn();
	const view = render(<RegisterPanel open onOpenChange={onOpenChange} />);
	fireEvent.click(screen.getByTestId('register-panel-open-closure'));
	fireEvent.click(screen.getByTestId('closure-close'));
	expect(onOpenChange).toHaveBeenCalledWith(false);
	view.rerender(<RegisterPanel open={false} onOpenChange={onOpenChange} />);
	view.rerender(<RegisterPanel open onOpenChange={onOpenChange} />);
	expect(screen.getByTestId('register-panel-ledger')).toBeTruthy();
	expect(screen.queryByTestId('closure-panel')).toBeNull();
});
it('a blind cashier gets no money even in a short closure badge', () => {
	const previous = mockClosureOverrides,
		previousBlind = blind;
	try {
		mockClosureOverrides = { variance: { cash: '-2' }, synced_rows_at: 'synced' };
		blind = true;
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('register-panel').textContent).not.toContain('£');
		// Reports is held here, so the row opens, but the blind note still shows.
		expect(screen.getByTestId('register-panel-closure-restricted').textContent).toBe(
			'register.closure_blind_restricted'
		);
	} finally {
		mockClosureOverrides = previous;
		blind = previousBlind;
	}
});

it('a closure without a business-day stamp labels its recorded close day', () => {
	const previous = mockClosureOverrides;
	jest.useFakeTimers();
	jest.setSystemTime(new Date('2026-09-11T12:00:00Z'));
	try {
		mockClosureOverrides = { business_day: undefined };
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('register-panel-open-closure').textContent).toContain(
			'common.yesterday 17:00'
		);
	} finally {
		mockClosureOverrides = previous;
		jest.useRealTimers();
	}
});

it.each([false, true])('Close register names the close time only when overdue (%s)', (overdue) => {
	const previous = mockOverdue;
	try {
		mockOverdue = overdue;
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('register-panel-close-register').textContent).toBe(
			overdue ? 'register.close_register_past 17:30' : 'register.close_register'
		);
	} finally {
		mockOverdue = previous;
	}
});
it('closed with a last closure: closed time, the closure row only, Close register disabled', () => {
	const previousSession = currentSession,
		previousTerms = terms;
	try {
		currentSession = null;
		terms = undefined;
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('register-panel-description').textContent).toBe(
			'Shop · register.closed_at_time 17:00'
		);
		expect(screen.getByTestId('register-panel-open-closure')).toBeTruthy();
		expect(screen.queryByTestId('register-panel-drawer')).toBeNull();
		expect(screen.queryByTestId('register-panel-session-sales')).toBeNull();
		expect(screen.queryByTestId('register-panel-paid-in')).toBeNull();
		expect(screen.queryByTestId('register-panel-ledger')).toBeNull();
		expect((screen.getByTestId('register-panel-print') as HTMLButtonElement).disabled).toBe(true);
		expect(screen.getByTestId('register-panel-close-register').hasAttribute('disabled')).toBe(true);
		fireEvent.click(screen.getByTestId('register-panel-close-register'));
		expect(startCounting).not.toHaveBeenCalled();
	} finally {
		currentSession = previousSession;
		terms = previousTerms;
	}
});
it('closed without a closure or refused movement renders nothing', () => {
	const previousSession = currentSession,
		previousClosure = mockHasClosure;
	try {
		currentSession = null;
		mockHasClosure = false;
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.queryByTestId('register-panel')).toBeNull();
	} finally {
		currentSession = previousSession;
		mockHasClosure = previousClosure;
	}
});

const mockBackToSelling = jest.fn(async () => undefined);
const mockOpenCarts = { count: 0, hits: [] };
jest.mock('../contexts/current-order/use-open-orders-handle', () => ({
	useOpenOrdersHandle: () => ({ subscribe: () => () => {}, value: mockOpenCarts }),
}));
jest.mock('./approve-sheet', () => ({ ApproveSheet: () => null }));
it.each(['count-back', 'panel-x'])(
	'%s returns the count to selling, then leaves the count pane',
	async (control) => {
		const previous = currentSession;
		try {
			currentSession = { ...currentSession, status: 'counting' };
			const onOpenChange = jest.fn();
			render(<RegisterPanel open onOpenChange={onOpenChange} />);
			fireEvent.click(screen.getByTestId('register-panel-close-register'));
			await waitFor(() => expect(screen.getByTestId('count-back')).toBeTruthy());
			fireEvent.click(screen.getByTestId(control));
			await waitFor(() => expect(mockBackToSelling).toHaveBeenCalledTimes(1));
			if (control === 'panel-x')
				await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
			else {
				await waitFor(() =>
					expect(screen.getByTestId('register-panel-close-register')).toBeTruthy()
				);
				expect(onOpenChange).not.toHaveBeenCalled();
			}
		} finally {
			currentSession = previous;
		}
	}
);

let mockCountingHere = false;
it('a panel mounted open before its session loaded lands on the count once it arrives', () => {
	const openSession = currentSession;
	const previousClosure = mockHasClosure,
		previousHere = mockCountingHere;
	try {
		currentLoaded = false;
		currentSession = null;
		mockHasClosure = false;
		const onOpenChange = jest.fn();
		const view = render(<RegisterPanel open initialPane="count" onOpenChange={onOpenChange} />);
		expect(screen.queryByTestId('register-panel')).toBeNull();
		currentLoaded = true;
		currentSession = { ...openSession, status: 'counting' };
		mockCountingHere = true;
		view.rerender(<RegisterPanel open initialPane="count" onOpenChange={onOpenChange} />);
		expect(screen.getByTestId('count-back')).toBeTruthy();
	} finally {
		mockHasClosure = previousClosure;
		mockCountingHere = previousHere;
	}
});
it('opens on the count pane while this device is counting, only when opened', async () => {
	const previous = currentSession,
		previousHere = mockCountingHere;
	try {
		currentSession = { ...currentSession, status: 'counting' };
		mockCountingHere = true;
		const view = render(<RegisterPanel open={false} onOpenChange={jest.fn()} />);
		view.rerender(<RegisterPanel open onOpenChange={jest.fn()} />);
		await waitFor(() => expect(screen.getByTestId('count-back')).toBeTruthy());
		fireEvent.click(screen.getByTestId('count-back'));
		await waitFor(() => expect(screen.getByTestId('register-panel-close-register')).toBeTruthy());
		view.rerender(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.queryByTestId('count-back')).toBeNull();
	} finally {
		currentSession = previous;
		mockCountingHere = previousHere;
	}
});
// The real count pane, with the side it is handed recorded: the approval sheet it opens takes that
// side, and without it would fall back to the cart's (left here).
const mockCountSide = jest.fn();
jest.mock('./register-count', () => {
	const actual = jest.requireActual('./register-count');
	const { createElement } = jest.requireActual('react');
	return {
		...actual,
		RegisterCount: (props: { side?: 'left' | 'right' }) => {
			mockCountSide(props.side);
			return createElement(actual.RegisterCount, props);
		},
	};
});
it('hands the count pane its own side (right), which the approval sheet takes', async () => {
	render(<RegisterPanel open initialPane="count" onOpenChange={jest.fn()} />);
	await waitFor(() => expect(screen.getByTestId('count-back')).toBeTruthy());
	expect(mockCountSide).toHaveBeenLastCalledWith('right');
});
it('a requested count starts counting before showing the pane', async () => {
	render(<RegisterPanel open initialPane="count" onOpenChange={jest.fn()} />);
	await waitFor(() => expect(screen.getByTestId('count-back')).toBeTruthy());
	expect(startCounting).toHaveBeenCalledTimes(1);
});

jest.mock('./closure-written', () => ({
	ClosureWritten: ({ onDone }: { onDone: () => void }) => (
		<button data-testid="closure-done" onClick={onDone} />
	),
}));
const mockCloseSession = jest.fn(async () => ({ closure: { id: 'written' }, kept: null }));
it('pushes the written moment after close, survives the session disappearing, and Done closes', async () => {
	const previous = currentSession,
		previousClosure = mockHasClosure;
	try {
		const onOpenChange = jest.fn();
		const view = render(<RegisterPanel open initialPane="count" onOpenChange={onOpenChange} />);
		await waitFor(() => expect(screen.getByTestId('count-close')).toBeTruthy());
		fireEvent.change(screen.getByTestId('count-amount'), { target: { value: '155' } });
		fireEvent.click(screen.getByTestId('count-close'));
		await waitFor(() => expect(screen.getByTestId('closure-done')).toBeTruthy());
		currentSession = null;
		mockHasClosure = false;
		view.rerender(<RegisterPanel open initialPane="count" onOpenChange={onOpenChange} />);
		expect(screen.getByTestId('closure-done')).toBeTruthy();
		expect(onOpenChange).not.toHaveBeenCalled();
		fireEvent.click(screen.getByTestId('closure-done'));
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
	} finally {
		currentSession = previous;
		mockHasClosure = previousClosure;
	}
});

it('refuses × while the close is in flight, then closes once it lands', async () => {
	let land: (result: { closure: { id: string }; kept: null }) => void = () => {};
	mockCloseSession.mockImplementationOnce(
		() => new Promise<{ closure: { id: string }; kept: null }>((resolve) => (land = resolve))
	);
	const onOpenChange = jest.fn();
	render(<RegisterPanel open initialPane="count" onOpenChange={onOpenChange} />);
	await waitFor(() => expect(screen.getByTestId('count-close')).toBeTruthy());
	fireEvent.change(screen.getByTestId('count-amount'), { target: { value: '155' } });
	fireEvent.click(screen.getByTestId('count-close'));
	await waitFor(() => expect(mockCloseSession).toHaveBeenCalled());
	fireEvent.click(screen.getByTestId('panel-x'));
	await act(async () => {});
	expect(onOpenChange).not.toHaveBeenCalled();
	expect(mockBackToSelling).not.toHaveBeenCalled();
	await act(async () => land({ closure: { id: 'written' }, kept: null }));
	await waitFor(() => expect(screen.getByTestId('closure-done')).toBeTruthy());
	fireEvent.click(screen.getByTestId('panel-x'));
	await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
});

it.each([true, false])(
	'lands on the count pane for a closed session (initially open=%s)',
	(open) => {
		currentSession = { ...currentSession, status: 'closed' };
		const view = render(<RegisterPanel open={open} onOpenChange={jest.fn()} />);
		if (!open) view.rerender(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('count-back')).toBeTruthy();
		expect(screen.queryByTestId('register-panel-ledger')).toBeNull();
		expect(startCounting).not.toHaveBeenCalled();
		expect(mockBackToSelling).not.toHaveBeenCalled();
	}
);

const mockReadCarriedFrom = jest.fn();
jest.mock('@wcpos/query/register-session', () => ({
	...jest.requireActual('@wcpos/query/register-session'),
	readCarriedFrom: (...args: unknown[]) => mockReadCarriedFrom(...args),
}));
// The Float detail must identify its source without exposing money to blind cashiers.
it.each([false, true])(
	'names the carried float source without changing blind visibility: %s',
	(hidden) => {
		blind = hidden;
		currentSession = { ...currentSession, float_source: 'carried' };
		mockReadCarriedFrom.mockReturnValue({ store_name: 'UK Store' });
		const view = render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(mockReadCarriedFrom).toHaveBeenCalledWith('site', 'front', 'session');
		expect(screen.getByTestId('register-panel-float-source').textContent).toBe(
			'register.carried_from UK Store'
		);
		expect(screen.getByTestId('register-panel-float').textContent?.includes('£100.00')).toBe(
			!hidden
		);
		mockReadCarriedFrom.mockReturnValue(null);
		view.rerender(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('register-panel-float-source').textContent).toBe('register.carried');
		currentFiguresPending = true;
		view.rerender(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.queryByTestId('register-panel-float-source')).toBeNull();
		expect(screen.getByTestId('register-panel-float').textContent).toContain(
			'register.figures_after_sync'
		);
		expect(screen.getByTestId('register-panel-float').textContent).not.toContain('£100.00');
	}
);

jest.mock('../../receipt/receipt-body', () => ({
	ReceiptBody: () => <div data-testid="sheet-preview" />,
}));

it("opens from the right whatever the products' position; takes the portal host it is given, the POS by default", () => {
	const view = render(<RegisterPanel open onOpenChange={jest.fn()} />);
	expect(screen.getByTestId('register-panel').getAttribute('data-side')).toBe('right');
	expect(screen.getByTestId('register-panel').getAttribute('data-portal')).toBe('pos');
	view.unmount();
	render(
		<Host name={null}>
			<RegisterPanel open onOpenChange={jest.fn()} />
		</Host>
	);
	expect(screen.getByTestId('register-panel').getAttribute('data-side')).toBe('right');
	expect(screen.getByTestId('register-panel').getAttribute('data-portal')).toBe('null');
});

it('keeps the X-report print sheet on the panel side (right) and host', () => {
	render(
		<Host name="scene">
			<RegisterPanel open onOpenChange={jest.fn()} />
		</Host>
	);
	fireEvent.click(screen.getByTestId('register-panel-print'));
	const sheet = screen.getByTestId('register-panel-print-sheet');
	expect(sheet.getAttribute('data-side')).toBe('right');
	expect(sheet.getAttribute('data-host')).toBe('scene');
});

it.each(['scene', null] as const)(
	'keeps movement dialogs on the panel side (right) and host %s',
	(portalHost) => {
		render(
			<Host name={portalHost}>
				<RegisterPanel open onOpenChange={jest.fn()} />
			</Host>
		);
		fireEvent.click(screen.getByTestId('register-panel-paid-out'));
		const movement = screen.getByTestId('movement-after').closest('[data-portal]');
		expect(movement?.getAttribute('data-side')).toBe('right');
		expect(movement?.getAttribute('data-portal')).toBe(String(portalHost));
	}
);

describe('#2016: a refused close', () => {
	it.each(['closed', 'counting'])(
		'at %s lands on the count with the band; the footer is the retry, not the band',
		(status) => {
			currentSession = { ...currentSession, status, counted: { cash: '155' } };
			mockRefusedClose = true;
			render(<RegisterPanel open onOpenChange={jest.fn()} />);
			expect(screen.getByTestId('count-back')).toBeTruthy();
			expect(screen.getByTestId('register-panel-refused-close').textContent).toContain(
				'register.close_refused'
			);
			expect(screen.queryByTestId('register-panel-retry-close')).toBeNull();
			expect(startCounting).not.toHaveBeenCalled();
		}
	);
	it('at open shows the band on the register pane; Retry starts counting and opens the count', async () => {
		currentSession = { ...currentSession, counted: {} };
		mockRefusedClose = true;
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('register-panel-close-register')).toBeTruthy();
		expect(screen.getByTestId('register-panel-refused-close').textContent).toContain(
			'register.close_refused'
		);
		expect(startCounting).not.toHaveBeenCalled();
		await act(async () => fireEvent.click(screen.getByTestId('register-panel-retry-close')));
		expect(startCounting).toHaveBeenCalledTimes(1);
		expect(screen.getByTestId('count-back')).toBeTruthy();
		expect(mockCloseSession).not.toHaveBeenCalled();
	});
	it.each(['counting', 'closed'])(
		'a refusal landing on the register pane at %s: Retry opens the count without counting again',
		async (status) => {
			const view = render(<RegisterPanel open onOpenChange={jest.fn()} />);
			expect(screen.queryByTestId('register-panel-refused-close')).toBeNull();
			currentSession = { ...currentSession, status, counted: { cash: '155' } };
			mockRefusedClose = true;
			view.rerender(<RegisterPanel open onOpenChange={jest.fn()} />);
			expect(screen.getByTestId('register-panel-close-register')).toBeTruthy();
			await act(async () => fireEvent.click(screen.getByTestId('register-panel-retry-close')));
			expect(screen.getByTestId('count-back')).toBeTruthy();
			expect(startCounting).not.toHaveBeenCalled();
			expect(mockCloseSession).not.toHaveBeenCalled();
		}
	);
	it('a refusal landing on the written moment takes the till back to the count', async () => {
		const view = render(<RegisterPanel open initialPane="count" onOpenChange={jest.fn()} />);
		await waitFor(() => expect(screen.getByTestId('count-close')).toBeTruthy());
		fireEvent.change(screen.getByTestId('count-amount'), { target: { value: '155' } });
		fireEvent.click(screen.getByTestId('count-close'));
		await waitFor(() => expect(screen.getByTestId('closure-done')).toBeTruthy());
		currentSession = { ...currentSession, status: 'closed', counted: { cash: '155' } };
		mockRefusedClose = true;
		view.rerender(<RegisterPanel open initialPane="count" onOpenChange={jest.fn()} />);
		expect(screen.queryByTestId('closure-done')).toBeNull();
		expect(screen.getByTestId('count-back')).toBeTruthy();
		expect(screen.getByTestId('register-panel-refused-close')).toBeTruthy();
	});
	it('a retry that writes while the last refusal still reads shows the written moment', async () => {
		currentSession = { ...currentSession, status: 'counting', counted: { cash: '155' } };
		mockRefusedClose = true;
		const view = render(<RegisterPanel open onOpenChange={jest.fn()} />);
		await waitFor(() => expect(screen.getByTestId('count-close')).toBeTruthy());
		fireEvent.click(screen.getByTestId('count-close'));
		await waitFor(() => expect(screen.getByTestId('closure-done')).toBeTruthy());
		currentSession = { ...currentSession, status: 'closed' };
		view.rerender(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('closure-done')).toBeTruthy();
	});
	it('× from the count on a refused close already back at open abandons nothing', async () => {
		currentSession = { ...currentSession, status: 'counting', counted: { cash: '155' } };
		mockRefusedClose = true;
		const onOpenChange = jest.fn();
		const view = render(<RegisterPanel open onOpenChange={onOpenChange} />);
		expect(screen.getByTestId('count-back')).toBeTruthy();
		// The store's row lands the session back at open, the closure still unaccepted.
		currentSession = { ...currentSession, status: 'open' };
		view.rerender(<RegisterPanel open onOpenChange={onOpenChange} />);
		expect(screen.getByTestId('count-back')).toBeTruthy();
		fireEvent.click(screen.getByTestId('panel-x'));
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(mockBackToSelling).not.toHaveBeenCalled();
	});
	it('#3753: a session the store no longer has offers Set aside on the count, no Retry or back', async () => {
		currentSession = { ...currentSession, status: 'closed', counted: { cash: '155' } };
		mockRefusedClose = true;
		mockUnreachable = true;
		const onOpenChange = jest.fn();
		render(<RegisterPanel open onOpenChange={onOpenChange} />);
		const notice = screen.getByTestId('register-panel-refused-close');
		expect(notice.textContent).toContain('register.session_unreachable');
		expect(within(notice).getAllByRole('button')).toHaveLength(1);
		expect(screen.getByTestId('count-close').hasAttribute('disabled')).toBe(true);
		// The count's back chevron returns to the register pane and abandons nothing.
		await act(async () => fireEvent.click(screen.getByTestId('count-back')));
		expect(mockBackToSelling).not.toHaveBeenCalled();
		await act(async () => fireEvent.click(screen.getByTestId('register-panel-set-aside')));
		expect(mockSetAside).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByTestId('panel-x'));
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(mockBackToSelling).not.toHaveBeenCalled();
	});
	it('× on a refused close that reads closed abandons it to selling', async () => {
		currentSession = { ...currentSession, status: 'closed', counted: { cash: '155' } };
		mockRefusedClose = true;
		const onOpenChange = jest.fn();
		render(<RegisterPanel open onOpenChange={onOpenChange} />);
		fireEvent.click(screen.getByTestId('panel-x'));
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(mockBackToSelling).toHaveBeenCalledTimes(1);
	});
});

describe('without the cash permission', () => {
	beforeEach(() => {
		mockCanManageCash = false;
	});
	it('shows the sentence once and offers no close or movement; No sale stays with the drawer', () => {
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		const notices = screen.getAllByTestId('register-panel-no-cash-permission');
		expect(notices).toHaveLength(1);
		expect(notices[0].textContent).toContain('register.no_cash_permission');
		expect(notices[0].getAttribute('data-docs')).toMatch(/REGISTER231$/);
		for (const id of ['close-register', 'paid-in', 'paid-out'])
			expect(screen.queryByTestId(`register-panel-${id}`)).toBeNull();
		// No sale follows the drawer permission, which this suite still holds (627A D2).
		expect(screen.getByTestId('register-panel-no-sale')).toBeTruthy();
		expect(screen.getByTestId('movement-row-old')).toBeTruthy();
		expect(screen.queryByTestId('movement-void-old')).toBeNull();
	});
	it('a count request does not start counting', async () => {
		render(<RegisterPanel open initialPane="count" onOpenChange={jest.fn()} />);
		await act(async () => undefined);
		expect(startCounting).not.toHaveBeenCalled();
		expect(screen.queryByTestId('count-back')).toBeNull();
		expect(screen.getByTestId('register-panel-no-cash-permission')).toBeTruthy();
	});
	it('a refused movement stays visible without Retry', () => {
		movements = [...movements, lost];
		refusedMovements = [lost];
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('register-panel-refused').textContent).toContain('1');
		expect(screen.queryByTestId('register-panel-retry-refused')).toBeNull();
	});
	it('a forbidden close shows only the sentence', () => {
		currentSession = { ...currentSession, sync_error: 'rest_forbidden' };
		mockRefusedClose = true;
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.queryByTestId('register-panel-refused-close')).toBeNull();
		expect(screen.queryByTestId('register-panel-retry-close')).toBeNull();
		expect(screen.getAllByTestId('register-panel-no-cash-permission')).toHaveLength(1);
	});
	it('#3753: a cashier without the cash right sees Set aside for an unreachable session whose close was forbidden', async () => {
		const vanished = { ...lost, sync_error: 'wcpos_session_not_found' };
		currentSession = { ...currentSession, sync_error: 'rest_forbidden' };
		mockRefusedClose = true;
		movements = [vanished];
		refusedMovements = [vanished];
		mockUnreachable = true;
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.queryByTestId('register-panel-retry-close')).toBeNull();
		await act(async () => fireEvent.click(screen.getByTestId('register-panel-set-aside')));
		expect(mockSetAside).toHaveBeenCalledTimes(1);
	});
	it('a forbidden close of a reachable session shows no refused-close notice without the cash right', () => {
		currentSession = { ...currentSession, sync_error: 'rest_forbidden' };
		mockRefusedClose = true;
		mockUnreachable = false;
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.queryByTestId('register-panel-refused-close')).toBeNull();
	});
	it('a manager still gets Retry on a forbidden close', () => {
		mockCanManageCash = true;
		currentSession = { ...currentSession, sync_error: 'rest_forbidden' };
		mockRefusedClose = true;
		render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('register-panel-retry-close')).toBeTruthy();
		expect(screen.getByTestId('register-panel-refused-close').getAttribute('data-docs')).toMatch(
			/REGISTER231$/
		);
		expect(screen.queryByTestId('register-panel-no-cash-permission')).toBeNull();
	});
});
