import {
	ACTION_BUDGET_MS,
	getActionHooks,
	getActionHookState,
	recordActionHookStrike,
	registerActionHook,
	resetActionRegistry,
} from './registry';
import {
	ACTION_EVENT_SPECS,
	ORDER_VOID_GUARD_IDS,
	REWRITABLE_PAYLOAD_KEYS,
	TENDER_GUARD_IDS,
} from './types';

import type { ActionEventSpec, ActionHook } from './types';

const pass: ActionHook<'cart.line.add'> = async (_, e, next) => next(e);
beforeEach(() => resetActionRegistry());
afterEach(() => jest.restoreAllMocks());

it('orders extensions before guards, then by order and id within each tier', () => {
	for (const tier of ['extension', 'guard'] as const) {
		for (const [id, order] of [
			['z', 1],
			['a', 1],
			['first', 0],
		] as const) {
			registerActionHook('cart.line.add', pass, { id: `${tier}.${id}`, tier, order });
		}
	}
	expect(getActionHooks('cart.line.add').map(({ id }) => id)).toEqual([
		'extension.first',
		'extension.a',
		'extension.z',
		'guard.first',
		'guard.a',
		'guard.z',
	]);
});
it('keeps snapshots stable until registration changes', () => {
	const empty = getActionHooks('cart.line.add');
	expect(getActionHooks('cart.line.add')).toBe(empty);
	registerActionHook('cart.line.add', pass, { id: 'stock.guard', tier: 'guard' });
	const registered = getActionHooks('cart.line.add');
	expect(registered).not.toBe(empty);
	expect(getActionHooks('cart.line.add')).toBe(registered);
});
it('warns and replaces duplicate ids outside production', () => {
	const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
	registerActionHook('cart.line.add', pass, { id: 'stock.guard', tier: 'guard' });
	const replacement: typeof pass = async () => ({ deny: { reasonKey: 'refused' } });
	registerActionHook('cart.line.add', replacement, { id: 'stock.guard', tier: 'guard' });
	expect(getActionHooks('cart.line.add')).toHaveLength(1);
	expect(getActionHooks('cart.line.add')[0].hook).toBe(replacement);
	expect(warn).toHaveBeenCalledTimes(1);
});
it('throws for duplicate ids in production but permits the same id on another event', () => {
	const previous = process.env.NODE_ENV;
	process.env.NODE_ENV = 'production';
	try {
		registerActionHook('cart.line.add', pass, { id: 'stock.guard', tier: 'guard' });
		registerActionHook('cart.line.update', async (_, e, next) => next(e), {
			id: 'stock.guard',
			tier: 'guard',
		});
		expect(() =>
			registerActionHook('cart.line.add', pass, { id: 'stock.guard', tier: 'guard' })
		).toThrow();
	} finally {
		process.env.NODE_ENV = previous;
	}
});
it('shares strikes by id, excludes disabled hooks and resets both registrations and strikes', () => {
	registerActionHook('cart.line.add', pass, { id: 'stock.guard', tier: 'extension' });
	const before = getActionHooks('cart.line.add');
	for (let i = 0; i < 3; i++) recordActionHookStrike('stock.guard', 'threw');
	expect(getActionHookState('stock.guard')).toEqual({ strikes: 3, disabled: true });
	expect(getActionHooks('cart.line.add')).not.toBe(before);
	expect(getActionHooks('cart.line.add')).toEqual([]);
	resetActionRegistry();
	expect(getActionHookState('stock.guard')).toEqual({ strikes: 0, disabled: false });
});

it('keeps a disabled guard in the chain', () => {
	registerActionHook('cart.line.add', pass, { id: 'stock.guard', tier: 'guard' });
	for (let i = 0; i < 3; i++) recordActionHookStrike('stock.guard', 'threw');
	expect(getActionHooks('cart.line.add').map(({ id }) => id)).toEqual(['stock.guard']);
});

it('declares each event once, and the derived exports keep the values they had as literals', () => {
	const spec = (key: 'budgetMs' | 'rewritable' | 'requiredGuards') =>
		Object.fromEntries(Object.entries(ACTION_EVENT_SPECS).map(([event, s]) => [event, s[key]]));
	const budgets = {
		'checkout.complete': 5_000,
		'cart.line.add': 1500,
		'cart.line.update': 1500,
		'cart.line.remove': 1500,
		'cart.line.split': 1500,
		'cart.coupon.apply': 1500,
		'cart.coupon.remove': 1500,
		'cart.customer.set': 1500,
		'cart.tax_exempt.set': 1500,
		'cart.order.void': 1500,
		'checkout.tender.commit': 5_000,
	};
	const rewritable = {
		'checkout.complete': [],
		'cart.line.add': ['line'],
		'cart.line.update': ['changes'],
		'cart.line.remove': [],
		'cart.line.split': [],
		'cart.coupon.apply': [],
		'cart.coupon.remove': [],
		'cart.customer.set': ['billing', 'shipping', 'taxIds'],
		'cart.tax_exempt.set': [],
		'cart.order.void': [],
		'checkout.tender.commit': [
			'amountMinor',
			'balanceMinor',
			'roundingMinor',
			'registerId',
			'sessionId',
		],
	};
	const tenderGuards = ['register.gate', 'session.gate', 'conditions.gate', 'store-credit.gate'];
	expect(spec('budgetMs')).toEqual(budgets);
	expect(ACTION_BUDGET_MS).toEqual(budgets);
	expect(spec('rewritable')).toEqual(rewritable);
	expect(REWRITABLE_PAYLOAD_KEYS).toEqual(rewritable);
	expect(TENDER_GUARD_IDS).toEqual(tenderGuards);
	expect(ORDER_VOID_GUARD_IDS).toEqual(['payments.gate']);
	expect(spec('requiredGuards')).toEqual({
		...Object.fromEntries(Object.keys(budgets).map((event) => [event, []])),
		'checkout.tender.commit': tenderGuards,
		'cart.order.void': ['payments.gate'],
	});
});
it('refuses at compile time a rewritable key that is not in the payload', () => {
	const typo = {
		budgetMs: 1500,
		// @ts-expect-error `lines` is not a key of the `cart.line.add` payload
		rewritable: ['lines'],
		requiredGuards: [],
	} satisfies ActionEventSpec<'cart.line.add'>;
	expect(typo.rewritable).toEqual(['lines']);
});
