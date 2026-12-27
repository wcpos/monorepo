import { tenderFigures } from './tender-figures';
import { splitWith } from './tender-figures.test-utils';
import {
	activePlan,
	appliedMinor,
	changeMinor,
	evenSplitShareMinor,
	heroForPicked,
	initialTenderState,
	initTenderState,
	MAX_TENDER_MINOR,
	paidUnitsByLine,
	percentOfMinor,
	planLegs,
	quickTenderedAmounts,
	tenderReducer,
	unitsMinor,
} from './tender-state';

import type { TenderAction, TenderKey, TenderState } from './tender-state';

describe('balance follow', () => {
	const fresh = initTenderState({ methodId: 'cash', balanceMinor: 4950 });
	const change = { type: 'balance-changed', balanceMinor: 1950 } as const;
	it('balance-changed follows an untouched entry', () => {
		expect(tenderReducer(fresh, change)).toEqual({ ...fresh, entryMinor: 1950 });
		for (const state of [
			initialTenderState,
			tenderReducer(fresh, { type: 'set-entry-mode', mode: 'percent' }),
		]) {
			expect(tenderReducer(state, change)).toBe(state);
		}
	});
	it('balance-changed keeps a typed entry', () => {
		const state = tenderReducer(fresh, { type: 'set-entry', minor: 2000 });
		expect(tenderReducer(state, change)).toBe(state);
	});
	it('balance-changed keeps a plan or extra', () => {
		const plan = tenderReducer(fresh, {
			type: 'set-plan',
			plan: { kind: 'even', ways: 2, from: 0 },
			balanceMinor: 4950,
		});
		const extra = tenderReducer(fresh, { type: 'arm-extra' });
		for (const state of [plan, extra]) expect(tenderReducer(state, change)).toBe(state);
	});
});

describe('split V1 money rules', () => {
	it.each([
		[2000, 4, 1, 500],
		[2000, 4, 4, 2000],
		[1000, 3, 1, 333],
		[1000, 3, 2, 666],
		[1000, 3, 3, 1000],
		[1000, 3, -1, 0],
		[1000, 3, 4, 1000],
		[1000, 0, 1, 0],
		[1000, -1, 1, 0],
	])('prices %i minor / %i quantity × %i units as %i', (total, quantity, units, want) => {
		expect(unitsMinor(total, quantity, units)).toBe(want);
	});
	it.each([
		[18250, 25, 4563],
		[18250, -1, 0],
		[18250, 120, 18250],
		[0, 25, 0],
	])('rounds and clamps %i minor × %i percent to %i', (balance, percent, want) => {
		expect(percentOfMinor(balance, percent)).toBe(want);
	});
	it.each([
		[true, 3202],
		[false, 3200],
	])('carries rounding only on the last picks (%s)', (all, want) => {
		expect(heroForPicked(3200, 3202, all)).toBe(want);
	});
	it('plans a first amount followed by three equal shares, then replans short legs', () => {
		const plan = { kind: 'fixed' as const, firstMinor: 2000, thenWays: 3, title: null, from: 0 };
		const figures = planLegs(plan, [], 18250);
		expect(figures.legs.map(({ minor }) => minor)).toEqual([2000, 5417, 5417, 5416]);
		expect(figures.label.ways).toBe(4);
		expect(
			planLegs(plan, [{ minor: 2000, title: 'Cash' }], 16250).legs.map(({ minor }) => minor)
		).toEqual([2000, 5417, 5417, 5416]);
		expect(planLegs(plan, [{ minor: 1000, title: 'Cash' }], 17250).thisPaymentMinor).toBe(5750);
		expect(activePlan(plan, 3, 5416)).toBe(plan);
		expect(activePlan(plan, 4, 1)).toBeNull();
	});
	it('sums only live allocations and deduplicates methods in ledger order', () => {
		expect(
			paidUnitsByLine(
				{
					second: { lemonade: 2 },
					gone: { lemonade: 4 },
					first: { lemonade: 1 },
					card: { burger: 1, lemonade: 1 },
				},
				[
					{ id: 'first', title: 'Cash' },
					{ id: 'second', title: 'Cash' },
					{ id: 'unallocated', title: 'Other' },
				]
			)
		).toEqual({ lemonade: { units: 3, methods: ['Cash'] } });
		expect(
			paidUnitsByLine({ b: { lemonade: 1 }, a: { lemonade: 2 } }, [
				{ id: 'a', title: 'Card' },
				{ id: 'b', title: 'Cash' },
			])
		).toEqual({ lemonade: { units: 3, methods: ['Card', 'Cash'] } });
	});
});

describe('split V1 entry', () => {
	const fresh = {
		extraMinor: null,
		entryMode: 'money',
		pickerOpen: false,
		doneOpen: false,
	};
	const state: TenderState = {
		...initialTenderState,
		view: 'amount',
		entryMinor: 500,
	};
	it('starts empty; changed picks (the checkout store) are the entry again until typed over', () => {
		expect(initialTenderState).toMatchObject(fresh);
		expect(initialTenderState).not.toHaveProperty('picked');
		expect(initialTenderState).not.toHaveProperty('splitOn');
		const typed = { ...state, entryDirty: true };
		expect(tenderReducer(typed, { type: 'picks-changed', picking: true })).toEqual({
			...typed,
			entryDirty: false,
		});
	});
	it('arms only in amount view and edits the extra without changing the picked subtotal', () => {
		for (const view of ['select', 'cancel'] as const) {
			const other = { ...state, view };
			expect(tenderReducer(other, { type: 'arm-extra' })).toBe(other);
		}
		const armed = tenderReducer({ ...state, entryDirty: true }, { type: 'arm-extra' });
		expect(armed).toMatchObject({ extraMinor: 0, entryMinor: 0, entryDirty: false });
		const first = tenderReducer({ ...armed, entryMinor: 500 }, { type: 'key', key: '5' });
		const second = tenderReducer(first, { type: 'key', key: '0' });
		expect(second).toMatchObject({ extraMinor: 50, entryMinor: 500, entryDirty: true });
		expect(tenderReducer(second, { type: 'key', key: 'backspace' })).toMatchObject({
			extraMinor: 5,
			entryMinor: 500,
		});
		expect(tenderReducer(second, { type: 'key', key: 'clear' })).toMatchObject({
			extraMinor: 0,
			entryMinor: 500,
		});
		const capped = tenderReducer(second, { type: 'set-entry', minor: MAX_TENDER_MINOR + 1 });
		expect(capped).toMatchObject({ extraMinor: MAX_TENDER_MINOR, entryMinor: 500 });
		expect(tenderReducer(capped, { type: 'key', key: '9' })).toBe(capped);
		expect(tenderReducer(second, { type: 'set-entry', minor: -1 })).toMatchObject({
			extraMinor: 0,
			entryMinor: 500,
		});
	});
	it('switches entry modes and toggles the disclosures', () => {
		const percent = tenderReducer(
			{ ...state, entryDirty: true },
			{ type: 'set-entry-mode', mode: 'percent' }
		);
		expect(percent).toMatchObject({ entryMode: 'percent', entryMinor: 0, entryDirty: false });
		expect(tenderReducer(percent, { type: 'set-entry-mode', mode: 'money' }).entryMode).toBe(
			'money'
		);
		for (const type of ['toggle-picker', 'toggle-done'] as const) {
			const key = type === 'toggle-picker' ? 'pickerOpen' : 'doneOpen';
			const open = tenderReducer(state, { type });
			expect(open[key]).toBe(true);
			expect(tenderReducer(open, { type })[key]).toBe(false);
		}
	});
	// wcpos/monorepo#4324: there is no decimal key, so 12.5 % typed as 1, 2, 5 must not become 125.
	const percentEntry = tenderReducer(state, { type: 'set-entry-mode', mode: 'percent' });
	const typeKeys = (from: TenderState, keys: string) =>
		[...keys].reduce(
			(next, key) => tenderReducer(next, { type: 'key', key: key as TenderKey }),
			from
		);
	it.each([
		['125', 12],
		['100', 100],
		['101', 10],
		['1000', 100],
		['999', 99],
	])('a typed percent never passes 100: %s leaves %i', (keys, want) => {
		expect(typeKeys(percentEntry, keys)).toMatchObject({ entryMode: 'percent', entryMinor: want });
	});
	it('a digit that would pass 100 percent returns the same state, and the entry stays editable', () => {
		const twelve = typeKeys(percentEntry, '12');
		const refused = typeKeys(twelve, '5');
		expect(refused).toBe(twelve);
		const one = tenderReducer(refused, { type: 'key', key: 'backspace' });
		expect(one.entryMinor).toBe(1);
		expect(typeKeys(one, '5').entryMinor).toBe(15);
	});
	const setEntry = (from: TenderState, minor: number) =>
		tenderReducer(from, { type: 'set-entry', minor });
	it.each([
		[50, '30', 30],
		[25, '3', 3],
		[10, '0', 0],
		[20, '125', 12],
		[50, '100', 100],
	])(
		'the first digit after the %i percent chip replaces its number (#4326): %s leaves %i',
		(chip, keys, want) => {
			expect(typeKeys(setEntry(percentEntry, chip), keys)).toMatchObject({
				entryMode: 'percent',
				entryMinor: want,
			});
		}
	);
	it('a method chosen after a percent chip keeps the next digit replacing it (#4326)', () => {
		const picked = tenderReducer(setEntry(percentEntry, 25), {
			type: 'pick-method',
			methodId: 'pos_cash',
			prefillMinor: 9295,
			readerId: null,
		});
		expect(typeKeys(picked, '30')).toMatchObject({ entryMode: 'percent', entryMinor: 30 });
	});
	it('backspace and C edit the chip number, and the next digit adds to what is left (#4326)', () => {
		const chosen = setEntry(percentEntry, 50);
		const five = tenderReducer(chosen, { type: 'key', key: 'backspace' });
		expect(five.entryMinor).toBe(5);
		expect(typeKeys(five, '0').entryMinor).toBe(50);
		const cleared = tenderReducer(chosen, { type: 'key', key: 'clear' });
		expect(cleared.entryMinor).toBe(0);
		expect(typeKeys(cleared, '3').entryMinor).toBe(3);
	});
	it('a percent typed by hand is never replaced by a digit past 100 (#4326)', () => {
		const fifty = typeKeys(percentEntry, '50');
		expect(fifty.entryMinor).toBe(50);
		expect(typeKeys(fifty, '3')).toBe(fifty);
	});
	it('a chip tapped again after digits is replaced again (#4326)', () => {
		const three = typeKeys(setEntry(percentEntry, 50), '3');
		expect(typeKeys(setEntry(three, 25), '4').entryMinor).toBe(4);
	});
	it('a digit after a money figure still adds to it (#4326)', () => {
		expect(typeKeys(setEntry(state, 2000), '5')).toMatchObject({
			entryMode: 'money',
			entryMinor: 20005,
		});
	});
	it('the percent limit leaves a money entry and "+ amount" alone', () => {
		const money = tenderReducer(percentEntry, { type: 'set-entry-mode', mode: 'money' });
		expect(typeKeys(money, '125')).toMatchObject({ entryMode: 'money', entryMinor: 125 });
		const armed = tenderReducer(tenderReducer(state, { type: 'arm-extra' }), {
			type: 'set-entry-mode',
			mode: 'percent',
		});
		expect(typeKeys(armed, '125')).toMatchObject({
			entryMode: 'percent',
			extraMinor: 125,
			entryMinor: 0,
		});
	});
	it.each<TenderAction>([
		{ type: 'tender-started' },
		{ type: 'set-plan', plan: { kind: 'even', ways: 2, from: 0 }, balanceMinor: 1000 },
		{ type: 'clear-plan', balanceMinor: 1000 },
		{ type: 'arm-custom' },
		{ type: 'back' },
		{ type: 'reset' },
		{ type: 'tender-recorded', rowsSinceFrom: [], balanceMinor: 1000 },
	])('clears the new entry state on $type', (action) => {
		const next = tenderReducer(
			{ ...state, extraMinor: 100, entryMode: 'percent', pickerOpen: true, doneOpen: true },
			action
		);
		expect(next).toMatchObject({
			...fresh,
			...(action.type === 'tender-recorded' ? { pickerOpen: true, doneOpen: true } : {}),
		});
	});
});

describe('tenderReducer', () => {
	it('picks-changed ends percent entry and makes the picks the entry again (Codex on #3412)', () => {
		const percent = tenderReducer(
			{ ...initialTenderState, view: 'amount', entryDirty: true },
			{ type: 'set-entry-mode', mode: 'percent' }
		);
		const typed = tenderReducer(percent, { type: 'set-entry', minor: 50 });
		expect(tenderReducer(typed, { type: 'picks-changed', picking: true })).toMatchObject({
			entryMode: 'money',
			entryDirty: false,
			// The typed 50 % never becomes $0.50 once the picks are gone (Greptile on #3412).
			entryMinor: 0,
		});
	});
	it('+ amount ends with the last picked item, and stays while one is picked (#4332)', () => {
		const opened = initTenderState({ methodId: 'cash', balanceMinor: 9295 });
		const type = (from: TenderState, keys: TenderKey[]) =>
			keys.reduce((state, key) => tenderReducer(state, { type: 'key', key }), from);
		const extra = type(tenderReducer(opened, { type: 'arm-extra' }), ['1', '2', '5']);
		expect(extra.extraMinor).toBe(125);
		// One of two items removed: the extra stays.
		expect(tenderReducer(extra, { type: 'picks-changed', picking: true }).extraMinor).toBe(125);
		// The last one removed: it is off, and the keys reach the entry again.
		const none = tenderReducer(extra, { type: 'picks-changed', picking: false });
		expect(none.extraMinor).toBeNull();
		const percent = tenderReducer(none, { type: 'set-entry-mode', mode: 'percent' });
		expect(type(percent, ['1', '2', '5'])).toMatchObject({ extraMinor: null, entryMinor: 12 });
	});
	const percentTapped = { type: 'set-entry-mode', mode: 'percent' } as const;
	it.each<[string, TenderAction[], Partial<TenderState>, number | null]>([
		['an untouched percent', [percentTapped], { entryMode: 'percent', entryMinor: 0 }, 0],
		[
			'a 25 percent chip',
			[percentTapped, { type: 'set-entry', minor: 25 }],
			{ entryMode: 'percent', entryMinor: 25 },
			2324,
		],
		['an untouched money entry', [], { entryMode: 'money', entryMinor: 9295 }, null],
	])('a method chosen over %s: the prefill is money (#4331)', (_, actions, entry, percentMinor) => {
		const state = tenderReducer(actions.reduce(tenderReducer, initialTenderState), {
			type: 'pick-method',
			methodId: 'pos_cash',
			prefillMinor: 9295,
			readerId: null,
		});
		expect(state).toMatchObject(entry);
		const split = splitWith();
		expect(
			tenderFigures({ dp: 2, balanceMinor: 9295, rows: [], method: null, state, split })
		).toMatchObject({ percentMinor });
	});
	it('replaces the pre-fill on the first digit, then shifts later digits in from the right', () => {
		const picked = tenderReducer(initialTenderState, {
			type: 'pick-method',
			readerId: null,
			methodId: 'cash',
			prefillMinor: 4295,
		});

		const firstDigit = tenderReducer(picked, { type: 'key', key: '5' });
		const secondDigit = tenderReducer(firstDigit, { type: 'key', key: '0' });

		expect(firstDigit).toMatchObject({ entryMinor: 5, entryDirty: true });
		expect(secondDigit).toMatchObject({ entryMinor: 50, entryDirty: true });
	});

	it('returns the same state when another digit would exceed the tender cap', () => {
		const atCap = tenderReducer(
			{ ...initialTenderState, view: 'amount' },
			{ type: 'set-entry', minor: MAX_TENDER_MINOR }
		);

		expect(tenderReducer(atCap, { type: 'key', key: '9' })).toBe(atCap);
	});

	it('backspaces and clears keypad entries', () => {
		const state = {
			...initialTenderState,
			view: 'amount' as const,
			methodId: 'cash',
			entryMinor: 4295,
		};

		expect(tenderReducer(state, { type: 'key', key: 'backspace' })).toMatchObject({
			entryMinor: 429,
			entryDirty: true,
		});
		expect(tenderReducer(state, { type: 'key', key: 'clear' })).toMatchObject({
			entryMinor: 0,
			entryDirty: true,
		});
	});

	it('ignores keypad input outside the amount view', () => {
		expect(tenderReducer(initialTenderState, { type: 'key', key: '5' })).toBe(initialTenderState);
	});

	it('clamps quick-entry amounts and marks them dirty', () => {
		expect(tenderReducer(initialTenderState, { type: 'set-entry', minor: -1 })).toMatchObject({
			entryMinor: 0,
			entryDirty: true,
		});
		expect(
			tenderReducer(initialTenderState, {
				type: 'set-entry',
				minor: MAX_TENDER_MINOR + 1,
			})
		).toMatchObject({ entryMinor: MAX_TENDER_MINOR, entryDirty: true });
	});
});

describe('initTenderState', () => {
	it('starts from scratch without a stored method', () => {
		expect(initTenderState({ methodId: null, balanceMinor: 1234 })).toBe(initialTenderState);
	});
	it('reopens the keypad for a stored method with the balance prefilled', () => {
		expect(initTenderState({ methodId: 'pos_cash', balanceMinor: 1234 })).toEqual({
			...initialTenderState,
			view: 'amount',
			methodId: 'pos_cash',
			entryMinor: 1234,
		});
	});
});

describe('tender money helpers', () => {
	it('caps a cash overtender at the balance and returns the excess as change', () => {
		const applied = appliedMinor(5000, 4295);

		expect(applied).toBe(4295);
		expect(changeMinor(5000, applied, true)).toBe(705);
	});

	it('applies a card partial without change', () => {
		const applied = appliedMinor(2000, 4295);

		expect(applied).toBe(2000);
		expect(changeMinor(2000, applied, false)).toBe(0);
	});

	it('dedupes and sorts rounded quick amounts without duplicating a whole step', () => {
		expect(quickTenderedAmounts(4295, [500, 1000, 5000])).toEqual([4295, 4500, 5000]);
		expect(quickTenderedAmounts(5000, [500, 1000, 5000])).toEqual([5000]);
	});

	it('offers no quick amounts for a zero balance', () => {
		expect(quickTenderedAmounts(0, [500, 1000, 5000])).toEqual([]);
	});

	it('rounds even split shares half-up in minor units', () => {
		expect(evenSplitShareMinor(4295, 2)).toBe(2148);
		expect(evenSplitShareMinor(0, 3)).toBe(0);
		expect(evenSplitShareMinor(4295, 1)).toBe(4295);
	});
});

it('carries and changes the reader; starting clears entry but preserves the split plan', () => {
	const picked = tenderReducer(initialTenderState, {
		type: 'pick-method',
		methodId: 'terminal',
		prefillMinor: 500,
		readerId: 'a',
	});
	expect(picked.readerId).toBe('a');
	const changed = tenderReducer(picked, { type: 'pick-reader', readerId: 'b' });
	expect(changed.readerId).toBe('b');
	const started = tenderReducer(
		{ ...changed, plan: { kind: 'even', ways: 2, from: 0 } },
		{ type: 'tender-started' }
	);
	// Starting a leg keeps the method and reader for the next one; only the entry clears.
	expect(started).toMatchObject({
		view: 'amount',
		methodId: 'terminal',
		readerId: 'b',
		entryMinor: 0,
		entryDirty: false,
		plan: { kind: 'even', ways: 2, from: 0 },
	});
	for (const type of ['back', 'reset'] as const) {
		expect(tenderReducer(changed, { type }).readerId).toBeNull();
	}
	// A recorded leg keeps the method and reader for the next leg.
	expect(
		tenderReducer(changed, { type: 'tender-recorded', rowsSinceFrom: [], balanceMinor: 1000 })
			.readerId
	).toBe(changed.readerId);
});

it('keeps the chosen transport with the keypad and clears it when going back', () => {
	const chosen = tenderReducer(initialTenderState, {
		type: 'pick-transport',
		transport: 'tap_to_pay',
	});
	expect(chosen.transport).toBe('tap_to_pay');
	expect(tenderReducer(chosen, { type: 'back' }).transport).toBeNull();
});

it('sets, clears and arms plans', () => {
	const state = { ...initialTenderState, view: 'amount' as const };
	const set = tenderReducer(state, {
		type: 'set-plan',
		plan: { kind: 'even', ways: 3, from: 1 },
		balanceMinor: 1000,
	});
	expect(set).toMatchObject({ entryMinor: 333, entryDirty: false });
	// The Split chip off (or Change split): the plan goes, nothing taken is touched.
	for (const keepSplit of [undefined, true] as const)
		expect(tenderReducer(set, { type: 'clear-plan', balanceMinor: 1000, keepSplit })).toMatchObject(
			{ plan: null, entryMinor: 1000 }
		);
	expect(tenderReducer(set, { type: 'arm-custom' })).toMatchObject({
		plan: null,
		entryMinor: 0,
		entryDirty: false,
	});
});

const run = (from: TenderState, ...actions: TenderAction[]) => actions.reduce(tenderReducer, from);
const percentMode = { type: 'set-entry-mode', mode: 'percent' } as const;
const typedPercent = run(
	initTenderState({ methodId: 'cash', balanceMinor: 9295 }),
	percentMode,
	{ type: 'key', key: '2' },
	{ type: 'key', key: '5' }
);
it.each<[string, TenderState, number, boolean]>([
	// The keys are dead with no method chosen, so the typed percent is put there by hand.
	['no method, percent typed', { ...typedPercent, view: 'select', methodId: null }, 0, false],
	[
		'no method, percent chip',
		run(initialTenderState, percentMode, { type: 'set-entry', minor: 25 }),
		0,
		false,
	],
	[
		'no method, money typed',
		run(initialTenderState, { type: 'set-entry', minor: 2500 }),
		2500,
		true,
	],
	['method chosen, percent typed', typedPercent, 4648, false],
])('a plan never reads a percent as money (#4335): %s', (_, state, entryMinor, entryDirty) => {
	expect(state).toMatchObject({ entryMinor: entryDirty ? 2500 : 25, entryDirty: true });
	const plan = { kind: 'even', ways: 2, from: 0 } as const;
	expect(tenderReducer(state, { type: 'set-plan', plan, balanceMinor: 9295 })).toEqual({
		...state,
		entryMode: 'money',
		percentFromChip: false,
		plan,
		entryMinor,
		entryDirty,
	});
});

it('opens and closes the share choice, which a new payment or a plan closes', () => {
	const open = tenderReducer({ ...initialTenderState, view: 'amount' }, { type: 'toggle-share' });
	expect(open.shareOpen).toBe(true);
	expect(tenderReducer(open, { type: 'toggle-share' }).shareOpen).toBe(false);
	expect(tenderReducer(open, { type: 'tender-started' }).shareOpen).toBe(false);
	expect(
		tenderReducer(open, {
			type: 'set-plan',
			plan: { kind: 'items', units: { a: 2 }, firstMinor: 900, ways: 3, from: 0 },
			balanceMinor: 1000,
		})
	).toMatchObject({ shareOpen: false, entryMinor: 300 });
});

it('derives even shares again after a short leg, with the rounding on the last', () => {
	const plan = { kind: 'even' as const, ways: 3, from: 0 };
	expect(planLegs(plan, [], 1000).legs.map((l) => l.minor)).toEqual([333, 333, 334]);
	expect(planLegs(plan, [{ minor: 100, title: 'Cash' }], 900)).toMatchObject({
		thisPaymentMinor: 450,
		label: { n: 2, ways: 3 },
		legs: [
			{ minor: 100, state: 'done', title: 'Cash' },
			{ minor: 450, state: 'now' },
			{ minor: 450, state: 'todo' },
		],
	});
	expect(activePlan(plan, 3, 1)).toBeNull();
	expect(activePlan(plan, 0, 0)).toBeNull();
});

it('derives a fixed first payment and then the entire rest', () => {
	const plan = { kind: 'fixed' as const, firstMinor: 250, title: '25 %', from: 0 };
	expect(planLegs(plan, [], 1000)).toMatchObject({
		thisPaymentMinor: 250,
		label: { n: 1, ways: 2, title: '25 %' },
	});
	expect(planLegs(plan, [], 100).thisPaymentMinor).toBe(100);
	expect(planLegs(plan, [{ minor: 100, title: 'Card' }], 900)).toMatchObject({
		thisPaymentMinor: 900,
		label: { n: 2, ways: 2, title: null },
	});
	expect(activePlan(plan, 2, 10)).toBeNull();
});

it('loops item groups and keeps the group plan once it is paid', () => {
	const plan = {
		kind: 'items' as const,
		units: { 1: 1, 2: 1 },
		firstMinor: 1000,
		ways: 3,
		from: 0,
	};
	const rows = [{ minor: 100, title: 'Card' }];
	expect(planLegs(plan, rows, 1500).legs.map((l) => [l.minor, l.state])).toEqual([
		[100, 'done'],
		[450, 'now'],
		[450, 'todo'],
		[600, 'rest'],
	]);
	const state = { ...initialTenderState, plan };
	const record = (amounts: number[]) =>
		tenderReducer(state, {
			type: 'tender-recorded',
			balanceMinor: 1500 - amounts.reduce((sum, a) => sum + a, 0),
			rowsSinceFrom: amounts.map((minor) => ({
				minor,
				title: minor === 100 ? 'Card' : 'SumUp',
			})),
		});
	const done = record([100, 450, 450]);
	expect(done.plan).toEqual(plan);
	const legs = planLegs(
		plan,
		[...rows, { minor: 450, title: 'SumUp' }, { minor: 450, title: 'SumUp' }],
		600
	);
	expect(legs).toMatchObject({ thisPaymentMinor: 600, label: { rest: true } });
	expect(legs.legs.at(-1)).toMatchObject({ minor: 600, state: 'now' });
	expect(activePlan(plan, 3, 600)).toBe(plan);
	expect(planLegs(plan, [...rows, ...rows, ...rows], 1300).thisPaymentMinor).toBe(700);
});

describe('a quick-cash tile (F45)', () => {
	// The $45.00 watch picked, "+ amount" armed at $0.00, $104.00 to pay; the cashier taps $50.00.
	const amount: TenderState = {
		...initialTenderState,
		view: 'amount',
		methodId: 'pos_cash',
		entryMinor: 10400,
	};
	const armed = tenderReducer(amount, { type: 'arm-extra' });
	const figuresOf = (state: TenderState) =>
		tenderFigures({
			dp: 2,
			balanceMinor: 10400,
			rows: [],
			method: null,
			state,
			split: splitWith({
				lines: [{ id: 'l1', name: '', quantity: 1, totalMinor: 4500 }],
				picked: { l1: 1 },
			}),
		});
	it('switches + amount off and takes exactly its figure', () => {
		expect(tenderReducer(armed, { type: 'quick-tender', minor: 5000 })).toMatchObject({
			extraMinor: null,
			entryMinor: 5000,
			entryDirty: true,
		});
	});
	it("the figures take the tile's figure, not picks plus it", () => {
		expect(figuresOf(tenderReducer(armed, { type: 'quick-tender', minor: 5000 }))).toMatchObject({
			entryMinor: 5000,
			enteredLegMinor: 5000,
			afterThisPaymentMinor: 5400,
		});
		// The old path: `set-entry` while armed writes the extra, so the entry is picks + $50.00.
		expect(figuresOf(tenderReducer(armed, { type: 'set-entry', minor: 5000 }))).toMatchObject({
			entryMinor: 9500,
			enteredLegMinor: 9500,
			afterThisPaymentMinor: 900,
		});
	});
	it('over a percent entry its figure is money, never a percent (#4331)', () => {
		const opened = initTenderState({ methodId: 'pos_cash', balanceMinor: 5295 });
		const percent = tenderReducer(
			tenderReducer(opened, { type: 'set-entry-mode', mode: 'percent' }),
			{ type: 'set-entry', minor: 25 }
		);
		const figures = (state: TenderState) =>
			tenderFigures({
				dp: 2,
				balanceMinor: 5295,
				rows: [],
				method: null,
				state,
				split: splitWith(),
			});
		expect(figures(percent).percentMinor).toBe(1324);
		const taken = tenderReducer(percent, { type: 'quick-tender', minor: 5295 });
		expect(taken).toMatchObject({ entryMode: 'money', entryMinor: 5295 });
		expect(figures(taken)).toMatchObject({
			percentMinor: null,
			entryMinor: 5295,
			enteredLegMinor: 5295,
		});
	});
	it('clamps like set-entry', () => {
		const over = tenderReducer(armed, { type: 'quick-tender', minor: MAX_TENDER_MINOR + 1 });
		expect(over.entryMinor).toBe(MAX_TENDER_MINOR);
		expect(tenderReducer(armed, { type: 'quick-tender', minor: -1 }).entryMinor).toBe(0);
	});
	it('with + amount off it is the same as set-entry', () => {
		expect(tenderReducer(amount, { type: 'quick-tender', minor: 2000 })).toEqual(
			tenderReducer(amount, { type: 'set-entry', minor: 2000 })
		);
	});
});

describe('reader-scoped ticks (#3992)', () => {
	it('set-reader-fields stores the ticks; the initial state has none', () => {
		expect(initialTenderState.readerFieldValues).toEqual({});
		expect(
			tenderReducer(initialTenderState, { type: 'set-reader-fields', values: { moto: true } })
				.readerFieldValues
		).toEqual({ moto: true });
	});
	it('a tick never outlives its press', () => {
		const ticked: TenderState = {
			...initialTenderState,
			view: 'amount',
			methodId: 'stripe_terminal',
			readerId: 'r1',
			readerFieldValues: { moto: true },
		};
		const clearing: TenderAction[] = [
			{ type: 'tender-started' },
			{ type: 'pick-method', methodId: 'stripe_terminal', prefillMinor: 100, readerId: 'r1' },
			{ type: 'back' },
			{ type: 'reset' },
			{ type: 'pick-reader', readerId: 'r2' },
		];
		for (const action of clearing) {
			expect({
				action: action.type,
				values: tenderReducer(ticked, action).readerFieldValues,
			}).toEqual({ action: action.type, values: {} });
		}
		expect(
			tenderReducer(ticked, { type: 'pick-reader', readerId: 'r1' }).readerFieldValues
		).toEqual({ moto: true });
	});
});
