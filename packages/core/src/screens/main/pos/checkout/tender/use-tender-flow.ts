import * as React from 'react';

import { v4 as uuidv4 } from 'uuid';

import { Toast } from '@wcpos/components/toast';
import { useOnlineStatus } from '@wcpos/hooks/use-online-status';
import {
	activeAwaitingCustomer,
	type DeclaredValues,
	derive,
	fromMinor,
	type GatewayAttempt,
	isLivePaymentStatus,
	isOfflineDeviceAuthorization,
	partitionVoidableRows,
	type PaymentMethodDescriptor,
	type PaymentRow,
	type PaymentTransport,
	readGatewayAttempts,
	readLedger,
	readOrderPayments,
	samePaymentId,
	toMinor,
} from '@wcpos/order-math';
import {
	answeredBefore,
	type EngineRecord,
	MoneyCommandError,
	refusedCommand,
	resendOpenCommands,
	type ResentCommand,
	useDocField,
	useRecordField,
} from '@wcpos/query';
import {
	observeGateSending,
	observeStoredValueSales,
	observeTenderGate,
	readAwaitingAnswer,
	resolveCompletionAttempt,
} from '@wcpos/query/store-local';
import { RegisterSessionRequiredError } from '@wcpos/query/register-session';
import { isDefinitiveMoneyRefusal, moneyRefusalOf } from '@wcpos/sync-core';
import { getLogger } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';

import { isActionRefusal } from '../../../../../extensions/actions';
import { refusalText } from '../../../../../extensions/actions/present';
import '../cash-rounding-hook';
import { useActionContext } from '../../hooks/use-action-context';
import { useCartConfig } from '../../hooks/use-cart-config';
import { commitSale, type StampedSale } from '../commit-sale';
import {
	getTerminalPaymentsService,
	type TerminalLegState,
} from '../../../../../services/terminal-payments';
import { presentSessionRequired } from '../session-required';
import { presentTenderRefusal } from '../present-tender-refusal';
import {
	type CompletionResult,
	persistSaleProvenance,
	recordSaleAttempt,
} from '../sale-completion';
import { useSaleContext } from '../hooks/use-sale-context';
import { useConfirm } from './use-confirm';
import { useTerminalLeg } from '../payments/server/use-terminal-leg';
import { useResumeTerminalLegs } from '../payments/server/use-resume-terminal-legs';
import { useStoreSession } from '../../../../../contexts/app-state';
import { useRestHttpClient } from '../../../hooks/use-rest-http-client';
import { useUISettings } from '../../../contexts/ui-settings';
import { useCurrentOrderActions } from '../../contexts/current-order/context';
import {
	enterCheckout,
	finishReceipt,
	getCheckoutModeSnapshot,
	leaveCheckout,
	type OrderSaveState,
	queueHeadlessPrint,
	releaseUnconfirmedReceipt,
	selectReceipt,
	setTenderMethod,
	useTenderMethod,
} from '../checkout-mode';
import { useOrderSaveState } from '../use-order-save-state';
import { resolveMerchantToastText } from '../../../../../contexts/merchant-toast';
import { useT } from '../../../../../contexts/translations';
import { useCurrencyFormat } from '../../../hooks/use-currency-format';
import { useExclusive } from '../../../hooks/use-exclusive';
import { usePaymentMethods } from '../../../hooks/use-payment-methods';
import { STORED_VALUE_METHOD_ID, useWithStoredValue } from '../payments/stored-value/method';
import { useStoredValue } from '../payments/stored-value/use-stored-value';
import { useStoredValuePay } from '../payments/stored-value/use-stored-value-pay';
import { usePaymentGateways } from '../../../hooks/use-payment-gateways';
import { useOrderLedgerWrite } from '../../commands/use-order-ledger-write';
import { useStorageMoneyPathGuard } from '../../../hooks/use-storage-health';
import { useCompleteOrderFlow } from '../hooks/use-complete-order-flow';
import { type CheckoutHost, useLeaveCheckoutHost } from '../receipt-stage/use-finish-sale';
import {
	attemptUnanswered,
	clearFailure,
	closeFailure,
	gatewayRefusal,
	invoiceCancelled,
	// The land site's local `notMirrored` is the mirror's failure; this is what it says.
	notMirrored as notMirroredReport,
	pressFailure,
	retryFailure,
	sayMoneyReport,
	voidReport,
} from '../money-outcome';
import { useRecordManualPayment, useVoidPayments } from '../payments';
import { roundingFee } from '../payments/rounding-fee';
import { saleStillOpen, sweepDeadRounding } from '../payments/rounding-sweep';
import { raisePaymentRefusal } from '../payments/payment-refusal-attention';
import { sayPaymentRecorded, sayPaymentVoided } from '../payments/payment-rows';
import { judgeRecordRefusal, RecordManualPaymentError } from '../payments/record-manual-payment';
import { useGatewayPayment } from '../payments/use-gateway-payment';
import {
	declaredValues,
	destinationOf,
	firstMissingRequired,
	isValueComponent,
	prefillValues,
} from './declared-fields';
import { useRegisterBinding } from '../../../../../services/register/use-register-binding';
import { getDriver } from '../../../../../services/payment-drivers/registry';
import { driverReady, useDriverChanges, useDriverStatus } from './use-driver-status';
import { rowsSince, splitView, useSplitStore } from './split-view';
import { restoredPlan, splitCommands } from './split-module';
import { type RememberedReader, useRememberedReader } from './remembered-readers';
import { startTerminalLeg } from './start-terminal-leg';
import { disabledReasonText, failureReasonLabel, providerErrorMessage } from './labels';
import {
	activePlan,
	initTenderState,
	planLegs,
	type TenderFlowAction,
	type TenderPlan,
	tenderReducer,
	type TenderState,
} from './tender-state';
import { runsWholeOrder, type TenderFigures, tenderFigures } from './tender-figures';
import {
	buildTenderTiles,
	deviceTransports,
	initialReaderId,
	legacyPaymentMethods,
	selectableReaders,
} from './tiles';
import { writeZeroBalanceCompletion } from '../../commands/zero-balance-completion';
import { useCloseSale } from '../../commands/close-sale';
import { enqueueOrderMutation } from '../../hooks/order-mutation-queue';
import {
	answerOf,
	landAnswer,
	type NotMirrored,
	type StoreAnswer,
} from '../../commands/land-answer';

import type { OrderMutationContext } from '../../hooks/order-mutation-queue';
import type { LedgerView } from './use-ledger-view';

const logger = getLogger(['wcpos', 'pos', 'checkout', 'tender']);

/** The card reader and the terminal leg's actions: the device keypad and `TerminalLegView` read these. */
export interface TenderTerminal {
	rememberedReaderId: string | null;
	rememberReader: (reader: RememberedReader) => Promise<void>;
	bootstrapReader: (transport: PaymentTransport) => Promise<Record<string, unknown> | null>;
	deviceTransport?: PaymentTransport | null;
	pickTransport?: (transport: PaymentTransport) => void;
	deviceReady?: boolean;
	readers: ReturnType<typeof selectableReaders>['readers'];
	lockToDefault: boolean;
	pickReader: (id: string) => void;
	cancelTerminalLeg: () => void;
	releaseTerminalLeg: () => void;
	retryTerminalCapture: () => void;
	dismissTerminalLeg: () => void;
	retryTerminalLeg: () => void;
}

/** What the cashier does to the tender; every command is inert while `busy`. */
export interface TenderCommands {
	dispatch: React.Dispatch<TenderFlowAction>;
	pickMethod: (methodId: string) => void;
	takeTender: () => Promise<void>;
	cancelPayment: () => Promise<void>;
	/** Voids one recorded payment (after a confirm) and frees the units it paid for. */
	cancelOnePayment: (paymentId: string) => Promise<void>;
	setFieldValues: (next: DeclaredValues, changedId: string) => void;
	cancelInvoice: () => Promise<void>;
	clearAttempt: () => Promise<void>;
	/** Sends the unanswered money command again (ADR 0040). */
	retryCommand: () => Promise<void>;
}

/**
 * The tender as its views read it. It is a `LedgerView` (rows, balance, split), so the bill
 * reads it as the order view does; the reader is in `terminal`, every action in `commands`.
 */
export interface TenderFlow extends LedgerView {
	/** The reducer's state, with an untouched balance prefill shown as the rounded cash due. */
	state: TenderState;
	/** A tender command holds the gate (in flight or confirming); every action is inert while true. */
	busy: boolean;
	/**
	 * The command holding the gate; null while a confirm is open (its buttons are the state). A
	 * button spins only for its own.
	 */
	running: TenderCommand | null;
	hasLiveLeg: boolean;
	terminalLeg: TerminalLegState | null;
	hasLiveTerminalLeg: boolean;
	unansweredAttempt: (GatewayAttempt & { title: string | null }) | null;
	/** A money command was sent and its answer never arrived: only Try again (ADR 0040). */
	unansweredCommand: boolean;
	/** The gating command is still in flight: the gate says it is sending, with no Try again. */
	commandSending: boolean;
	saveState: OrderSaveState | null;
	/** The one confirmation (the offline tender, the Clear attempt); the host renders it. */
	confirmDialog: React.ReactNode;

	/** Every figure the keypad shows and commits (`tenderFigures`); the pane only formats them. */
	figures: TenderFigures;
	planLabel: string | null;
	/** The order's discount (`discount_total`): picked prices already include it. */
	discountMinor: number;
	/** Rows with status pending | authorized | captured — money that is currently held. */
	liveRows: PaymentRow[];
	/** The live rows a cancel keeps for a refund instead of voiding (order-math `partitionVoidableRows`). */
	retainedRows: PaymentRow[];
	online: boolean;
	legacyMethods: PaymentMethodDescriptor[];
	/** The descriptor for `state.methodId`, or null in the select view. */
	method: PaymentMethodDescriptor | null;
	/** Contract 1.2: the values typed into the method's declared components, prefilled per §1.2. */
	fieldValues: DeclaredValues;
	/** `wcpos_fields_invalid` lines keyed by component id, `_form` for the gateway's own. */
	fieldErrors: Record<string, string>;
	storedValue?:
		| (NonNullable<ReturnType<typeof useStoredValue>> &
				Pick<NonNullable<ReturnType<typeof useStoredValuePay>>, 'sales' | 'returnSale'>)
		| null;
	storedValuePay?: ReturnType<typeof useStoredValuePay>;

	terminal: TenderTerminal;
	commands: TenderCommands;
}

type TenderCommand =
	'takeTender' | 'retryCommand' | 'cancelInvoice' | 'clearAttempt' | 'cancelPayment';
type LandOptions = {
	notMirrored?: NotMirrored;
	queue?: OrderMutationContext;
	method?: string;
	/** Set only by the press sites; a replay says none of the press's moments. */
	press?: boolean;
};

export function useTenderFlow(
	order: EngineRecord<'orders'>,
	host: CheckoutHost,
	/** The host's overlay layer for the confirmation (see `useConfirm`). */
	{ portalHost }: { portalHost?: string } = {}
): TenderFlow {
	useDriverChanges();
	const ctx = useSaleContext();
	const { ctx: actionCtx, actor: actionActor } = useActionContext();
	const storedMethodId = useTenderMethod(order.uuid);
	const splitStore = useSplitStore(order.uuid);
	const { picked } = splitStore;
	const saveState = useOrderSaveState(order.uuid);
	const { running, busy, exclusive, busyNow } = useExclusive<TenderCommand>();
	const payload = useRecordField(order, (record) => record.payload);
	const { store, wpCredentials, storeDB } = useStoreSession();
	const http = useRestHttpClient();
	const [gated, setGated] = React.useState(false);
	const [sending, setSending] = React.useState(false);
	// The command journal is an external store: a command sent and never answered gates the
	// tender to Try again across restarts, until a re-send settles it (ADR 0040 §1.3). A deferred
	// offline record does not gate: it would block an offline split's next leg (Decided 1 rule 3).
	React.useEffect(() => {
		const subscription = observeTenderGate(storeDB, order.uuid).subscribe({
			next: setGated,
			error: () => undefined,
		});
		subscription.add(
			observeGateSending(storeDB, order.uuid).subscribe({
				next: setSending,
				error: () => undefined,
			})
		);
		return () => subscription.unsubscribe();
	}, [storeDB, order.uuid]);
	// While this till's own press or void is in flight its entry is sent too; that is not
	// unanswered. A Try again in flight keeps the gate: its keypad is never shown (CodeRabbit
	// 4346454764).
	const [pressing, setPressing] = React.useState(false);
	const unansweredCommand = gated && !pressing;
	// This till's own Try again is sending from the press, before its claim reaches the journal.
	const commandSending = unansweredCommand && (sending || running === 'retryCommand');
	const actor = React.useMemo(
		() => ({
			id: String(wpCredentials.id ?? ''),
			name: wpCredentials.display_name || wpCredentials.username || '',
		}),
		[wpCredentials.id, wpCredentials.display_name, wpCredentials.username]
	);
	useResumeTerminalLegs(order);
	const terminalLeg = useTerminalLeg(order.uuid);
	const service = getTerminalPaymentsService();
	const displayedRow = React.useRef<string | null>(null);
	const { uiSettings } = useUISettings('pos-cart');
	const { setCurrentOrderID } = useCurrentOrderActions();
	const intentRow = React.useRef<string | null>(null);
	// One attempt per press, kept across a lost answer: the retry replays the same id, so the
	// store answers what it did instead of sending a second invoice. Cleared on any definitive
	// answer, on a change of pill or of the values (a different attempt), and once the stamp
	// already names it (the lost answer has synced in; the next press is Send again).
	const attemptRef = React.useRef<string | null>(null);
	// Read the store's money settings from the LATEST document, not the session's snapshot:
	// an RxDB document instance is immutable, so after Settings → General changes the currency
	// (or Restore server settings does) the snapshot still says the old one and a payment is
	// minted in a currency the order no longer has ("Payment currency must match the order",
	// Pixel 10, 2026-10-13). The order's own currency wins: the store refuses a payment in any
	// other, and a saved cart keeps the currency it was opened in.
	const storeCurrency = useDocField(store, (value) => value.currency) ?? '';
	const currency = payload.currency || storeCurrency;
	const dp = useDocField(store, (value) => value.price_num_decimals) ?? 2;
	const { format } = useCurrencyFormat({ currencySymbol: payload.currency_symbol });
	const { confirm, dialog: confirmDialog, open: confirming } = useConfirm({ portalHost });
	const { methods: storeMethods, byId: storeById, defaultMethodId } = usePaymentMethods();
	const {
		methods,
		byId,
		contract: storedValueContract,
	} = useWithStoredValue(storeMethods, storeById);
	const titleOf = React.useCallback((id: string) => byId.get(id)?.title ?? id, [byId]);
	const online = useOnlineStatus().status === 'online-website-available';
	const { blockIfDegraded } = useStorageMoneyPathGuard();
	const { writeLedgerChanges } = useOrderLedgerWrite();
	const cartConfig = useCartConfig();
	// A save queued offline is an order the server does not have yet (or has stale): even
	// once connectivity is back and before the ack lands, tender must behave as offline —
	// online-only tiles stay disabled and a works-offline tile records its local leg.
	const queuedOffline = saveState?.kind === 'queued-offline';
	const reachable = online && !queuedOffline;
	const recordManualPayment = useRecordManualPayment();
	const gateway = useGatewayPayment();
	const { status: bindingStatus } = useRegisterBinding();
	const voidPayments = useVoidPayments();
	const completeOrderFlow = useCompleteOrderFlow(order, 'stage', host);
	const closeSale = useCloseSale();
	const leaveHost = useLeaveCheckoutHost(host);
	const t = useT();

	const { rows, paidMinor, balanceMinor } = React.useMemo(
		() =>
			readOrderPayments({ total: payload.total, meta_data: payload.meta_data }, { dp, methods }),
		[payload.total, payload.meta_data, methods, dp]
	);
	const totalMinor = toMinor(payload.total, dp);
	// Initialised from the checkout store rather than always from scratch: the store carries
	// the method the URL seeded or the cashier picked before switching tabs, so the keypad
	// comes back the way it was left. The reducer stays the truth for the entry itself, and
	// every action that opens or closes the keypad publishes the method back to the store.
	const [initialState] = React.useState(() => {
		const initialTiles = buildTenderTiles(methods, {
			storedValue: storedValueContract !== null,
			online: reachable,
			readersInUse: service?.readersInUse(),
			currentOrderUuid: order.uuid,
			hasLiveLeg: rows.some(({ status }) => isLivePaymentStatus(status)),
			hasServerId: !!payload.id,
		});
		const first = initialTiles.find((tile) => !tile.disabled)?.method;
		const stored = initialTiles.find((tile) => tile.method.id === storedMethodId)?.method;
		// Stored wins; a disabled or absent store default falls back to the first available tile.
		const preferred = initialTiles.find(
			(tile) => !tile.disabled && tile.method.id === defaultMethodId
		)?.method;
		const methodId = stored?.id ?? preferred?.id ?? first?.id ?? null;
		const initial = initTenderState({ methodId, balanceMinor });
		// A stored plan is a split: `restoredPlan` turns its chip on (a no-op unless the store lost it).
		const storedPlan = restoredPlan(order.uuid, balanceMinor);
		const planRows = rowsSince(storedPlan, rows, dp, titleOf);
		// The active view of the plan decides only what the keypad shows (legs, entry prefill).
		const plan = activePlan(storedPlan, planRows.length, balanceMinor);
		const { readers, lockToDefault, only } = selectableReaders(
			byId.get(methodId ?? '') ?? null,
			service?.readersInUse(),
			order.uuid
		);
		return {
			...initial,
			// The reducer starts from the STORED plan, not the active view of it: a split whose planned
			// legs are all taken but which still owes money (a short leg) is still that split, and its
			// last leg must journal every share.
			plan: balanceMinor > 0 ? storedPlan : null,
			entryMinor: plan
				? planLegs(plan, planRows, balanceMinor).thisPaymentMinor
				: initial.entryMinor,
			readerId: initialReaderId(readers, lockToDefault, null, only),
		};
	});
	const [state, reducerDispatch] = React.useReducer(tenderReducer, initialState);
	const [seenBalance, setSeenBalance] = React.useState(balanceMinor);
	if (seenBalance !== balanceMinor) {
		setSeenBalance(balanceMinor);
		reducerDispatch({ type: 'balance-changed', balanceMinor });
	}
	// Every row this flow writes names the order it is about. Without it the Logs
	// screen cannot answer "what happened on order 1041?", which is the only question
	// a merchant actually asks of a checkout row.
	const orderContext = React.useMemo(
		() => ({ orderId: payload.id ?? null, orderUUID: order.uuid }),
		[payload.id, order.uuid]
	);
	// Partial legs' paid-unit stamps, one after another for this mount (`splitCommands`).
	const [stamps] = React.useState(() => ({ current: Promise.resolve() }));
	// The split's write side: the plan (store and reducer), the chip, the picks, the units.
	const splitting = React.useMemo(
		() =>
			splitCommands({
				order,
				write: (changes) => writeLedgerChanges(order, changes),
				dispatch: reducerDispatch,
				state,
				dp,
				titleOf,
				stamps,
				logContext: orderContext,
			}),
		[order, writeLedgerChanges, state, dp, titleOf, stamps, orderContext]
	);
	// Picks changed, the pane's or the bill's (the other column): they are the entry again, and
	// they replace an active plan (its cap would otherwise charge a planned share for a bigger
	// pick and mark the whole pick paid); the store's `pickUnits` dropped the stored plan, the
	// reducer's goes here, the one site. The Split chip and the picks stay.
	const [seenPicks, setSeenPicks] = React.useState(picked);
	if (seenPicks !== picked) {
		setSeenPicks(picked);
		splitting.picksChanged(picked, balanceMinor);
	}
	const manuallyPickedReaderMethod = React.useRef<string | null>(null);
	const {
		readerId: remembered,
		getLoaded,
		remember,
	} = useRememberedReader(state.methodId, methods);
	const liveRows = React.useMemo(
		() => rows.filter(({ status }) => isLivePaymentStatus(status)),
		[rows]
	);
	const retainedRows = React.useMemo(
		() => partitionVoidableRows(payload.meta_data).retained,
		[payload.meta_data]
	);
	// useTerminalLeg subscribes to the whole service snapshot, including other readers' holders.
	const readersInUse = service?.readersInUse();
	const tiles = buildTenderTiles(methods, {
		storedValue: storedValueContract !== null,
		online: reachable,
		readersInUse,
		currentOrderUuid: order.uuid,
		transports:
			state.methodId && state.transport ? { [state.methodId]: state.transport } : undefined,
		hasLiveLeg: liveRows.length > 0,
		hasServerId: !!payload.id,
	});
	// The shared rule (order-math): a stamp beside held money is stale. A zero balance has nothing to send.
	const stamp = React.useMemo(() => activeAwaitingCustomer(payload.meta_data), [payload.meta_data]);
	const invoiceSent = stamp && balanceMinor > 0 ? stamp : null;
	// Who may clear: never beside an awaiting invoice (the store refuses that cancel). The title
	// names a gateway the till no longer offers as a tile.
	const unansweredAttempt = React.useMemo(() => {
		const attempt = readGatewayAttempts(payload.meta_data).unanswered;
		return attempt && !invoiceSent
			? { ...attempt, title: byId.get(attempt.methodId)?.title ?? null }
			: null;
	}, [payload.meta_data, invoiceSent, byId]);
	const legacyMethods = React.useMemo(() => legacyPaymentMethods(methods), [methods]);
	// A method the store or a URL names but the till does not offer (not POS-enabled, webview
	// mode) must not open a keypad: `takeTender` can only refuse tiles it can see.
	const method =
		state.methodId && tiles.some(({ method: tile }) => tile.id === state.methodId)
			? (byId.get(state.methodId) ?? null)
			: null;
	const bootstrapReader = React.useCallback(
		async (transport: PaymentTransport) => {
			const currentService = getTerminalPaymentsService();
			if (!currentService || !method) throw new Error('Device payment service or method missing');
			return currentService.bootstrap(method.id, { transport });
		},
		[method]
	);
	const driver = method?.capture.mode === 'device' ? getDriver(method.capture.provider) : undefined;
	useDriverStatus(driver);
	// The gateway catalog's stored POS Order Status for the chosen gateway, journaled with the
	// attempt so a replay settles the order as the pay window would (spec §4.2). Fetched only
	// while the till offers a gateway-mode method; still loading at the press journals null,
	// which reduces the replay to the blocklist it always was.
	const { gateway: gatewayEntry } = usePaymentGateways(
		method?.id ?? null,
		methods.some((candidate) => candidate.capture.mode === 'gateway')
	);
	const settledOrderStatus =
		method?.capture.mode === 'gateway' ? (gatewayEntry?.settled_order_status ?? null) : null;
	// Typed values live per method so switching pills and back keeps what was entered; the
	// first look at a method is its prefill. Errors are the last refusal's and clear on edit.
	const [valuesByMethod, setValuesByMethod] = React.useState({} as Record<string, DeclaredValues>);
	// A refusal belongs to the pill it came from: errors are keyed by method and vanish on a switch.
	const [errorsFor, setErrorsFor] = React.useState({
		methodId: null as string | null,
		errors: {} as Record<string, string>,
	});
	const fields = method?.capture.mode === 'gateway' ? (method.fields ?? null) : null;
	const fieldValues = React.useMemo(() => {
		if (!fields || !method) return {};
		if (valuesByMethod[method.id]) return valuesByMethod[method.id];
		const values = prefillValues(fields, {
			billingEmail: payload.billing?.email,
			billingPhone: payload.billing?.phone,
		});
		// Send again (§4.3): where the last invoice went is the best guess for where this one goes.
		if (stamp?.method_id === method.id && stamp.destination && !destinationOf(fields, values)) {
			const target = fields.components.find(
				(component) =>
					isValueComponent(component) &&
					component.component === 'field' &&
					['email', 'tel'].includes(component.input)
			);
			if (target && isValueComponent(target)) values[target.id] = stamp.destination;
		}
		return values;
	}, [fields, method, valuesByMethod, payload.billing?.email, payload.billing?.phone, stamp]);
	const methodId = method?.id ?? null;
	const fieldErrors = React.useMemo(
		() => (errorsFor.methodId === methodId ? errorsFor.errors : {}),
		[errorsFor, methodId]
	);
	// The view hands back the whole value set it was showing, so the callback needs no
	// snapshot of the prefill; an edit clears that component's line and the gateway's own.
	// Memoized by the compiler: a manual useCallback here cannot name the setter's identity.
	const setFieldValues = (next: DeclaredValues, changedId: string) => {
		if (busyNow() || methodId === null) return;
		attemptRef.current = null;
		setValuesByMethod((previous) => ({ ...previous, [methodId]: next }));
		setErrorsFor((previous) => {
			if (!(changedId in previous.errors) && !('_form' in previous.errors)) return previous;
			const errors = { ...previous.errors };
			delete errors[changedId];
			delete errors._form;
			return { ...previous, errors };
		});
	};
	// The reader connected on the Card readers settings page decides the transport; the cashier
	// no longer picks one in the pay sheet, so a transport remembered from an earlier reader
	// must not outrank the one that is connected now (WisePad swapped for Tap to Pay).
	const deviceTransport = method
		? (driver?.status$.get().reader?.transport ??
			state.transport ??
			deviceTransports(method)[0]?.transport ??
			null)
		: null;
	const deviceReady = driverReady(method, deviceTransport);
	const pickTransport = React.useCallback(
		(transport: PaymentTransport) => reducerDispatch({ type: 'pick-transport', transport }),
		[reducerDispatch]
	);
	const { readers, lockToDefault, only } = selectableReaders(method, readersInUse, order.uuid);
	// Every split fact, once per render: the pane, the takes and the bill read the same numbers.
	const split = splitView({ payload, rows, dp, titleOf, store: splitStore, plan: state.plan });
	const figures = tenderFigures({ dp, balanceMinor, rows, method, state, split });
	const {
		fixedAmount,
		plan,
		label,
		thisPaymentMinor,
		percentMinor,
		entryMinor,
		enteredLegMinor,
		entryAppliedMinor,
	} = figures;
	const itemTitle =
		plan?.kind === 'items'
			? split.lines
					.filter((line) => String(line.id) in plan.units)
					.map((line) => line.name)
					.join(' + ')
			: null;
	const { n: billN, ways: billWays } = figures;
	const planLabel = !label
		? null
		: label.rest
			? t('pos_checkout.rest_of_the_order')
			: itemTitle
				? label.ways > 1
					? t('pos_checkout.item_payment_n_of', { title: itemTitle, n: billN, ways: billWays })
					: itemTitle
				: label.title
					? t('pos_checkout.titled_payment_n_of', {
							title: label.title,
							n: billN,
							ways: billWays,
						})
					: t('pos_checkout.payment_n_of', { n: billN, ways: billWays });

	const dispatch = React.useCallback<React.Dispatch<TenderFlowAction>>(
		(action) => {
			if (busyNow()) return;
			if (action.type === 'split-on') return splitting.on();
			// The render that follows the store's new picks replans the entry (`picksChanged`).
			if (action.type === 'pick-units') return splitting.pick(action.lineId, action.units);
			// The rounded prefill (or the picks' price) is what the cashier sees, so a backspace edits
			// that figure; a percent share and a `+ amount` edit their own number.
			if (
				action.type === 'key' &&
				action.key === 'backspace' &&
				percentMinor === null &&
				state.extraMinor === null &&
				entryMinor !== state.entryMinor
			)
				reducerDispatch({ type: 'set-entry', minor: entryMinor });
			if (action.type === 'set-plan') splitting.setPlan(action.plan, action.balanceMinor);
			else if (action.type === 'clear-plan') splitting.clear(action);
			else if (action.type === 'back' || action.type === 'arm-custom' || action.type === 'reset')
				splitting.leave(action);
			else if (action.type === 'tender-started') splitting.legStarted();
			else reducerDispatch(action);
			// These are the actions that close the keypad; the store mirrors which method holds it.
			if (action.type === 'back' || action.type === 'reset') setTenderMethod(order.uuid, null);
		},
		[
			busyNow,
			order.uuid,
			splitting,
			reducerDispatch,
			entryMinor,
			state.entryMinor,
			state.extraMinor,
			percentMinor,
		]
	);

	const storedValue = useStoredValue({
		observeSales: () => observeStoredValueSales(storeDB, order.uuid),
		contract: storedValueContract,
		selected: method?.id === STORED_VALUE_METHOD_ID,
		orderUuid: order.uuid,
		orderId: payload.id ?? null,
		online: reachable,
		http,
		onQuoted: (applied) =>
			dispatch(
				applied
					? { type: 'quick-tender', minor: toMinor(applied, dp) }
					: { type: 'set-entry', minor: 0 }
			),
	});

	// A local preference can arrive after the tile tap; leave a cashier's choice alone.
	React.useEffect(() => {
		if (
			method?.capture.mode !== 'server' ||
			manuallyPickedReaderMethod.current === method.id ||
			remembered === null
		)
			return;
		const readerId = initialReaderId(readers, lockToDefault, remembered, only);
		if (readerId !== null && readerId !== state.readerId)
			dispatch({ type: 'pick-reader', readerId });
	}, [method, state.readerId, readers, lockToDefault, only, remembered, dispatch]);

	const pickMethod = React.useCallback(
		(methodId: string) => {
			if (busyNow() || (saveState && saveState.kind !== 'queued-offline')) return;
			const tile = tiles.find(({ method: candidate }) => candidate.id === methodId);
			if (!tile) return;
			if (tile.disabled) return;
			// The entry is shared across pills (ledger line 1), so a fixed gateway never writes the
			// balance into it: `entryAppliedMinor` applies the balance for it instead. A split plan
			// cannot survive a method that runs the whole order; one with no legs yet is dropped.
			const dropsPlan = runsWholeOrder(tile.method) && state.plan !== null;
			if (dropsPlan) splitting.clear({ balanceMinor });
			if (methodId !== state.methodId) attemptRef.current = null;
			// With the plan gone its share is gone too: the next pill starts from the balance.
			const prefillMinor = dropsPlan
				? balanceMinor
				: state.view === 'amount'
					? state.entryMinor
					: thisPaymentMinor;
			const { readers, lockToDefault, only } = selectableReaders(
				tile.method,
				service?.readersInUse(),
				order.uuid
			);
			reducerDispatch({
				type: 'pick-method',
				methodId,
				prefillMinor,
				readerId: initialReaderId(readers, lockToDefault, getLoaded(methodId), only),
			});
			setTenderMethod(order.uuid, methodId);
		},
		[
			thisPaymentMinor,
			balanceMinor,
			order.uuid,
			saveState,
			state.view,
			state.entryMinor,
			state.methodId,
			state.plan,
			tiles,
			service,
			splitting,
			reducerDispatch,
			getLoaded,
			busyNow,
		]
	);

	// The payments this tender landed itself: its own paths re-plan them (`seenLive` skips them).
	const landedHere = React.useRef(new Set<string>()); // `${'recorded' | 'voided'} ${row id}`
	const tenderRecorded = React.useCallback(
		(row: PaymentRow, via?: 'online' | 'offline') => {
			landedHere.current.add(`recorded ${row.id}`);
			if (via) sayPaymentRecorded(row, via, { actor, orderContext });
			splitting.legRecorded(row);
		},
		[actor, orderContext, splitting]
	);
	/** A payment the store voided, its answer first time or through Try again: its row. */
	const paymentVoided = React.useCallback(
		(row: PaymentRow) => {
			landedHere.current.add(`voided ${row.id}`);
			sayPaymentVoided(row, { actor, orderContext });
		},
		[actor, orderContext]
	);
	/** One cancelled payment's units are unpaid again, the next payment is re-planned, and it is said. */
	const paymentCancelled = React.useCallback(
		async (paymentId: string) => {
			await splitting.legVoided(paymentId);
			logger.info(t('pos_checkout.payment_cancelled'), {
				actor,
				showToast: true,
				context: { ...orderContext, type: 'payment.cancelled', paymentId },
			});
		},
		[splitting, t, actor, orderContext]
	);
	/**
	 * The ledger can change under an open tender: the session's recovery lands a void or a record
	 * this tender did not send, or another till does. Its split follows, as after its own (no
	 * toast: the cashier asked for nothing). The tender's own commands follow themselves (marked in
	 * `landedHere`); a change landing while one runs is judged once it ends; a terminal leg's
	 * capture is its service's. An amount, share or pick the cashier entered is theirs: an outside
	 * landing re-plans only if the entry is untouched at the moment of the re-plan, after every
	 * await (Codex, CodeRabbit on #4166): still mounted, and under the plan its split commands were
	 * made with.
	 */
	const seenLive = React.useRef(liveRows);
	const seenWhileBusy = React.useRef(false);
	const entryNow = React.useRef({ state, picked, mounted: true });
	React.useLayoutEffect(() => {
		entryNow.current = { state, picked, mounted: true };
		return () => void (entryNow.current.mounted = false);
	});
	const untouchedEntry = React.useCallback((plan: TenderPlan | null) => {
		const { state: entry, picked: picks, mounted } = entryNow.current;
		return (
			mounted &&
			entry.plan === plan &&
			!entry.entryDirty &&
			entry.extraMinor === null &&
			entry.entryMode === 'money' &&
			Object.keys(picks).length === 0
		);
	}, []);
	React.useEffect(() => {
		const before = seenLive.current;
		if (busyNow()) return void (seenWhileBusy.current ||= before !== liveRows);
		const deferred = seenWhileBusy.current;
		seenWhileBusy.current = false;
		if (before === liveRows) return;
		seenLive.current = liveRows;
		const elsewhere = (change: string, { id }: PaymentRow) =>
			!landedHere.current.has(`${change} ${id}`);
		const voided = before.filter(
			(leg) =>
				elsewhere('voided', leg) && rows.some((row) => row.id === leg.id && row.status === 'voided')
		);
		const added = liveRows.filter(
			(row) =>
				elsewhere('recorded', row) &&
				row.capture_mode === 'manual' &&
				!before.some(({ id }) => id === row.id)
		);
		// The plan `splitting` was made with (this commit's state): a re-plan writes it.
		const { plan } = entryNow.current.state;
		const replans = () => untouchedEntry(plan);
		const untouched = replans();
		if (voided.length === 0 && added.length === 0) return;
		void (async () => {
			// Re-planned over the total without the voided legs' rounding, as the tender's own void is.
			// Swept in the order's slot: a commit there keeps its fee and the total it checked (CodeRabbit).
			// A void seen while a press ran waits for that press to leave the sale open (#4313).
			if (voided.length > 0)
				await enqueueOrderMutation(order.uuid, async () => {
					if (deferred && !(await saleStillOpen(storeDB, order))) return;
					await sweepDeadRounding(storeDB, order, dp, (edit, how) =>
						writeLedgerChanges(order, edit, how)
					);
				}).catch(() => undefined);
			if (!untouched) return;
			for (const { id } of voided) await splitting.legVoided(id, replans);
			if (!replans()) return;
			// Each as it stands now: one voided while the sweep ran is not counted (Codex on #4166).
			const now = readLedger(order.getLatest().payload.meta_data);
			for (const { id } of added) {
				const row = now.find((candidate) => candidate.id === id);
				if (row && isLivePaymentStatus(row.status)) splitting.legRecorded(row);
			}
		})();
	}, [
		liveRows,
		rows,
		busy,
		busyNow,
		storeDB,
		order,
		dp,
		writeLedgerChanges,
		splitting,
		untouchedEntry,
	]);

	/** Every answer lands through one table (`landAnswer`), then says what it means. */
	const land = React.useCallback(
		async (answer: StoreAnswer, options: LandOptions, remainingMinor: number | null) => {
			const { notMirrored = null, queue, method, press = false } = options;
			const context = {
				...orderContext,
				method,
				outcome: answer.kind,
				status: answer.order?.status,
			};
			const toast = (sentence: string) => logger.info(sentence, { showToast: true, context });
			// The store answered; only this till's copy failed to save, said before the finish (which
			// can still throw). PAYMENT111 names a payment; a reopened replay took no money.
			if (notMirrored && answer.kind !== 'reopened')
				sayMoneyReport(logger, notMirroredReport(answer, notMirrored.cause, t), {
					...context,
					type: 'payment.not-mirrored',
				});
			// A reopen is said however the answer arrived; the press's own moments (paid for the
			// order, invoice sent, open again) only at the press, never over "not synced".
			const presentLanded = (result: CompletionResult | 'reopened') => {
				if (result === 'reopened') return toast(t('pos_checkout.sale_reopened_elsewhere'));
				if (!press || notMirrored) return;
				const orderNumber = payload.number ?? String(payload.id);
				if (answer.kind === 'settled' && result === 'completed' && !uiSettings.autoShowReceipt)
					toast(t('pos_checkout.payment_completed_for_order', { orderNumber }));
				if (answer.kind !== 'sent') return;
				// A replayed send whose later attempt was cancelled elsewhere: the order is open again.
				if (answer.order.status === 'pos-open') toast(t('pos_checkout.order_open_send_again'));
				else if (!uiSettings.autoShowReceipt)
					toast(
						answer.stamp.destination
							? t('pos_checkout.invoice_sent_to', { destination: answer.stamp.destination })
							: t('pos_checkout.invoice_sent')
					);
			};
			const deps: Parameters<typeof landAnswer>[1] = {
				finish: (outcome) => completeOrderFlow(outcome, queue),
				resolveAttempt: () => resolveCompletionAttempt(storeDB, order.uuid),
				dp,
				notMirrored,
			};
			const result = await landAnswer(answer, deps, remainingMinor).finally(
				// A row made offline wrote its row when journaled: its later answer is the same payment.
				() =>
					answer.kind === 'recorded' &&
					tenderRecorded(
						answer.row,
						answer.via === 'online' && answer.row.recorded_offline ? undefined : answer.via
					)
			);
			presentLanded(result);
		},
		[orderContext, t, completeOrderFlow, storeDB, order, dp, tenderRecorded, payload, uiSettings]
	);

	/**
	 * Try again: re-send the unanswered command under its own id, with its frozen body; the store
	 * replays what it did. An answer lands exactly as a first answer would. A terminal leg's
	 * capture is left to the terminal service, which owns that leg's completion.
	 */
	const runRetry = React.useCallback(async () => {
		const voided: string[] = [];
		// Said last: a later "Payment cancelled" toast would stack over it (CodeRabbit on #4163).
		let failed: ReturnType<typeof retryFailure> | null = null;
		try {
			await landAll(
				await resendOpenCommands(ctx.runtime, storeDB, order.uuid, {
					post: (url, body) => http.post(url, body),
				})
			);
		} catch (error) {
			// What the store answered before the re-send that threw lands as it would have; a throw
			// there is reported as the success path's is.
			await landAll(answeredBefore(error)).catch((thrown: unknown) =>
				sayMoneyReport(logger, retryFailure(thrown, t), orderContext)
			);
			const command = refusedCommand(error);
			// A lost answer still needs the held attempt for the next resend.
			if (
				command?.kind === 'submit' &&
				command.body.attempt_id === attemptRef.current &&
				isDefinitiveMoneyRefusal(moneyRefusalOf(error))
			)
				attemptRef.current = null;
			let failure = error;
			// A refused record is judged by the press's rule: its attention row, or PAYMENT213.
			if (command?.kind === 'record') {
				const judged = await judgeResentRecord(command.body.payment as PaymentRow, error).catch(
					(refused: unknown) => void (failure = refused)
				);
				// A definite refusal, returned (its row stored) or thrown (nothing stored), ends its sale's
				// attempt, as the bridge's does; an unanswered one keeps it (Greptile, CodeRabbit on #4313).
				if (judged || failure instanceof RecordManualPaymentError)
					await resolveCompletionAttempt(storeDB, order.uuid);
				if (judged) return;
			}
			// The poster's settle refreshed the order: its ledger says whether a void's leg holds money.
			const held = (id: string) =>
				readLedger(order.getLatest().payload.meta_data).some(
					(row) => samePaymentId(row.id, id) && isLivePaymentStatus(row.status)
				);
			// The leg toasts a failed settlement only for the cashier's own take (`consumeOutcome`).
			const legPresents = (id: string) => {
				const leg = getTerminalPaymentsService()?.get(order.uuid);
				return (
					!!leg &&
					leg.phase !== 'final' &&
					intentRow.current === leg.intentId &&
					[leg.intentId, leg.row.id].some((own) => samePaymentId(own, id))
				);
			};
			failed = retryFailure(failure, t, command, held, legPresents);
		} finally {
			// A refused record or a recovered void leaves a leg with no live row: its rounding comes
			// off (Codex 4346411073, 4346556717), unless a re-send paid the sale (#4313). A failed sweep
			// is finished by the next settle's.
			if (await saleStillOpen(storeDB, order).catch(() => false))
				await sweepDeadRounding(storeDB, order, dp, (edit, how) =>
					writeLedgerChanges(order, edit, how)
				).catch(() => undefined);
			// Re-planned over the total without the voided legs' rounding, as the press's void is.
			for (const paymentId of voided) await paymentCancelled(paymentId);
			if (failed) sayMoneyReport(logger, failed, orderContext);
		}
		async function landAll(answers: ResentCommand[]) {
			for (const resent of answers) {
				// A submit answer settles the attempt even if its invoice was cancelled elsewhere.
				if (resent.kind === 'submit') attemptRef.current = null;
				const answer = answerOf(resent, order.getLatest().payload);
				if (answer) {
					const legMinor = answer.kind === 'recorded' ? toMinor(answer.row.amount, dp) : 0;
					await land(answer, {}, balanceMinor - legMinor);
				}
				// A recovered send the store already settled or cancelled finishes nothing; a later
				// paid attempt can auto-print again.
				else if (resent.kind === 'submit') releaseUnconfirmedReceipt(order.uuid);
				// A void the store applied says what a void answered first time says.
				else if (resent.kind === 'void') {
					const row = resent.data.payment as PaymentRow | undefined;
					if (row?.status !== 'voided') continue;
					paymentVoided(row);
					voided.push(row.id);
				}
			}
		}
		/** The press's judge (`judgeRecordRefusal`) on Try again's re-sent record. */
		function judgeResentRecord(row: PaymentRow, error: unknown) {
			const { id = null, number } = order.getLatest().payload;
			return judgeRecordRefusal(error, row, {
				// The re-send's poster already mirrored the store's row and refreshed the order.
				fetchOrderStatus: async () => null,
				mirror: async () => null,
				raiseAttention: (facts) =>
					void raisePaymentRefusal(storeDB, t, {
						...facts,
						methodTitle: titleOf(facts.row.method_id),
						orderUuid: order.uuid,
						orderId: id,
						orderNumber: number,
					}),
			});
		}
	}, [
		writeLedgerChanges,
		ctx,
		storeDB,
		order,
		http,
		t,
		land,
		dp,
		balanceMinor,
		orderContext,
		titleOf,
		paymentVoided,
		paymentCancelled,
	]);

	const confirmedZero = React.useRef(false);
	const runPress = React.useCallback(async () => {
		if (
			unansweredCommand ||
			(saveState && saveState.kind !== 'queued-offline') ||
			service?.get(order.uuid)
		)
			return;
		// The gate is held across the offline confirmation: a second press cannot open a second prompt.
		// Only a tile that settles later asks (rule 1); a disabled one is refused below, with its reason.
		// A zero-balance press takes no money: it goes straight to the close, which refuses offline itself.
		if (
			!confirmedZero.current &&
			balanceMinor !== 0 &&
			tiles.find((tile) => tile.method.id === method?.id)?.settlesLater &&
			method
		) {
			// The amount that will be RECORDED: cash rounding's, not the keyed entry.
			const take = {
				amount: format(Number(fromMinor(entryAppliedMinor, dp))),
				method: method.title,
			};
			const confirmed = await confirm({
				title: t('pos_checkout.confirm_offline_title', take),
				body: t('pos_checkout.confirm_offline_body'),
				action: t('pos_checkout.take_amount_in', take),
				testID: 'checkout-offline',
			}).catch(() => false);
			if (!confirmed) return;
		}
		// The cashier's approval, frozen at the press before any provenance save or push (ADR 0040).
		const approval = { total: String(order.getLatest().payload.total ?? ''), currency };
		let savingProvenance = false;
		// Once answered, a throw is a failed status check (PAYMENT101), never "nothing was taken".
		let answered = false;
		// A gateway submit or a close the store did not answer stays journaled: it may have taken money.
		let sentMoneyCommand = false;
		// This press journaled its sale's completing attempt; its terminal leg started.
		let attempted = false;
		let legStarted = false;
		const commitTender = async (sale: StampedSale, queue: OrderMutationContext) => {
			// Shadows the render-time balance on purpose: nothing below reads the keypad's facts.
			const { registerId, sessionId, amountMinor, balanceMinor, roundingMinor } = sale;
			// The split as the cashier saw it, written with whichever leg completes the sale —
			// cash included, which does not pass through saveProvenance below.
			const leg = splitting.press({
				view: split,
				meta: payload.meta_data,
				wholeOrder: fixedAmount,
				balanceMinor,
				amountMinor,
			});
			const target = queue.order ?? order;
			const rounding = roundingFee({
				storeDB,
				target,
				dp,
				roundingMinor,
				rounding: method?.defaults.rounding,
				cartConfig,
				t,
				write: (resolve, how) => writeLedgerChanges(target, resolve, how),
			});
			// Journaled only once a press can move money: a pre-flight refusal leaves no pending entry.
			const attempt: Parameters<typeof recordSaleAttempt>[1] = {
				order,
				source:
					balanceMinor === 0
						? 'zero-balance'
						: method?.capture.mode === 'manual'
							? 'manual'
							: method?.capture.mode === 'gateway'
								? 'gateway'
								: 'terminal',
				completing: sale.completing,
				settledOrderStatus,
				settledOrderGateway: method?.capture.mode === 'stored_value' ? undefined : method?.id,
			};
			const saveProvenance = async (paymentId?: string, source?: 'gateway') => {
				if (!sale.completing) return;
				// A stamp the last leg left in flight lands before this leg's own provenance write.
				const extraMeta = await leg.completionMeta(paymentId);
				savingProvenance = sale.lane === 'online';
				await persistSaleProvenance(ctx, {
					order,
					sessionId,
					online: savingProvenance,
					extraMeta,
					...(source ? { source } : {}),
				});
				savingProvenance = false;
			};
			// A cash due rounded to nothing completes here too, its fee in the same write.
			if (balanceMinor === 0) {
				await recordSaleAttempt(ctx, attempt);
				attempted = sale.completing;
				if (blockIfDegraded('process-payment', { orderId: order.uuid })) return;
				// The close approves the sale the press commits: its rounding fee moves the stored
				// total by the fee alone, so the approved total is the rounded one.
				const closeApproval = {
					...approval,
					total: fromMinor(toMinor(approval.total, dp) + roundingMinor, dp),
				};
				const closed = await writeZeroBalanceCompletion(ctx, {
					order,
					sessionId,
					queue,
					write: (changes) => writeLedgerChanges(order, changes),
					changes: rounding.closeChanges,
					complete: (_order, slot, { order: summary, notMirrored }) => {
						answered = true;
						return land(
							{ kind: 'close', order: summary },
							{ queue: slot, press: true, notMirrored },
							null
						);
					},
					online: () => sale.lane === 'online',
					close: (target) => {
						sentMoneyCommand = true;
						return closeSale.close(target, { sessionId, approval: closeApproval });
					},
				});
				if (closed.kind !== 'closed' && closed.kind !== 'superseded')
					sayMoneyReport(logger, closeFailure(closed, t), {
						orderId: payload.id ?? null,
						orderUUID: order.uuid,
						close: closed.kind,
					});
				return;
			}
			if (!method) return;
			if (amountMinor <= 0) {
				logger.info(t('pos_checkout.enter_an_amount'), { showToast: true, context: orderContext });
				return;
			}
			if (blockIfDegraded('process-payment', { orderId: order.uuid })) return;
			// The tile can go disabled under a keypad that is already open — connectivity
			// drops on an online-only method. Refusing here is right, but a press that does
			// nothing is not: the contract §13 rule is disabled WITH THE REASON, never a
			// dead button, so the cashier gets the same line the tile is showing.
			const selectedTile = tiles.find(({ method: candidate }) => candidate.id === method.id);
			if (selectedTile?.disabled && selectedTile.reason) {
				logger.info(disabledReasonText(selectedTile.reason, method.title, t), {
					showToast: true,
					context: { ...orderContext, method: method.id },
				});
				return;
			}
			// An order the store has not created has no route to journal a leg against (its own
			// slice): refused before a reader starts or a rounding fee is written.
			if (sale.lane === 'not-on-store' || sale.orderId === null) {
				logger.info(t('pos_checkout.order_not_on_store_yet'), {
					showToast: true,
					context: orderContext,
				});
				return;
			}
			await recordSaleAttempt(ctx, attempt);
			attempted = sale.completing;

			if (method.capture.mode === 'device' || method.capture.mode === 'server') {
				const started = await startTerminalLeg({
					method,
					sale,
					orderId: sale.orderId,
					orderUuid: order.uuid,
					orderNumber: payload.number,
					service,
					deviceTransport,
					readerId: state.readerId,
					readerFieldValues: state.readerFieldValues,
					approval,
					currency,
					dp,
					cashierId: wpCredentials.id ?? 0,
					storeId: store.id || null,
					saveProvenance: (rowId) => saveProvenance(rowId),
					legPressed: leg.legPressed,
					intentRow,
					t,
				});
				if (started.kind === 'refused') {
					logger.info(started.sentence, {
						showToast: true,
						context: { ...orderContext, method: method.id },
					});
					return;
				}
				legStarted = true;
				if (started.reader) void remember(started.reader);
				splitting.legStarted();
				return;
			}

			if (method.capture.mode === 'gateway') {
				const missing = fields ? firstMissingRequired(fields, fieldValues) : null;
				if (missing) {
					logger.info(t('pos_checkout.enter_field', { label: missing.label }), {
						showToast: true,
						context: { ...orderContext, method: method.id },
					});
					return;
				}
				// A synced invoice answers its attempt. Any ID left over means this press is a resend.
				if (attemptRef.current && invoiceSent?.attempt_id === attemptRef.current)
					attemptRef.current = null;
				if (attemptRef.current === null) await saveProvenance(undefined, 'gateway');
				else await saveProvenance();
				// A leg can land while the provenance saves (a terminal elsewhere, a late mirror): a
				// gateway runs the whole order and cannot become one leg beside money already held.
				if (
					readLedger(order.getLatest().payload.meta_data).some(({ status }) =>
						isLivePaymentStatus(status)
					)
				) {
					logger.info(disabledReasonText('not_with_split', method.title, t), {
						showToast: true,
						context: { ...orderContext, method: method.id },
					});
					return;
				}
				attemptRef.current ??= uuidv4();
				sentMoneyCommand = true;
				const submission = gateway.submit(
					order,
					method.id,
					{
						attemptId: attemptRef.current,
						values: fields ? declaredValues(fields, fieldValues) : {},
						destination: fields ? destinationOf(fields, fieldValues) : null,
					},
					{ approval, sessionId }
				);
				const outcome = await submission.catch((error: unknown) => {
					// These unsent failures drop the journal entry, so the next press starts fresh.
					if (
						error instanceof MoneyCommandError &&
						error.phase === 'unsent' &&
						(error.reason === 'preflight_failed' ||
							error.reason === 'revision_unavailable' ||
							error.reason === 'order_changed')
					)
						attemptRef.current = null;
					throw error;
				});
				attemptRef.current = null;
				if (outcome.kind === 'fields_invalid') {
					setErrorsFor({ methodId: method.id, errors: outcome.errors });
					return;
				}
				if (outcome.kind === 'unanswered') {
					sayMoneyReport(logger, attemptUnanswered(outcome.attemptId, t), orderContext);
					return;
				}
				if (outcome.kind === 'refused') {
					const context = { ...orderContext, method: method.id };
					sayMoneyReport(logger, gatewayRefusal(outcome, 'submit'), context);
					return;
				}
				answered = true;
				// Observed money wins (§3.1): a row from the gateway is a manual leg from here on.
				await land(
					outcome,
					{ notMirrored: outcome.notMirrored, queue, method: method.id, press: true },
					sale.remainingMinor
				);
				return;
			}

			if (!sale.lane) throw new Error('press_lane_missing');
			const lane = sale.lane;
			const tendered = method.capabilities.change ? fromMinor(sale.tenderedMinor, dp) : null;
			const paymentId = roundingMinor !== 0 || split.legUnits ? uuidv4() : undefined;
			// A stamp the last leg left in flight lands before this leg's meta is composed.
			const extraMeta = await leg.completionMeta(paymentId);
			if (paymentId) leg.legPressed(paymentId);
			// The rounding fee (#66, #84) lands before the record and comes off if it does not land.
			// The slot's record has a server id here: the engine resident, never a temporary order.
			const outcome = await rounding.record(paymentId, () =>
				recordManualPayment(target as EngineRecord<'orders'>, method, {
					amount: fromMinor(amountMinor, dp),
					tendered,
					lane,
					...(paymentId ? { paymentId } : {}),
					...(extraMeta ? { extraMeta } : {}),
					// The gate resolved and the handler wrote; the writer must not resolve again.
					session: { registerId, sessionId },
				})
			);
			if (outcome.kind === 'recorded') {
				answered = true;
				// A failed mirror trusts only the store's summary: the pane stays on what is left to pay.
				await land(
					outcome,
					{ notMirrored: outcome.notMirrored, queue, method: method.id, press: true },
					sale.remainingMinor
				);
				return;
			}
			if (outcome.kind === 'refused') {
				splitting.leave({ type: 'back' });
				setTenderMethod(order.uuid, null);
				return;
			}
			// An unanswered record was already reported (PAYMENT_OUTCOME_UNKNOWN); no second toast.
			if (outcome.kind === 'failed' || outcome.kind === 'unknown') {
				splitting.leave({ type: 'back' });
				setTenderMethod(order.uuid, null);
				return;
			}
			logger.error(t('pos_checkout.payment_not_recorded'), {
				code: ERROR_CODES.PAYMENT_UNEXPECTED,
				showToast: true,
				context: { ...orderContext, method: method.id },
			});
		};
		setPressing(true);
		try {
			const outcome = await commitSale(
				{ ...ctx, actionCtx, actionActor, dp },
				{
					order,
					methodId: method?.id ?? null,
					bindingStatus: bindingStatus === 'unknown' ? 'none' : bindingStatus,
					reachable,
					amounts: {
						kind: 'entry',
						expectedBalanceMinor: confirmedZero.current ? 0 : balanceMinor,
						amountMinor: confirmedZero.current ? 0 : enteredLegMinor,
						tenderedMinor: confirmedZero.current ? 0 : entryMinor,
						captureMode: method?.capture.mode ?? null,
						reachable,
					},
				},
				commitTender
			);
			if (isActionRefusal(outcome)) {
				presentTenderRefusal(actionCtx, outcome, logger, t, orderContext);
				return;
			}
		} catch (error) {
			if (error instanceof RegisterSessionRequiredError) {
				presentSessionRequired(logger, t, orderContext);
				return;
			}
			sayMoneyReport(
				logger,
				pressFailure(
					error,
					{
						answered,
						savingProvenance,
						sent: sentMoneyCommand,
						liveLeg: () =>
							liveRows.length > 0 ||
							readLedger(order.getLatest().payload.meta_data).some(({ status }) =>
								isLivePaymentStatus(status)
							),
					},
					t
				),
				{ ...orderContext, method: method?.id ?? null }
			);
		} finally {
			// A completing press whose payment never went out ends its sale's attempt (refused before
			// its send, at a terminal's start, or by the store), so it holds no rounding. One the store
			// answered, a leg that started or a command still owed an answer keeps it (#4313).
			if (attempted && !answered && !legStarted)
				if ((await readAwaitingAnswer(storeDB, order.uuid).catch(() => null))?.length === 0)
					await resolveCompletionAttempt(storeDB, order.uuid).catch(() => undefined);
			setPressing(false);
		}
	}, [
		unansweredCommand,
		confirm,
		format,
		entryAppliedMinor,
		tiles,
		actionCtx,
		actionActor,
		ctx,
		balanceMinor,
		deviceTransport,
		reachable,
		blockIfDegraded,
		land,
		closeSale,
		dp,
		enteredLegMinor,
		entryMinor,
		cartConfig,
		method,
		writeLedgerChanges,
		order,
		recordManualPayment,
		gateway,
		settledOrderStatus,
		fields,
		fieldValues,
		remember,
		saveState,
		bindingStatus,
		split,
		splitting,
		fixedAmount,
		state.readerId,
		state.readerFieldValues,
		payload.id,
		payload.number,
		service,
		store,
		currency,
		wpCredentials,
		t,
		tiles,
		liveRows,
	]);
	const zeroBalance = balanceMinor === 0 && !unansweredAttempt && !terminalLeg;
	const onRefusal = React.useCallback(
		(sentence: string) => logger.info(sentence, { showToast: true, context: orderContext }),
		[orderContext]
	);
	const storedValuePay = useStoredValuePay({
		contract: storedValueContract,
		runtime: ctx.runtime,
		storeDB,
		http,
		order,
		latestPayload: () => order.getLatest().payload,
		orderId: payload.id ?? null,
		online: reachable,
		zeroBalance,
		rows,
		hasLiveLeg: liveRows.length > 0,
		quote: storedValue?.quote ?? null,
		requote: () => storedValue?.check() ?? Promise.resolve(null),
		onRefusal,
		onConfirmed: async (remaining, refresh) => {
			const latest = order.getLatest().payload;
			if (
				refresh === 'refreshed' &&
				remaining.trim() &&
				Number.isFinite(Number(remaining)) &&
				toMinor(remaining, dp) === 0 &&
				toMinor(derive(latest.total, readLedger(latest.meta_data), methods, { dp }).balance, dp) ===
					0
			) {
				confirmedZero.current = true;
				try {
					return await runPress();
				} finally {
					confirmedZero.current = false;
				}
			}
			storedValue?.clear();
			splitting.leave({ type: 'back' });
			setTenderMethod(order.uuid, null);
		},
	});
	const takeTender = React.useCallback(
		() =>
			exclusive('takeTender', async () => {
				if (!zeroBalance && storedValue) {
					if (!(balanceMinor > 0 && storedValuePay?.canPay)) return;
					if (blockIfDegraded('process-payment', { orderId: order.uuid })) return;
					// The debit takes money: the commit's own guards refuse it first, with no write (#4067).
					const sent = storedValuePay.sales.find(({ state }) => state === 'sent')?.body.redeem;
					const amountMinor = toMinor(storedValue.quote?.applied ?? sent ?? '0', dp);
					try {
						const outcome = await commitSale(
							{ ...ctx, actionCtx, actionActor, dp },
							{
								order,
								methodId: method?.id ?? null,
								bindingStatus: bindingStatus === 'unknown' ? 'none' : bindingStatus,
								reachable,
								amounts: {
									kind: 'entry',
									expectedBalanceMinor: balanceMinor,
									captureMode: method?.capture.mode ?? null,
									amountMinor,
									tenderedMinor: amountMinor,
									reachable,
								},
							},
							async () => true
						);
						if (!isActionRefusal(outcome)) return storedValuePay.pay();
						if (!outcome.deny.presented) onRefusal(refusalText(outcome.deny, actionCtx.t));
					} catch (error) {
						if (!(error instanceof RegisterSessionRequiredError)) throw error;
						onRefusal(t('pos_checkout.open_register_first'));
					}
					return;
				}
				// Till tenders use the local balance; store checkout and the Legacy pay page use the store total.
				if (storedValuePay && !(await storedValuePay.ready())) {
					onRefusal(t('pos_checkout.stored_value_still_checking'));
					return;
				}
				await runPress();
			}),
		[
			exclusive,
			zeroBalance,
			storedValuePay,
			onRefusal,
			t,
			storedValue,
			balanceMinor,
			blockIfDegraded,
			runPress,
			dp,
			ctx,
			actionCtx,
			actionActor,
			order,
			method,
			bindingStatus,
			reachable,
		]
	);
	const retryCommand = React.useCallback(
		() =>
			exclusive('retryCommand', async () => {
				if (storedValuePay && !(await storedValuePay.ready())) {
					onRefusal(t('pos_checkout.stored_value_still_checking'));
					return;
				}
				await runRetry();
			}),
		[exclusive, storedValuePay, onRefusal, t, runRetry]
	);

	// A mounted tender is a checkout member: a restart restores the tender from a live ledger
	// row without Pay, and the stage derivation and the provider's hold read membership, not
	// the mount. A confirmed receipt (the phone sheet still runs this hook) is left alone.
	// Layout, not passive: a capture can land between this commit and passive effects.
	React.useLayoutEffect(() => {
		if (!getCheckoutModeSnapshot().receiptOrders.has(order.uuid)) enterCheckout(order.uuid);
	}, [order.uuid]);

	// Subscribe before receipt routing can unmount checkout; also consume a final leg on remount.
	React.useEffect(() => {
		const consumeOutcome = () => {
			const leg = service?.get(order.uuid);
			if (!leg) return;
			// The take that is still in the cashier's hands, as opposed to an outcome that
			// lands while they are watching the terminal timeline.
			const ownTake = intentRow.current === leg.intentId;
			if (ownTake && (!['idle', 'creating', 'final'].includes(leg.phase) || leg.settlement)) {
				intentRow.current = null;
			}
			const settled = leg.settlement;
			// One settlement is shown once. A rejoined leg can settle under a row id that an
			// earlier, released leg already displayed, so the key is the settlement's identity —
			// the leg's own intent, the row it ended on and the outcome — not the row id alone.
			const settlementKey = `${leg.intentId}:${leg.row.id}:${settled?.outcome ?? ''}`;
			if (!settled || displayedRow.current === settlementKey) return;
			displayedRow.current = settlementKey;
			if (settled.outcome === 'failed' && ownTake) {
				// Cashier copy only: the provider's own sentence, a known reason's translation,
				// else the refusal code's translated summary — never a raw wcpos_* identifier.
				const reason = leg.row.failure_reason ?? null;
				const knownReason = failureReasonLabel(reason, t);
				const specific =
					providerErrorMessage(leg.error) ??
					(reason && knownReason !== reason ? knownReason : undefined);
				Toast.show({
					type: 'error',
					...resolveMerchantToastText(t, {
						explicitTitle: specific,
						errorCode: ERROR_CODES.PAYMENT_TERMINAL_REFUSED,
						logMessage: t('pos_checkout.payment_not_recorded'),
					}),
				});
			}
			if (settled.outcome !== 'captured') return;

			tenderRecorded(settled.payment);
			if (!settled.saleComplete && !settled.finishingError) service?.dismiss(order.uuid);
			if (settled.saleComplete) {
				if (uiSettings.autoShowReceipt) selectReceipt(order.uuid);
				else {
					// No tab is left behind to auto-print when tapped later: the print follows now.
					finishReceipt(order.uuid);
					if (uiSettings.autoPrintReceipt) queueHeadlessPrint(order.uuid);
					leaveCheckout(order.uuid);
					setCurrentOrderID('');
					leaveHost();
				}
			}
		};
		const unsubscribe = service?.subscribe(consumeOutcome);
		consumeOutcome();
		return unsubscribe;
	}, [
		terminalLeg?.settlement,
		service,
		order.uuid,
		t,
		tenderRecorded,
		uiSettings.autoShowReceipt,
		uiSettings.autoPrintReceipt,
		setCurrentOrderID,
		leaveHost,
	]);

	const pickReader = React.useCallback(
		(id: string) => {
			if (
				selectableReaders(method, service?.readersInUse(), order.uuid).readers.some(
					(reader) => reader.id === id && reader.inUseBy === null
				)
			) {
				manuallyPickedReaderMethod.current = method?.id ?? null;
				dispatch({ type: 'pick-reader', readerId: id });
			}
		},
		[method, service, order.uuid, dispatch]
	);
	const cancelTerminalLeg = React.useCallback(() => {
		void service?.leg(order.uuid)?.cancel('cashier');
	}, [service, order.uuid]);
	const releaseTerminalLeg = React.useCallback(() => {
		void service?.leg(order.uuid)?.release();
	}, [service, order.uuid]);
	const retryTerminalCapture = React.useCallback(() => {
		void service?.leg(order.uuid)?.capture();
	}, [service, order.uuid]);
	const dismissTerminalLeg = React.useCallback(() => {
		service?.dismiss(order.uuid);
		dispatch({ type: 'set-tab', tab: 'payments' });
		dispatch({ type: 'back' });
	}, [service, order.uuid, dispatch]);
	const retryTerminalLeg = React.useCallback(() => {
		const leg = service?.get(order.uuid);
		if (!leg || leg.phase !== 'final') return;
		service?.dismiss(order.uuid);
		dispatch({ type: 'set-tab', tab: 'payments' });
		dispatch({
			type: 'pick-method',
			methodId: leg.row.method_id,
			prefillMinor: toMinor(leg.row.amount, dp),
			readerId: leg.row.provider_refs?.reader ?? leg.reader,
		});
		setTenderMethod(order.uuid, leg.row.method_id);
	}, [service, order.uuid, dp, dispatch]);

	/** §4.3: the stamp's attempt is named; a late retry of it is refused by the store. */
	const runCancelInvoice = React.useCallback(async () => {
		if (!invoiceSent) return;
		try {
			attemptRef.current = null;
			const outcome = await gateway.cancel(order, invoiceSent);
			const context = { ...orderContext, method: invoiceSent.method_id };
			if (outcome.kind === 'refused') {
				sayMoneyReport(logger, gatewayRefusal(outcome, 'cancel'), context);
				return;
			}
			if (!outcome.reopened) {
				sayMoneyReport(logger, invoiceCancelled(outcome, t), context);
				return;
			}
			logger.info(t('pos_checkout.invoice_cancelled'), {
				actor,
				...(outcome.notMirrored ? {} : { showToast: true }),
				context: {
					...orderContext,
					type: 'checkout.cancelled',
					method: invoiceSent.method_id,
					attemptId: invoiceSent.attempt_id,
					voided: 0,
				},
			});
			// The store cancelled it; only this till's copy is behind. "Try again" would 409.
			if (outcome.notMirrored)
				sayMoneyReport(
					logger,
					notMirroredReport({ kind: 'cancel' }, outcome.notMirrored.cause, t),
					orderContext
				);
		} catch (error) {
			sayMoneyReport(logger, invoiceCancelled({ thrown: error }, t), orderContext);
		}
	}, [gateway, invoiceSent, order, orderContext, actor, t]);
	const cancelInvoice = React.useCallback(
		() => exclusive('cancelInvoice', runCancelInvoice),
		[exclusive, runCancelInvoice]
	);

	const runClear = React.useCallback(async () => {
		if (!unansweredAttempt) return;
		const confirmed = await confirm({
			title: t('pos_checkout.clear_attempt_title'),
			body: t('pos_checkout.clear_attempt_body'),
			action: t('pos_checkout.clear_attempt'),
			destructive: true,
			testID: 'checkout-clear-attempt',
		}).catch(() => false);
		if (!confirmed) return;
		const { id: attemptId, methodId: method } = unansweredAttempt;
		const context = { ...orderContext, attemptId, method };
		try {
			attemptRef.current = null;
			const outcome = await gateway.clear(order, unansweredAttempt);
			if (outcome.kind === 'refused') {
				sayMoneyReport(logger, clearFailure(outcome, t), context);
				return;
			}
			// Covered first: a covered sale can sit in an open status, and "open for payment" there
			// invites a second tender. A missing or garbled balance is not covered.
			const balance = Number(outcome.order.balance || NaN);
			const said =
				Number.isFinite(balance) && toMinor(balance, dp) === 0
					? t('pos_checkout.attempt_cleared_covered')
					: outcome.reopened
						? t('pos_checkout.attempt_cleared_reopened')
						: t('pos_checkout.attempt_cleared');
			logger.info(said, { actor, showToast: true, context });
		} catch (error) {
			sayMoneyReport(logger, clearFailure({ thrown: error }, t), context);
		}
	}, [gateway, unansweredAttempt, confirm, order, orderContext, actor, dp, t]);
	const clearAttempt = React.useCallback(
		() => exclusive('clearAttempt', runClear),
		[exclusive, runClear]
	);

	/** The void and what it says, shared by both cancels: false unless every named leg is voided. */
	async function voidAndReport(paymentIds?: string[]) {
		let outcome: Parameters<typeof voidReport>[0];
		try {
			// A payment the store has not answered yet is not the till's to cancel: read when confirmed.
			const owed = (await readAwaitingAnswer(storeDB, order.uuid)).flatMap(({ row }) => row ?? []);
			const named = owed.filter(
				({ id }) => !paymentIds?.every((other) => !samePaymentId(other, id))
			);
			if (
				named.length === 0 &&
				rows.some(
					(row) =>
						(!paymentIds || paymentIds.includes(row.id)) &&
						(isOfflineDeviceAuthorization(row) ||
							(!online && row.capture_mode === 'device' && isLivePaymentStatus(row.status)))
				)
			) {
				logger.info(t('pos_checkout.device_void_needs_settlement'), {
					showToast: true,
					context: orderContext,
				});
				return false;
			}
			// The poster journals the void as sent before it posts: this press, not unanswered.
			setPressing(true);
			outcome =
				named.length > 0
					? { kind: online ? 'unanswered' : 'offline', paymentIds: named.map(({ id }) => id) }
					: await voidPayments(order, paymentIds);
			for (const row of 'rows' in outcome ? outcome.rows : []) paymentVoided(row);
		} catch (thrown) {
			outcome = { thrown };
		} finally {
			setPressing(false);
		}
		for (const report of voidReport(outcome, t)) sayMoneyReport(logger, report, orderContext);
		if (!('rows' in outcome)) return false;
		const { rows: voided } = outcome;
		// A named payment the void did not match was not cancelled.
		if (paymentIds?.some((id) => !voided.some((row) => samePaymentId(row.id, id)))) return false;
		return outcome.failed.length > 0 ? false : voided.length;
	}

	const runCancelPayment = React.useCallback(async () => {
		if (service?.get(order.uuid) && service.get(order.uuid)?.phase !== 'final') return;
		const voided = await voidAndReport();
		if (voided === false) return;
		logger.info(`Sale ${order.uuid} cancelled`, {
			actor,
			context: { ...orderContext, type: 'checkout.cancelled', voided },
		});
		splitting.leave({ type: 'reset' });
		setTenderMethod(order.uuid, null);
		leaveCheckout(order.uuid);
		leaveHost('cart');
	}, [order, leaveHost, voidAndReport, service, splitting, actor, orderContext]);
	const cancelPayment = React.useCallback(
		() => exclusive('cancelPayment', runCancelPayment),
		[exclusive, runCancelPayment]
	);
	/** One recorded payment, after the cancel question: the sale stays, its units are unpaid again. */
	async function cancelOne(paymentId: string) {
		const row = liveRows.find(({ id }) => id === paymentId);
		if (!row || (service?.get(order.uuid) && service.get(order.uuid)?.phase !== 'final')) return;
		const amount = format(Number(row.amount));
		const title = byId.get(row.method_id)?.title ?? row.method_id;
		const confirmed = await confirm({
			title: t('pos_checkout.cancel_payment_question'),
			// The same line the whole-order cancel lists for this leg.
			body: retainedRows.some(({ id }) => id === paymentId)
				? t('pos_checkout.refund_on_method', { amount, title })
				: row.kind === 'cash' && row.capture_mode !== 'server'
					? t('pos_checkout.return_cash', { amount })
					: t('pos_checkout.void_on_method', { amount, title }),
			action: t('pos_checkout.cancel_payment'),
			destructive: true,
			testID: 'checkout-cancel-one',
		}).catch(() => false);
		if (!confirmed || (await voidAndReport([paymentId])) === false) return;
		await paymentCancelled(paymentId);
	}
	const cancelOnePayment = (paymentId: string) =>
		exclusive('cancelPayment', () => cancelOne(paymentId));

	return React.useMemo(
		() => ({
			terminal: {
				rememberedReaderId: remembered,
				rememberReader: remember,
				bootstrapReader,
				deviceTransport,
				pickTransport,
				deviceReady,
				readers,
				lockToDefault,
				pickReader,
				cancelTerminalLeg,
				releaseTerminalLeg,
				retryTerminalCapture,
				dismissTerminalLeg,
				retryTerminalLeg,
			},
			commands: {
				dispatch,
				pickMethod,
				takeTender,
				cancelPayment,
				cancelOnePayment,
				setFieldValues,
				cancelInvoice,
				clearAttempt,
				retryCommand,
			},
			terminalLeg,
			// In percent entry the state keeps the typed share; the money is `entryAppliedMinor`.
			state:
				percentMinor !== null || entryMinor === state.entryMinor ? state : { ...state, entryMinor },
			dp,
			totalMinor,
			paidMinor,
			balanceMinor,
			figures,
			planLabel,
			split,
			discountMinor: toMinor(payload.discount_total ?? '0', dp),
			rows,
			liveRows,
			retainedRows,
			hasLiveTerminalLeg: Boolean(terminalLeg && terminalLeg.phase !== 'final'),
			hasLiveLeg: liveRows.length > 0,
			online,
			// A sent, unanswered command offers no tile and no close: only Try again.
			tiles: unansweredCommand ? [] : tiles,
			byId,
			legacyMethods,
			method,
			busy,
			running: confirming ? null : running,
			saveState,
			fieldValues,
			fieldErrors,
			storedValue: storedValue &&
				storedValuePay && {
					...storedValue,
					sales: storedValuePay.sales,
					returnSale: storedValuePay.returnSale,
				},
			storedValuePay,
			invoiceSent,
			unansweredAttempt,
			unansweredCommand,
			commandSending,
			confirmDialog,
		}),
		[
			split,
			payload.discount_total,
			figures,
			planLabel,
			remembered,
			remember,
			terminalLeg,
			bootstrapReader,
			deviceTransport,
			pickTransport,
			deviceReady,
			readers,
			lockToDefault,
			pickReader,
			cancelTerminalLeg,
			releaseTerminalLeg,
			retryTerminalCapture,
			dismissTerminalLeg,
			retryTerminalLeg,
			state,
			entryMinor,
			percentMinor,
			dispatch,
			dp,
			totalMinor,
			paidMinor,
			balanceMinor,
			rows,
			liveRows,
			retainedRows,
			online,
			tiles,
			byId,
			legacyMethods,
			method,
			busy,
			running,
			confirming,
			saveState,
			pickMethod,
			takeTender,
			cancelPayment,
			cancelOnePayment,
			fieldValues,
			setFieldValues,
			fieldErrors,
			storedValue,
			storedValuePay,
			invoiceSent,
			cancelInvoice,
			unansweredAttempt,
			clearAttempt,
			unansweredCommand,
			commandSending,
			retryCommand,
			confirmDialog,
		]
	);
}
