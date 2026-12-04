import { describe, expect, it } from 'vitest';

import { classifyMoneyDivergence, compareOrderMoney } from './order-money-divergence';
import { compareOrderMoneyAtAck } from './store-calculated-coupons';

const types = new Set(['smart_coupon']);
const itemUuid = '803ad8b0-1111-4111-8111-aaaaaaaaaaaa';
const uuidMeta = (uuid: string) => ({ key: '_woocommerce_pos_uuid', value: uuid });

function sentCoupon(code = 'rr3m1') {
	return { code, discount: '0', discount_tax: '0', meta_data: [uuidMeta(`sent-${code}`)] };
}

function returnedCoupon(code = 'rr3m1', discount = '50.000000', amount = 50, id = 18) {
	const meta_data: { key: string; value: unknown }[] = [
		{ key: 'coupon_info', value: [27, code, 'smart_coupon', amount] },
		uuidMeta(`returned-${code}`),
	];
	return { code, id, discount, discount_tax: '0.000000', meta_data };
}

function afterTax() {
	return {
		pushed: {
			total: '100.00',
			total_tax: '0.00',
			discount_total: '0.00',
			discount_tax: '0.00',
			coupon_lines: [sentCoupon()],
		},
		acked: {
			total: '50.000000',
			total_tax: '0.000000',
			discount_total: '50.000000',
			discount_tax: '0.000000',
			coupon_lines: [returnedCoupon()],
		},
		storeCalculatedCouponTypes: types,
	};
}

function item(subtotal: string, subtotalTax: string, total = subtotal, totalTax = subtotalTax) {
	return {
		meta_data: [uuidMeta(itemUuid)],
		subtotal,
		subtotal_tax: subtotalTax,
		total,
		total_tax: totalTax,
		taxes: [{ id: 1, subtotal: subtotalTax, total: totalTax }],
	};
}

function beforeTax(inclusive = false) {
	const { pushed, acked } = afterTax();
	const subtotal = inclusive ? '83.333333' : '100.000000';
	const subtotalTax = inclusive ? '16.666667' : '10.000000';
	const tillTax = inclusive ? '16.67' : '10.00';
	const storeTax = inclusive ? '8.330000' : '5.000000';
	const lineTotal = inclusive ? '41.666667' : '50.000000';
	const lineTax = inclusive ? '8.333333' : '5.000000';
	return {
		pushed: {
			...pushed,
			total: inclusive ? '100.00' : '110.00',
			total_tax: tillTax,
			cart_tax: tillTax,
			line_items: [item(subtotal, subtotalTax)],
			tax_lines: [{ rate_id: 1, tax_total: tillTax }],
		},
		acked: {
			...acked,
			total: inclusive ? '50.000000' : '55.000000',
			total_tax: storeTax,
			cart_tax: storeTax,
			discount_total: inclusive ? '41.670000' : '50.000000',
			discount_tax: storeTax,
			coupon_lines: [{ ...returnedCoupon(), discount: lineTotal, discount_tax: lineTax }],
			line_items: [item(subtotal, subtotalTax, lineTotal, lineTax)],
			tax_lines: [{ rate_id: 1, tax_total: storeTax }],
		},
		storeCalculatedCouponTypes: types,
	};
}

describe('compareOrderMoneyAtAck', () => {
	it('SC1 M1: the store applies half the order total after tax', () => {
		expect(compareOrderMoneyAtAck(afterTax())).toEqual({
			kind: 'store-calculated',
			lines: [
				{
					code: 'rr3m1',
					sentDiscount: '0',
					returnedDiscount: '50.000000',
					sentDiscountTax: '0',
					returnedDiscountTax: '0.000000',
				},
			],
		});
	});

	it('SC2 M17: the credit covers the entire order', () => {
		const input = afterTax();
		input.acked.coupon_lines = [returnedCoupon('rr3m1', '100.000000', 100)];
		input.acked.total = '0.000000';
		input.acked.discount_total = '100.000000';
		expect(compareOrderMoneyAtAck(input).kind).toBe('store-calculated');
	});

	it('SC3 veto re-ack: the store removes previously applied credit', () => {
		const input = afterTax();
		input.pushed.coupon_lines = [
			{ ...sentCoupon(), discount: '50.000000', meta_data: [uuidMeta('returned-rr3m1')] },
		];
		input.pushed.total = '50.00';
		input.pushed.discount_total = '50.00';
		input.acked.coupon_lines[0]!.discount = '0.000000';
		input.acked.total = '100.000000';
		input.acked.discount_total = '0.000000';
		expect(compareOrderMoneyAtAck(input)).toMatchObject({
			kind: 'store-calculated',
			lines: [{ sentDiscount: '50.000000', returnedDiscount: '0.000000' }],
		});
	});

	it('SC4 before-tax credit at 10% tax-exclusive accounts for the line and tax changes', () => {
		expect(compareOrderMoneyAtAck(beforeTax()).kind).toBe('store-calculated');
	});

	// Patch list: before-tax tax-inclusive credit still shows the banner because Woo rounds order tax to currency precision.
	it('SC5 before-tax credit at 20% tax-inclusive leaves three cent differences', () => {
		const result = compareOrderMoneyAtAck(beforeTax(true));
		expect(result.kind).toBe('divergence');
		if (result.kind !== 'divergence') throw new Error('expected divergence');
		expect(result.divergence.fields).toEqual(
			['total_tax', 'cart_tax', 'tax_lines[1].tax_total'].map((field) => ({
				field,
				expected: '8.34',
				got: '8.33',
				decimals: 2,
			}))
		);
		expect(classifyMoneyDivergence(result.divergence.fields)).toBe('cent');
	});

	it('SC6 credit plus an unrelated 1.00 change leaves just the order total', () => {
		const input = afterTax();
		input.acked.total = '49.000000';
		const result = compareOrderMoneyAtAck(input);
		expect(result.kind).toBe('divergence');
		if (result.kind !== 'divergence') throw new Error('expected divergence');
		expect(
			result.divergence.fields.map(({ field, expected, got }) => [
				field,
				Number(expected),
				Number(got),
			])
		).toEqual([['total', 50, 49]]);
	});

	it('SC7 an undeclared type leaves the raw divergence', () => {
		const input = afterTax();
		input.acked.coupon_lines[0]!.meta_data[0]!.value = [27, 'rr3m1', 'fixed_cart', 50];
		expect(compareOrderMoneyAtAck(input)).toEqual({
			kind: 'divergence',
			divergence: compareOrderMoney(input),
		});
	});

	it('SC8 reports both declared codes in acked order', () => {
		const input = afterTax();
		input.pushed.coupon_lines = [sentCoupon('rr3b'), sentCoupon('rr3a')];
		input.acked.coupon_lines = [
			returnedCoupon('rr3a', '30.000000', 30),
			returnedCoupon('rr3b', '20.000000', 20, 19),
		];
		expect(compareOrderMoneyAtAck(input)).toEqual({
			kind: 'store-calculated',
			lines: [
				{
					code: 'rr3a',
					sentDiscount: '0',
					returnedDiscount: '30.000000',
					sentDiscountTax: '0',
					returnedDiscountTax: '0.000000',
				},
				{
					code: 'rr3b',
					sentDiscount: '0',
					returnedDiscount: '20.000000',
					sentDiscountTax: '0',
					returnedDiscountTax: '0.000000',
				},
			],
		});
	});

	it('SC9 missing or empty types leave the raw divergence', () => {
		for (const storeCalculatedCouponTypes of [null, new Set<string>()]) {
			const input = { ...afterTax(), storeCalculatedCouponTypes };
			expect(compareOrderMoneyAtAck(input)).toEqual({
				kind: 'divergence',
				divergence: compareOrderMoney(input),
			});
		}
	});

	it('SC10 no coupon_info leaves the raw divergence', () => {
		const input = afterTax();
		input.acked.coupon_lines[0]!.meta_data = [uuidMeta('returned-rr3m1')];
		expect(compareOrderMoneyAtAck(input)).toEqual({
			kind: 'divergence',
			divergence: compareOrderMoney(input),
		});
	});

	it('SC11 reads JSON-string coupon_info', () => {
		const input = afterTax();
		input.acked.coupon_lines[0]!.meta_data[0]!.value = JSON.stringify([
			27,
			'rr3m1',
			'smart_coupon',
			50,
		]);
		expect(compareOrderMoneyAtAck(input).kind).toBe('store-calculated');
	});

	it('SC12 an ambiguous pushed code leaves the raw divergence', () => {
		const input = afterTax();
		input.pushed.coupon_lines.push({ ...sentCoupon(), meta_data: [uuidMeta('another-sent-line')] });
		expect(compareOrderMoneyAtAck(input)).toEqual({
			kind: 'divergence',
			divergence: compareOrderMoney(input),
		});
	});

	it('SC13 a line moving more than the before-tax credit must remain in the divergence', () => {
		const input = beforeTax();
		input.acked.line_items[0]!.total = '49.000000';
		expect(compareOrderMoneyAtAck(input)).toMatchObject({
			kind: 'divergence',
			divergence: {
				fields: expect.arrayContaining([
					expect.objectContaining({ field: `line_items[${itemUuid}].total` }),
				]),
			},
		});
	});

	it('SC14 an ack identical to the push is clean', () => {
		const input = afterTax();
		expect(compareOrderMoneyAtAck({ ...input, acked: input.pushed })).toEqual({ kind: 'clean' });
	});

	it('SC15a a line drop without a till aggregate remains in the divergence', () => {
		const input = afterTax();
		const pushed = {
			coupon_lines: input.pushed.coupon_lines,
			line_items: [item('100.000000', '0.000000')],
		};
		const acked = {
			...input.acked,
			line_items: [item('100.000000', '0.000000', '50.000000', '0.000000')],
		};
		expect(compareOrderMoneyAtAck({ ...input, pushed, acked })).toMatchObject({
			kind: 'divergence',
			divergence: {
				fields: expect.arrayContaining([
					expect.objectContaining({ field: `line_items[${itemUuid}].total` }),
				]),
			},
		});
	});

	it('SC15b unchanged lines without a till aggregate still exempt the coupon discount', () => {
		const input = afterTax();
		const pushed = {
			coupon_lines: input.pushed.coupon_lines,
			line_items: [item('100.000000', '0.000000')],
		};
		const acked = { ...input.acked, line_items: pushed.line_items };
		acked.coupon_lines[0]!.meta_data[1] = uuidMeta('sent-rr3m1');
		expect(compareOrderMoney({ pushed, acked })?.fields).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ field: 'coupon_lines[sent-rr3m1].discount' }),
			])
		);
		expect(compareOrderMoneyAtAck({ ...input, pushed, acked }).kind).toBe('store-calculated');
	});

	it('SC16 offsetting line moves leave the raw divergence', () => {
		const { pushed, acked } = beforeTax();
		const secondUuid = '803ad8b0-1111-4111-8111-bbbbbbbbbbbb';
		pushed.line_items.push({
			...item('100.000000', '10.000000'),
			meta_data: [uuidMeta(secondUuid)],
		});
		pushed.total = '220.00';
		pushed.total_tax = '20.00';
		pushed.cart_tax = '20.00';
		pushed.tax_lines[0]!.tax_total = '20.00';
		acked.line_items = [
			item('100.000000', '10.000000', '40.000000', '4.000000'),
			{
				...item('100.000000', '10.000000', '110.000000', '11.000000'),
				meta_data: [uuidMeta(secondUuid)],
			},
		];
		acked.total = '165.000000';
		acked.total_tax = '15.000000';
		acked.cart_tax = '15.000000';
		acked.tax_lines[0]!.tax_total = '15.000000';
		expect(compareOrderMoneyAtAck({ pushed, acked, storeCalculatedCouponTypes: types })).toEqual({
			kind: 'divergence',
			divergence: compareOrderMoney({ pushed, acked }),
		});
	});

	it('SC16b a line moving against the credit leaves the raw divergence even when the gaps sum to the credit', () => {
		const { pushed, acked } = beforeTax();
		const secondUuid = '803ad8b0-1111-4111-8111-bbbbbbbbbbbb';
		const thirdUuid = '803ad8b0-1111-4111-8111-cccccccccccc';
		pushed.line_items.push(
			{ ...item('100.000000', '10.000000'), meta_data: [uuidMeta(secondUuid)] },
			{ ...item('100.000000', '10.000000'), meta_data: [uuidMeta(thirdUuid)] }
		);
		pushed.total = '330.00';
		pushed.total_tax = '30.00';
		pushed.cart_tax = '30.00';
		pushed.tax_lines[0]!.tax_total = '30.00';
		acked.line_items = [
			item('100.000000', '10.000000', '70.000000', '7.000000'),
			{
				...item('100.000000', '10.000000', '70.000000', '7.000000'),
				meta_data: [uuidMeta(secondUuid)],
			},
			{
				...item('100.000000', '10.000000', '110.000000', '11.000000'),
				meta_data: [uuidMeta(thirdUuid)],
			},
		];
		acked.total = '275.000000';
		acked.total_tax = '25.000000';
		acked.cart_tax = '25.000000';
		acked.tax_lines[0]!.tax_total = '25.000000';
		expect(compareOrderMoneyAtAck({ pushed, acked, storeCalculatedCouponTypes: types })).toEqual({
			kind: 'divergence',
			divergence: compareOrderMoney({ pushed, acked }),
		});
	});

	it('SC17 rate gaps that do not sum to the line tax gap leave the raw divergence', () => {
		const input = beforeTax();
		input.acked.line_items[0]!.taxes[0]!.total = '6.000000';
		expect(compareOrderMoneyAtAck(input)).toEqual({
			kind: 'divergence',
			divergence: compareOrderMoney(input),
		});
	});

	it('SC18 a coupon discount compared by uuid is store-calculated', () => {
		const input = afterTax();
		input.acked.coupon_lines[0]!.meta_data[1] = uuidMeta('sent-rr3m1');
		expect(compareOrderMoney(input)?.fields).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ field: 'coupon_lines[sent-rr3m1].discount' }),
			])
		);
		expect(compareOrderMoneyAtAck(input)).toEqual({
			kind: 'store-calculated',
			lines: [
				{
					code: 'rr3m1',
					sentDiscount: '0',
					returnedDiscount: '50.000000',
					sentDiscountTax: '0',
					returnedDiscountTax: '0.000000',
				},
			],
		});
	});
});
