import { log } from '@wcpos/utils/logger';

import { orderStoredValue, type OrderStoredValueEntry, storeHeldOf } from './order-stored-value';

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

it('storeHeldOf is undefined for no entries', () => {
	expect(storeHeldOf([], 2)).toBeUndefined();
});

it('held codes are lower-cased and amounts summed', () => {
	expect(storeHeldOf([sc, pw], 2)).toEqual({
		couponCodes: new Set(['k7m2']),
		totalReduction: '50.00',
	});
});
