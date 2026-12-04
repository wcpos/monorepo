import { taxExemptRowState } from './tax-exempt-row';

import type { OrderPayload } from '../../../commands/cart-config-for-order';
import type { CurrentOrderRecord } from '../../../contexts/current-order';

const record = { uuid: 'order-1' } as CurrentOrderRecord;
const ledger = (status: string) => [
	{
		key: '_wcpos_payments',
		value: { schema: 1, payments: [{ id: 'leg', status, amount: '10', refunded_amount: '0' }] },
	},
];
function readers(overrides: Record<string, unknown> = {}) {
	return {
		serverOwnsMoney: () => false,
		orderSaveState: () => null,
		inCheckout: () => false,
		configForOrder: () => ({ pricesIncludeTax: false }) as never,
		...overrides,
	};
}
const state = (
	payload: OrderPayload,
	overrides = {},
	storeReachable = true,
	wcVersion = '11.3.0',
	storeCalculated?: ReadonlyMap<string, string>
) =>
	taxExemptRowState(
		{ status: 'pos-open', total: '10', ...payload },
		record,
		readers(overrides),
		2,
		storeReachable,
		wcVersion,
		storeCalculated
	);
const couponed = { coupon_lines: [{ code: 'save10' }] } as OrderPayload;

const credit = { coupon_lines: [{ code: 'credit' }] };
const declared = new Map([['credit', 'smart_coupon']]);
const owned = { serverOwnsMoney: () => true };
const paymentLock = { disabled: true, reason: 'payment' };

it('T6.1 a declared credit under in-memory ownership leaves the row enabled', () => {
	expect(state(credit, owned, true, '11.3.0', declared).disabled).toBe(false);
});

it('T6.3 a captured payment locks a declared-credit order as any server-owned order', () => {
	const partial = { ...credit, status: 'pos-partial', meta_data: ledger('captured'), total: '20' };
	expect(state(partial, owned, true, '11.3.0', declared)).toMatchObject(paymentLock);
});

it('T6.7 a core coupon under ownership still asks to finish the payment', () => {
	expect(state(couponed, owned, true, '11.3.0', declared)).toMatchObject(paymentLock);
});

it.each([undefined, new Map()])(
	'T6.8 with no declaration the row locks exactly as before',
	(map) => {
		expect(state(credit, owned, true, '11.3.0', map)).toMatchObject(paymentLock);
	}
);

it('T6.10 checkout locks a declared-credit order; backing out of Pay enables it', () => {
	let inCheckout = true;
	const locks = { ...owned, inCheckout: () => inCheckout };
	expect(state(credit, locks, true, '11.3.0', declared)).toMatchObject(paymentLock);
	inCheckout = false;
	expect(state(credit, locks, true, '11.3.0', declared).disabled).toBe(false);
});

it('hides the row on a store whose prices include tax', () => {
	expect(state({}, { configForOrder: () => ({ pricesIncludeTax: true }) as never }).hidden).toBe(
		true
	);
	expect(state({}).hidden).toBe(false);
});

it('is enabled on an open order, a couponed one with the store reachable, and an uncouponed one without', () => {
	const enabled = { hidden: false, disabled: false, reason: undefined };
	expect(state({})).toEqual(enabled);
	expect(state(couponed)).toEqual(enabled);
	expect(state({}, {}, false)).toEqual(enabled);
});

it('asks for a reopen on an order that is not open', () => {
	expect(state({ status: 'completed' }, {}, false)).toEqual({
		hidden: false,
		disabled: true,
		reason: 'reopen',
	});
});

it('asks for the store on a couponed order when the store is unreachable', () => {
	expect(state(couponed, {}, false)).toMatchObject({
		disabled: true,
		reason: 'offline',
	});
	// A removed coupon (tombstone) is not a coupon.
	expect(state({ coupon_lines: [{ code: null }] } as OrderPayload, {}, false).disabled).toBe(false);
	// A quick discount replays locally; it needs no store.
	const quick = {
		coupon_lines: [
			{
				code: 'pos-discount',
				meta_data: [
					{ key: '_wcpos_quick_discount', value: { discount_type: 'percent', amount: '10' } },
				],
			},
		],
	} as unknown as OrderPayload;
	expect(state(quick, {}, false).disabled).toBe(false);
});

it.each([
	['in checkout', {}, { inCheckout: () => true }],
	['a live payment leg', { meta_data: ledger('pending') }, {}],
	['a rejected save', {}, { orderSaveState: () => ({ kind: 'rejected' }) }],
	['in-memory server ownership', {}, { serverOwnsMoney: () => true }],
] as [string, OrderPayload, object][])(
	'asks to finish the payment when %s',
	(_, payload, overrides) => {
		expect(state(payload, overrides)).toMatchObject({
			disabled: true,
			reason: 'payment',
		});
	}
);

it('stays enabled on a temporary order and under the durable money-owner hint', () => {
	const temporary = { ...record, isNew: true } as CurrentOrderRecord;
	expect(
		taxExemptRowState({ status: 'pos-open', total: '0' }, temporary, readers(), 2, true).disabled
	).toBe(false);
	expect(state({ meta_data: [{ key: '_wcpos_money_owner_hint', value: 'server' }] }).disabled).toBe(
		false
	);
});

it('needs WooCommerce 11.3 to turn the exemption on over a coupon, never to turn it off', () => {
	expect(state(couponed, {}, true, '11.2.0')).toMatchObject({
		disabled: true,
		reason: 'wc_version',
	});
	expect(state(couponed, {}, true, '11.3.0').disabled).toBe(false);
	expect(state({}, {}, true, '11.2.0').disabled).toBe(false);
	const exempt = {
		...couponed,
		meta_data: [{ key: 'is_vat_exempt', value: 'yes' }],
	} as OrderPayload;
	expect(state(exempt, {}, true, '11.2.0').disabled).toBe(false);
});
