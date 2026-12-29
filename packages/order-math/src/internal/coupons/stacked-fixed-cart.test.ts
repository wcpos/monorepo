/**
 * @jest-environment node
 *
 * Several coupons on one cart, through `settleCart`, the path the app uses.
 *
 * Every `store` figure is WooCommerce 10.4.3's own answer: a plain WC_Order (no POS plugin loaded),
 * `$order->apply_coupon()` per coupon, one 10 % and one 2.2 % tax rate, not compound.
 * WC_Discounts::apply_coupon_fixed_cart leaves out lines with nothing left and gives what they could
 * not take to the other lines, so the second coupon is worth its full amount.
 */
import { createCartConfig } from '../../config';
import { settleCart } from '../../settle';

import type { CartSnapshot } from '../../snapshot';
import type { CouponContext, TaxRateInput } from '../../types';

interface StackedCase {
	name: string;
	pricesIncludeTax?: boolean;
	sequential?: boolean;
	taxRates?: TaxRateInput[];
	cart: { price: number; quantity: number; subtotal: string; subtotalTax: string }[];
	coupons: {
		discount_type: 'percent' | 'fixed_cart' | 'fixed_product';
		amount: string;
		product_ids?: number[];
		limit_usage_to_x_items?: number;
	}[];
	store: {
		lines: { total: number; total_tax: number; taxes: number[] }[];
		coupons: { discount: number; discount_tax: number }[];
		order: { discount_total: number; discount_tax: number; total_tax: number; total: number };
	};
}

const rates: TaxRateInput[] = [
	{ id: 1, rate: '10', compound: false, order: 1, priority: 1, class: 'standard' },
	{ id: 2, rate: '2.2', compound: false, order: 2, priority: 2, class: 'standard' },
];

function settleStacked({
	cart,
	coupons,
	pricesIncludeTax,
	sequential,
	taxRates = rates,
}: StackedCase) {
	const snapshot: CartSnapshot = {
		line_items: cart.map(({ price, quantity, subtotal, subtotalTax }, index) => ({
			product_id: index + 1,
			quantity,
			subtotal,
			subtotal_tax: subtotalTax,
			total: subtotal,
			total_tax: subtotalTax,
			tax_class: '',
			taxes: taxRates.map(({ id, rate }) => {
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
		rates: taxRates,
		allRates: taxRates,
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
			taxes: line.taxes!.map((tax) => Number(tax.total)),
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

const reportedSale: StackedCase = {
	name: 'case 1: two fixed-cart coupons of 30 on 83 + 24',
	cart: [
		{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
		{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
	],
	coupons: [
		{ discount_type: 'fixed_cart', amount: '30' },
		{ discount_type: 'fixed_cart', amount: '30' },
	],
	store: {
		lines: [
			{ total: 47, total_tax: 5.73, taxes: [4.7, 1.034] },
			{ total: 0, total_tax: 0, taxes: [0, 0] },
		],
		coupons: [
			{ discount: 30, discount_tax: 3.66 },
			{ discount: 30, discount_tax: 3.66 },
		],
		order: { discount_total: 60, discount_tax: 7.32, total_tax: 5.73, total: 52.73 },
	},
};

const stackedCases: StackedCase[] = [
	{
		name: 'case 2: one coupon of 60',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [{ discount_type: 'fixed_cart', amount: '60' }],
		store: {
			lines: [
				{ total: 47, total_tax: 5.73, taxes: [4.7, 1.034] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [{ discount: 60, discount_tax: 7.32 }],
			order: { discount_total: 60, discount_tax: 7.32, total_tax: 5.73, total: 52.73 },
		},
	},
	{
		name: 'case 3: two coupons of 10, no line reaches zero',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '10' },
			{ discount_type: 'fixed_cart', amount: '10' },
		],
		store: {
			lines: [
				{ total: 73, total_tax: 8.91, taxes: [7.3, 1.606] },
				{ total: 14, total_tax: 1.71, taxes: [1.4, 0.308] },
			],
			coupons: [
				{ discount: 10, discount_tax: 1.22 },
				{ discount: 10, discount_tax: 1.22 },
			],
			order: { discount_total: 20, discount_tax: 2.44, total_tax: 10.62, total: 97.62 },
		},
	},
	{
		name: 'case 4: two coupons of 24, the cheap line reaches exactly zero',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '24' },
			{ discount_type: 'fixed_cart', amount: '24' },
		],
		store: {
			lines: [
				{ total: 59, total_tax: 7.2, taxes: [5.9, 1.298] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 24, discount_tax: 2.92 },
				{ discount: 24, discount_tax: 2.92 },
			],
			order: { discount_total: 48, discount_tax: 5.86, total_tax: 7.2, total: 66.2 },
		},
	},
	{
		name: 'case 5: percent 50, then fixed cart 40',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '50' },
			{ discount_type: 'fixed_cart', amount: '40' },
		],
		store: {
			lines: [
				{ total: 13.5, total_tax: 1.65, taxes: [1.35, 0.297] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 53.5, discount_tax: 6.52 },
				{ discount: 40, discount_tax: 4.88 },
			],
			order: { discount_total: 93.5, discount_tax: 11.41, total_tax: 1.65, total: 15.15 },
		},
	},
	{
		name: 'case 5r: fixed cart 40, then percent 50',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '40' },
			{ discount_type: 'percent', amount: '50' },
		],
		store: {
			lines: [
				{ total: 21.49, total_tax: 2.62, taxes: [2.149, 0.47278] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 40, discount_tax: 4.88 },
				{ discount: 45.51, discount_tax: 5.55 },
			],
			order: { discount_total: 85.51, discount_tax: 10.43, total_tax: 2.62, total: 24.11 },
		},
	},
	{
		name: 'case 6: percent 80, then percent 30',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '80' },
			{ discount_type: 'percent', amount: '30' },
		],
		store: {
			lines: [
				{ total: 0, total_tax: 0, taxes: [0, 0] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 85.6, discount_tax: 10.44 },
				{ discount: 21.4, discount_tax: 2.62 },
			],
			order: { discount_total: 107, discount_tax: 13.05, total_tax: 0, total: 0 },
		},
	},
	{
		name: 'case 6r: percent 30, then percent 80',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '30' },
			{ discount_type: 'percent', amount: '80' },
		],
		store: {
			lines: [
				{ total: 0, total_tax: 0, taxes: [0, 0] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 32.1, discount_tax: 3.92 },
				{ discount: 74.9, discount_tax: 9.14 },
			],
			order: { discount_total: 107, discount_tax: 13.05, total_tax: 0, total: 0 },
		},
	},
	{
		name: 'case 7: fixed product 20, then fixed cart 30',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'fixed_product', amount: '20' },
			{ discount_type: 'fixed_cart', amount: '30' },
		],
		store: {
			lines: [
				{ total: 37, total_tax: 4.51, taxes: [3.7, 0.814] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 40, discount_tax: 4.88 },
				{ discount: 30, discount_tax: 3.66 },
			],
			order: { discount_total: 70, discount_tax: 8.54, total_tax: 4.51, total: 41.51 },
		},
	},
	{
		name: 'case 7r: fixed cart 30, then fixed product 20',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '30' },
			{ discount_type: 'fixed_product', amount: '20' },
		],
		store: {
			lines: [
				{ total: 48, total_tax: 5.86, taxes: [4.8, 1.056] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 30, discount_tax: 3.66 },
				{ discount: 29, discount_tax: 3.54 },
			],
			order: { discount_total: 59, discount_tax: 7.2, total_tax: 5.86, total: 53.86 },
		},
	},
	{
		name: 'case 8: fixed product 15 twice',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'fixed_product', amount: '15' },
			{ discount_type: 'fixed_product', amount: '15' },
		],
		store: {
			lines: [
				{ total: 53, total_tax: 6.47, taxes: [5.3, 1.166] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 30, discount_tax: 3.66 },
				{ discount: 24, discount_tax: 2.93 },
			],
			order: { discount_total: 54, discount_tax: 6.59, total_tax: 6.47, total: 59.47 },
		},
	},
	{
		name: 'case 9: three lines, two coupons of 30',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
			{ price: 10, quantity: 1, subtotal: '10', subtotalTax: '1.22' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '30' },
			{ discount_type: 'fixed_cart', amount: '30' },
		],
		store: {
			lines: [
				{ total: 57, total_tax: 6.95, taxes: [5.7, 1.254] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 30, discount_tax: 3.66 },
				{ discount: 30, discount_tax: 3.66 },
			],
			order: { discount_total: 60, discount_tax: 7.32, total_tax: 6.95, total: 63.95 },
		},
	},
	{
		name: 'case 10: three lines, three coupons of 30',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
			{ price: 10, quantity: 1, subtotal: '10', subtotalTax: '1.22' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '30' },
			{ discount_type: 'fixed_cart', amount: '30' },
			{ discount_type: 'fixed_cart', amount: '30' },
		],
		store: {
			lines: [
				{ total: 27, total_tax: 3.29, taxes: [2.7, 0.594] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 30, discount_tax: 3.66 },
				{ discount: 30, discount_tax: 3.66 },
				{ discount: 30, discount_tax: 3.66 },
			],
			order: { discount_total: 90, discount_tax: 10.98, total_tax: 3.29, total: 30.29 },
		},
	},
	{
		name: 'case 11: 83 x 1 and 8 x 3, two coupons of 30',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 8, quantity: 3, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '30' },
			{ discount_type: 'fixed_cart', amount: '30' },
		],
		store: {
			lines: [
				{ total: 47, total_tax: 5.73, taxes: [4.7, 1.034] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 30, discount_tax: 3.67 },
				{ discount: 30, discount_tax: 3.66 },
			],
			order: { discount_total: 60, discount_tax: 7.32, total_tax: 5.73, total: 52.73 },
		},
	},
	{
		name: 'case 12: two coupons of 60, more than the cart',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '60' },
			{ discount_type: 'fixed_cart', amount: '60' },
		],
		store: {
			lines: [
				{ total: 0, total_tax: 0, taxes: [0, 0] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 60, discount_tax: 7.32 },
				{ discount: 47, discount_tax: 5.73 },
			],
			order: { discount_total: 107, discount_tax: 13.05, total_tax: 0, total: 0 },
		},
	},
	{
		name: 'case 13: the reported sale, prices including tax',
		pricesIncludeTax: true,
		cart: [
			{ price: 83, quantity: 1, subtotal: '73.975045', subtotalTax: '9.03' },
			{ price: 24, quantity: 1, subtotal: '21.390375', subtotalTax: '2.61' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '30' },
			{ discount_type: 'fixed_cart', amount: '30' },
		],
		store: {
			lines: [
				{ total: 41.889483, total_tax: 5.11, taxes: [4.188948, 0.921569] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 26.74, discount_tax: 3.26 },
				{ discount: 26.74, discount_tax: 3.26 },
			],
			order: { discount_total: 53.48, discount_tax: 6.52, total_tax: 5.11, total: 47 },
		},
	},
	{
		name: 'case 14: the reported sale, sequential discounts on',
		sequential: true,
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '30' },
			{ discount_type: 'fixed_cart', amount: '30' },
		],
		store: {
			lines: [
				{ total: 47, total_tax: 5.73, taxes: [4.7, 1.034] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 30, discount_tax: 3.66 },
				{ discount: 30, discount_tax: 3.66 },
			],
			order: { discount_total: 60, discount_tax: 7.32, total_tax: 5.73, total: 52.73 },
		},
	},
	{
		name: 'case 15: 10 + 10 + 1, two coupons of 10, cents left over',
		cart: [
			{ price: 10, quantity: 1, subtotal: '10', subtotalTax: '1.22' },
			{ price: 10, quantity: 1, subtotal: '10', subtotalTax: '1.22' },
			{ price: 1, quantity: 1, subtotal: '1', subtotalTax: '0.12' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '10' },
			{ discount_type: 'fixed_cart', amount: '10' },
		],
		store: {
			lines: [
				{ total: 0.5, total_tax: 0.06, taxes: [0.05, 0.011] },
				{ total: 0.5, total_tax: 0.06, taxes: [0.05, 0.011] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 10, discount_tax: 1.22 },
				{ discount: 10, discount_tax: 1.22 },
			],
			order: { discount_total: 20, discount_tax: 2.44, total_tax: 0.12, total: 1.12 },
		},
	},
	{
		name: 'case x16: fixed cart 48 empties the cheap line, then fixed cart 20',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '48' },
			{ discount_type: 'fixed_cart', amount: '20' },
		],
		store: {
			lines: [
				{ total: 39, total_tax: 4.76, taxes: [3.9, 0.858] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 48, discount_tax: 5.86 },
				{ discount: 20, discount_tax: 2.44 },
			],
			order: { discount_total: 68, discount_tax: 8.3, total_tax: 4.76, total: 43.76 },
		},
	},
	{
		name: 'case x17: percent 30 twice, no line reaches zero',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '30' },
			{ discount_type: 'percent', amount: '30' },
		],
		store: {
			lines: [
				{ total: 33.2, total_tax: 4.05, taxes: [3.32, 0.7304] },
				{ total: 9.6, total_tax: 1.17, taxes: [0.96, 0.2112] },
			],
			coupons: [
				{ discount: 32.1, discount_tax: 3.92 },
				{ discount: 32.1, discount_tax: 3.92 },
			],
			order: { discount_total: 64.2, discount_tax: 7.83, total_tax: 5.22, total: 48.02 },
		},
	},
	{
		name: 'case x18: percent 50, then fixed cart 40, sequential discounts on',
		sequential: true,
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '50' },
			{ discount_type: 'fixed_cart', amount: '40' },
		],
		store: {
			lines: [
				{ total: 13.5, total_tax: 1.65, taxes: [1.35, 0.297] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 53.5, discount_tax: 6.52 },
				{ discount: 40, discount_tax: 4.88 },
			],
			order: { discount_total: 93.5, discount_tax: 11.41, total_tax: 1.65, total: 15.15 },
		},
	},
	{
		name: 'case x19: fixed cart 40, then percent 50, sequential discounts on',
		sequential: true,
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '40' },
			{ discount_type: 'percent', amount: '50' },
		],
		store: {
			lines: [
				{ total: 31.5, total_tax: 3.84, taxes: [3.15, 0.693] },
				{ total: 2, total_tax: 0.24, taxes: [0.2, 0.044] },
			],
			coupons: [
				{ discount: 40, discount_tax: 4.88 },
				{ discount: 33.5, discount_tax: 4.08 },
			],
			order: { discount_total: 73.5, discount_tax: 8.97, total_tax: 4.08, total: 37.58 },
		},
	},
	{
		name: 'case x20: fixed cart 10, then fixed cart 40 empties the cheap line',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '10' },
			{ discount_type: 'fixed_cart', amount: '40' },
		],
		store: {
			lines: [
				{ total: 57, total_tax: 6.95, taxes: [5.7, 1.254] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 10, discount_tax: 1.22 },
				{ discount: 40, discount_tax: 4.88 },
			],
			order: { discount_total: 50, discount_tax: 6.1, total_tax: 6.95, total: 63.95 },
		},
	},
	{
		name: 'case x21: 83 x 1 and 24 x 3, percent 70, then percent 60',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 3, subtotal: '72', subtotalTax: '8.78' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '70' },
			{ discount_type: 'percent', amount: '60' },
		],
		store: {
			lines: [
				{ total: 0, total_tax: 0, taxes: [0, 0] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 108.5, discount_tax: 13.24 },
				{ discount: 46.5, discount_tax: 5.68 },
			],
			order: { discount_total: 155, discount_tax: 18.91, total_tax: 0, total: 0 },
		},
	},
	{
		name: 'case y1: fixed cart 48 empties the cheap line, then percent 50',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '48' },
			{ discount_type: 'percent', amount: '50' },
		],
		store: {
			lines: [
				{ total: 17.5, total_tax: 2.14, taxes: [1.75, 0.385] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 48, discount_tax: 5.86 },
				{ discount: 41.5, discount_tax: 5.06 },
			],
			order: { discount_total: 89.5, discount_tax: 10.92, total_tax: 2.14, total: 19.64 },
		},
	},
	{
		name: 'case y2: 83 x 1 and 8 x 3, fixed cart 40, then percent 50',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 8, quantity: 3, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '40' },
			{ discount_type: 'percent', amount: '50' },
		],
		store: {
			lines: [
				{ total: 25.5, total_tax: 3.11, taxes: [2.55, 0.561] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 40, discount_tax: 4.88 },
				{ discount: 41.5, discount_tax: 5.06 },
			],
			order: { discount_total: 81.5, discount_tax: 9.94, total_tax: 3.11, total: 28.61 },
		},
	},
	{
		name: 'case y3: fixed cart 40, then percent 50, prices including tax',
		pricesIncludeTax: true,
		cart: [
			{ price: 83, quantity: 1, subtotal: '73.975045', subtotalTax: '9.03' },
			{ price: 24, quantity: 1, subtotal: '21.390375', subtotalTax: '2.61' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '40' },
			{ discount_type: 'percent', amount: '50' },
		],
		store: {
			lines: [
				{ total: 19.153298, total_tax: 2.34, taxes: [1.91533, 0.421373] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 35.66, discount_tax: 4.34 },
				{ discount: 40.57, discount_tax: 4.94 },
			],
			order: { discount_total: 76.22, discount_tax: 9.3, total_tax: 2.34, total: 21.49 },
		},
	},
	{
		name: 'case y4: fixed cart 30, percent 50, then fixed cart 20',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '30' },
			{ discount_type: 'percent', amount: '50' },
			{ discount_type: 'fixed_cart', amount: '20' },
		],
		store: {
			lines: [
				{ total: 6.49, total_tax: 0.79, taxes: [0.649, 0.14278] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 30, discount_tax: 3.66 },
				{ discount: 50.51, discount_tax: 6.16 },
				{ discount: 20, discount_tax: 2.44 },
			],
			order: { discount_total: 100.51, discount_tax: 12.26, total_tax: 0.79, total: 7.28 },
		},
	},
	{
		name: 'case y5: three lines, fixed cart 40, then percent 50',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
			{ price: 10, quantity: 1, subtotal: '10', subtotalTax: '1.22' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '40' },
			{ discount_type: 'percent', amount: '50' },
		],
		store: {
			lines: [
				{ total: 26.49, total_tax: 3.23, taxes: [2.649, 0.58278] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 40, discount_tax: 4.88 },
				{ discount: 50.51, discount_tax: 6.16 },
			],
			order: { discount_total: 90.51, discount_tax: 11.04, total_tax: 3.23, total: 29.72 },
		},
	},
	{
		name: 'case y6: percent 100, then fixed cart 10 on a cart at zero',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '100' },
			{ discount_type: 'fixed_cart', amount: '10' },
		],
		store: {
			lines: [
				{ total: 0, total_tax: 0, taxes: [0, 0] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 107, discount_tax: 13.06 },
				{ discount: 0, discount_tax: 0 },
			],
			order: { discount_total: 107, discount_tax: 13.05, total_tax: 0, total: 0 },
		},
	},
	{
		name: 'case y7: the second fixed cart coupon is for the emptied product only',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 1, subtotal: '24', subtotalTax: '2.93' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '48' },
			{ discount_type: 'fixed_cart', amount: '20', product_ids: [2] },
		],
		store: {
			lines: [
				{ total: 39, total_tax: 4.76, taxes: [3.9, 0.858] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 48, discount_tax: 5.86 },
				{ discount: 20, discount_tax: 2.44 },
			],
			order: { discount_total: 68, discount_tax: 8.3, total_tax: 4.76, total: 43.76 },
		},
	},
	{
		name: 'case y8: a cent left over goes to the line with the highest original price',
		cart: [
			{ price: 30, quantity: 1, subtotal: '30', subtotalTax: '3.66' },
			{ price: 25, quantity: 1, subtotal: '25', subtotalTax: '3.05' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '50', product_ids: [1] },
			{ discount_type: 'fixed_cart', amount: '10.01' },
		],
		store: {
			lines: [
				{ total: 9.99, total_tax: 1.22, taxes: [0.999, 0.21978] },
				{ total: 20, total_tax: 2.44, taxes: [2, 0.44] },
			],
			coupons: [
				{ discount: 15, discount_tax: 1.83 },
				{ discount: 10.01, discount_tax: 1.22 },
			],
			order: { discount_total: 25.01, discount_tax: 3.05, total_tax: 3.66, total: 33.65 },
		},
	},
	{
		name: 'case y9: 10 x 1 and 1.35 x 3, percent 10, then fixed cart 4.87, cents left over',
		cart: [
			{ price: 10, quantity: 1, subtotal: '10', subtotalTax: '1.22' },
			{ price: 1.35, quantity: 3, subtotal: '4.05', subtotalTax: '0.5' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '10' },
			{ discount_type: 'fixed_cart', amount: '4.87' },
		],
		store: {
			lines: [
				{ total: 7.78, total_tax: 0.95, taxes: [0.778, 0.17116] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 1.4, discount_tax: 0.17 },
				{ discount: 4.87, discount_tax: 0.6 },
			],
			order: { discount_total: 6.27, discount_tax: 0.76, total_tax: 0.95, total: 8.73 },
		},
	},
	{
		name: 'case y11: 83 x 1, 24 x 2 and 10 x 3, three uneven fixed cart coupons',
		cart: [
			{ price: 83, quantity: 1, subtotal: '83', subtotalTax: '10.13' },
			{ price: 24, quantity: 2, subtotal: '48', subtotalTax: '5.86' },
			{ price: 10, quantity: 3, subtotal: '30', subtotalTax: '3.66' },
		],
		coupons: [
			{ discount_type: 'fixed_cart', amount: '33.33' },
			{ discount_type: 'fixed_cart', amount: '44.44' },
			{ discount_type: 'fixed_cart', amount: '21.01' },
		],
		store: {
			lines: [
				{ total: 60.06, total_tax: 7.33, taxes: [6.006, 1.32132] },
				{ total: 2.16, total_tax: 0.27, taxes: [0.216, 0.04752] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 33.33, discount_tax: 4.07 },
				{ discount: 44.44, discount_tax: 5.43 },
				{ discount: 21.01, discount_tax: 2.57 },
			],
			order: { discount_total: 98.78, discount_tax: 12.05, total_tax: 7.6, total: 69.82 },
		},
	},
	{
		name: 'case y21: 10 x 1 and 1.35 x 3, one coupon of 4.87',
		cart: [
			{ price: 10, quantity: 1, subtotal: '10', subtotalTax: '1.22' },
			{ price: 1.35, quantity: 3, subtotal: '4.05', subtotalTax: '0.5' },
		],
		coupons: [{ discount_type: 'fixed_cart', amount: '4.87' }],
		store: {
			lines: [
				{ total: 8.78, total_tax: 1.07, taxes: [0.878, 0.19316] },
				{ total: 0.4, total_tax: 0.05, taxes: [0.04, 0.0088] },
			],
			coupons: [{ discount: 4.87, discount_tax: 0.6 }],
			order: { discount_total: 4.87, discount_tax: 0.59, total_tax: 1.12, total: 10.3 },
		},
	},
	{
		name: 'case y22: 9.99 x 3 and 0.05 x 7, one coupon of 5',
		cart: [
			{ price: 9.99, quantity: 3, subtotal: '29.97', subtotalTax: '3.66' },
			{ price: 0.05, quantity: 7, subtotal: '0.35', subtotalTax: '0.05' },
		],
		coupons: [{ discount_type: 'fixed_cart', amount: '5' }],
		store: {
			lines: [
				{ total: 25.32, total_tax: 3.09, taxes: [2.532, 0.55704] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [{ discount: 5, discount_tax: 0.61 }],
			order: { discount_total: 5, discount_tax: 0.61, total_tax: 3.09, total: 28.41 },
		},
	},
	{
		name: 'case y23: 9.99 x 3, 3.33 and 0.05 x 7, percent 33, then fixed cart 5, cents left over',
		cart: [
			{ price: 9.99, quantity: 3, subtotal: '29.97', subtotalTax: '3.66' },
			{ price: 3.33, quantity: 1, subtotal: '3.33', subtotalTax: '0.4' },
			{ price: 0.05, quantity: 7, subtotal: '0.35', subtotalTax: '0.05' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '33' },
			{ discount_type: 'fixed_cart', amount: '5' },
		],
		store: {
			lines: [
				{ total: 16.5, total_tax: 2.01, taxes: [1.65, 0.363] },
				{ total: 1.05, total_tax: 0.13, taxes: [0.105, 0.0231] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 11.1, discount_tax: 1.35 },
				{ discount: 5, discount_tax: 0.62 },
			],
			order: { discount_total: 16.1, discount_tax: 1.96, total_tax: 2.14, total: 19.69 },
		},
	},
	{
		name: 'case z1: 40 x 1 and 0.05 x 500, percent 90 on the second, then fixed cart 5, cents lost',
		cart: [
			{ price: 40, quantity: 1, subtotal: '40', subtotalTax: '4.88' },
			{ price: 0.05, quantity: 500, subtotal: '25', subtotalTax: '3.05' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '90', product_ids: [2] },
			{ discount_type: 'fixed_cart', amount: '5' },
		],
		store: {
			lines: [
				{ total: 39.99, total_tax: 4.88, taxes: [3.999, 0.87978] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 22.5, discount_tax: 2.75 },
				{ discount: 2.51, discount_tax: 0.31 },
			],
			order: { discount_total: 25.01, discount_tax: 3.05, total_tax: 4.88, total: 44.87 },
		},
	},
	{
		name: 'case z2: 0.03 x 4 and 0.01 x 8, percent 10, fixed cart 0.07, then fixed cart 36, more than the cart',
		cart: [
			{ price: 0.03, quantity: 4, subtotal: '0.12', subtotalTax: '0.01' },
			{ price: 0.01, quantity: 8, subtotal: '0.08', subtotalTax: '0.01' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '10' },
			{ discount_type: 'fixed_cart', amount: '0.07' },
			{ discount_type: 'fixed_cart', amount: '36' },
		],
		store: {
			lines: [
				{ total: 0, total_tax: 0, taxes: [0, 0] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 0.02, discount_tax: 0 },
				{ discount: 0.07, discount_tax: 0 },
				{ discount: 0.11, discount_tax: 0.02 },
			],
			order: { discount_total: 0.2, discount_tax: 0.02, total_tax: 0, total: 0 },
		},
	},
	{
		name: 'case z3: six cheap lines, percent 33, then fixed cart 0.63, cents lost',
		cart: [
			{ price: 0.1, quantity: 2, subtotal: '0.2', subtotalTax: '0.02' },
			{ price: 0.02, quantity: 7, subtotal: '0.14', subtotalTax: '0.01' },
			{ price: 0.33, quantity: 4, subtotal: '1.32', subtotalTax: '0.16' },
			{ price: 0.15, quantity: 3, subtotal: '0.45', subtotalTax: '0.06' },
			{ price: 0.03, quantity: 7, subtotal: '0.21', subtotalTax: '0.02' },
			{ price: 0.05, quantity: 9, subtotal: '0.45', subtotalTax: '0.06' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '33' },
			{ discount_type: 'fixed_cart', amount: '0.63' },
		],
		store: {
			lines: [
				{ total: 0.1, total_tax: 0.01, taxes: [0.01, 0.0022] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
				{ total: 0.77, total_tax: 0.1, taxes: [0.077, 0.01694] },
				{ total: 0.25, total_tax: 0.04, taxes: [0.025, 0.0055] },
				{ total: 0.01, total_tax: 0, taxes: [0.001, 0.00022] },
				{ total: 0.13, total_tax: 0.01, taxes: [0.013, 0.00286] },
			],
			coupons: [
				{ discount: 0.91, discount_tax: 0.12 },
				{ discount: 0.6, discount_tax: 0.07 },
			],
			order: { discount_total: 1.51, discount_tax: 0.18, total_tax: 0.16, total: 1.42 },
		},
	},
	{
		name: 'case z4: 10 x 1, 0.06 x 2 and 0.01 x 4, percent 75, then fixed cart 0.07, exactly one cent per unit left is not the last pass',
		cart: [
			{ price: 10, quantity: 1, subtotal: '10', subtotalTax: '1.22' },
			{ price: 0.06, quantity: 2, subtotal: '0.12', subtotalTax: '0.01' },
			{ price: 0.01, quantity: 4, subtotal: '0.04', subtotalTax: '0' },
		],
		coupons: [
			{ discount_type: 'percent', amount: '75' },
			{ discount_type: 'fixed_cart', amount: '0.07' },
		],
		store: {
			lines: [
				{ total: 2.47, total_tax: 0.3, taxes: [0.247, 0.05434] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
				{ total: 0, total_tax: 0, taxes: [0, 0] },
			],
			coupons: [
				{ discount: 7.62, discount_tax: 0.93 },
				{ discount: 0.07, discount_tax: 0 },
			],
			order: { discount_total: 7.69, discount_tax: 0.94, total_tax: 0.3, total: 2.77 },
		},
	},
];

describe('stacked coupons settle to WooCommerce figures', () => {
	it('gives the second fixed-cart coupon its full amount (the reported sale)', () => {
		expect(settleStacked(reportedSale)).toEqual(reportedSale.store);
	});

	it.each(stackedCases)('$name', (stacked) => {
		expect(settleStacked(stacked)).toEqual(stacked.store);
	});
});

// These figures are what app 2.0.7 shows, not WooCommerce's: for the 50 % and 32.80 coupons the
// store itself gives less off (#4393).
describe('a coupon row never takes more than the line holds (#4394)', () => {
	const oneRate = { sequential: true, taxRates: rates.slice(0, 1) };
	const quarterLine = { price: 34, quantity: 0.25, subtotal: '8.5', subtotalTax: '0.85' };
	const quarterLineFree: StackedCase['store'] = {
		lines: [{ total: 0, total_tax: 0, taxes: [0] }],
		coupons: [{ discount: 8.5, discount_tax: 0.85 }],
		order: { discount_total: 8.5, discount_tax: 0.85, total_tax: 0, total: 0 },
	};
	const limitedCases: StackedCase[] = [
		{
			name: 'h1: percent 100, limit 1',
			...oneRate,
			cart: [quarterLine],
			coupons: [{ discount_type: 'percent', amount: '100', limit_usage_to_x_items: 1 }],
			store: quarterLineFree,
		},
		{
			name: 'h2: percent 50, limit 1',
			...oneRate,
			cart: [quarterLine],
			coupons: [{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 1 }],
			store: quarterLineFree,
		},
		{
			name: 'h3: fixed product 32.80, limit 1',
			...oneRate,
			cart: [quarterLine],
			coupons: [{ discount_type: 'fixed_product', amount: '32.80', limit_usage_to_x_items: 1 }],
			store: quarterLineFree,
		},
	];
	const twoCoupons: StackedCase = {
		name: 'h4: percent 50, limit 1, then percent 10 without a limit',
		...oneRate,
		cart: [quarterLine, { price: 10, quantity: 2, subtotal: '20', subtotalTax: '2' }],
		coupons: [
			{ discount_type: 'percent', amount: '50', limit_usage_to_x_items: 1 },
			{ discount_type: 'percent', amount: '10' },
		],
		store: {
			lines: [
				{ total: 0, total_tax: 0, taxes: [0] },
				{ total: 18, total_tax: 1.8, taxes: [1.8] },
			],
			coupons: [
				{ discount: 8.5, discount_tax: 0.85 },
				{ discount: 2, discount_tax: 0.2 },
			],
			order: { discount_total: 10.5, discount_tax: 1.05, total_tax: 1.8, total: 19.8 },
		},
	};

	it.each([...limitedCases, twoCoupons])('$name', (stacked) => {
		expect(settleStacked(stacked)).toEqual(stacked.store);
	});

	it('h4: the coupon rows add up to the order discount', () => {
		const { coupons, order } = settleStacked(twoCoupons);
		const sum = (key: 'discount' | 'discount_tax') =>
			coupons.reduce((total, coupon) => total + coupon[key], 0);
		expect(sum('discount')).toBeCloseTo(order.discount_total, 6);
		expect(sum('discount_tax')).toBeCloseTo(order.discount_tax, 6);
	});
});
