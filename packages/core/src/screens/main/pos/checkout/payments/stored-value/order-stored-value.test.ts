import { log } from '@wcpos/utils/logger';
import { readStoredValueSales } from '@wcpos/query/store-local';

import {
	markStoredValuePaying,
	orderStoredValue,
	type OrderStoredValueEntry,
	storedValueLocks,
	storedValueUnsettled,
	storeHeldOf,
} from './order-stored-value';

jest.mock('@wcpos/query/store-local', () => ({ readStoredValueSales: jest.fn() }));

const sc: OrderStoredValueEntry = {
	extension: 'storeapps/smart-coupons',
	order_shape: 'coupon_line',
	kind: 'coupon',
	line_id: '419',
	code: 'K7M2',
	display: 'Store credit',
	amount: '20.00',
};
const pw: OrderStoredValueEntry = {
	extension: 'pimwick/pw-gift-cards',
	order_shape: 'reduces_total',
	kind: 'pw_gift_card',
	line_id: '418',
	code: 'H3TB',
	display: 'Gift card',
	amount: '30.00',
};

it('parses both shapes', () => {
	expect(orderStoredValue({ stored_value: [sc, pw] })).toEqual([sc, pw]);
});

it('malformed entries are dropped', () => {
	const malformed = [
		null,
		...Object.keys(sc).map((field) => ({ ...sc, [field]: 1 })),
		{ ...sc, order_shape: 'payment' },
		...['-1', '1e1', '', '1.2.3'].map((amount) => ({ ...pw, amount })),
	];
	expect(orderStoredValue({ stored_value: [sc, ...malformed, pw] })).toEqual([sc, pw]);
	expect(log.warn).toHaveBeenCalledTimes(malformed.length);
});

it('missing field is empty', () => {
	expect(orderStoredValue({})).toEqual([]);
	expect(orderStoredValue({ stored_value: sc })).toEqual([]);
});

it('storedValueLocks: money fields lock, a note does not, no entry never locks', () => {
	const basis = { key: '_woocommerce_pos_tax_based_on', value: 'billing' };
	const exempt = { key: 'is_vat_exempt', value: 'yes' };
	const meta_data = [basis, exempt];
	const held = { status: 'pos-open', stored_value: [sc], meta_data };
	for (const patch of [
		...[
			'line_items',
			'fee_lines',
			'shipping_lines',
			'coupon_lines',
			'currency',
			'customer_id',
			'billing',
			'shipping',
			'prices_include_tax',
			'discount_total',
			'total',
		].map((key) => ({ [key]: null })),
		{ meta_data: [basis] },
		{ meta_data: [exempt] },
	]) {
		expect(storedValueLocks(held, patch)).toBe(true);
		expect(storedValueLocks({ status: 'pos-open', meta_data }, patch)).toBe(false);
	}
	for (const patch of [
		{ customer_note: 'Deliver' },
		{ status: 'on-hold' },
		{ meta_data: [...meta_data, { key: 'custom', value: 'ok' }] },
	]) {
		expect(storedValueLocks(held, patch)).toBe(false);
	}
});

it('storedValueLocks: a completed or closed order never locks', () => {
	for (const status of ['completed', 'cancelled']) {
		for (const patch of [{ billing: { country: 'GB' } }, { currency: 'EUR' }]) {
			expect(storedValueLocks({ status, stored_value: [pw] }, patch)).toBe(false);
			expect(storedValueLocks({ status }, patch, true)).toBe(false);
		}
	}
});

it('storedValueLocks: an unsettled sale locks money fields without an entry, a note still passes', () => {
	const payload = { status: 'pos-open' };
	expect(storedValueLocks(payload, { currency: 'EUR' }, true)).toBe(true);
	expect(storedValueLocks(payload, { customer_note: 'Collect' }, true)).toBe(false);
});

it('storedValueUnsettled: sent, confirmed-unreflected and a failed read are unsettled; confirmed-reflected and none are not', async () => {
	const read = jest.mocked(readStoredValueSales);
	const db = {} as Parameters<typeof readStoredValueSales>[0];
	const check = () => storedValueUnsettled(db, 'target', { stored_value: [pw] });
	for (const [state, lineId, expected] of [
		['sent', null, true],
		['confirmed', sc.line_id, true],
		['confirmed', pw.line_id, false],
	] as const) {
		read.mockResolvedValueOnce([{ state, lineId }] as never);
		await expect(check()).resolves.toBe(expected);
	}
	read.mockRejectedValueOnce(new Error('read failed')).mockResolvedValueOnce([]);
	await expect(check()).resolves.toBe(true);
	await expect(check()).resolves.toBe(false);
	expect(read).toHaveBeenCalledWith(db, 'target');
});

it('a paying order is unsettled without reading the sales doc; release clears it', async () => {
	const read = jest.mocked(readStoredValueSales).mockClear().mockResolvedValue([]);
	const db = {} as Parameters<typeof readStoredValueSales>[0];
	const release = markStoredValuePaying('target');
	try {
		await expect(storedValueUnsettled(db, 'target', {})).resolves.toBe(true);
		expect(read).not.toHaveBeenCalled();
	} finally {
		release();
	}
	await expect(storedValueUnsettled(db, 'target', {})).resolves.toBe(false);
	expect(read).toHaveBeenCalledWith(db, 'target');
});

it('storeHeldOf is undefined for no entries', () => {
	expect(storeHeldOf([], 2)).toBeUndefined();
});

it('held codes are lower-cased and amounts summed', () => {
	expect(storeHeldOf([sc, pw], 2)).toEqual({
		couponCodes: new Set(['k7m2']),
		totalReduction: '50.00',
	});
});
