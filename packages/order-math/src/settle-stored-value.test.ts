import { createCartConfig } from './config';
import { settleAggregate, settleCart } from './settle';

import type { CouponContext } from './types';

const config = createCartConfig({
	rates: [],
	allRates: [],
	calcTaxes: false,
	pricesIncludeTax: false,
	taxRoundAtSubtotal: false,
	dp: 2,
	shippingTaxClass: '',
	taxClassSlugs: [],
	calcDiscountsSequentially: false,
});
const line = (product_id: number, subtotal: string) => ({
	product_id,
	quantity: 1,
	subtotal,
	total: subtotal,
});
const edited = { line_items: [line(1, '40'), line(2, '20')], total: '10.00' };
const sc = {
	id: 419,
	code: 'K7M2',
	discount: '20.00',
	discount_tax: '0.00',
	meta_data: [{ key: 'source', value: 'store' }],
};
const percent = { code: 'ten' };
const coupons: CouponContext = {
	coupons: new Map([['ten', { code: 'ten', discount_type: 'percent', amount: '10' }]]),
	productCategories: new Map(),
};
const held = (totalReduction: string, ...codes: string[]) => ({
	totalReduction,
	couponCodes: new Set(codes),
});

it('SC line keeps its stored figures and comes off the total', () => {
	const result = settleCart({ ...edited, coupon_lines: [sc, percent] }, config, {
		coupons,
		storeHeld: held('20.00', 'k7m2'),
	});
	expect(result).toMatchObject({
		ok: true,
		patch: { discount_total: '26.00', total: '34.00' },
		totals: { discount_total: '26.00', total: '34.00' },
	});
	if (result.ok)
		expect(result.patch.coupon_lines?.find((line) => line.code === sc.code)).toEqual(sc);
	const taxed = { ...sc, discount: '18.00', discount_tax: '2.00' };
	expect(
		settleCart({ ...edited, coupon_lines: [taxed] }, config, { storeHeld: held('20.00', 'k7m2') })
	).toMatchObject({
		ok: true,
		patch: { discount_total: '18.00', discount_tax: '2.00', total: '40.00', total_tax: '0' },
	});
});

it('SC line keeps its stored figures on an aggregate settle', () => {
	const snapshot = {
		...edited,
		coupon_lines: [{ ...sc, discount: '18.00', discount_tax: '2.00' }],
	};
	const result = settleAggregate(snapshot, config, { storeHeld: held('20.00', 'k7m2') });
	expect(result.patch).toMatchObject({
		discount_total: '18.00',
		discount_tax: '2.00',
		total: '40.00',
	});
	expect(result.patch).not.toHaveProperty('coupon_lines');
});

it('PW reduction survives an aggregate settle', () => {
	expect(settleAggregate(edited, config, { storeHeld: held('30.00') })).toMatchObject({
		changed: true,
		patch: { total: '30.00' },
		totals: { total: '30.00' },
	});
});

it('PW reduction survives a coupon settle', () => {
	expect(
		settleCart({ ...edited, coupon_lines: [percent] }, config, {
			coupons,
			storeHeld: held('30.00'),
		})
	).toMatchObject({
		ok: true,
		patch: { total: '24.00', discount_total: '6', coupon_lines: [{ code: 'ten', discount: '6' }] },
	});
});

it('both redeems, unchanged order, no change', () => {
	const snapshot = {
		...edited,
		coupon_lines: [sc],
		discount_total: '20.00',
		discount_tax: '0.00',
		shipping_total: '0.00',
		shipping_tax: '0.00',
		cart_tax: '0.00',
		total_tax: '0.00',
		tax_lines: [],
	};
	expect(settleCart(snapshot, config, { storeHeld: held('50.00', 'k7m2') })).toMatchObject({
		ok: true,
		changed: false,
		patch: { total: '10.00' },
	});
});

it('total never goes below zero', () => {
	const options = { coupons, storeHeld: held('70.00') };
	expect(settleAggregate(edited, config, options).patch.total).toBe('0.00');
	expect(settleCart({ ...edited, coupon_lines: [percent] }, config, options)).toMatchObject({
		ok: true,
		patch: { total: '0.00' },
	});
});

it('no stored value, same output', () => {
	const snapshot = { ...edited, coupon_lines: [percent] };
	const storeHeld = held('0.00');
	expect(settleCart(snapshot, config, { coupons, storeHeld })).toEqual(
		settleCart(snapshot, config, { coupons })
	);
	expect(settleAggregate(snapshot, config, { storeHeld })).toEqual(
		settleAggregate(snapshot, config)
	);
});
