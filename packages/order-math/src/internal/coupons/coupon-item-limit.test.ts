/**
 * @jest-environment node
 *
 * A coupon limited to a number of items on part quantities, through `settleCart`.
 *
 * Every `store` figure is WooCommerce 11.2.2's own answer: a plain WC_Order (no POS plugin loaded),
 * `$order->apply_coupon()` per coupon, part quantities allowed, one 10 % tax rate.
 */
import { createCartConfig } from '../../config';
import { settleCart } from '../../settle';
import { calculateCouponDiscount } from './discount';

import type { CartSnapshot } from '../../snapshot';
import type { CouponContext, TaxRateInput } from '../../types';

interface ItemLimitCase {
	name: string;
	pricesIncludeTax?: boolean;
	sequential?: boolean;
	cart: { price: number; quantity: number; subtotal: string; subtotalTax: string }[];
	coupons: {
		discount_type: 'percent' | 'fixed_cart' | 'fixed_product';
		amount: string;
		limit_usage_to_x_items?: number;
	}[];
	store: {
		lines: { total: number; total_tax: number }[];
		coupons: { discount: number; discount_tax: number }[];
		order: { discount_total: number; discount_tax: number; total_tax: number; total: number };
	};
}

const rates: TaxRateInput[] = [
	{ id: 1, rate: '10', compound: false, order: 1, priority: 1, class: 'standard' },
];

function settleItemLimit({ cart, coupons, pricesIncludeTax, sequential }: ItemLimitCase) {
	const snapshot: CartSnapshot = {
		line_items: cart.map(({ price, quantity, subtotal, subtotalTax }, index) => ({
			product_id: index + 1,
			quantity,
			subtotal,
			subtotal_tax: subtotalTax,
			total: subtotal,
			total_tax: subtotalTax,
			tax_class: '',
			taxes: rates.map(({ id, rate }) => {
				const tax = String(Number(((Number(subtotal) * Number(rate)) / 100).toFixed(6)));
				return { id, subtotal: tax, total: tax };
			}),
			meta_data: [
				{
					key: '_woocommerce_pos_data',
					value: JSON.stringify({
						price: String(price),
						regular_price: String(price),
						tax_status: 'taxable',
					}),
				},
			],
		})),
		coupon_lines: coupons.map((_, index) => ({
			code: `coupon-${index}`,
			discount: '0',
			discount_tax: '0',
			meta_data: [],
		})),
	};
	const context: CouponContext = {
		coupons: new Map(
			coupons.map((coupon, index) => [`coupon-${index}`, { code: `coupon-${index}`, ...coupon }])
		),
		productCategories: new Map(),
	};
	const config = createCartConfig({
		rates,
		allRates: rates,
		calcTaxes: true,
		pricesIncludeTax: pricesIncludeTax ?? false,
		taxRoundAtSubtotal: false,
		dp: 2,
		shippingTaxClass: '',
		taxClassSlugs: ['standard', 'reduced-rate', 'zero-rate'],
		calcDiscountsSequentially: sequential ?? false,
	});
	const result = settleCart(snapshot, config, { coupons: context });
	if (!result.ok) throw new Error(`settleCart failed: ${JSON.stringify(result.error)}`);
	const { patch } = result;
	return {
		lines: patch.line_items!.map((line) => ({
			total: Number(line.total),
			total_tax: Number(line.total_tax),
		})),
		coupons: patch.coupon_lines!.map((line) => ({
			discount: Number(line.discount),
			discount_tax: Number(line.discount_tax),
		})),
		order: {
			discount_total: Number(patch.discount_total),
			discount_tax: Number(patch.discount_tax),
			total_tax: Number(patch.total_tax),
			total: Number(patch.total),
		},
	};
}

const itemLimitCases: ItemLimitCase[] = [
	{
		name: 'p1: 0.25 kg at 34.00, 50 %, limit 1',
		cart: [{ price: 34, quantity: 0.25, subtotal: '8.5', subtotalTax: '0.85' }],
		coupons: [{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 1 }],
		store: {
			lines: [{ total: 4.25, total_tax: 0.43 }],
			coupons: [{ discount: 4.25, discount_tax: 0.43 }],
			order: { discount_total: 4.25, discount_tax: 0.43, total_tax: 0.43, total: 4.68 },
		},
	},
	{
		name: 'p2: a part line ranks by its line total: 0.25 kg at 34.00 comes after 1 x 20.00',
		cart: [
			{ price: 34, quantity: 0.25, subtotal: '8.5', subtotalTax: '0.85' },
			{ price: 20, quantity: 1, subtotal: '20', subtotalTax: '2' },
		],
		coupons: [{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 1 }],
		store: {
			lines: [
				{ total: 8.5, total_tax: 0.85 },
				{ total: 10, total_tax: 1 },
			],
			coupons: [{ discount: 10, discount_tax: 1 }],
			order: { discount_total: 10, discount_tax: 1, total_tax: 1.85, total: 20.35 },
		},
	},
	{
		name: 'p3: 1.5 kg, limit 1',
		cart: [{ price: 34, quantity: 1.5, subtotal: '51', subtotalTax: '5.1' }],
		coupons: [{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 1 }],
		store: {
			lines: [{ total: 34, total_tax: 3.4 }],
			coupons: [{ discount: 17, discount_tax: 1.7 }],
			order: { discount_total: 17, discount_tax: 1.7, total_tax: 3.4, total: 37.4 },
		},
	},
	{
		name: 'p4: limit 2 covers two part lines and a whole one',
		cart: [
			{ price: 34, quantity: 0.25, subtotal: '8.5', subtotalTax: '0.85' },
			{ price: 12, quantity: 0.5, subtotal: '6', subtotalTax: '0.6' },
			{ price: 20, quantity: 1, subtotal: '20', subtotalTax: '2' },
		],
		coupons: [{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 2 }],
		store: {
			lines: [
				{ total: 4.25, total_tax: 0.43 },
				{ total: 3, total_tax: 0.3 },
				{ total: 10, total_tax: 1 },
			],
			coupons: [{ discount: 17.25, discount_tax: 1.73 }],
			order: { discount_total: 17.25, discount_tax: 1.73, total_tax: 1.73, total: 18.98 },
		},
	},
	{
		name: 'p5: fixed product 10.00 on 0.25 kg, limit 1',
		cart: [{ price: 34, quantity: 0.25, subtotal: '8.5', subtotalTax: '0.85' }],
		coupons: [{ discount_type: 'fixed_product', amount: '10', limit_usage_to_x_items: 1 }],
		store: {
			lines: [{ total: 6, total_tax: 0.6 }],
			coupons: [{ discount: 2.5, discount_tax: 0.25 }],
			order: { discount_total: 2.5, discount_tax: 0.25, total_tax: 0.6, total: 6.6 },
		},
	},
	{
		name: 'p6: fixed product, limit 3 ends inside the second line',
		cart: [
			{ price: 34, quantity: 2.5, subtotal: '85', subtotalTax: '8.5' },
			{ price: 20, quantity: 1, subtotal: '20', subtotalTax: '2' },
		],
		coupons: [{ discount_type: 'fixed_product', amount: '10', limit_usage_to_x_items: 3 }],
		store: {
			lines: [
				{ total: 60, total_tax: 6 },
				{ total: 15, total_tax: 1.5 },
			],
			coupons: [{ discount: 30, discount_tax: 3 }],
			order: { discount_total: 30, discount_tax: 3, total_tax: 7.5, total: 82.5 },
		},
	},
	{
		name: 'p7: one after another, 100 %, limit 1: the row is what the line is worth',
		sequential: true,
		cart: [{ price: 34, quantity: 0.25, subtotal: '8.5', subtotalTax: '0.85' }],
		coupons: [{ discount_type: 'percent', amount: '100', limit_usage_to_x_items: 1 }],
		store: {
			lines: [{ total: 0, total_tax: 0 }],
			coupons: [{ discount: 8.5, discount_tax: 0.85 }],
			order: { discount_total: 8.5, discount_tax: 0.85, total_tax: 0, total: 0 },
		},
	},
	{
		name: 'p8: one after another, 50 %, limit 1',
		sequential: true,
		cart: [{ price: 34, quantity: 0.25, subtotal: '8.5', subtotalTax: '0.85' }],
		coupons: [{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 1 }],
		store: {
			lines: [{ total: 4.25, total_tax: 0.43 }],
			coupons: [{ discount: 4.25, discount_tax: 0.43 }],
			order: { discount_total: 4.25, discount_tax: 0.43, total_tax: 0.43, total: 4.68 },
		},
	},
	{
		name: 'p9: one after another, fixed product 32.80, limit 1',
		sequential: true,
		cart: [{ price: 34, quantity: 0.25, subtotal: '8.5', subtotalTax: '0.85' }],
		coupons: [{ discount_type: 'fixed_product', amount: '32.8', limit_usage_to_x_items: 1 }],
		store: {
			lines: [{ total: 0.3, total_tax: 0.03 }],
			coupons: [{ discount: 8.2, discount_tax: 0.82 }],
			order: { discount_total: 8.2, discount_tax: 0.82, total_tax: 0.03, total: 0.33 },
		},
	},
	{
		name: 'p11: prices with tax included, 50 %, limit 1',
		pricesIncludeTax: true,
		cart: [{ price: 34, quantity: 0.25, subtotal: '7.727273', subtotalTax: '0.77' }],
		coupons: [{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 1 }],
		store: {
			lines: [{ total: 3.863637, total_tax: 0.39 }],
			coupons: [{ discount: 3.86, discount_tax: 0.39 }],
			order: { discount_total: 3.87, discount_tax: 0.39, total_tax: 0.39, total: 4.25 },
		},
	},
	{
		name: 'p12: no limit',
		cart: [{ price: 34, quantity: 0.25, subtotal: '8.5', subtotalTax: '0.85' }],
		coupons: [{ discount_type: 'percent', amount: '50' }],
		store: {
			lines: [{ total: 4.25, total_tax: 0.43 }],
			coupons: [{ discount: 4.25, discount_tax: 0.43 }],
			order: { discount_total: 4.25, discount_tax: 0.43, total_tax: 0.43, total: 4.68 },
		},
	},
	{
		name: 'p13: whole quantities, limit 2 of 3',
		cart: [
			{ price: 34, quantity: 3, subtotal: '102', subtotalTax: '10.2' },
			{ price: 20, quantity: 1, subtotal: '20', subtotalTax: '2' },
		],
		coupons: [{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 2 }],
		store: {
			lines: [
				{ total: 68, total_tax: 6.8 },
				{ total: 20, total_tax: 2 },
			],
			coupons: [{ discount: 34, discount_tax: 3.4 }],
			order: { discount_total: 34, discount_tax: 3.4, total_tax: 8.8, total: 96.8 },
		},
	},
	{
		name: 'p14: one after another, two limited percent coupons',
		sequential: true,
		cart: [
			{ price: 34, quantity: 0.25, subtotal: '8.5', subtotalTax: '0.85' },
			{ price: 20, quantity: 2, subtotal: '40', subtotalTax: '4' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 1 },
			{ discount_type: 'percent', amount: '20', limit_usage_to_x_items: 2 },
		],
		store: {
			lines: [
				{ total: 8.5, total_tax: 0.85 },
				{ total: 24, total_tax: 2.4 },
			],
			coupons: [
				{ discount: 10, discount_tax: 1 },
				{ discount: 6, discount_tax: 0.6 },
			],
			order: { discount_total: 16, discount_tax: 1.6, total_tax: 3.25, total: 35.75 },
		},
	},
	{
		name: 'p15: 2.25 kg uses up limit 2 before the 0.5 kg line',
		cart: [
			{ price: 34, quantity: 2.25, subtotal: '76.5', subtotalTax: '7.65' },
			{ price: 30, quantity: 0.5, subtotal: '15', subtotalTax: '1.5' },
		],
		coupons: [{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 2 }],
		store: {
			lines: [
				{ total: 42.5, total_tax: 4.25 },
				{ total: 15, total_tax: 1.5 },
			],
			coupons: [{ discount: 34, discount_tax: 3.4 }],
			order: { discount_total: 34, discount_tax: 3.4, total_tax: 5.75, total: 63.25 },
		},
	},
	{
		name: 'p16: limit 2 over 1.5 and 1.5',
		cart: [
			{ price: 34, quantity: 1.5, subtotal: '51', subtotalTax: '5.1' },
			{ price: 20, quantity: 1.5, subtotal: '30', subtotalTax: '3' },
		],
		coupons: [{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 2 }],
		store: {
			lines: [
				{ total: 25.5, total_tax: 2.55 },
				{ total: 25, total_tax: 2.5 },
			],
			coupons: [{ discount: 30.5, discount_tax: 3.05 }],
			order: { discount_total: 30.5, discount_tax: 3.05, total_tax: 5.05, total: 55.55 },
		},
	},
	{
		name: 'p17: a line an earlier coupon used up takes nothing from the limit',
		cart: [
			{ price: 34, quantity: 1, subtotal: '34', subtotalTax: '3.4' },
			{ price: 20, quantity: 1, subtotal: '20', subtotalTax: '2' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '100', limit_usage_to_x_items: 1 },
			{ discount_type: 'fixed_product', amount: '5', limit_usage_to_x_items: 1 },
		],
		store: {
			lines: [
				{ total: 0, total_tax: 0 },
				{ total: 15, total_tax: 1.5 },
			],
			coupons: [
				{ discount: 34, discount_tax: 3.4 },
				{ discount: 5, discount_tax: 0.5 },
			],
			order: { discount_total: 39, discount_tax: 3.9, total_tax: 1.5, total: 16.5 },
		},
	},
	{
		name: 'p18: the same with a part quantity left',
		cart: [
			{ price: 34, quantity: 0.25, subtotal: '8.5', subtotalTax: '0.85' },
			{ price: 20, quantity: 1, subtotal: '20', subtotalTax: '2' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '100', limit_usage_to_x_items: 1 },
			{ discount_type: 'fixed_product', amount: '10', limit_usage_to_x_items: 1 },
		],
		store: {
			lines: [
				{ total: 6, total_tax: 0.6 },
				{ total: 0, total_tax: 0 },
			],
			coupons: [
				{ discount: 20, discount_tax: 2 },
				{ discount: 2.5, discount_tax: 0.25 },
			],
			order: { discount_total: 22.5, discount_tax: 2.25, total_tax: 0.6, total: 6.6 },
		},
	},
	{
		name: 'p19: prices with tax included, fixed product, limit 1, the 20.00 line first',
		pricesIncludeTax: true,
		cart: [
			{ price: 34, quantity: 0.25, subtotal: '7.727273', subtotalTax: '0.77' },
			{ price: 20, quantity: 1, subtotal: '18.181818', subtotalTax: '1.82' },
		],
		coupons: [{ discount_type: 'fixed_product', amount: '10', limit_usage_to_x_items: 1 }],
		store: {
			lines: [
				{ total: 7.727273, total_tax: 0.77 },
				{ total: 9.090909, total_tax: 0.91 },
			],
			coupons: [{ discount: 9.09, discount_tax: 0.91 }],
			order: { discount_total: 9.09, discount_tax: 0.91, total_tax: 1.68, total: 18.5 },
		},
	},
	{
		name: 'q1: three at 10.00 rank below one at 20.00: a whole line ranks by its unit price',
		cart: [
			{ price: 10, quantity: 3, subtotal: '30', subtotalTax: '3' },
			{ price: 20, quantity: 1, subtotal: '20', subtotalTax: '2' },
		],
		coupons: [{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 1 }],
		store: {
			lines: [
				{ total: 30, total_tax: 3 },
				{ total: 10, total_tax: 1 },
			],
			coupons: [{ discount: 10, discount_tax: 1 }],
			order: { discount_total: 10, discount_tax: 1, total_tax: 4, total: 44 },
		},
	},
	{
		name: 'q2: two at 12.00 rank below one at 20.00',
		cart: [
			{ price: 12, quantity: 2, subtotal: '24', subtotalTax: '2.4' },
			{ price: 20, quantity: 1, subtotal: '20', subtotalTax: '2' },
		],
		coupons: [{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 1 }],
		store: {
			lines: [
				{ total: 24, total_tax: 2.4 },
				{ total: 10, total_tax: 1 },
			],
			coupons: [{ discount: 10, discount_tax: 1 }],
			order: { discount_total: 10, discount_tax: 1, total_tax: 3.4, total: 37.4 },
		},
	},
	{
		name: 'q3: 0.75 kg at 24.00 ranks below 1 x 20.00 by its line total',
		cart: [
			{ price: 24, quantity: 0.75, subtotal: '18', subtotalTax: '1.8' },
			{ price: 20, quantity: 1, subtotal: '20', subtotalTax: '2' },
		],
		coupons: [{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 1 }],
		store: {
			lines: [
				{ total: 18, total_tax: 1.8 },
				{ total: 10, total_tax: 1 },
			],
			coupons: [{ discount: 10, discount_tax: 1 }],
			order: { discount_total: 10, discount_tax: 1, total_tax: 2.8, total: 30.8 },
		},
	},
	{
		name: 'q4: equal prices: the first line in the cart takes the limit',
		cart: [
			{ price: 10, quantity: 2, subtotal: '20', subtotalTax: '2' },
			{ price: 10, quantity: 1, subtotal: '10', subtotalTax: '1' },
		],
		coupons: [{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 1 }],
		store: {
			lines: [
				{ total: 15, total_tax: 1.5 },
				{ total: 10, total_tax: 1 },
			],
			coupons: [{ discount: 5, discount_tax: 0.5 }],
			order: { discount_total: 5, discount_tax: 0.5, total_tax: 2.5, total: 27.5 },
		},
	},
	{
		name: 'q5: a limit of 0 is no limit',
		cart: [
			{ price: 34, quantity: 1.5, subtotal: '51', subtotalTax: '5.1' },
			{ price: 20, quantity: 1, subtotal: '20', subtotalTax: '2' },
		],
		coupons: [{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 0 }],
		store: {
			lines: [
				{ total: 25.5, total_tax: 2.55 },
				{ total: 10, total_tax: 1 },
			],
			coupons: [{ discount: 35.5, discount_tax: 3.55 }],
			order: { discount_total: 35.5, discount_tax: 3.55, total_tax: 3.55, total: 39.05 },
		},
	},
];

describe('a per-item coupon limit settles to WooCommerce figures', () => {
	it.each(itemLimitCases)('$name', (itemLimit) => {
		expect(settleItemLimit(itemLimit)).toEqual(itemLimit.store);
	});

	it('U1: takes units in rank order and returns the items in the order they came in', () => {
		const line = { subtotal: '0', total: '0', categories: [], on_sale: false };
		const { perItem } = calculateCouponDiscount(
			{
				discount_type: 'percent',
				amount: '50',
				limit_usage_to_x_items: 1.1,
				product_ids: [],
				excluded_product_ids: [],
				product_categories: [],
				excluded_product_categories: [],
				exclude_sale_items: false,
			},
			[
				{ ...line, product_id: 1, price: 5, quantity: 1 },
				{ ...line, product_id: 2, price: 34, quantity: 0.25 },
				{ ...line, product_id: 3, price: 20, quantity: 1 },
			]
		);
		expect(perItem).toEqual([
			{ product_id: 2, discount: 1.7 },
			{ product_id: 3, discount: 10 },
		]);
	});
});
