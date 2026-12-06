import { settleAggregate, snapshotFromOrderJSON } from '@wcpos/order-math';

import { config } from '../../../../../jest/cart-write';
import { coveredPaidSale, crossesPaidBalanceBoundary, orderLocked } from './paid-balance-boundary';

import type { OrderPayload } from './cart-config-for-order';
import type { CurrentOrderRecord } from '../contexts/current-order';

it.each([
	['pos-partial', true, '4', '0', 'captured', true],
	['pos-partial', true, '2', '0', 'captured', false],
	['pos-partial', false, '4', '0', 'captured', false],
	['pos-open', true, '4', '0', 'captured', false],
	['pos-partial', true, '4', '2', 'captured', false],
	['pos-partial', true, '4', '0', 'failed', false],
])(
	'%s changed=%s paid=%s refund=%s %s → %s',
	(status, changed, amount, refund, rowStatus, expected) => {
		expect(crosses(status, !!changed, amount, refund, rowStatus)).toBe(expected);
	}
);

// ADR 0040 D6: an authorization is not money taken, so it cannot settle the cart.
it('an authorized row does not cross the boundary', () => {
	expect(crosses('pos-partial', true, '3', '0', 'authorized')).toBe(false);
	expect(crosses('pos-partial', true, '3', '0', 'captured')).toBe(true);
});

function crosses(
	status: string,
	changed: boolean,
	amount: string,
	refund: string,
	rowStatus: string
): boolean {
	const payload = {
		status,
		total: '10',
		line_items: [{ total: '3', subtotal: '3' }],
		meta_data: [
			{
				key: '_wcpos_payments',
				value: {
					schema: 1,
					payments: [{ id: 'leg', status: rowStatus, amount, refunded_amount: refund }],
				},
			},
		],
	};
	const result = {
		...settleAggregate(snapshotFromOrderJSON(payload), config),
		changed,
	};
	return crossesPaidBalanceBoundary({ payload, result, dp: 2 });
}

const declared = new Map([['credit', 'smart_coupon']]);
const hint = [{ key: '_wcpos_money_owner_hint', value: 'server' }];
const payment = (status: string, recorded_offline = false) => ({
	id: status,
	status,
	amount: '4',
	refunded_amount: '0',
	recorded_offline,
});
const ledger = (...payments: ReturnType<typeof payment>[]) => [
	{ key: '_wcpos_payments', value: { schema: 1, payments } },
];
const captured = { status: 'pos-partial', meta_data: ledger(payment('captured')) };
const offline = { meta_data: ledger(payment('authorized', true)) };
const hold = { meta_data: ledger(payment('authorized')) };
const inactive = { meta_data: ledger(payment('voided'), payment('failed')) };

it.each([
	['pos-open', '4.00', true],
	['pos-open', '4.01', false],
	['pos-partial', '4.00', false],
] as const)('coveredPaidSale: %s with 4.00 captured against %s → %s', (status, total, expected) => {
	expect(coveredPaidSale({ ...captured, status, total }, 2)).toBe(expected);
});

it.each<
	[number, string, string | null, typeof declared | undefined, OrderPayload, boolean, boolean]
>([
	[1, 'declared credit without payment', 'credit', declared, {}, true, false],
	[2, 'durable ownership only', 'credit', declared, { meta_data: hint }, false, false],
	[3, 'captured split leg', 'credit', declared, captured, true, true],
	[4, 'offline device authorization', 'credit', declared, offline, true, true],
	[5, 'online authorization hold', 'credit', declared, hold, false, true],
	[6, 'voided and failed legs', 'credit', declared, inactive, true, false],
	[7, 'ordinary percent coupon', 'ten', declared, {}, true, true],
	[8, 'no declaration map', 'credit', undefined, {}, true, true],
	[8, 'empty declaration map', 'credit', new Map(), {}, true, true],
	[9, 'removed declared coupon', null, declared, {}, true, true],
	[12, 'case-insensitive credit code', 'CREDIT', declared, {}, true, false],
])('T6.%s %s', (_, _name, code, storeCalculated, overrides, owned, expected) => {
	const payload = { status: 'pos-open', total: '10', coupon_lines: [{ code }], ...overrides };
	const record = { uuid: 'o' } as CurrentOrderRecord;
	const deps = {
		serverOwnsMoney: () => owned,
		orderSaveState: () => null,
		inCheckout: () => false,
	};
	expect(orderLocked(payload, record, deps, 2, { storeCalculated, allowDurableHint: false })).toBe(
		expected
	);
});
