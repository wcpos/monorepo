/**
 * Coupons limited to products and categories. Every `store` figure is WooCommerce 11.2.2's own
 * answer: a plain WC_Order (no POS plugin), `apply_coupon()`, one 10 % tax rate.
 * A refused row is the store's "not applicable to selected products".
 */
import { createCartConfig } from '../../config';
import { settleCart, type SettleOptions } from '../../settle';

import type { CartSnapshot } from '../../snapshot';
import type { CouponContext, CouponInput, TaxRateInput } from '../../types';

interface RestrictionCase {
	name: string;
	pricesIncludeTax?: boolean;
	cart: {
		product_id: number;
		variation_id: number;
		price: number;
		regular_price: number;
		categories: number[];
		subtotal: string;
		subtotal_tax: string;
	}[];
	coupon: Omit<CouponInput, 'code'>;
	store: {
		refused: boolean;
		lines: { total: number; total_tax: number }[];
		coupon: { discount: number; discount_tax: number };
		order: { discount_total: number; discount_tax: number; total_tax: number; total: number };
	};
}

const rates: TaxRateInput[] = [
	{ id: 1, rate: '10', compound: false, order: 1, priority: 1, class: 'standard' },
];

function settle(
	{ cart, coupon, pricesIncludeTax }: RestrictionCase,
	validate?: SettleOptions['validate']
) {
	const snapshot: CartSnapshot = {
		line_items: cart.map((line) => ({
			product_id: line.product_id,
			variation_id: line.variation_id,
			quantity: 1,
			subtotal: line.subtotal,
			subtotal_tax: line.subtotal_tax,
			total: line.subtotal,
			total_tax: line.subtotal_tax,
			tax_class: '',
			taxes: rates.map(({ id, rate }) => {
				const tax = String(Number(((Number(line.subtotal) * Number(rate)) / 100).toFixed(6)));
				return { id, subtotal: tax, total: tax };
			}),
			meta_data: [
				{
					key: '_woocommerce_pos_data',
					value: JSON.stringify({
						price: String(line.price),
						regular_price: String(line.regular_price),
						tax_status: 'taxable',
					}),
				},
			],
		})),
		coupon_lines: validate
			? []
			: [{ code: 'coupon-0', discount: '0', discount_tax: '0', meta_data: [] }],
	};
	const coupons: CouponContext = {
		coupons: new Map([['coupon-0', { code: 'coupon-0', ...coupon }]]),
		productCategories: new Map(
			cart.map(({ product_id, categories }) => [product_id, categories.map((id) => ({ id }))])
		),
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
		calcDiscountsSequentially: false,
	});
	return settleCart(snapshot, config, { coupons, validate });
}

function settledFigures(row: RestrictionCase) {
	const result = settle(row);
	if (!result.ok) throw new Error(`settleCart failed: ${JSON.stringify(result.error)}`);
	const { patch } = result;
	const [couponLine] = patch.coupon_lines!;
	return {
		lines: patch.line_items!.map((line) => ({
			total: Number(line.total),
			total_tax: Number(line.total_tax),
		})),
		coupon: {
			discount: Number(couponLine.discount),
			discount_tax: Number(couponLine.discount_tax),
		},
		order: {
			discount_total: Number(patch.discount_total),
			discount_tax: Number(patch.discount_tax),
			total_tax: Number(patch.total_tax),
			total: Number(patch.total),
		},
	};
}

const cases: RestrictionCase[] = [
	{
		name: 'r1: A + C, 50 percent, only A or category Sale',
		cart: [
			{
				product_id: 1,
				variation_id: 0,
				price: 30,
				regular_price: 30,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
			{
				product_id: 2,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [100],
				subtotal: '20',
				subtotal_tax: '2',
			},
		],
		coupon: { discount_type: 'percent', amount: '50', product_ids: [1], product_categories: [100] },
		store: {
			refused: false,
			lines: [
				{ total: 15.0, total_tax: 1.5 },
				{ total: 10.0, total_tax: 1.0 },
			],
			coupon: { discount: 25.0, discount_tax: 2.5 },
			order: { discount_total: 25.0, discount_tax: 2.5, total_tax: 2.5, total: 27.5 },
		},
	},
	{
		name: 'r2: A + B, 50 percent, only B or category Sale',
		cart: [
			{
				product_id: 1,
				variation_id: 0,
				price: 30,
				regular_price: 30,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
			{
				product_id: 3,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [],
				subtotal: '20',
				subtotal_tax: '2',
			},
		],
		coupon: { discount_type: 'percent', amount: '50', product_ids: [3], product_categories: [100] },
		store: {
			refused: false,
			lines: [
				{ total: 15.0, total_tax: 1.5 },
				{ total: 10.0, total_tax: 1.0 },
			],
			coupon: { discount: 25.0, discount_tax: 2.5 },
			order: { discount_total: 25.0, discount_tax: 2.5, total_tax: 2.5, total: 27.5 },
		},
	},
	{
		name: 'r3: A + B + D, 50 percent, only B or category Sale',
		cart: [
			{
				product_id: 1,
				variation_id: 0,
				price: 30,
				regular_price: 30,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
			{
				product_id: 3,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [],
				subtotal: '20',
				subtotal_tax: '2',
			},
			{
				product_id: 4,
				variation_id: 0,
				price: 10,
				regular_price: 10,
				categories: [],
				subtotal: '10',
				subtotal_tax: '1',
			},
		],
		coupon: { discount_type: 'percent', amount: '50', product_ids: [3], product_categories: [100] },
		store: {
			refused: false,
			lines: [
				{ total: 15.0, total_tax: 1.5 },
				{ total: 10.0, total_tax: 1.0 },
				{ total: 10.0, total_tax: 1.0 },
			],
			coupon: { discount: 25.0, discount_tax: 2.5 },
			order: { discount_total: 25.0, discount_tax: 2.5, total_tax: 3.5, total: 38.5 },
		},
	},
	{
		name: 'r4: B + D, 50 percent, only B or category Sale',
		cart: [
			{
				product_id: 3,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [],
				subtotal: '20',
				subtotal_tax: '2',
			},
			{
				product_id: 4,
				variation_id: 0,
				price: 10,
				regular_price: 10,
				categories: [],
				subtotal: '10',
				subtotal_tax: '1',
			},
		],
		coupon: { discount_type: 'percent', amount: '50', product_ids: [3], product_categories: [100] },
		store: {
			refused: true,
			lines: [
				{ total: 20.0, total_tax: 2.0 },
				{ total: 10.0, total_tax: 1.0 },
			],
			coupon: { discount: 0, discount_tax: 0 },
			order: { discount_total: 0.0, discount_tax: 0.0, total_tax: 3.0, total: 33.0 },
		},
	},
	{
		name: 'r5: A + D, 50 percent, only B or category Sale',
		cart: [
			{
				product_id: 1,
				variation_id: 0,
				price: 30,
				regular_price: 30,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
			{
				product_id: 4,
				variation_id: 0,
				price: 10,
				regular_price: 10,
				categories: [],
				subtotal: '10',
				subtotal_tax: '1',
			},
		],
		coupon: { discount_type: 'percent', amount: '50', product_ids: [3], product_categories: [100] },
		store: {
			refused: true,
			lines: [
				{ total: 30.0, total_tax: 3.0 },
				{ total: 10.0, total_tax: 1.0 },
			],
			coupon: { discount: 0, discount_tax: 0 },
			order: { discount_total: 0.0, discount_tax: 0.0, total_tax: 4.0, total: 44.0 },
		},
	},
	{
		name: 'r6: A + C, 5 fixed_product, only A or category Sale',
		cart: [
			{
				product_id: 1,
				variation_id: 0,
				price: 30,
				regular_price: 30,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
			{
				product_id: 2,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [100],
				subtotal: '20',
				subtotal_tax: '2',
			},
		],
		coupon: {
			discount_type: 'fixed_product',
			amount: '5',
			product_ids: [1],
			product_categories: [100],
		},
		store: {
			refused: false,
			lines: [
				{ total: 25.0, total_tax: 2.5 },
				{ total: 15.0, total_tax: 1.5 },
			],
			coupon: { discount: 10.0, discount_tax: 1.0 },
			order: { discount_total: 10.0, discount_tax: 1.0, total_tax: 4.0, total: 44.0 },
		},
	},
	{
		name: 'r7: A + C, 50 percent, only A or category Sale, limit 1',
		cart: [
			{
				product_id: 1,
				variation_id: 0,
				price: 30,
				regular_price: 30,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
			{
				product_id: 2,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [100],
				subtotal: '20',
				subtotal_tax: '2',
			},
		],
		coupon: {
			discount_type: 'percent',
			amount: '50',
			product_ids: [1],
			product_categories: [100],
			limit_usage_to_x_items: 1,
		},
		store: {
			refused: false,
			lines: [
				{ total: 15.0, total_tax: 1.5 },
				{ total: 20.0, total_tax: 2.0 },
			],
			coupon: { discount: 15.0, discount_tax: 1.5 },
			order: { discount_total: 15.0, discount_tax: 1.5, total_tax: 3.5, total: 38.5 },
		},
	},
	{
		name: 'r8: A + C, 50 percent, only C or category Sale, limit 1',
		cart: [
			{
				product_id: 1,
				variation_id: 0,
				price: 30,
				regular_price: 30,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
			{
				product_id: 2,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [100],
				subtotal: '20',
				subtotal_tax: '2',
			},
		],
		coupon: {
			discount_type: 'percent',
			amount: '50',
			product_ids: [2],
			product_categories: [100],
			limit_usage_to_x_items: 1,
		},
		store: {
			refused: false,
			lines: [
				{ total: 15.0, total_tax: 1.5 },
				{ total: 20.0, total_tax: 2.0 },
			],
			coupon: { discount: 15.0, discount_tax: 1.5 },
			order: { discount_total: 15.0, discount_tax: 1.5, total_tax: 3.5, total: 38.5 },
		},
	},
	{
		name: 'r9: A + C + D, 12 fixed_cart, only A or category Sale',
		cart: [
			{
				product_id: 1,
				variation_id: 0,
				price: 30,
				regular_price: 30,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
			{
				product_id: 2,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [100],
				subtotal: '20',
				subtotal_tax: '2',
			},
			{
				product_id: 4,
				variation_id: 0,
				price: 10,
				regular_price: 10,
				categories: [],
				subtotal: '10',
				subtotal_tax: '1',
			},
		],
		coupon: {
			discount_type: 'fixed_cart',
			amount: '12',
			product_ids: [1],
			product_categories: [100],
		},
		store: {
			refused: false,
			lines: [
				{ total: 26.0, total_tax: 2.6 },
				{ total: 16.0, total_tax: 1.6 },
				{ total: 6.0, total_tax: 0.6 },
			],
			coupon: { discount: 12.0, discount_tax: 1.2 },
			order: { discount_total: 12.0, discount_tax: 1.2, total_tax: 4.8, total: 52.8 },
		},
	},
	{
		name: 'r10: A + B + D, 12 fixed_cart, only B or category Sale',
		cart: [
			{
				product_id: 1,
				variation_id: 0,
				price: 30,
				regular_price: 30,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
			{
				product_id: 3,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [],
				subtotal: '20',
				subtotal_tax: '2',
			},
			{
				product_id: 4,
				variation_id: 0,
				price: 10,
				regular_price: 10,
				categories: [],
				subtotal: '10',
				subtotal_tax: '1',
			},
		],
		coupon: {
			discount_type: 'fixed_cart',
			amount: '12',
			product_ids: [3],
			product_categories: [100],
		},
		store: {
			refused: false,
			lines: [
				{ total: 26.0, total_tax: 2.6 },
				{ total: 16.0, total_tax: 1.6 },
				{ total: 6.0, total_tax: 0.6 },
			],
			coupon: { discount: 12.0, discount_tax: 1.2 },
			order: { discount_total: 12.0, discount_tax: 1.2, total_tax: 4.8, total: 52.8 },
		},
	},
	{
		name: 'r11: B + D, 12 fixed_cart, only B or category Sale',
		cart: [
			{
				product_id: 3,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [],
				subtotal: '20',
				subtotal_tax: '2',
			},
			{
				product_id: 4,
				variation_id: 0,
				price: 10,
				regular_price: 10,
				categories: [],
				subtotal: '10',
				subtotal_tax: '1',
			},
		],
		coupon: {
			discount_type: 'fixed_cart',
			amount: '12',
			product_ids: [3],
			product_categories: [100],
		},
		store: {
			refused: true,
			lines: [
				{ total: 20.0, total_tax: 2.0 },
				{ total: 10.0, total_tax: 1.0 },
			],
			coupon: { discount: 0, discount_tax: 0 },
			order: { discount_total: 0.0, discount_tax: 0.0, total_tax: 3.0, total: 33.0 },
		},
	},
	{
		name: 'r12: A + C, 50 percent, only A or category Sale, not A',
		cart: [
			{
				product_id: 1,
				variation_id: 0,
				price: 30,
				regular_price: 30,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
			{
				product_id: 2,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [100],
				subtotal: '20',
				subtotal_tax: '2',
			},
		],
		coupon: {
			discount_type: 'percent',
			amount: '50',
			product_ids: [1],
			product_categories: [100],
			excluded_product_ids: [1],
		},
		store: {
			refused: false,
			lines: [
				{ total: 30.0, total_tax: 3.0 },
				{ total: 10.0, total_tax: 1.0 },
			],
			coupon: { discount: 10.0, discount_tax: 1.0 },
			order: { discount_total: 10.0, discount_tax: 1.0, total_tax: 4.0, total: 44.0 },
		},
	},
	{
		name: 'r13: A + X, 50 percent, only X or category Sale, not category X',
		cart: [
			{
				product_id: 1,
				variation_id: 0,
				price: 30,
				regular_price: 30,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
			{
				product_id: 5,
				variation_id: 0,
				price: 40,
				regular_price: 40,
				categories: [100, 101],
				subtotal: '40',
				subtotal_tax: '4',
			},
		],
		coupon: {
			discount_type: 'percent',
			amount: '50',
			product_ids: [5],
			product_categories: [100],
			excluded_product_categories: [101],
		},
		store: {
			refused: false,
			lines: [
				{ total: 15.0, total_tax: 1.5 },
				{ total: 40.0, total_tax: 4.0 },
			],
			coupon: { discount: 15.0, discount_tax: 1.5 },
			order: { discount_total: 15.0, discount_tax: 1.5, total_tax: 5.5, total: 60.5 },
		},
	},
	{
		name: 'r14: S + B, 50 percent, only B or category Sale, no sale items',
		cart: [
			{
				product_id: 6,
				variation_id: 0,
				price: 30,
				regular_price: 50,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
			{
				product_id: 3,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [],
				subtotal: '20',
				subtotal_tax: '2',
			},
		],
		coupon: {
			discount_type: 'percent',
			amount: '50',
			product_ids: [3],
			product_categories: [100],
			exclude_sale_items: true,
		},
		store: {
			refused: true,
			lines: [
				{ total: 30.0, total_tax: 3.0 },
				{ total: 20.0, total_tax: 2.0 },
			],
			coupon: { discount: 0, discount_tax: 0 },
			order: { discount_total: 0.0, discount_tax: 0.0, total_tax: 5.0, total: 55.0 },
		},
	},
	{
		name: 'r15: S + B + C, 50 percent, only B or category Sale, no sale items',
		cart: [
			{
				product_id: 6,
				variation_id: 0,
				price: 30,
				regular_price: 50,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
			{
				product_id: 3,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [],
				subtotal: '20',
				subtotal_tax: '2',
			},
			{
				product_id: 2,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [100],
				subtotal: '20',
				subtotal_tax: '2',
			},
		],
		coupon: {
			discount_type: 'percent',
			amount: '50',
			product_ids: [3],
			product_categories: [100],
			exclude_sale_items: true,
		},
		store: {
			refused: false,
			lines: [
				{ total: 30.0, total_tax: 3.0 },
				{ total: 10.0, total_tax: 1.0 },
				{ total: 10.0, total_tax: 1.0 },
			],
			coupon: { discount: 20.0, discount_tax: 2.0 },
			order: { discount_total: 20.0, discount_tax: 2.0, total_tax: 5.0, total: 55.0 },
		},
	},
	{
		name: 'r16: S + C, 50 percent, only S or category Sale, no sale items',
		cart: [
			{
				product_id: 6,
				variation_id: 0,
				price: 30,
				regular_price: 50,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
			{
				product_id: 2,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [100],
				subtotal: '20',
				subtotal_tax: '2',
			},
		],
		coupon: {
			discount_type: 'percent',
			amount: '50',
			product_ids: [6],
			product_categories: [100],
			exclude_sale_items: true,
		},
		store: {
			refused: false,
			lines: [
				{ total: 30.0, total_tax: 3.0 },
				{ total: 10.0, total_tax: 1.0 },
			],
			coupon: { discount: 10.0, discount_tax: 1.0 },
			order: { discount_total: 10.0, discount_tax: 1.0, total_tax: 4.0, total: 44.0 },
		},
	},
	{
		name: 'r17: A, 50 percent, only A or category Sale, not A',
		cart: [
			{
				product_id: 1,
				variation_id: 0,
				price: 30,
				regular_price: 30,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
		],
		coupon: {
			discount_type: 'percent',
			amount: '50',
			product_ids: [1],
			product_categories: [100],
			excluded_product_ids: [1],
		},
		store: {
			refused: true,
			lines: [{ total: 30.0, total_tax: 3.0 }],
			coupon: { discount: 0, discount_tax: 0 },
			order: { discount_total: 0.0, discount_tax: 0.0, total_tax: 3.0, total: 33.0 },
		},
	},
	// r18 and r19 are not recorded from a store: their figures are worked out from WooCommerce's
	// rules (class-wc-discounts.php 801 and 850, class-wc-coupon.php 1021).
	{
		name: 'r18: A + B, 50 percent, only B or category Sale, not A',
		cart: [
			{
				product_id: 1,
				variation_id: 0,
				price: 30,
				regular_price: 30,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
			{
				product_id: 3,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [],
				subtotal: '20',
				subtotal_tax: '2',
			},
		],
		coupon: {
			discount_type: 'percent',
			amount: '50',
			product_ids: [3],
			product_categories: [100],
			excluded_product_ids: [1],
		},
		store: {
			refused: false,
			lines: [
				{ total: 30.0, total_tax: 3.0 },
				{ total: 10.0, total_tax: 1.0 },
			],
			coupon: { discount: 10.0, discount_tax: 1.0 },
			order: { discount_total: 10.0, discount_tax: 1.0, total_tax: 4.0, total: 44.0 },
		},
	},
	{
		name: 'r19: A + B, 50 percent, only B or category Sale, not category Y',
		cart: [
			{
				product_id: 1,
				variation_id: 0,
				price: 30,
				regular_price: 30,
				categories: [100, 101],
				subtotal: '30',
				subtotal_tax: '3',
			},
			{
				product_id: 3,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [],
				subtotal: '20',
				subtotal_tax: '2',
			},
		],
		coupon: {
			discount_type: 'percent',
			amount: '50',
			product_ids: [3],
			product_categories: [100],
			excluded_product_categories: [101],
		},
		store: {
			refused: false,
			lines: [
				{ total: 30.0, total_tax: 3.0 },
				{ total: 10.0, total_tax: 1.0 },
			],
			coupon: { discount: 10.0, discount_tax: 1.0 },
			order: { discount_total: 10.0, discount_tax: 1.0, total_tax: 4.0, total: 44.0 },
		},
	},
	{
		name: 'v1: V1, 50 percent, only V1',
		cart: [
			{
				product_id: 7,
				variation_id: 71,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
		],
		coupon: { discount_type: 'percent', amount: '50', product_ids: [71] },
		store: {
			refused: false,
			lines: [{ total: 20.0, total_tax: 2.0 }],
			coupon: { discount: 20.0, discount_tax: 2.0 },
			order: { discount_total: 20.0, discount_tax: 2.0, total_tax: 2.0, total: 22.0 },
		},
	},
	{
		name: 'v2: V1 + V2, 50 percent, only V1',
		cart: [
			{
				product_id: 7,
				variation_id: 71,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
			{
				product_id: 7,
				variation_id: 72,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
		],
		coupon: { discount_type: 'percent', amount: '50', product_ids: [71] },
		store: {
			refused: false,
			lines: [
				{ total: 20.0, total_tax: 2.0 },
				{ total: 40.0, total_tax: 4.0 },
			],
			coupon: { discount: 20.0, discount_tax: 2.0 },
			order: { discount_total: 20.0, discount_tax: 2.0, total_tax: 6.0, total: 66.0 },
		},
	},
	{
		name: 'v3: V2, 50 percent, only V1',
		cart: [
			{
				product_id: 7,
				variation_id: 72,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
		],
		coupon: { discount_type: 'percent', amount: '50', product_ids: [71] },
		store: {
			refused: true,
			lines: [{ total: 40.0, total_tax: 4.0 }],
			coupon: { discount: 0, discount_tax: 0 },
			order: { discount_total: 0.0, discount_tax: 0.0, total_tax: 4.0, total: 44.0 },
		},
	},
	{
		name: 'v4: V1 + V2, 50 percent, only V',
		cart: [
			{
				product_id: 7,
				variation_id: 71,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
			{
				product_id: 7,
				variation_id: 72,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
		],
		coupon: { discount_type: 'percent', amount: '50', product_ids: [7] },
		store: {
			refused: false,
			lines: [
				{ total: 20.0, total_tax: 2.0 },
				{ total: 20.0, total_tax: 2.0 },
			],
			coupon: { discount: 40.0, discount_tax: 4.0 },
			order: { discount_total: 40.0, discount_tax: 4.0, total_tax: 4.0, total: 44.0 },
		},
	},
	{
		name: 'v5: V1 + V2, 50 percent, not V1',
		cart: [
			{
				product_id: 7,
				variation_id: 71,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
			{
				product_id: 7,
				variation_id: 72,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
		],
		coupon: { discount_type: 'percent', amount: '50', excluded_product_ids: [71] },
		store: {
			refused: false,
			lines: [
				{ total: 40.0, total_tax: 4.0 },
				{ total: 20.0, total_tax: 2.0 },
			],
			coupon: { discount: 20.0, discount_tax: 2.0 },
			order: { discount_total: 20.0, discount_tax: 2.0, total_tax: 6.0, total: 66.0 },
		},
	},
	{
		name: 'v6: V1, 50 percent, not V1',
		cart: [
			{
				product_id: 7,
				variation_id: 71,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
		],
		coupon: { discount_type: 'percent', amount: '50', excluded_product_ids: [71] },
		store: {
			refused: true,
			lines: [{ total: 40.0, total_tax: 4.0 }],
			coupon: { discount: 0, discount_tax: 0 },
			order: { discount_total: 0.0, discount_tax: 0.0, total_tax: 4.0, total: 44.0 },
		},
	},
	{
		name: 'v7: V1 + V2 + A, 50 percent, only V1 or category Sale',
		cart: [
			{
				product_id: 7,
				variation_id: 71,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
			{
				product_id: 7,
				variation_id: 72,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
			{
				product_id: 1,
				variation_id: 0,
				price: 30,
				regular_price: 30,
				categories: [100],
				subtotal: '30',
				subtotal_tax: '3',
			},
		],
		coupon: {
			discount_type: 'percent',
			amount: '50',
			product_ids: [71],
			product_categories: [100],
		},
		store: {
			refused: false,
			lines: [
				{ total: 20.0, total_tax: 2.0 },
				{ total: 40.0, total_tax: 4.0 },
				{ total: 15.0, total_tax: 1.5 },
			],
			coupon: { discount: 35.0, discount_tax: 3.5 },
			order: { discount_total: 35.0, discount_tax: 3.5, total_tax: 7.5, total: 82.5 },
		},
	},
	{
		name: 'v8: V1 + D, 12 fixed_cart, only V1',
		cart: [
			{
				product_id: 7,
				variation_id: 71,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
			{
				product_id: 4,
				variation_id: 0,
				price: 10,
				regular_price: 10,
				categories: [],
				subtotal: '10',
				subtotal_tax: '1',
			},
		],
		coupon: { discount_type: 'fixed_cart', amount: '12', product_ids: [71] },
		store: {
			refused: false,
			lines: [
				{ total: 34.0, total_tax: 3.4 },
				{ total: 4.0, total_tax: 0.4 },
			],
			coupon: { discount: 12.0, discount_tax: 1.2 },
			order: { discount_total: 12.0, discount_tax: 1.2, total_tax: 3.8, total: 41.8 },
		},
	},
	{
		name: 'v9: V2 + D, 12 fixed_cart, only V1',
		cart: [
			{
				product_id: 7,
				variation_id: 72,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
			{
				product_id: 4,
				variation_id: 0,
				price: 10,
				regular_price: 10,
				categories: [],
				subtotal: '10',
				subtotal_tax: '1',
			},
		],
		coupon: { discount_type: 'fixed_cart', amount: '12', product_ids: [71] },
		store: {
			refused: true,
			lines: [
				{ total: 40.0, total_tax: 4.0 },
				{ total: 10.0, total_tax: 1.0 },
			],
			coupon: { discount: 0, discount_tax: 0 },
			order: { discount_total: 0.0, discount_tax: 0.0, total_tax: 5.0, total: 55.0 },
		},
	},
	{
		name: 'v10: V1 + V2, 5 fixed_product, only V1',
		cart: [
			{
				product_id: 7,
				variation_id: 71,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
			{
				product_id: 7,
				variation_id: 72,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
		],
		coupon: { discount_type: 'fixed_product', amount: '5', product_ids: [71] },
		store: {
			refused: false,
			lines: [
				{ total: 35.0, total_tax: 3.5 },
				{ total: 40.0, total_tax: 4.0 },
			],
			coupon: { discount: 5.0, discount_tax: 0.5 },
			order: { discount_total: 5.0, discount_tax: 0.5, total_tax: 7.5, total: 82.5 },
		},
	},
	{
		name: 'v11: V1 + V2, 50 percent, not V',
		cart: [
			{
				product_id: 7,
				variation_id: 71,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
			{
				product_id: 7,
				variation_id: 72,
				price: 40,
				regular_price: 40,
				categories: [],
				subtotal: '40',
				subtotal_tax: '4',
			},
		],
		coupon: { discount_type: 'percent', amount: '50', excluded_product_ids: [7] },
		store: {
			refused: true,
			lines: [
				{ total: 40.0, total_tax: 4.0 },
				{ total: 40.0, total_tax: 4.0 },
			],
			coupon: { discount: 0, discount_tax: 0 },
			order: { discount_total: 0.0, discount_tax: 0.0, total_tax: 8.0, total: 88.0 },
		},
	},
	{
		name: 'v12: W1 + D, 50 percent, only category Sale',
		cart: [
			{
				product_id: 8,
				variation_id: 81,
				price: 40,
				regular_price: 40,
				categories: [100],
				subtotal: '40',
				subtotal_tax: '4',
			},
			{
				product_id: 4,
				variation_id: 0,
				price: 10,
				regular_price: 10,
				categories: [],
				subtotal: '10',
				subtotal_tax: '1',
			},
		],
		coupon: { discount_type: 'percent', amount: '50', product_categories: [100] },
		store: {
			refused: false,
			lines: [
				{ total: 20.0, total_tax: 2.0 },
				{ total: 10.0, total_tax: 1.0 },
			],
			coupon: { discount: 20.0, discount_tax: 2.0 },
			order: { discount_total: 20.0, discount_tax: 2.0, total_tax: 3.0, total: 33.0 },
		},
	},
	{
		name: 'i1: A + C, 50 percent, only A or category Sale, prices with tax',
		pricesIncludeTax: true,
		cart: [
			{
				product_id: 1,
				variation_id: 0,
				price: 30,
				regular_price: 30,
				categories: [100],
				subtotal: '27.272727',
				subtotal_tax: '2.73',
			},
			{
				product_id: 2,
				variation_id: 0,
				price: 20,
				regular_price: 20,
				categories: [100],
				subtotal: '18.181818',
				subtotal_tax: '1.82',
			},
		],
		coupon: { discount_type: 'percent', amount: '50', product_ids: [1], product_categories: [100] },
		store: {
			refused: false,
			lines: [
				{ total: 13.636363, total_tax: 1.36 },
				{ total: 9.090909, total_tax: 0.91 },
			],
			coupon: { discount: 22.73, discount_tax: 2.27 },
			order: { discount_total: 22.72, discount_tax: 2.27, total_tax: 2.27, total: 25.0 },
		},
	},
];

describe('coupons limited to products and categories', () => {
	it.each(cases)("asks the store's price: $name", (row) => {
		const { lines, coupon, order } = row.store;
		expect(settledFigures(row)).toEqual({ lines, coupon, order });
	});

	it.each(cases)('takes or refuses the coupon as the store does: $name', (row) => {
		const result = settle(row, { codes: ['coupon-0'], now: Date.UTC(2026, 11, 29) });
		if (row.store.refused) {
			expect(result).toMatchObject({
				ok: false,
				error: { code: 'invalid_coupon', rejection: { code: 'not_applicable_to_cart' } },
			});
		} else {
			expect(result.ok).toBe(true);
		}
	});
});
