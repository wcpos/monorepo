import type { PaymentRow } from '@wcpos/order-math';

import * as refundCalc from './calculate-refund';
import {
	calculateLineItemRefund,
	calculateRefundTotal,
	computeMaxRefundable,
	computeRefundAmount,
	computeRemainingFeeTotal,
	computeRemainingRefundQuantity,
	formatRefundUnitPrice,
} from './calculate-refund';

describe('calculateLineItemRefund', () => {
	it('refunds tax in proportion on a fractional line', () => {
		const result = calculateLineItemRefund({
			quantity: 1.5,
			total: '4.09',
			taxes: [{ id: 1, total: '0.86' }],
			refundQty: 0.5,
		});
		expect(result.refund_total).toBe('1.36');
		expect(result.refund_tax).toEqual([{ id: 1, refund_total: '0.29' }]);
	});

	it('refunds one unit with tax on a fractional line', () => {
		const result = calculateLineItemRefund({
			quantity: 1.5,
			total: '4.09',
			taxes: [{ id: 1, total: '0.86' }],
			refundQty: 1,
		});
		expect(result.refund_total).toBe('2.73');
		expect(result.refund_tax).toEqual([{ id: 1, refund_total: '0.57' }]);
	});

	it('refunds one unit of a fractional line in proportion', () => {
		const result = calculateLineItemRefund({
			quantity: 1.5,
			total: '4.95',
			taxes: [],
			refundQty: 1,
		});
		expect(result.refund_total).toBe('3.30');
	});

	it('refunds a fractional quantity in proportion', () => {
		const result = calculateLineItemRefund({
			quantity: 1.5,
			total: '4.95',
			taxes: [],
			refundQty: 0.5,
		});
		expect(result.refund_total).toBe('1.65');
	});

	it('a returned line (quantity −1) refunds nothing: its money went back inside the sale', () => {
		expect(
			calculateLineItemRefund({
				quantity: -1,
				total: '-4.00',
				taxes: [{ id: 1, total: '-0.40' }],
				refundQty: 1,
			})
		).toEqual({ refund_total: '0.00', refund_tax: [{ id: 1, refund_total: '0.00' }] });
	});

	it('calculates proportional refund for a single unit', () => {
		const result = calculateLineItemRefund({
			quantity: 3,
			total: '30.00',
			taxes: [{ id: 1, total: '6.00' }],
			refundQty: 1,
		});

		expect(result.refund_total).toBe('10.00');
		expect(result.refund_tax).toEqual([{ id: 1, refund_total: '2.00' }]);
	});

	it('calculates full refund when refundQty equals quantity', () => {
		const result = calculateLineItemRefund({
			quantity: 2,
			total: '25.50',
			taxes: [{ id: 1, total: '5.10' }],
			refundQty: 2,
		});

		expect(result.refund_total).toBe('25.50');
		expect(result.refund_tax).toEqual([{ id: 1, refund_total: '5.10' }]);
	});

	it('returns zeros when refundQty is 0', () => {
		const result = calculateLineItemRefund({
			quantity: 3,
			total: '30.00',
			taxes: [{ id: 1, total: '6.00' }],
			refundQty: 0,
		});

		expect(result.refund_total).toBe('0.00');
		expect(result.refund_tax).toEqual([{ id: 1, refund_total: '0.00' }]);
	});

	it('handles multiple tax rates', () => {
		const result = calculateLineItemRefund({
			quantity: 2,
			total: '20.00',
			taxes: [
				{ id: 1, total: '3.00' },
				{ id: 2, total: '1.00' },
			],
			refundQty: 1,
		});

		expect(result.refund_total).toBe('10.00');
		expect(result.refund_tax).toEqual([
			{ id: 1, refund_total: '1.50' },
			{ id: 2, refund_total: '0.50' },
		]);
	});

	it('clamps refundQty exceeding quantity to full refund', () => {
		const result = calculateLineItemRefund({
			quantity: 2,
			total: '20.00',
			taxes: [{ id: 1, total: '4.00' }],
			refundQty: 5,
		});

		expect(result.refund_total).toBe('20.00');
		expect(result.refund_tax).toEqual([{ id: 1, refund_total: '4.00' }]);
	});

	it('clamps negative refundQty to zero', () => {
		const result = calculateLineItemRefund({
			quantity: 2,
			total: '20.00',
			taxes: [{ id: 1, total: '4.00' }],
			refundQty: -3,
		});

		expect(result.refund_total).toBe('0.00');
		expect(result.refund_tax).toEqual([{ id: 1, refund_total: '0.00' }]);
	});

	it('handles zero tax', () => {
		const result = calculateLineItemRefund({
			quantity: 2,
			total: '20.00',
			taxes: [],
			refundQty: 1,
		});

		expect(result.refund_total).toBe('10.00');
		expect(result.refund_tax).toEqual([]);
	});
});

describe('calculateLineItemRefund: the last units of a line', () => {
	type Line = { quantity: number; total: string; taxes: { id: number; total: string }[] };
	const negate = (value: string) => (-Number(value)).toFixed(2);
	// Refunds the line `steps` at a time, each recorded as WooCommerce stores a refund line: a new
	// id naming the sold line, negative quantity, total and taxes.
	function refundInSteps(line: Line, steps: number[]) {
		const refunds: { total: string; line_items: object[] }[] = [];
		return steps.map((refundQty, step) => {
			const remainingQuantity = computeRemainingRefundQuantity({
				lineItemId: 81,
				quantity: line.quantity,
				refunds,
			});
			const refund = calculateLineItemRefund({
				...line,
				refundQty,
				id: 81,
				remainingQuantity,
				refunds,
			});
			const amount = refundCalc.calculateRefundTotal({
				lineItemRefunds: [refund],
				customAmount: '',
			});
			const orderTotal = (
				Number(line.total) + line.taxes.reduce((s, t) => s + Number(t.total), 0)
			).toFixed(2);
			const refundable = computeMaxRefundable(orderTotal, refunds);
			refunds.push({
				total: negate(amount),
				line_items: [
					{
						id: 500 + step,
						quantity: -refundQty,
						total: negate(refund.refund_total),
						taxes: refund.refund_tax.map((tax) => ({
							id: tax.id,
							total: negate(tax.refund_total),
						})),
						meta_data: [{ key: '_refunded_item_id', value: '81' }],
					},
				],
			});
			return { refund, amount, refundable };
		});
	}
	const sum = (values: string[]) => values.reduce((s, v) => s + Number(v), 0).toFixed(2);

	it('three single-unit refunds of 10.03 return the whole line and its tax, not 10.02', () => {
		const runs = refundInSteps(
			{ quantity: 3, total: '10.03', taxes: [{ id: 1, total: '1.00' }] },
			[1, 1, 1]
		);
		expect(runs.map((r) => r.refund.refund_total)).toEqual(['3.34', '3.34', '3.35']);
		expect(runs.map((r) => r.refund.refund_tax[0].refund_total)).toEqual(['0.33', '0.33', '0.34']);
		expect(sum(runs.map((r) => r.amount))).toBe('11.03');
		// Nothing is left refundable once the units are exhausted.
		expect(Number(runs[2].refundable) - Number(runs[2].amount)).toBeCloseTo(0, 5);
	});

	it('the last unit of 10.01 over three asks what is left (3.33), never above the refundable', () => {
		const runs = refundInSteps(
			{ quantity: 3, total: '10.01', taxes: [{ id: 1, total: '0.02' }] },
			[1, 1, 1]
		);
		expect(runs.map((r) => r.refund.refund_total)).toEqual(['3.34', '3.34', '3.33']);
		expect(runs.map((r) => r.refund.refund_tax[0].refund_total)).toEqual(['0.01', '0.01', '0.00']);
		runs.forEach((r) => expect(Number(r.amount)).toBeLessThanOrEqual(r.refundable));
		expect(sum(runs.map((r) => r.amount))).toBe('10.03');
	});

	it('a decimal quantity refunded in parts returns the whole line on its last part', () => {
		const runs = refundInSteps({ quantity: 1.5, total: '10.03', taxes: [] }, [0.5, 0.5, 0.5]);
		expect(runs.map((r) => r.refund.refund_total)).toEqual(['3.34', '3.34', '3.35']);
	});

	it('several units at once, first or last, keep their amounts where they already added up', () => {
		const line = { quantity: 3, total: '10.03', taxes: [{ id: 1, total: '1.00' }] };
		expect(refundInSteps(line, [3]).map((r) => r.refund.refund_total)).toEqual(['10.03']);
		expect(refundInSteps(line, [1, 2]).map((r) => r.refund.refund_total)).toEqual(['3.34', '6.69']);
		expect(refundInSteps(line, [2, 1]).map((r) => r.refund.refund_total)).toEqual(['6.69', '3.34']);
	});

	it('the last unit keeps its share when earlier refunds of the line differ by more than rounding', () => {
		const line = { quantity: 2, total: '20.00', taxes: [{ id: 1, total: '2.00' }], refundQty: 1 };
		const earlier = (row: object) => [
			{
				line_items: [
					{ id: 500, quantity: -1, meta_data: [{ key: '_refunded_item_id', value: '81' }], ...row },
				],
			},
		];
		// A quantity returned with no money on the line, and a line refunded for less in the admin.
		for (const row of [
			{},
			{ total: '0.00', taxes: [] },
			{ total: '-5.00', taxes: [{ id: 1, total: '-0.50' }] },
		]) {
			expect(
				calculateLineItemRefund({ ...line, id: 81, remainingQuantity: 1, refunds: earlier(row) })
			).toEqual({ refund_total: '10.00', refund_tax: [{ id: 1, refund_total: '1.00' }] });
		}
	});

	it('a cent-sized line keeps its share after a unit returned with no money', () => {
		const line = { quantity: 2, total: '0.02', taxes: [{ id: 1, total: '0.02' }], refundQty: 1 };
		for (const row of [{}, { total: '0.00', taxes: [{ id: 1, total: '0.00' }] }]) {
			const refunds = [
				{
					line_items: [
						{
							id: 500,
							quantity: -1,
							meta_data: [{ key: '_refunded_item_id', value: '81' }],
							...row,
						},
					],
				},
			];
			expect(calculateLineItemRefund({ ...line, id: 81, remainingQuantity: 1, refunds })).toEqual({
				refund_total: '0.01',
				refund_tax: [{ id: 1, refund_total: '0.01' }],
			});
		}
	});

	it('one earlier amount off its share keeps the share for the whole line, total and tax', () => {
		const line = { quantity: 3, total: '10.03', taxes: [{ id: 1, total: '1.00' }], refundQty: 1 };
		const unit = (id: number, total: string, tax: string) => ({
			line_items: [
				{
					id,
					quantity: -1,
					total,
					taxes: [{ id: 1, total: tax }],
					meta_data: [{ key: '_refunded_item_id', value: '81' }],
				},
			],
		});
		// The total matches its share but the tax does not, and the other way round.
		for (const [total, tax] of [
			['-3.34', '0.00'],
			['-3.00', '-0.33'],
		]) {
			const refunds = [unit(500, total, tax), unit(501, total, tax)];
			expect(calculateLineItemRefund({ ...line, id: 81, remainingQuantity: 1, refunds })).toEqual({
				refund_total: '3.34',
				refund_tax: [{ id: 1, refund_total: '0.33' }],
			});
		}
	});

	it('earlier refunds with no recorded total keep the share, even where the share is zero', () => {
		const line = { quantity: 3, total: '0.01', taxes: [], refundQty: 1 };
		const unit = (id: number) => ({
			line_items: [{ id, quantity: -1, meta_data: [{ key: '_refunded_item_id', value: '81' }] }],
		});
		expect(
			calculateLineItemRefund({
				...line,
				id: 81,
				remainingQuantity: 1,
				refunds: [unit(500), unit(501)],
			}).refund_total
		).toBe('0.00');
	});

	it('a line its earlier rounded-up shares already cover refunds nothing more, never a negative', () => {
		const runs = refundInSteps(
			{ quantity: 4, total: '0.02', taxes: [{ id: 1, total: '0.02' }] },
			[1, 1, 1, 1]
		);
		expect(runs.map((r) => r.refund.refund_total)).toEqual(['0.01', '0.01', '0.01', '0.00']);
		expect(runs.map((r) => r.refund.refund_tax[0].refund_total)).toEqual([
			'0.01',
			'0.01',
			'0.01',
			'0.00',
		]);
	});

	it('a part already over-refunded comes off the line’s other parts, so the last unit can go', () => {
		// The tax over-refunded by the earlier units' rounding: 10.03 + 0.02 over four units.
		let runs = refundInSteps(
			{ quantity: 4, total: '10.03', taxes: [{ id: 1, total: '0.02' }] },
			[1, 1, 1, 1]
		);
		expect(runs[3].refund).toEqual({
			refund_total: '2.49',
			refund_tax: [{ id: 1, refund_total: '0.00' }],
		});
		runs.forEach((r) => expect(Number(r.amount)).toBeLessThanOrEqual(r.refundable));
		expect(sum(runs.map((r) => r.amount))).toBe('10.05');
		// The total over-refunded instead: 0.02 + 10.03 over four units.
		runs = refundInSteps(
			{ quantity: 4, total: '0.02', taxes: [{ id: 1, total: '10.03' }] },
			[1, 1, 1, 1]
		);
		expect(runs[3].refund).toEqual({
			refund_total: '0.00',
			refund_tax: [{ id: 1, refund_total: '2.49' }],
		});
		runs.forEach((r) => expect(Number(r.amount)).toBeLessThanOrEqual(r.refundable));
	});

	describe('calculateLineItemRefunds: the remainders only while the refund fits', () => {
		// Two earlier unit refunds of a 3-unit line, as the store holds them.
		const unit = (id: number, total: string, tax?: string) => ({
			total: (Number(total) + Number(tax ?? 0)).toFixed(2),
			line_items: [
				{
					id,
					quantity: -1,
					total,
					taxes: tax === undefined ? [] : [{ id: 1, total: tax }],
					meta_data: [{ key: '_refunded_item_id', value: '81' }],
				},
			],
		});
		const last = (
			sold: { orderTotal: string; taxes: { id: number; total: string }[] },
			refunds: { total: string; line_items: object[] }[],
			customAmount = '',
			roundingFee?: string
		) =>
			refundCalc.calculateLineItemRefunds(
				[
					{
						quantity: 3,
						total: '10.03',
						taxes: sold.taxes,
						refundQty: 1,
						id: 81,
						remainingQuantity: 1,
						refunds,
					},
				],
				{
					lineItems: [{ refund_qty: 1, remaining_quantity: 1 }],
					customAmount,
					maxRefundable: computeMaxRefundable(sold.orderTotal, refunds),
					roundingFee,
					dp: 2,
				}
			);
		const untaxed = { orderTotal: '10.03', taxes: [] };

		it('a custom amount that already returned the cent leaves the share, which fits', () => {
			expect(last(untaxed, [unit(500, '-3.34'), unit(501, '-3.34')]).amount).toBe('3.35');
			const byAmount = { total: '-0.01', line_items: [] };
			const refund = last(untaxed, [unit(500, '-3.34'), unit(501, '-3.34'), byAmount]);
			expect(refund.lineItemRefunds[0].refund_total).toBe('3.34');
			expect(refund.amount).toBe('3.34');
		});

		it('a custom amount typed beside the last unit is counted: the share, which fits', () => {
			const refund = last(untaxed, [unit(500, '-3.34'), unit(501, '-3.34')], '0.01');
			expect(refund.lineItemRefunds[0].refund_total).toBe('3.34');
			expect(refund.amount).toBe('3.35');
		});

		it('a rounded-down sale returns the remainders with the rounding fee, which fit', () => {
			// 10.03 + 1.00 tax, rounded down by 0.02 to 11.01; two units of 3.34 + 0.33 refunded.
			const taxed = { orderTotal: '11.01', taxes: [{ id: 1, total: '1.00' }] };
			const refund = last(
				taxed,
				[unit(500, '-3.34', '-0.33'), unit(501, '-3.34', '-0.33')],
				'',
				'-0.02'
			);
			expect(refund.lineItemRefunds[0]).toEqual({
				refund_total: '3.35',
				refund_tax: [{ id: 1, refund_total: '0.34' }],
			});
			expect(refund.rounding).toBe('-0.02');
			expect(refund.amount).toBe('3.67');
		});
	});

	it('a line sold for a negative total keeps its share on the last unit, as before', () => {
		const runs = refundInSteps({ quantity: 3, total: '-10.03', taxes: [] }, [1, 1, 1]);
		const share = calculateLineItemRefund({
			quantity: 3,
			total: '-10.03',
			taxes: [],
			refundQty: 1,
		});
		expect(runs[2].refund).toEqual(share);
	});

	it('a cent-sized line refunded unit by unit returns its cent on the last unit', () => {
		const runs = refundInSteps({ quantity: 3, total: '0.01', taxes: [] }, [1, 1, 1]);
		expect(runs.map((r) => r.refund.refund_total)).toEqual(['0.00', '0.00', '0.01']);
	});
});

describe('calculateLineItemRefunds: an order part-paid by stored value', () => {
	type Sold = Partial<Parameters<typeof calculateLineItemRefund>[0]> & { total: string };
	const tax = (total: string) => [{ id: 1, total }];
	// Every remaining unit of every line selected, unless a line says otherwise.
	const refund = (
		sold: Sold[],
		input: Partial<Parameters<typeof refundCalc.calculateLineItemRefunds>[1]>
	) => {
		const dp = input.dp ?? 2;
		const items = sold.map((line) => ({
			quantity: 1,
			taxes: [],
			refundQty: 1,
			remainingQuantity: 1,
			dp,
			...line,
		}));
		const result = refundCalc.calculateLineItemRefunds(items, {
			lineItems: items.map((item) => ({
				refund_qty: item.refundQty,
				remaining_quantity: item.remainingQuantity,
			})),
			customAmount: '',
			maxRefundable: 30,
			storedValue: '20.00',
			...input,
			dp,
		});
		const taxes = result.lineItemRefunds.flatMap((line) => line.refund_tax);
		return {
			amount: result.amount,
			rounding: result.rounding,
			nets: result.lineItemRefunds.map((line) => line.refund_total),
			taxes: taxes.map((line) => line.refund_total),
			// What WooCommerce adds up: every line sent, the rounding fee's own line included.
			sent: calculateRefundTotal({
				lineItemRefunds: result.lineItemRefunds,
				customAmount: result.rounding ?? '',
				dp,
			}),
		};
	};
	const two: Sold[] = [{ total: '30.00' }, { total: '20.00' }];
	const covered = (amount: string, nets: string[], rounding: string | null = null) => ({
		amount,
		nets,
		rounding,
		taxes: [],
		sent: amount,
	});

	it('row 1: every item refunds the money paid, the card’s part off the lines', () => {
		expect(refund(two, {})).toEqual(covered('30.00', ['18.00', '12.00']));
	});

	it.each([undefined, '', '0.00'])('stored value %p: the lines stay full', (storedValue) => {
		expect(refund(two, { storedValue })).toEqual(covered('50.00', ['30.00', '20.00']));
		expect(refund(two, { storedValue, maxRefundable: 50 }).amount).toBe('50.00');
	});

	it('row 7: a partial selection worth more than the money is not shrunk to fit', () => {
		const one = [{ total: '30.00', refundQty: 0 }, { total: '20.00' }];
		expect(refund(one, { storedValue: '40.00', maxRefundable: 10 })).toEqual(
			covered('20.00', ['0.00', '20.00'])
		);
		// One of two units left behind is a partial selection too.
		const unitLeft = [{ total: '30.00' }, { total: '20.00', quantity: 2, remainingQuantity: 2 }];
		expect(refund(unitLeft, {})).toEqual(covered('40.00', ['30.00', '10.00']));
	});

	it('row 10: the sale kept its full tax, so the tax goes back in full', () => {
		const taxed = [
			{ total: '25.00', taxes: tax('5.00') },
			{ total: '16.67', taxes: tax('3.33') },
		];
		expect(refund(taxed, {})).toEqual({
			...covered('30.00', ['13.00', '8.67']),
			taxes: ['5.00', '3.33'],
		});
	});

	it('row 11: the odd cent comes off the earlier of equal lines', () => {
		const three = [{ total: '10.00' }, { total: '10.00' }, { total: '10.00' }];
		expect(refund(three, { storedValue: '10.00', maxRefundable: 20 })).toEqual(
			covered('20.00', ['6.66', '6.67', '6.67'])
		);
	});

	it('row 12: a card covering more than the nets takes the rest off the taxes', () => {
		const taxed = [{ total: '10.00', taxes: tax('2.00') }];
		expect(refund(taxed, { storedValue: '11.00', maxRefundable: 1 })).toEqual({
			...covered('1.00', ['0.00']),
			taxes: ['1.00'],
		});
	});

	it.each([
		['13: down', '-0.02', 29.98, '29.98'],
		['14: up', '0.02', 30.02, '30.02'],
	])('row %s: a rounded sale returns the cash taken', (_, roundingFee, maxRefundable, amount) => {
		expect(refund(two, { roundingFee, maxRefundable })).toEqual(
			covered(amount, ['18.00', '12.00'], roundingFee)
		);
	});

	it('row 15: a custom amount beside every item is the cashier’s own figure', () => {
		const result = refund(two, { customAmount: '5.00' });
		expect(result).toMatchObject({ amount: '55.00', nets: ['30.00', '20.00'] });
	});

	it('row 16: money already refunded by amount is not the card’s part', () => {
		expect(refund(two, { maxRefundable: 25 })).toEqual(covered('50.00', ['30.00', '20.00']));
	});

	it('no money left to refund: the lines are not covered', () => {
		const result = refund(two, { storedValue: '50.00', maxRefundable: 0 });
		expect(result).toEqual(covered('50.00', ['30.00', '20.00']));
	});

	it('row 17: the last units of a line return what is left of the money', () => {
		const earlier = { id: 81, quantity: -1, total: '-3.33', taxes: [] };
		const units = {
			id: 81,
			total: '10.00',
			quantity: 3,
			refundQty: 2,
			remainingQuantity: 2,
			refunds: [{ line_items: [earlier] }],
		};
		expect(refund([units], { storedValue: '4.00', maxRefundable: 2.67 })).toEqual(
			covered('2.67', ['2.67'])
		);
	});

	it('row 18: a service fee paid in money goes back with the items', () => {
		expect(refund(two, { maxRefundable: 35 })).toEqual(covered('35.00', ['21.00', '14.00']));
	});

	it('row 20: whole and three-decimal currencies', () => {
		const whole = [{ total: '30' }, { total: '20' }];
		expect(refund(whole, { dp: 0, storedValue: '20' })).toEqual(covered('30', ['18', '12']));
		const three = [{ total: '30.000' }, { total: '20.000' }];
		expect(refund(three, { dp: 3, storedValue: '20.000' })).toEqual(
			covered('30.000', ['18.000', '12.000'])
		);
	});

	it('row 21: a free item takes nothing', () => {
		expect(refund([...two, { total: '0.00' }], {})).toEqual(
			covered('30.00', ['18.00', '12.00', '0.00'])
		);
	});

	it('a line sold for a negative total is left alone', () => {
		expect(refund([...two, { total: '-5.00' }], { maxRefundable: 25 })).toEqual(
			covered('25.00', ['18.00', '12.00', '-5.00'])
		);
	});

	it('a gap larger than the lines hold is not covered', () => {
		const result = refund([{ total: '3.00' }], { roundingFee: '5.00', maxRefundable: 1 });
		expect(result).toEqual(covered('3.00', ['3.00']));
	});

	it('amounts whose products pass 2^53 still split exactly, never below zero', () => {
		const large = [
			{ total: '3000000001', taxes: tax('100') },
			{ total: '2000000007' },
			{ total: '1500000003' },
		];
		expect(refund(large, { dp: 0, storedValue: '6500000071', maxRefundable: 40 })).toEqual({
			...covered('40', ['0', '0', '0']),
			taxes: ['40'],
		});
	});
});

describe('calculateRefundTotal', () => {
	it('sums line item refunds and custom amount', () => {
		const result = calculateRefundTotal({
			lineItemRefunds: [
				{
					refund_total: '10.00',
					refund_tax: [{ id: 1, refund_total: '2.00' }],
				},
				{ refund_total: '5.00', refund_tax: [{ id: 1, refund_total: '1.00' }] },
			],
			customAmount: '3.00',
		});

		expect(result).toBe('21.00');
	});
});

describe('calculateLineItemRefund with dp parameter', () => {
	it('dp=0: rounds to whole numbers (JPY)', () => {
		const result = calculateLineItemRefund({
			quantity: 3,
			total: '3000',
			taxes: [{ id: 1, total: '300' }],
			refundQty: 1,
			dp: 0,
		});
		expect(result.refund_total).toBe('1000');
		expect(result.refund_tax).toEqual([{ id: 1, refund_total: '100' }]);
	});

	it('dp=0: rounding with HALF_UP (JPY)', () => {
		const result = calculateLineItemRefund({
			quantity: 3,
			total: '1000',
			taxes: [],
			refundQty: 1,
			dp: 0,
		});
		expect(result.refund_total).toBe('333');
	});

	it('dp=0: zero refund returns "0" not "0.00"', () => {
		const result = calculateLineItemRefund({
			quantity: 3,
			total: '3000',
			taxes: [{ id: 1, total: '300' }],
			refundQty: 0,
			dp: 0,
		});
		expect(result.refund_total).toBe('0');
		expect(result.refund_tax).toEqual([{ id: 1, refund_total: '0' }]);
	});

	it('dp=3: three decimal places (KWD)', () => {
		const result = calculateLineItemRefund({
			quantity: 3,
			total: '30.000',
			taxes: [{ id: 1, total: '6.000' }],
			refundQty: 1,
			dp: 3,
		});
		expect(result.refund_total).toBe('10.000');
		expect(result.refund_tax).toEqual([{ id: 1, refund_total: '2.000' }]);
	});

	it('dp=3: rounding at third decimal (KWD)', () => {
		const result = calculateLineItemRefund({
			quantity: 7,
			total: '10.000',
			taxes: [],
			refundQty: 1,
			dp: 3,
		});
		expect(result.refund_total).toBe('1.429');
	});

	it('dp defaults to 2 when not provided (backward compat)', () => {
		const result = calculateLineItemRefund({
			quantity: 3,
			total: '10.00',
			taxes: [],
			refundQty: 1,
		});
		expect(result.refund_total).toBe('3.33');
	});
});

describe('calculateRefundTotal with dp parameter', () => {
	it('dp=0: sums to whole number (JPY)', () => {
		const result = calculateRefundTotal({
			lineItemRefunds: [{ refund_total: '1000', refund_tax: [{ id: 1, refund_total: '100' }] }],
			customAmount: '500',
			dp: 0,
		});
		expect(result).toBe('1600');
	});

	it('dp=3: sums to three decimal places (KWD)', () => {
		const result = calculateRefundTotal({
			lineItemRefunds: [
				{
					refund_total: '10.000',
					refund_tax: [{ id: 1, refund_total: '2.000' }],
				},
			],
			customAmount: '3.000',
			dp: 3,
		});
		expect(result).toBe('15.000');
	});

	it('dp=0: empty inputs returns "0"', () => {
		const result = calculateRefundTotal({
			lineItemRefunds: [],
			customAmount: '',
			dp: 0,
		});
		expect(result).toBe('0');
	});
});

describe('computeMaxRefundable', () => {
	const captured: PaymentRow = {
		id: 'payment-1',
		source: 'app',
		order_id: 1,
		method_id: 'pos_cash',
		provider: null,
		kind: 'cash',
		capture_mode: 'manual',
		transport: null,
		recorded_offline: false,
		amount: '20.00',
		currency: 'USD',
		tendered: null,
		change: null,
		tip: null,
		status: 'captured',
		failure_reason: null,
		refunded_amount: '0.00',
		refunds: [],
		provider_refs: {},
		receipt: {},
		cashier_id: 1,
		store_id: null,
		created_at_gmt: '2026-01-01T00:00:00Z',
		captured_at_gmt: '2026-01-01T00:00:00Z',
		updated_at_gmt: '2026-01-01T00:00:00Z',
	};

	it.each([
		['-16.83', [], -16.83],
		['', [{}], 0],
		['16', [{ total: '-20' }], -4],
	] as const)('preserves legacy handling of total %s without rows', (total, refunds, expected) => {
		expect(computeMaxRefundable(total, [...refunds], 2, [])).toBe(expected);
	});

	it('nets Woo refunds without allocations and clamps the ledger maximum at zero', () => {
		expect(computeMaxRefundable('20', [{ total: '-20' }], 2, [captured])).toBe(0);
		expect(computeMaxRefundable('20', [{ total: '-10' }], 2, [captured])).toBe(10);
		expect(computeMaxRefundable('20', [{ total: '-21' }], 2, [captured])).toBe(0);
	});

	it('caps a part-paid order at the captured amount', () => {
		expect(computeMaxRefundable('100.00', [], 2, [captured])).toBe(20);
	});

	it.each([
		['5.00', 15],
		['20.00', 0],
	] as const)('subtracts a succeeded allocation of %s from captured money', (amount, expected) => {
		const payment = {
			...captured,
			refunds: [{ id: 1, amount, status: 'succeeded' as const, provider_ref: null }],
		};
		expect(computeMaxRefundable('100.00', [{ total: `-${amount}` }], 2, [payment])).toBe(expected);
	});

	it('keeps total minus previous refunds when no ledger rows exist', () => {
		expect(computeMaxRefundable('100.00', [{ total: '-5.00' }], 2, [])).toBe(95);
	});

	it('exhausts captured money when unallocated Woo refunds exceed it', () => {
		expect(computeMaxRefundable('100.00', [{ total: '-90.00' }], 2, [captured])).toBe(0);
	});

	it('sums paid rows without counting failed payments', () => {
		expect(
			computeMaxRefundable('100.00', [], 2, [
				captured,
				{ ...captured, id: 'payment-2' },
				{ ...captured, id: 'payment-3', status: 'failed' },
			])
		).toBe(40);
	});

	it('dp=0: whole number currency (JPY)', () => {
		expect(computeMaxRefundable('10000', [], 0)).toBe(10000);
	});

	it('dp=0: with previous refund (JPY)', () => {
		expect(computeMaxRefundable('10000', [{ total: '-3000' }], 0)).toBe(7000);
	});

	it('dp=3: three decimal places (KWD)', () => {
		expect(computeMaxRefundable('100.000', [{ total: '-30.000' }], 3)).toBe(70.0);
	});
});

describe('formatLineItemRefundWithTax', () => {
	it('uses half-up rounding for display totals', () => {
		expect(typeof refundCalc.formatLineItemRefundWithTax).toBe('function');
		expect(
			refundCalc.formatLineItemRefundWithTax(
				{
					refund_total: '0.335',
					refund_tax: [{ id: 1, refund_total: '0.670' }],
				},
				2
			)
		).toBe('1.01');
	});
});

describe('formatRefundUnitPrice', () => {
	it('includes tax when cart prices are displayed including tax', () => {
		expect(
			formatRefundUnitPrice({
				quantity: 2,
				total: '40.00',
				totalTax: '8.00',
				displayTax: 'incl',
				dp: 2,
			})
		).toBe('24.00');
	});

	it('excludes tax when cart prices are displayed excluding tax', () => {
		expect(
			formatRefundUnitPrice({
				quantity: 2,
				total: '40.00',
				totalTax: '8.00',
				displayTax: 'excl',
				dp: 2,
			})
		).toBe('20.00');
	});
});

describe('computeRemainingRefundQuantity', () => {
	it('rounds away float drift: 0.3 after 0.1 and 0.1 leaves 0.1', () => {
		expect(
			computeRemainingRefundQuantity({
				lineItemId: 82,
				quantity: 0.3,
				refunds: [0.1, 0.1].map((quantity) => ({ line_items: [{ id: 82, quantity }] })),
			})
		).toBe(0.1);
	});

	it('rounds away float drift: 0.7 after 0.1 and 0.2 leaves 0.4', () => {
		expect(
			computeRemainingRefundQuantity({
				lineItemId: 82,
				quantity: 0.7,
				refunds: [0.1, 0.2].map((quantity) => ({ line_items: [{ id: 82, quantity }] })),
			})
		).toBe(0.4);
	});

	it('rounds away float drift: 1.2 after three 0.3 refunds leaves 0.3', () => {
		expect(
			computeRemainingRefundQuantity({
				lineItemId: 83,
				quantity: 1.2,
				refunds: [0.3, 0.3, 0.3].map((quantity) => ({ line_items: [{ id: 83, quantity }] })),
			})
		).toBe(0.3);
	});

	it('leaves whole quantities unchanged: 3 after 1 leaves 2', () => {
		expect(
			computeRemainingRefundQuantity({
				lineItemId: 83,
				quantity: 3,
				refunds: [{ line_items: [{ id: 83, quantity: 1 }] }],
			})
		).toBe(2);
	});

	it('subtracts previously refunded quantities for the same line item', () => {
		expect(
			computeRemainingRefundQuantity({
				lineItemId: 123,
				quantity: 2,
				refunds: [
					{
						line_items: [{ id: 123, quantity: 1 }],
					},
				],
			})
		).toBe(1);
	});

	it('never returns a negative remaining quantity', () => {
		expect(
			computeRemainingRefundQuantity({
				lineItemId: 123,
				quantity: 1,
				refunds: [{ line_items: [{ item_id: 123, quantity: 3 }] }],
			})
		).toBe(0);
	});

	it('uses WooCommerce refunded item metadata when refund line id differs from original item id', () => {
		expect(
			computeRemainingRefundQuantity({
				lineItemId: 123,
				quantity: 2,
				refunds: [
					{
						line_items: [
							{
								id: 999,
								quantity: 1,
								meta_data: [{ key: '_refunded_item_id', value: '123' }],
							},
						],
					},
				],
			})
		).toBe(1);
	});

	it('prefers explicit item_id over refund line id', () => {
		expect(
			computeRemainingRefundQuantity({
				lineItemId: 123,
				quantity: 2,
				refunds: [{ line_items: [{ id: 999, item_id: 123, quantity: 1 }] }],
			})
		).toBe(1);
	});
});

describe('computeRefundAmount', () => {
	const item = (total: string, refundQty = 1, remaining = 1) => ({
		line: { refund_qty: refundQty, remaining_quantity: remaining },
		refund: { refund_total: refundQty ? total : '0.00', refund_tax: [] },
	});
	const amount = (
		items: ReturnType<typeof item>[],
		maxRefundable: number,
		roundingFee?: string,
		customAmount = ''
	) =>
		computeRefundAmount({
			lineItems: items.map((i) => i.line),
			lineItemRefunds: items.map((i) => i.refund),
			customAmount,
			maxRefundable,
			roundingFee,
			dp: 2,
		}).amount;
	// The rounding fee line's own refund_total, so the refund's lines add up to its amount.
	const rounding = (
		items: ReturnType<typeof item>[],
		maxRefundable: number,
		roundingFee?: string
	) =>
		computeRefundAmount({
			lineItems: items.map((i) => i.line),
			lineItemRefunds: items.map((i) => i.refund),
			customAmount: '',
			maxRefundable,
			roundingFee,
			dp: 2,
		}).rounding;

	it('a full refund of a rounded-up cash sale returns the rounding with the goods', () => {
		expect(amount([item('10.03')], 10.05, '0.02')).toBe('10.05');
		expect(rounding([item('10.03')], 10.05, '0.02')).toBe('0.02');
		// After a 0.01 refund by amount, only the rounding still unrefunded.
		expect(rounding([item('10.03')], 10.04, '0.02')).toBe('0.01');
	});

	it('a full refund of a rounded-down cash sale returns what was taken', () => {
		expect(amount([item('10.02')], 10, '-0.02')).toBe('10.00');
		expect(rounding([item('10.02')], 10, '-0.02')).toBe('-0.02');
	});

	it('a partial refund stays the goods amount', () => {
		expect(amount([item('5.01'), item('5.02', 0)], 10.05, '0.02')).toBe('5.01');
		expect(rounding([item('5.01'), item('5.02', 0)], 10.05, '0.02')).toBeNull();
	});

	it('the last line of a partly refunded rounded sale carries the rounding', () => {
		expect(amount([item('5.01', 0, 0), item('5.02')], 5.04, '0.02')).toBe('5.04');
		expect(rounding([item('5.01', 0, 0), item('5.02')], 5.04, '0.02')).toBe('0.02');
		expect(amount([item('5.01', 0, 0), item('5.01')], 4.99, '-0.02')).toBe('4.99');
		expect(rounding([item('5.01', 0, 0), item('5.01')], 4.99, '-0.02')).toBe('-0.02');
	});

	it('an order without a rounding fee refunds the goods, as before', () => {
		expect(amount([item('10.03')], 10.05)).toBe('10.03');
		expect(amount([item('10.03')], 10.05, '0.00')).toBe('10.03');
	});

	it('a gap the rounding fee does not explain is left as before', () => {
		// An earlier custom-amount refund, or a rounding already returned.
		expect(amount([item('10.03')], 5.05, '0.02')).toBe('10.03');
		expect(amount([item('10.03')], 10.03, '0.02')).toBe('10.03');
		expect(amount([item('10.03')], 10.1, '0.02')).toBe('10.03');
		expect(amount([item('10.02')], 10.04, '-0.02')).toBe('10.02');
		expect(rounding([item('10.03')], 10.03, '0.02')).toBeNull();
		expect(rounding([item('10.03')], 10.05)).toBeNull();
	});

	it('nothing selected refunds nothing, and a custom amount adds on top', () => {
		expect(amount([item('10.03', 0)], 10.05, '0.02')).toBe('0.00');
		expect(amount([item('10.03', 0)], 10.05, '0.02', '1.00')).toBe('1.00');
	});

	it('a custom amount typed beside every item is the cashier’s amount, as before', () => {
		expect(amount([item('10.03')], 10.05, '0.02', '0.01')).toBe('10.04');
		expect(amount([item('10.03')], 10.05, '0.02', '1.00')).toBe('11.03');
	});
});

describe('computeRemainingFeeTotal', () => {
	const returned = (total: string, feeId = 90) => ({
		fee_lines: [{ id: 5, total, meta_data: [{ key: '_refunded_item_id', value: String(feeId) }] }],
	});

	it('a fee no refund names is all still refundable', () => {
		expect(computeRemainingFeeTotal({ feeId: 90, total: '0.02', refunds: [] })).toBe('0.02');
		expect(
			computeRemainingFeeTotal({ feeId: 90, total: '-0.02', refunds: [returned('-0.02', 91)] })
		).toBe('-0.02');
	});

	it('a fee an earlier refund returned has nothing left, in either direction', () => {
		expect(
			computeRemainingFeeTotal({ feeId: 90, total: '0.02', refunds: [returned('-0.02')] })
		).toBe('0.00');
		expect(
			computeRemainingFeeTotal({ feeId: 90, total: '-0.02', refunds: [returned('0.02')] })
		).toBe('0.00');
		expect(
			computeRemainingFeeTotal({ feeId: 90, total: '0.02', refunds: [returned('-0.01')] })
		).toBe('0.01');
	});
});
