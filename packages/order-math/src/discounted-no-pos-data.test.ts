/**
 * #4137: a line with no `_woocommerce_pos_data` meta (a web order reopened at the till) reads its
 * unit price from its stored money. WooCommerce's `subtotal` is the net before coupons and
 * `total` the net after them, so on an order with an active coupon line both prices come from
 * the subtotal side; the coupon replay then discounts the line once. Without coupons the read is
 * unchanged: a wp-admin line discount (total below subtotal) is kept on a quantity change.
 *
 * Stored lines are literal objects, as WooCommerce writes them: rate id 1 at 19%, unit net 10.
 * "Flag true" = a config built with `orderHasCoupons: true`; "flag false"/"omitted" = without it.
 */
import { calculateCartLine, requantifyLineItem } from './cart-line';
import { createCartConfig } from './config';
import { isLineItemOnSale, recalculateCoupons } from './internal/coupons/recalculate';
import {
	extractLineItemData,
	extractLineItemPrices,
	parsePosData,
} from './internal/lines/pos-data';

import type { CouponDiscountConfig } from './internal/coupons/discount';
import type { CouponLineInput, LineItemInput } from './types';

const RATE_ID = 1;
const RATE = { id: RATE_ID, rate: '19', class: 'standard', compound: false, order: 1 };

interface Opts {
	pricesIncludeTax?: boolean;
	calcTaxes?: boolean;
	/** true: built with `orderHasCoupons: true`; false: built with `orderHasCoupons: false`. */
	orderHasCoupons?: boolean;
}

const configFor = ({ pricesIncludeTax = false, calcTaxes = true, orderHasCoupons }: Opts = {}) =>
	createCartConfig({
		rates: [{ ...RATE, shipping: true }],
		allRates: [{ ...RATE, shipping: true }],
		calcTaxes,
		vatExempt: false,
		pricesIncludeTax,
		taxRoundAtSubtotal: false,
		dp: 2,
		shippingTaxClass: '',
		taxClassSlugs: ['standard'],
		calcDiscountsSequentially: false,
		...(orderHasCoupons !== undefined && { orderHasCoupons }),
	});

/** A no-pos_data line: subtotal / subtotal_tax / total / total_tax at `quantity`. */
const storedLine = (
	quantity: number,
	[subtotal, subtotalTax, total, totalTax]: [number, number, number, number],
	taxes = true
): LineItemInput => ({
	product_id: 1,
	quantity,
	price: total / quantity,
	tax_class: '',
	subtotal: String(subtotal),
	subtotal_tax: String(subtotalTax),
	total: String(total),
	total_tax: String(totalTax),
	taxes: taxes ? [{ id: RATE_ID, subtotal: String(subtotalTax), total: String(totalTax) }] : [],
	meta_data: [],
});

const couponLine = (code: string | null): CouponLineInput => ({
	code,
	discount: '0',
	discount_tax: '0',
	meta_data: [],
});

const couponConfig = (
	discount_type: 'percent' | 'fixed_cart',
	amount: string
): CouponDiscountConfig => ({
	discount_type,
	amount,
	limit_usage_to_x_items: null,
	product_ids: [],
	excluded_product_ids: [],
	product_categories: [],
	excluded_product_categories: [],
	exclude_sale_items: false,
});

const PERCENT_20 = new Map([['save', couponConfig('percent', '20')]]);

/** recalculateCoupons over the lines, as settleCart's replay calls it (see recalculate.test.ts). */
function replay(
	lineItems: LineItemInput[],
	{
		pricesIncludeTax = false,
		calcTaxes = true,
		coupons = PERCENT_20,
		couponLines = [couponLine('save')],
	}: {
		pricesIncludeTax?: boolean;
		calcTaxes?: boolean;
		coupons?: Map<string, CouponDiscountConfig>;
		couponLines?: CouponLineInput[];
	} = {}
) {
	return recalculateCoupons({
		lineItems,
		couponLines,
		couponConfigs: coupons,
		pricesIncludeTax,
		vatExempt: false,
		calcDiscountsSequentially: false,
		// A store with taxes off replays over no rates: the line carries no tax to re-derive.
		taxRates: calcTaxes ? [RATE] : [],
		productCategories: new Map(),
		taxRoundAtSubtotal: false,
		dp: 2,
		calcTaxes,
	}).lineItems;
}

/** subtotal / subtotal_tax / total / total_tax as numbers. */
const money = (line: LineItemInput) =>
	[line.subtotal, line.subtotal_tax, line.total, line.total_tax].map((v) => Number(v));

const STORED_1 = [10, 1.9, 8, 1.52] as [number, number, number, number];
const STORED_3 = [30, 5.7, 24, 4.56] as [number, number, number, number];

describe('#4137 order with an active coupon: a no-pos_data line reads its price from its subtotal', () => {
	test('row 1: excl. tax, 20% percent, merge 1 → 2, replay', () => {
		const merged = requantifyLineItem(
			storedLine(1, STORED_1),
			2,
			configFor({ orderHasCoupons: true })
		).line;
		// Before the replay the line is at its pre-coupon net: nothing anchors it to the stored total.
		expect(money(merged)).toEqual([20, 3.8, 20, 3.8]);
		expect(money(replay([merged])[0])).toEqual([20, 3.8, 16, 3.04]);
	});

	test('row 2: incl. tax, 20% percent, merge 1 → 2, replay', () => {
		const config = configFor({ pricesIncludeTax: true, orderHasCoupons: true });
		const merged = requantifyLineItem(storedLine(1, STORED_1), 2, config).line;
		expect(money(merged)).toEqual([20, 3.8, 20, 3.8]);
		expect(money(replay([merged], { pricesIncludeTax: true })[0])).toEqual([20, 3.8, 16, 3.04]);
	});

	test('row 3: excl. tax, calcTaxes off, 20% coupon, merge 1 → 2, replay', () => {
		const config = configFor({ calcTaxes: false, orderHasCoupons: true });
		const merged = requantifyLineItem(storedLine(1, [10, 0, 8, 0], false), 2, config).line;
		expect(money(replay([merged], { calcTaxes: false })[0])).toEqual([20, 0, 16, 0]);
	});

	test('row 4: excl. tax, 20% coupon, split qty 3 into three qty-1 lines, replay', () => {
		const one = requantifyLineItem(
			storedLine(3, STORED_3),
			1,
			configFor({ orderHasCoupons: true })
		).line;
		const lines = replay([one, { ...one }, { ...one }]);
		expect(lines).toHaveLength(3);
		const sums = [0, 0, 0, 0];
		for (const line of lines) {
			expect(money(line)).toEqual([10, 1.9, 8, 1.52]);
			money(line).forEach((v, i) => (sums[i] += v));
		}
		sums.forEach((sum, i) => expect(sum).toBeCloseTo(STORED_3[i], 6));
	});

	test('row 5: incl. tax, 20% coupon, quantity edit 1 → 3, replay', () => {
		const config = configFor({ pricesIncludeTax: true, orderHasCoupons: true });
		const edited = calculateCartLine(
			{ kind: 'line_item', line: storedLine(1, STORED_1), changes: { quantity: 3 } },
			config
		).line;
		expect(money(replay([edited], { pricesIncludeTax: true })[0])).toEqual([30, 5.7, 24, 4.56]);
	});

	test('row 6: excl. tax, fixed_cart 2.00 on the only line, merge 1 → 2, replay', () => {
		const merged = requantifyLineItem(
			storedLine(1, STORED_1),
			2,
			configFor({ orderHasCoupons: true })
		).line;
		const coupons = new Map([['save', couponConfig('fixed_cart', '2')]]);
		expect(money(replay([merged], { coupons })[0])).toEqual([20, 3.8, 18, 3.42]);
	});

	test('row 9: excl. tax, 10% coupon on a line also discounted in wp-admin: the coupon wins', () => {
		const merged = requantifyLineItem(
			storedLine(1, STORED_1),
			2,
			configFor({ orderHasCoupons: true })
		).line;
		const coupons = new Map([['save', couponConfig('percent', '10')]]);
		// The wp-admin 2.00 cannot be told from a coupon discount; WooCommerce's recalculation
		// resets total to subtotal and applies the coupon, so the line ends at 18, not 16 or 14.40.
		expect(money(replay([merged], { coupons })[0])).toEqual([20, 3.8, 18, 3.42]);
	});

	test('row 10: row 1, then the coupon is removed: replay with no active coupon line', () => {
		const merged = requantifyLineItem(
			storedLine(1, STORED_1),
			2,
			configFor({ orderHasCoupons: true })
		).line;
		const afterRow1 = replay([merged])[0];
		const removed = replay([afterRow1], { couponLines: [couponLine(null)] })[0];
		expect(money(removed)).toEqual([20, 3.8, 20, 3.8]);
	});

	test('row 13: row 1’s merged line is not on sale', () => {
		const merged = requantifyLineItem(
			storedLine(1, STORED_1),
			2,
			configFor({ orderHasCoupons: true })
		).line;
		expect(isLineItemOnSale(merged)).toBe(false);
	});
});

describe('#4137 order without a coupon: the read is unchanged', () => {
	const flagFalse = configFor({ orderHasCoupons: false });
	const omitted = configFor();

	test('row 7: a wp-admin discount is kept on merge, split and quantity edit (base values)', () => {
		const ops = [
			{
				name: 'merge 1 → 2',
				run: (c: typeof omitted) => requantifyLineItem(storedLine(1, STORED_1), 2, c).line,
				base: [16, 3.04, 16, 3.04],
			},
			{
				name: 'split qty 3 → 1',
				run: (c: typeof omitted) => requantifyLineItem(storedLine(3, STORED_3), 1, c).line,
				base: [8, 1.52, 8, 1.52],
			},
			{
				name: 'quantity edit 1 → 3',
				run: (c: typeof omitted) =>
					calculateCartLine(
						{ kind: 'line_item', line: storedLine(1, STORED_1), changes: { quantity: 3 } },
						c
					).line,
				base: [24, 4.56, 24, 4.56],
			},
		];
		for (const op of ops) {
			const out = op.run(flagFalse);
			expect([op.name, money(out)]).toEqual([op.name, op.base]);
			expect(parsePosData(out)).toEqual(expect.objectContaining({ price: 8, regular_price: 10 }));
			expect(out).toEqual(op.run(omitted));
		}
	});

	test('row 8: an undiscounted line merges 1 → 2 as before', () => {
		const out = requantifyLineItem(storedLine(1, [10, 1.9, 10, 1.9]), 2, flagFalse).line;
		expect(money(out)).toEqual([20, 3.8, 20, 3.8]);
		expect(out).toEqual(requantifyLineItem(storedLine(1, [10, 1.9, 10, 1.9]), 2, omitted).line);
	});
});

describe('#4137 an app line (pos_data price and regular_price) ignores the flag', () => {
	/** The app's on-sale line after a 20% replay: subtotal = price × qty, total after the coupon. */
	const appLine = (quantity: number): LineItemInput => ({
		...storedLine(quantity, [8 * quantity, 1.52 * quantity, 6.4 * quantity, 1.216 * quantity]),
		meta_data: [
			{
				key: '_woocommerce_pos_data',
				value: JSON.stringify({ price: 8, regular_price: 10, tax_status: 'taxable' }),
			},
		],
	});

	test.each([
		{
			name: 'merge 1 → 2',
			run: (c: ReturnType<typeof configFor>) => requantifyLineItem(appLine(1), 2, c).line,
			base: [16, 3.04, 16, 3.04],
		},
		{
			name: 'split qty 3 → 1',
			run: (c: ReturnType<typeof configFor>) => requantifyLineItem(appLine(3), 1, c).line,
			base: [8, 1.52, 8, 1.52],
		},
		{
			name: 'quantity edit 1 → 3',
			run: (c: ReturnType<typeof configFor>) =>
				calculateCartLine({ kind: 'line_item', line: appLine(1), changes: { quantity: 3 } }, c)
					.line,
			base: [24, 4.56, 24, 4.56],
		},
	])('row 11: $name', ({ run, base }) => {
		const flagged = run(configFor({ orderHasCoupons: true }));
		const unflagged = run(configFor({ orderHasCoupons: false }));
		expect(flagged).toEqual(unflagged);
		expect(money(flagged)).toEqual(base);
		expect(money(unflagged)).toEqual(base);
		expect(parsePosData(flagged)).toEqual({ price: 8, regular_price: 10, tax_status: 'taxable' });
	});
});

describe('#4137 row 12: the extractors', () => {
	const line = storedLine(1, STORED_1);

	test('flag true: both prices from the subtotal side', () => {
		expect(extractLineItemData(line, false, true)).toEqual({
			price: 10,
			regular_price: 10,
			tax_status: 'taxable',
		});
		expect(extractLineItemPrices(line, false, true)).toEqual({ price: 10, regularPrice: 10 });
		expect(extractLineItemData(line, true, true)).toEqual({
			price: 11.9,
			regular_price: 11.9,
			tax_status: 'taxable',
		});
		expect(extractLineItemPrices(line, true, true)).toEqual({ price: 11.9, regularPrice: 11.9 });
	});

	test('flag false (and omitted): base', () => {
		expect(extractLineItemData(line, false, false)).toEqual({
			price: 8,
			regular_price: 10,
			tax_status: 'taxable',
		});
		expect(extractLineItemData(line, false)).toEqual(extractLineItemData(line, false, false));
		expect(extractLineItemPrices(line, false, false)).toEqual({ price: 8, regularPrice: 10 });
		expect(extractLineItemData(line, true, false)).toEqual({
			price: 9.52,
			regular_price: 11.9,
			tax_status: 'taxable',
		});
		expect(extractLineItemPrices(line, true)).toEqual({ price: 9.52, regularPrice: 11.9 });
	});
});
