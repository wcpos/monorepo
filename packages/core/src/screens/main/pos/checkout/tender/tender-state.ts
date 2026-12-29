import type { DeclaredValues, PaymentTransport } from '@wcpos/order-math';

export type TenderTab = 'payments' | 'legacy';
export type TenderView = 'select' | 'amount' | 'cancel';
export type TenderLineId = string | number;

export type TenderPlan =
	| { kind: 'even'; ways: number; from: number }
	| { kind: 'fixed'; firstMinor: number; title: string | null; thenWays?: number; from: number }
	| {
			kind: 'items';
			units: Record<TenderLineId, number>;
			firstMinor: number;
			ways: number;
			from: number;
	  };

export interface TenderState {
	tab: TenderTab;
	view: TenderView;
	/** Method id being tendered; null in the 'select' and 'cancel' views. */
	methodId: string | null;
	readerId: string | null;
	transport: PaymentTransport | null;
	/** Keypad entry in minor units. */
	entryMinor: number;
	/** False until the cashier has touched the keypad since the entry was pre-filled. */
	entryDirty: boolean;
	plan: TenderPlan | null;
	/** `Share` is choosing how many ways THIS payment's picked lines are shared. */
	shareOpen: boolean;
	extraMinor: number | null;
	entryMode: 'money' | 'percent';
	/** A percent chip set the entry: the next digit replaces its number instead of adding to it (#4326). */
	percentFromChip: boolean;
	pickerOpen: boolean;
	doneOpen: boolean;
	/** A tick is for one press; never carried to the next leg or sale (#3992: a carried tick would key the next sale as MOTO). */
	readerFieldValues: DeclaredValues;
}

/** '0'..'9' plus the two edit keys. There is deliberately no decimal key: digits shift in from the right. */
export type TenderKey =
	'0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | 'clear' | 'backspace';

export type TenderAction =
	| { type: 'set-tab'; tab: TenderTab }
	| {
			type: 'pick-method';
			methodId: string;
			prefillMinor: number;
			readerId: string | null;
	  }
	| { type: 'pick-transport'; transport: PaymentTransport }
	| { type: 'pick-reader'; readerId: string | null }
	| { type: 'tender-started' }
	| { type: 'set-reader-fields'; values: DeclaredValues }
	| { type: 'key'; key: TenderKey }
	| { type: 'set-entry'; minor: number }
	| { type: 'balance-changed'; balanceMinor: number }
	/**
	 * A figure in money, taken exactly: it switches "+ amount" and a percent entry off. A quick-cash
	 * tile, a gift card's quote, and The rest over a percent.
	 */
	| { type: 'quick-tender'; minor: number }
	/** The picks (checkout store) changed: they are the entry again until typed over. `picking`: an item is still picked. */
	| { type: 'picks-changed'; picking: boolean }
	| { type: 'arm-extra' }
	| { type: 'set-entry-mode'; mode: 'money' | 'percent' }
	| { type: 'toggle-picker' }
	| { type: 'toggle-done' }
	| { type: 'toggle-share' }
	| { type: 'back' }
	| {
			type: 'tender-recorded';
			/** The legs the plan has taken (`rowsSince`). */
			rowsSinceFrom: { minor: number; title: string }[];
			/** The order's balance once this row counts, so the next leg can be pre-typed. */
			balanceMinor: number;
	  }
	| { type: 'set-plan'; plan: TenderPlan; balanceMinor: number }
	/** `keepSplit`: `Change split` drops the plan but leaves the Split chip on. */
	| { type: 'clear-plan'; balanceMinor: number; keepSplit?: true; keepPicks?: true }
	| { type: 'arm-custom' }
	| { type: 'request-cancel' }
	| { type: 'reset' };
/** The picks and the Split chip live in the checkout store; the flow's dispatch routes these there. */
export type TenderFlowAction =
	TenderAction | { type: 'pick-units'; lineId: TenderLineId; units: number } | { type: 'split-on' };
/** $9,999,999.99 at two decimals — a till will never legitimately take more, and it stops a stuck key running the display off the screen. */
export const MAX_TENDER_MINOR = 999999999;
/** There is no decimal key: a cashier after 12.5 % types 1, 2, 5, and 125 would take the whole rest. */
const MAX_PERCENT = 100;
const emptyPickedEntry = {
	extraMinor: null,
	entryMode: 'money' as const,
	percentFromChip: false,
	pickerOpen: false,
	doneOpen: false,
	shareOpen: false,
};
export const initialTenderState: TenderState = {
	...emptyPickedEntry,
	tab: 'payments',
	view: 'select',
	methodId: null,
	readerId: null,
	transport: null,
	entryMinor: 0,
	entryDirty: false,
	plan: null,
	readerFieldValues: {},
};

/**
 * Reducer init. An order whose method the checkout store already holds — a URL seed, or a
 * tab the cashier is coming back to — reopens its keypad prefilled with the balance, exactly
 * as a tap on that tile would. Everything else starts from scratch.
 */
export function initTenderState({
	methodId,
	balanceMinor,
}: {
	methodId: string | null;
	balanceMinor: number;
}): TenderState {
	if (!methodId) return initialTenderState;
	return { ...initialTenderState, view: 'amount', methodId, entryMinor: balanceMinor };
}

export function tenderReducer(state: TenderState, action: TenderAction): TenderState {
	switch (action.type) {
		case 'set-tab':
			return { ...state, tab: action.tab };
		case 'pick-method':
			return {
				...state,
				view: 'amount',
				methodId: action.methodId,
				readerId: action.readerId,
				transport: null,
				// The prefill is money: a percent entry stays as it is (#4331).
				entryMinor:
					state.entryDirty || state.entryMode === 'percent'
						? state.entryMinor
						: action.prefillMinor,
				entryDirty: state.entryDirty,
				readerFieldValues: {},
			};
		case 'pick-transport':
			return { ...state, transport: action.transport };
		case 'pick-reader':
			return {
				...state,
				readerId: action.readerId,
				readerFieldValues: action.readerId === state.readerId ? state.readerFieldValues : {},
			};
		case 'set-reader-fields':
			return { ...state, readerFieldValues: action.values };
		case 'picks-changed':
			// Picking is a different way to build the payment: a percent share ends, and the typed
			// share is cleared with it so it can never be read back as money (Greptile on #3412).
			return {
				...state,
				entryDirty: false,
				entryMode: 'money',
				entryMinor: state.entryMode === 'percent' ? 0 : state.entryMinor,
				// With nothing picked there is no "+ amount" chip to see or switch off (#4332).
				extraMinor: action.picking ? state.extraMinor : null,
			};
		case 'arm-extra':
			return state.view === 'amount'
				? { ...state, extraMinor: 0, entryMinor: 0, entryDirty: false }
				: state;
		case 'set-entry-mode':
			return {
				...state,
				entryMode: action.mode,
				percentFromChip: false,
				entryMinor: 0,
				entryDirty: false,
			};
		case 'toggle-picker':
			return { ...state, pickerOpen: !state.pickerOpen };
		case 'toggle-done':
			return { ...state, doneOpen: !state.doneOpen };
		case 'toggle-share':
			return { ...state, shareOpen: !state.shareOpen };
		case 'key': {
			if (state.view !== 'amount') {
				return state;
			}
			const field = state.extraMinor !== null ? 'extraMinor' : 'entryMinor';
			const current = state.extraMinor ?? state.entryMinor;
			const edited = { ...state, entryDirty: true, percentFromChip: false };
			if (action.key === 'backspace') {
				return { ...edited, [field]: Math.floor(current / 10) };
			}
			if (action.key === 'clear') {
				return { ...edited, [field]: 0 };
			}
			const digit = Number(action.key);
			const percentTyped = field === 'entryMinor' && state.entryMode === 'percent';
			if (!state.entryDirty || (percentTyped && state.percentFromChip)) {
				return { ...edited, [field]: digit };
			}
			const entryMinor = current * 10 + digit;
			const limit = percentTyped ? MAX_PERCENT : MAX_TENDER_MINOR;
			return entryMinor > limit ? state : { ...edited, [field]: entryMinor };
		}
		case 'set-entry':
			return {
				...state,
				[state.extraMinor !== null ? 'extraMinor' : 'entryMinor']: Math.max(
					0,
					Math.min(action.minor, MAX_TENDER_MINOR)
				),
				entryDirty: true,
				percentFromChip: state.entryMode === 'percent' && state.extraMinor === null,
			};
		case 'balance-changed':
			return !state.entryDirty &&
				state.plan === null &&
				state.extraMinor === null &&
				state.entryMode === 'money' &&
				state.view === 'amount'
				? { ...state, entryMinor: action.balanceMinor }
				: state;
		case 'quick-tender':
			return {
				...state,
				extraMinor: null,
				entryMode: 'money',
				entryMinor: Math.max(0, Math.min(action.minor, MAX_TENDER_MINOR)),
				entryDirty: true,
			};
		case 'tender-started':
			// A leg is being recorded: the method stays chosen for the next one; the entry
			// clears until `tender-recorded` pre-types the next planned leg.
			return {
				...state,
				...emptyPickedEntry,
				entryMinor: 0,
				entryDirty: false,
				readerFieldValues: {},
			};
		case 'back':
			return {
				...state,
				...emptyPickedEntry,
				view: 'select',
				methodId: null,
				readerId: null,
				transport: null,
				entryMinor: 0,
				entryDirty: false,
				readerFieldValues: {},
			};
		case 'tender-recorded': {
			// The method stays chosen for the next leg (the selector is always on screen now);
			// the entry pre-types the next planned leg, or the balance when no plan is left.
			const plan = activePlan(state.plan, action.rowsSinceFrom.length, action.balanceMinor);
			const entryMinor = plan
				? planLegs(plan, action.rowsSinceFrom, action.balanceMinor).thisPaymentMinor
				: action.balanceMinor;
			return {
				...state,
				view: state.methodId ? 'amount' : 'select',
				extraMinor: null,
				entryMode: 'money',
				shareOpen: false,
				entryMinor,
				entryDirty: false,
			};
		}
		case 'set-plan':
			return {
				...state,
				...emptyPickedEntry,
				plan: action.plan,
				entryMinor:
					state.view === 'amount'
						? planLegs(action.plan, [], action.balanceMinor).thisPaymentMinor
						: state.entryMode === 'percent'
							? 0 // Never read as money (#4335).
							: state.entryMinor,
				entryDirty: state.view !== 'amount' && state.entryMode === 'money' && state.entryDirty,
			};
		case 'clear-plan':
		case 'arm-custom':
			return {
				...state,
				...emptyPickedEntry,
				plan: null,
				view: action.type === 'arm-custom' ? 'amount' : state.view,
				entryMinor: action.type === 'clear-plan' ? action.balanceMinor : 0,
				entryDirty: false,
			};
		case 'request-cancel':
			return { ...state, view: 'cancel' };
		case 'reset':
			return initialTenderState;
	}
}
/**
 * What the leg applies to the order. Cash may be tendered above the balance;
 * the excess is change, never an overpayment on the order.
 */
export function appliedMinor(entryMinor: number, balanceMinor: number): number {
	return Math.max(0, Math.min(entryMinor, balanceMinor));
}
/** Change handed back. Zero for any tender whose method cannot give change. */
export function changeMinor(
	entryMinor: number,
	appliedAmountMinor: number,
	givesChange: boolean
): number {
	return givesChange ? Math.max(0, entryMinor - appliedAmountMinor) : 0;
}
/**
 * Quick tendered amounts under a cash keypad: the balance itself, then the next
 * whole 5, 10 and 50 above it. Deduped, ascending, never below the balance.
 * The caller supplies those major-unit steps already scaled to minor units.
 */
export function quickTenderedAmounts(
	balanceMinor: number,
	stepsMinor: readonly number[]
): number[] {
	if (balanceMinor === 0) {
		return [];
	}

	const amounts = new Set<number>([balanceMinor]);
	for (const stepMinor of stepsMinor) {
		if (stepMinor <= 0) continue;
		const remainder = balanceMinor % stepMinor;
		amounts.add(remainder === 0 ? balanceMinor : balanceMinor + stepMinor - remainder);
	}
	return [...amounts].sort((left, right) => left - right);
}
/**
 * Even split shares. Returns the next tender's share, rounded half-up to the
 * minor unit; the last leg remains whatever balance is left.
 */
export function evenSplitShareMinor(balanceMinor: number, ways: number): number {
	if (ways < 2) {
		return balanceMinor;
	}
	const wholeShare = Math.floor(balanceMinor / ways);
	const remainder = balanceMinor % ways;
	return wholeShare + (remainder * 2 >= ways ? 1 : 0);
}

/** Floor each unit's share; the line's last unit carries the remainder cents. */
export function unitsMinor(lineTotalMinor: number, quantity: number, units: number): number {
	if (quantity <= 0) return 0;
	const clamped = Math.max(0, Math.min(units, quantity));
	return clamped === quantity ? lineTotalMinor : clamped * Math.floor(lineTotalMinor / quantity);
}

/** Round a percentage half-up to minor units, never outside the remaining balance. */
export function percentOfMinor(balanceMinor: number, percent: number): number {
	return Math.max(0, Math.min(balanceMinor, Math.round((balanceMinor * percent) / 100)));
}

/** Picking every unpaid unit carries any stray rounding cents into the last payment. */
export function heroForPicked(
	pickedMinor: number,
	balanceMinor: number,
	allUnpaidPicked: boolean
): number {
	return allUnpaidPicked ? balanceMinor : pickedMinor;
}

/** Sum live payment allocations and list each contributing method once in ledger order. */
export function paidUnitsByLine(
	allocations: Record<string, Record<TenderLineId, number>>,
	liveRows: { id: string; title: string }[]
): Record<TenderLineId, { units: number; methods: string[] }> {
	const paid = new Map<TenderLineId, { units: number; methods: string[] }>();
	for (const row of liveRows) {
		for (const [id, units] of Object.entries(allocations[row.id] ?? {})) {
			const line = paid.get(id) ?? { units: 0, methods: [] };
			line.units += units;
			if (!line.methods.includes(row.title)) line.methods.push(row.title);
			paid.set(id, line);
		}
	}
	return Object.fromEntries(paid);
}

/** Completion is derived from payment rows, never an extra counter in the reducer. */
export function activePlan(
	plan: TenderPlan | null,
	taken: number,
	balanceMinor: number
): TenderPlan | null {
	if (!plan || balanceMinor === 0) return null;
	if (
		plan.kind !== 'items' &&
		taken >= (plan.kind === 'even' ? plan.ways : 1 + (plan.thenWays ?? 1))
	)
		return null;
	return plan;
}

export interface PlanLeg {
	minor: number;
	state: 'done' | 'now' | 'todo' | 'rest';
	title?: string;
}

/** Label pieces stay untranslated here; the flow supplies localized copy and item names. */
export function planLegs(
	plan: TenderPlan,
	rowsSinceFrom: { minor: number; title: string }[],
	balanceMinor: number
) {
	const taken = rowsSinceFrom.length;
	const legs: PlanLeg[] = rowsSinceFrom.map((row) => ({ ...row, state: 'done' }));
	const groupPaid = rowsSinceFrom.reduce((sum, row) => sum + row.minor, 0);
	const groupLeft =
		plan.kind === 'items'
			? Math.min(balanceMinor, Math.max(0, plan.firstMinor - groupPaid))
			: balanceMinor;
	const rest = plan.kind === 'items' && groupLeft === 0;
	const ways = plan.kind === 'fixed' ? 1 + (plan.thenWays ?? 1) : Math.max(plan.ways, taken + 1);
	const firstFixed = plan.kind === 'fixed' && taken === 0;
	const left = firstFixed || rest ? 1 : Math.max(1, ways - taken);
	const amount = rest ? balanceMinor : groupLeft;
	const each =
		plan.kind === 'fixed' && taken === 0
			? Math.min(plan.firstMinor, balanceMinor)
			: evenSplitShareMinor(amount, left);
	let remaining = amount;
	for (let i = 0; i < left; i++) {
		const minor = Math.min(remaining, i === left - 1 && !firstFixed ? remaining : each);
		legs.push({ minor, state: i === 0 ? 'now' : 'todo' });
		remaining -= minor;
	}
	if (firstFixed && remaining > 0) {
		const thenWays = plan.thenWays ?? 1;
		const share = evenSplitShareMinor(remaining, thenWays);
		for (let i = 0; i < thenWays; i++) {
			const minor = Math.min(remaining, i === thenWays - 1 ? remaining : share);
			legs.push({ minor, state: 'todo' });
			remaining -= minor;
		}
	}
	if (plan.kind === 'items' && !rest && balanceMinor > groupLeft)
		legs.push({ minor: balanceMinor - groupLeft, state: 'rest' });
	const title = plan.kind === 'fixed' && taken === 0 ? plan.title : null;
	return { legs, thisPaymentMinor: each, label: { n: taken + 1, ways, rest, title } };
}
