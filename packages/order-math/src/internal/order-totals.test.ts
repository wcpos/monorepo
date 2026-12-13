import { ORDER_MONEY_ORACLE } from '@wcpos/sync-core/testing';

import { calculateOrderTotals } from './order-totals';

describe('calculateOrderTotals', () => {
	const mockTaxRates = [
		{ id: 1, name: 'Tax 1', rate: '10', compound: false },
		{ id: 2, name: 'Tax 2', rate: '5', compound: true },
	] as any; // Cast to any for testing with mock data

	describe('basic calculations', () => {
		it('calculates totals correctly for simple line items', () => {
			const lineItems = [
				{
					subtotal: '100',
					total: '90',
					subtotal_tax: '10',
					total_tax: '9',
					taxes: [{ id: 1, total: '9' }],
				},
			];
			const shippingLines = [{ total: '10', total_tax: '1', taxes: [{ id: 1, total: '1' }] }];
			const feeLines = [{ total: '5', total_tax: '0.5', taxes: [{ id: 2, total: '0.5' }] }];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				shippingLines: shippingLines as any,
				feeLines: feeLines as any,
				taxRates: mockTaxRates,
				taxRoundAtSubtotal: false,
			});

			// Based on implementation logic:
			// - Line item: subtotal=100, total=90, subtotal_tax=10, total_tax=9
			//   discount_total = 100 - 90 = 10, discount_tax = 10 - 9 = 1
			//   taxLines[1].tax_total += 9
			// - Shipping: total=10, total_tax=1
			//   taxLines[1].shipping_tax_total += 1
			// - Fee: total=5, total_tax=0.5
			//   taxLines[2].tax_total += 0.5
			// cart_tax = sumBy(taxLines, 'tax_total') = 9 + 0.5 = 9.5
			// total = 90 + 5 + 10 = 105, total_tax = 9 + 0.5 + 1 = 10.5
			// final total = total + total_tax = 115.5
			expect(result).toEqual({
				discount_total: '10',
				discount_tax: '1',
				shipping_total: '10',
				shipping_tax: '1',
				cart_tax: '9.5',
				total: '115.5',
				total_tax: '10.5',
				tax_lines: expect.arrayContaining([
					expect.objectContaining({
						rate_id: 1,
						tax_total: '9',
						shipping_tax_total: '1',
					}),
					expect.objectContaining({
						rate_id: 2,
						tax_total: '0.5',
						shipping_tax_total: '0',
					}),
				]),
				subtotal: '100',
				subtotal_tax: '10',
				fee_total: '5',
				fee_tax: '0.5',
				coupon_total: '0',
				coupon_tax: '0',
			});
		});

		it('handles empty input arrays', () => {
			const result = calculateOrderTotals({
				lineItems: [],
				shippingLines: [],
				feeLines: [],
				taxRates: mockTaxRates,
				taxRoundAtSubtotal: false,
			});

			expect(result).toEqual({
				discount_total: '0',
				discount_tax: '0',
				shipping_total: '0',
				shipping_tax: '0',
				cart_tax: '0',
				total: '0',
				total_tax: '0',
				tax_lines: [],
				subtotal: '0',
				subtotal_tax: '0',
				fee_total: '0',
				fee_tax: '0',
				coupon_total: '0',
				coupon_tax: '0',
			});
		});

		it('handles undefined inputs by using default empty arrays', () => {
			const result = calculateOrderTotals({
				taxRates: mockTaxRates,
			});

			expect(result).toEqual({
				discount_total: '0',
				discount_tax: '0',
				shipping_total: '0',
				shipping_tax: '0',
				cart_tax: '0',
				total: '0',
				total_tax: '0',
				tax_lines: [],
				subtotal: '0',
				subtotal_tax: '0',
				fee_total: '0',
				fee_tax: '0',
				coupon_total: '0',
				coupon_tax: '0',
			});
		});
	});

	describe('parseNumber edge cases', () => {
		it('handles NaN and undefined values by treating them as 0', () => {
			const lineItems = [
				{
					subtotal: 'not-a-number', // isNaN('not-a-number') = true -> 0
					total: NaN, // isNaN(NaN) = true -> 0
					subtotal_tax: undefined, // isNaN(undefined) = true -> 0
					total_tax: '0',
					taxes: [],
				},
			];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				taxRates: mockTaxRates,
			});

			// NaN/undefined values should be treated as 0
			expect(result.subtotal).toBe('0');
			expect(result.total).toBe('0');
			expect(result.subtotal_tax).toBe('0');
			expect(result.total_tax).toBe('0');
			expect(result.discount_total).toBe('0');
		});

		it('handles null values by treating them as 0', () => {
			const lineItems = [
				{
					subtotal: '100',
					total: null,
					subtotal_tax: '0',
					total_tax: '0',
					taxes: [],
				},
			];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				taxRates: mockTaxRates,
			});

			// null is treated as 0
			expect(result.total).toBe('0');
		});

		it('handles numeric strings correctly', () => {
			const lineItems = [
				{
					subtotal: '50.5',
					total: '45.5',
					subtotal_tax: '5.05',
					total_tax: '4.55',
					taxes: [{ id: 1, total: '4.55' }],
				},
			];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				taxRates: mockTaxRates,
			});

			expect(result.subtotal).toBe('50.5');
			expect(result.total).toBe('50.05'); // total + total_tax
			expect(result.discount_total).toBe('5'); // 50.5 - 45.5
		});
	});

	describe('taxes array handling', () => {
		it('handles line items without taxes array', () => {
			const lineItems = [
				{
					subtotal: '100',
					total: '100',
					subtotal_tax: '0',
					total_tax: '0',
					// No taxes property
				},
			];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				taxRates: mockTaxRates,
			});

			expect(result.subtotal).toBe('100');
			expect(result.tax_lines).toEqual([]);
		});

		it('handles fee lines without taxes array', () => {
			const feeLines = [
				{
					total: '10',
					total_tax: '0',
					// No taxes property
				},
			];

			const result = calculateOrderTotals({
				feeLines: feeLines as any,
				taxRates: mockTaxRates,
			});

			expect(result.fee_total).toBe('10');
			expect(result.tax_lines).toEqual([]);
		});

		it('handles shipping lines without taxes array', () => {
			const shippingLines = [
				{
					total: '15',
					total_tax: '0',
					// No taxes property
				},
			];

			const result = calculateOrderTotals({
				shippingLines: shippingLines as any,
				taxRates: mockTaxRates,
			});

			expect(result.shipping_total).toBe('15');
			expect(result.tax_lines).toEqual([]);
		});

		it('handles taxes as null instead of array', () => {
			const lineItems = [
				{
					subtotal: '100',
					total: '100',
					subtotal_tax: '0',
					total_tax: '0',
					taxes: null,
				},
			];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				taxRates: mockTaxRates,
			});

			// Should not throw and should process correctly
			expect(result.subtotal).toBe('100');
		});
	});

	describe('tax lines filtering', () => {
		it('filters out tax lines with zero totals', () => {
			const lineItems = [
				{
					subtotal: '100',
					total: '100',
					subtotal_tax: '10',
					total_tax: '10',
					taxes: [{ id: 1, total: '10' }], // Only tax rate 1 has tax
				},
			];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				taxRates: mockTaxRates,
			});

			// Tax rate 2 should be filtered out (both tax_total and shipping_tax_total are 0)
			expect(result.tax_lines).toHaveLength(1);
			expect(result.tax_lines[0]).toMatchObject({
				rate_id: 1,
				tax_total: '10',
			});
		});

		it('includes tax line with only shipping_tax_total', () => {
			const shippingLines = [
				{
					total: '10',
					total_tax: '1',
					taxes: [{ id: 2, total: '1' }], // Tax rate 2 has shipping tax only
				},
			];

			const result = calculateOrderTotals({
				shippingLines: shippingLines as any,
				taxRates: mockTaxRates,
			});

			// Tax rate 2 should be included (has shipping_tax_total)
			expect(result.tax_lines).toHaveLength(1);
			expect(result.tax_lines[0]).toMatchObject({
				rate_id: 2,
				shipping_tax_total: '1',
				tax_total: '0',
			});
		});

		it('handles empty tax rates array', () => {
			const lineItems = [
				{
					subtotal: '100',
					total: '100',
					subtotal_tax: '0',
					total_tax: '0',
					taxes: [],
				},
			];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				taxRates: [],
			});

			expect(result.tax_lines).toEqual([]);
			expect(result.cart_tax).toBe('0');
		});
	});

	describe('multiple line items aggregation', () => {
		it('aggregates totals from multiple line items', () => {
			const lineItems = [
				{
					subtotal: '100',
					total: '90',
					subtotal_tax: '10',
					total_tax: '9',
					taxes: [{ id: 1, total: '9' }],
				},
				{
					subtotal: '50',
					total: '50',
					subtotal_tax: '5',
					total_tax: '5',
					taxes: [{ id: 1, total: '5' }],
				},
			];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				taxRates: mockTaxRates,
			});

			expect(result.subtotal).toBe('150'); // 100 + 50
			expect(result.subtotal_tax).toBe('15'); // 10 + 5
			expect(result.discount_total).toBe('10'); // (100-90) + (50-50)
			expect(result.tax_lines[0]).toMatchObject({
				rate_id: 1,
				tax_total: '14', // 9 + 5
			});
		});

		it('aggregates totals across line items, fees, and shipping', () => {
			const lineItems = [
				{
					subtotal: '100',
					total: '100',
					subtotal_tax: '10',
					total_tax: '10',
					taxes: [{ id: 1, total: '10' }],
				},
			];
			const feeLines = [
				{
					total: '5',
					total_tax: '0.5',
					taxes: [{ id: 1, total: '0.5' }],
				},
			];
			const shippingLines = [
				{
					total: '10',
					total_tax: '1',
					taxes: [{ id: 1, total: '1' }],
				},
			];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				feeLines: feeLines as any,
				shippingLines: shippingLines as any,
				taxRates: mockTaxRates,
			});

			// total = 100 + 5 + 10 = 115
			// total_tax = 10 + 0.5 + 1 = 11.5
			// final total = 115 + 11.5 = 126.5
			expect(result.total).toBe('126.5');
			expect(result.total_tax).toBe('11.5');
			expect(result.cart_tax).toBe('10.5'); // line item tax + fee tax (not shipping)
			expect(result.shipping_tax).toBe('1');
		});
	});

	describe('rounding', () => {
		it('rounds values to dp decimal places (default 2)', () => {
			const lineItems = [
				{
					subtotal: '33.333333333',
					total: '33.333333333',
					subtotal_tax: '3.3333333333',
					total_tax: '3.3333333333',
					taxes: [{ id: 1, total: '3.3333333333' }],
				},
			];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				taxRates: mockTaxRates,
			});

			// Now rounds to dp (default 2) to match WooCommerce
			expect(result.subtotal).toBe('33.33');
			expect(result.subtotal_tax).toBe('3.33');
		});

		it('rounds to custom dp when specified', () => {
			const lineItems = [
				{
					subtotal: '33.333333333',
					total: '33.333333333',
					subtotal_tax: '3.3333333333',
					total_tax: '3.3333333333',
					taxes: [{ id: 1, total: '3.3333333333' }],
				},
			];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				taxRates: mockTaxRates,
				dp: 4,
			});

			expect(result.subtotal).toBe('33.3333');
			expect(result.subtotal_tax).toBe('3.3333');
		});

		it('dp=0 (JPY): rounds to whole numbers', () => {
			const lineItems = [
				{
					subtotal: '1000',
					total: '900',
					subtotal_tax: '100',
					total_tax: '90',
					taxes: [{ id: 1, total: '90' }],
				},
			];
			const shippingLines = [{ total: '500', total_tax: '50', taxes: [{ id: 1, total: '50' }] }];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				shippingLines: shippingLines as any,
				taxRates: mockTaxRates,
				dp: 0,
			});

			expect(result.subtotal).toBe('1000');
			expect(result.discount_total).toBe('100');
			expect(result.shipping_total).toBe('500');
			expect(result.total_tax).toBe('140');
			expect(result.total).toBe('1540');
		});

		it('dp=3: rounds to 3 decimal places', () => {
			const lineItems = [
				{
					subtotal: '9.999',
					total: '9.999',
					subtotal_tax: '0.9999',
					total_tax: '0.9999',
					taxes: [{ id: 1, total: '0.9999' }],
				},
			];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				taxRates: mockTaxRates,
				dp: 3,
			});

			expect(result.subtotal).toBe('9.999');
			expect(result.subtotal_tax).toBe('1');
			expect(result.total).toBe('10.999');
		});
	});
});

describe('coupon line calculations', () => {
	it('derives discount from line item subtotal-total difference', () => {
		// Coupon discounts are now applied directly to line item totals.
		// calculateOrderTotals derives discount_total/discount_tax from
		// the difference between subtotal and total on each line item.
		const lineItems = [
			{
				subtotal: '100',
				total: '90',
				subtotal_tax: '10',
				total_tax: '9',
				taxes: [{ id: 1, total: '9' }],
			},
		];
		const couponLines = [
			{
				code: 'SAVE10',
				discount: '10',
				discount_tax: '0',
			},
		];

		const result = calculateOrderTotals({
			lineItems: lineItems as any,
			couponLines: couponLines as any,
			taxRates: [{ id: 1, name: 'Tax', rate: '10', compound: false }] as any,
			taxRoundAtSubtotal: false,
		});

		expect(result.discount_total).toBe('10');
		expect(result.discount_tax).toBe('1');
		expect(result.total).toBe('99');
		expect(result.cart_tax).toBe('9');
	});

	it('handles synced coupon discounts (already in line items)', () => {
		const lineItems = [
			{
				subtotal: '100',
				total: '90',
				subtotal_tax: '10',
				total_tax: '9',
				taxes: [{ id: 1, total: '9' }],
			},
		];
		const couponLines = [
			{
				id: 123,
				code: 'SAVE10',
				discount: '10',
				discount_tax: '1',
			},
		];

		const result = calculateOrderTotals({
			lineItems: lineItems as any,
			couponLines: couponLines as any,
			taxRates: [{ id: 1, name: 'Tax', rate: '10', compound: false }] as any,
			taxRoundAtSubtotal: false,
		});

		expect(result.discount_total).toBe('10');
		expect(result.discount_tax).toBe('1');
		expect(result.total).toBe('99');
		expect(result.coupon_total).toBe('10');
		expect(result.coupon_tax).toBe('1');
	});

	it('handles multiple coupons applied to line items', () => {
		// Two coupons: total discount of 15, applied to line items
		const lineItems = [
			{
				subtotal: '200',
				total: '185',
				subtotal_tax: '20',
				total_tax: '18.5',
				taxes: [{ id: 1, total: '18.5' }],
			},
		];
		const couponLines = [
			{ code: 'SAVE10', discount: '10', discount_tax: '0' },
			{ code: 'EXTRA5', discount: '5', discount_tax: '0' },
		];

		const result = calculateOrderTotals({
			lineItems: lineItems as any,
			couponLines: couponLines as any,
			taxRates: [{ id: 1, name: 'Tax', rate: '10', compound: false }] as any,
			taxRoundAtSubtotal: false,
		});

		expect(result.discount_total).toBe('15');
		expect(result.discount_tax).toBe('1.5');
		expect(result.total).toBe('203.5');
		expect(result.coupon_total).toBe('15');
		expect(result.coupon_tax).toBe('0');
	});

	it('works with no coupon lines', () => {
		const lineItems = [
			{
				subtotal: '100',
				total: '100',
				subtotal_tax: '10',
				total_tax: '10',
				taxes: [{ id: 1, total: '10' }],
			},
		];

		const result = calculateOrderTotals({
			lineItems: lineItems as any,
			taxRates: [{ id: 1, name: 'Tax', rate: '10', compound: false }] as any,
			taxRoundAtSubtotal: false,
		});

		expect(result.discount_total).toBe('0');
		expect(result.coupon_total).toBe('0');
		expect(result.coupon_tax).toBe('0');
	});
});

/**
 * Parity regression tests — specific scenarios that caught bugs during
 * integration testing against WooCommerce servers.
 */
describe('calculateOrderTotals — parity regressions', () => {
	describe('round-tax-at-subtotal: stacked non-compound rates (#2333 A)', () => {
		const order = {
			lineItems: [
				{
					subtotal: '3.000000',
					total: '3.000000',
					subtotal_tax: '0.165000',
					total_tax: '0.165000',
					taxes: [
						{ id: 3, subtotal: '0.015000', total: '0.015000' },
						{ id: 7, subtotal: '0.150000', total: '0.150000' },
					],
				},
			],
			taxRates: [
				{ id: 3, name: 'County', rate: '0.5', compound: false, priority: 1 },
				{ id: 7, name: 'State', rate: '5', compound: false, priority: 2 },
			],
			taxRoundAtSubtotal: true,
			pricesIncludeTax: false,
			dp: 2,
		};

		it('snaps stacked taxes before rounding an exclusive $3 line', () => {
			const result = calculateOrderTotals(order);

			expect(result).toMatchObject({ total_tax: '0.17', total: '3.17', cart_tax: '0.165' });
		});

		it('normalizes tax and total sums to exactly 6dp in a 5-decimal store', () => {
			const result = calculateOrderTotals({
				...order,
				dp: 5,
				lineItems: [
					{
						subtotal: '1.00000',
						total: '1.00000',
						subtotal_tax: '0.1234549',
						total_tax: '0.1234549',
						taxes: [{ id: 3, subtotal: '0.1234549', total: '0.1234549' }],
					},
				],
				taxRates: [{ id: 3, name: 'Sales tax', rate: '12.34549', compound: false }],
			});

			// WC: normalize(0.1234549) = 0.123455; round(0.123455, 5) = 0.12346.
			// WC: normalize(1.1234549) = 1.123455; round(1.123455, 5) = 1.12346.
			expect(result).toMatchObject({ total_tax: '0.12346', total: '1.12346' });
		});

		it('normalizes discount_tax to 6dp before rounding in a 5-decimal store', () => {
			const result = calculateOrderTotals({
				...order,
				dp: 5,
				lineItems: [
					{
						subtotal: '1.00000',
						total: '0.90000',
						subtotal_tax: '0.2234549',
						total_tax: '0.1000000',
						taxes: [{ id: 3, subtotal: '0.2234549', total: '0.1000000' }],
					},
				],
				taxRates: [{ id: 3, name: 'Sales tax', rate: '12.34549', compound: false }],
			});

			// WC: normalize(0.1234549) = 0.123455, then round to 5dp HALF_UP = 0.12346.
			expect(result.discount_tax).toBe('0.12346');
		});

		it('snaps the cart and shipping tax sum before dp rounding', () => {
			const result = calculateOrderTotals({
				...order,
				lineItems: [
					{
						...order.lineItems[0],
						subtotal_tax: '0.105000',
						total_tax: '0.105000',
						taxes: [
							{ id: 3, subtotal: '0.015000', total: '0.015000' },
							{ id: 7, subtotal: '0.090000', total: '0.090000' },
						],
					},
				],
				shippingLines: [
					{ total: '1.20', total_tax: '0.060000', taxes: [{ id: 7, total: '0.060000' }] },
				],
			});

			// 0.105 + 0.06 = 0.16499999999999998; WC NumberUtil::normalize snaps it to 0.165, which rounds up.
			// WC total: round(3 + 1.20 + 0.105 + 0.06, 2) = 4.37.
			expect(result).toMatchObject({
				total_tax: '0.17',
				cart_tax: '0.105',
				shipping_tax: '0.06',
				total: '4.37',
			});
		});

		it('snaps a noisy total sum before dp rounding', () => {
			const result = calculateOrderTotals({
				...order,
				lineItems: [
					{
						...order.lineItems[0],
						subtotal: '1.130000',
						total: '1.130000',
						subtotal_tax: '0.105000',
						total_tax: '0.105000',
						taxes: [
							{ id: 3, subtotal: '0.015000', total: '0.015000' },
							{ id: 7, subtotal: '0.090000', total: '0.090000' },
						],
					},
				],
			});

			// 1.13 + 0.105 + 0 = 1.2349999999999999; WC NumberUtil::normalize snaps it to the 1.235 midpoint.
			expect(result).toMatchObject({ total: '1.24', cart_tax: '0.105', shipping_tax: '0' });
		});

		it('snaps stacked taxes after a fixed_cart $5 coupon on an $8 line', () => {
			// Coupon allocation is already reflected in the line's subtotal and total.
			const result = calculateOrderTotals({
				...order,
				lineItems: [
					{
						...order.lineItems[0],
						subtotal: '8.000000',
						subtotal_tax: '0.440000',
						taxes: [
							{ id: 3, subtotal: '0.040000', total: '0.015000' },
							{ id: 7, subtotal: '0.400000', total: '0.150000' },
						],
					},
				],
				couponLines: [{ code: 'fixed-cart-5', discount: '5' }],
			});

			expect(result).toMatchObject({
				total_tax: '0.17',
				total: '3.17',
				cart_tax: '0.165',
				discount_total: '5',
			});
		});

		it('preserves per-rate cents with round-at-subtotal OFF', () => {
			const result = calculateOrderTotals({
				...order,
				taxRoundAtSubtotal: false,
				lineItems: [
					{
						...order.lineItems[0],
						subtotal_tax: '0.17',
						total_tax: '0.17',
						taxes: [
							{ id: 3, subtotal: '0.02', total: '0.02' },
							{ id: 7, subtotal: '0.15', total: '0.15' },
						],
					},
				],
			});

			expect(result).toMatchObject({ total_tax: '0.17', total: '3.17', cart_tax: '0.17' });
		});

		it('preserves a single 5.5% rate with round-at-subtotal ON', () => {
			const result = calculateOrderTotals({
				...order,
				lineItems: [
					{
						...order.lineItems[0],
						taxes: [{ id: 3, subtotal: '0.165000', total: '0.165000' }],
					},
				],
				taxRates: [{ id: 3, name: 'Sales tax', rate: '5.5', compound: false }],
			});

			expect(result).toMatchObject({ total_tax: '0.17', total: '3.17', cart_tax: '0.165' });
		});

		it('rounds inclusive total_tax HALF_UP at a subtotal midpoint (#2333 C)', () => {
			const result = calculateOrderTotals({
				...order,
				pricesIncludeTax: true,
				lineItems: [
					{
						...order.lineItems[0],
						taxes: [
							{ id: 3, subtotal: '0.005000', total: '0.005000' },
							{ id: 7, subtotal: '0.160000', total: '0.160000' },
						],
					},
				],
			});

			// WC set_total_tax uses NumberUtil::round regardless of prices_include_tax.
			expect(result).toMatchObject({ total_tax: '0.17', total: '3.17', cart_tax: '0.165' });
		});
	});

	it('money oracle scenario is unchanged (#2333 A)', () => {
		// GBP scenario from sync-core/contracts/write-contract/fixtures/order-money-oracle.json.
		const result = calculateOrderTotals({
			lineItems: [
				{
					quantity: 3,
					price: 9.99,
					subtotal: '29.97',
					total: '29.97',
					subtotal_tax: '6.71328',
					total_tax: '6.71328',
					taxes: [
						{ id: 1, subtotal: '5.994', total: '5.994' },
						{ id: 2, subtotal: '0.71928', total: '0.71928' },
					],
				},
			],
			taxRates: [
				{ id: 1, name: 'VAT', rate: '20.0000', compound: false },
				{ id: 2, name: 'Surcharge', rate: '2.0000', compound: true },
			],
			taxRoundAtSubtotal: true,
			pricesIncludeTax: false,
			dp: 2,
		});

		expect(result).toMatchObject({ cart_tax: '6.71328', total_tax: '6.71', total: '36.68' });

		// The oracle's `pos` is MEASURED from this function, so its tax lines must
		// match what we emit. Rounded at subtotal, WC stores the RAW per-rate sum.
		// `shipping_tax_total` is compared numerically: the oracle spells it "0".
		const oracleTaxLines = ORDER_MONEY_ORACLE.pos.tax_lines as {
			rate_id: number;
			tax_total: string;
			shipping_tax_total: string;
		}[];
		expect(
			result.tax_lines.map((line) => ({
				rate_id: line.rate_id,
				tax_total: line.tax_total,
				shipping_tax_total: Number(line.shipping_tax_total),
			}))
		).toEqual(
			oracleTaxLines.map((line) => ({
				rate_id: line.rate_id,
				tax_total: line.tax_total,
				shipping_tax_total: Number(line.shipping_tax_total),
			}))
		);
	});

	describe('tax line storage precision', () => {
		it.each([
			{ taxRoundAtSubtotal: true, expected: '1.636364' },
			{ taxRoundAtSubtotal: false, expected: '1.64' },
		])(
			'emits $expected per-rate totals when taxRoundAtSubtotal=$taxRoundAtSubtotal',
			({ taxRoundAtSubtotal, expected }) => {
				const taxes = [{ id: 6, total: '0.818182' }];
				const result = calculateOrderTotals({
					lineItems: [
						{ subtotal: '10', total: '10', subtotal_tax: '0', total_tax: '0', taxes },
						{ subtotal: '10', total: '10', subtotal_tax: '0', total_tax: '0', taxes },
					] as any,
					shippingLines: [
						{ total: '5', total_tax: '0', taxes },
						{ total: '5', total_tax: '0', taxes },
					] as any,
					taxRates: [{ id: 6, name: 'US Tax', rate: '10', compound: false }] as any,
					taxRoundAtSubtotal,
					pricesIncludeTax: false,
				});

				expect(result.tax_lines).toMatchObject([
					{ rate_id: 6, tax_total: expected, shipping_tax_total: expected },
				]);
			}
		);
	});

	describe('dev-free: per-item tax rounding when taxRoundAtSubtotal=false', () => {
		// Bug: two items with per-rate taxes 1.633 and 1.634.
		// WC rounds each to dp before summing into tax_lines → 1.63 + 1.63 = 3.26.
		// Client was summing unrounded → 3.267, rounding to 3.27.
		it('rounds per-rate taxes before summing into tax_lines', () => {
			const lineItems = [
				{
					subtotal: '18',
					total: '16.33',
					subtotal_tax: '1.8',
					total_tax: '1.633',
					taxes: [{ id: 6, subtotal: '1.8', total: '1.633' }],
				},
				{
					subtotal: '18',
					total: '16.34',
					subtotal_tax: '1.8',
					total_tax: '1.634',
					taxes: [{ id: 6, subtotal: '1.8', total: '1.634' }],
				},
			];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				taxRates: [{ id: 6, name: 'US Tax', rate: '10', compound: false }] as any,
				taxRoundAtSubtotal: false,
				pricesIncludeTax: false,
				couponLines: [{ discount: '3.33', discount_tax: '0.34' }] as any,
			});

			// Per-item rounded: round(1.633, 2) = 1.63, round(1.634, 2) = 1.63
			// Sum = 3.26, NOT 3.27
			expect(result.total_tax).toBe('3.26');
			expect(result.tax_lines).toEqual(
				expect.arrayContaining([expect.objectContaining({ rate_id: 6, tax_total: '3.26' })])
			);
		});

		it('keeps full precision when taxRoundAtSubtotal=true', () => {
			const lineItems = [
				{
					subtotal: '18',
					total: '16.33',
					subtotal_tax: '1.8',
					total_tax: '1.633',
					taxes: [{ id: 6, subtotal: '1.8', total: '1.633' }],
				},
				{
					subtotal: '18',
					total: '16.34',
					subtotal_tax: '1.8',
					total_tax: '1.634',
					taxes: [{ id: 6, subtotal: '1.8', total: '1.634' }],
				},
			];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				taxRates: [{ id: 6, name: 'US Tax', rate: '10', compound: false }] as any,
				taxRoundAtSubtotal: true,
				pricesIncludeTax: false,
			});

			// Full precision sum: 1.633 + 1.634 = 3.267 → round final = 3.27
			expect(result.total_tax).toBe('3.27');
		});
	});

	describe('dev-free: discount_tax with float subtraction artifacts', () => {
		// Bug: 4.5 - 4.275 = 0.22499... in IEEE 754 (not 0.225).
		// Fix: pre-round to WC rounding precision (6dp) before rounding to dp.
		// This snaps 0.22499... → 0.225 → round(0.225, 2) = 0.23.
		it('pre-rounds discount_tax to rounding precision (single coupon)', () => {
			const lineItems = [
				{
					subtotal: '45',
					total: '42.75',
					subtotal_tax: '4.5',
					total_tax: '4.275',
					taxes: [{ id: 6, subtotal: '4.5', total: '4.275' }],
				},
			];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				taxRates: [{ id: 6, name: 'US Tax', rate: '10', compound: false }] as any,
				taxRoundAtSubtotal: false,
				pricesIncludeTax: false,
			});

			// 4.5 - 4.275 = 0.22499... → 6dp: 0.225 → 2dp: 0.23
			expect(result.discount_tax).toBe('0.23');
		});

		it('preserves stacked coupon discount_tax (no over-rounding)', () => {
			// prod8 + pct12 on Beanie ($18): total_tax = 0.687
			// discount_tax = 1.8 - 0.687 = 1.113 → 6dp: 1.113 → 2dp: 1.11
			const lineItems = [
				{
					subtotal: '18',
					total: '6.87',
					subtotal_tax: '1.8',
					total_tax: '0.687',
					taxes: [{ id: 6, subtotal: '1.8', total: '0.687' }],
				},
			];

			const result = calculateOrderTotals({
				lineItems: lineItems as any,
				taxRates: [{ id: 6, name: 'US Tax', rate: '10', compound: false }] as any,
				taxRoundAtSubtotal: false,
				pricesIncludeTax: false,
			});

			// 1.8 - 0.687 = 1.113 → 6dp: 1.113 → 2dp: 1.11 (NOT 1.12)
			expect(result.discount_tax).toBe('1.11');
		});
	});
});

/**
 * Deleted-item tests — reproduce order 57051 from dev-pro.wcpos.com.
 *
 * WCPOS marks items for server deletion by nulling a key field:
 *   line_items → product_id: null
 *   fee_lines  → name: null
 *   shipping_lines → method_id: null
 *   coupon_lines → code: null
 *
 * These must NOT contribute to order totals.
 */
describe('dev-free order 110921: shipping and fees enter the total the way WC sums them', () => {
	/**
	 * The live sale that exposed it: three taxable products (7 + 45 + 2), a $1
	 * tax-inclusive fee and $5 tax-inclusive local pickup, US Tax 10%, dp=2.
	 *
	 * The POS pushed 65.39 and dev-free stored 65.40 — verified on the store's own
	 * receipt (`Payé 65,40 $`) and the order-pay page. The cent is the shipping line:
	 * WooCommerce rounds EACH shipping line to display decimals before it goes
	 * anywhere (calculate_totals()), so 4.545455 is 4.55 by the time it reaches
	 * set_total(). The POS was adding the raw 4.545455 instead.
	 *
	 * Every OTHER field already agreed, which is what made it a totals-changed banner
	 * on an otherwise correct sale rather than a visibly broken cart — so this pins
	 * the whole shape, not just the total.
	 */
	const order = {
		lineItems: [
			{
				product_id: 81599,
				subtotal: '7',
				total: '7',
				subtotal_tax: '0.7',
				total_tax: '0.7',
				taxes: [{ id: 6, total: '0.700000', subtotal: '0.700000' }],
			},
			{
				product_id: 81565,
				subtotal: '45',
				total: '45',
				subtotal_tax: '4.5',
				total_tax: '4.5',
				taxes: [{ id: 6, total: '4.500000', subtotal: '4.500000' }],
			},
			{
				product_id: 0,
				subtotal: '2',
				total: '2',
				subtotal_tax: '0.2',
				total_tax: '0.2',
				taxes: [{ id: 6, total: '0.200000', subtotal: '0.200000' }],
			},
		],
		// $1 including tax → 0.909091 net. WC sums fees RAW, so this one does NOT round.
		feeLines: [
			{
				name: 'Frais',
				total: '0.909091',
				total_tax: '0.09',
				taxes: [{ id: 6, total: '0.090909', subtotal: '' }],
			},
		],
		// $5 including tax → 4.545455 net, which WC rounds to 4.55 before summing.
		shippingLines: [
			{
				method_id: 'local_pickup',
				total: '4.545455',
				total_tax: '0.45',
				taxes: [{ id: 6, total: '0.454546', subtotal: '' }],
			},
		],
		taxRates: [{ id: 6, name: 'US Tax', rate: '10.0000', compound: false }],
		taxRoundAtSubtotal: false,
		pricesIncludeTax: false,
		dp: 2,
	} as any;

	it('matches the money WooCommerce stored for order 110921', () => {
		const result = calculateOrderTotals(order);

		// 54 (items) + 0.909091 (fee, raw) + 4.55 (shipping, rounded) + 5.49 + 0.45
		// = 65.399091 → 65.40
		expect(result.total).toBe('65.4');
		expect(result.shipping_total).toBe('4.55');
		expect(result.cart_tax).toBe('5.49');
		expect(result.shipping_tax).toBe('0.45');
		expect(result.total_tax).toBe('5.94');
		expect(result.subtotal).toBe('54');
		expect(result.tax_lines).toEqual([
			expect.objectContaining({ rate_id: 6, tax_total: '5.49', shipping_tax_total: '0.45' }),
		]);
	});

	it('rounds each shipping line on its own, not the sum of them', () => {
		// Two lines at 4.545455: WC makes each 4.55 → 9.10. Summing first and rounding
		// once would give 9.09, and the same cent would go missing from the total.
		const result = calculateOrderTotals({
			...order,
			shippingLines: [order.shippingLines[0], { ...order.shippingLines[0] }],
		});

		expect(result.shipping_total).toBe('9.1');
	});

	it('does not round a fee line before adding it to the total', () => {
		// A raw fee of 0.909091 alone: WC adds it unrounded, so 10 + 0.909091 → 10.91.
		// Rounding the fee to 0.91 first happens to agree here; rounding it DOWN to 0.9
		// would not, and the fee_total field is display-only either way.
		const result = calculateOrderTotals({
			lineItems: [{ product_id: 1, subtotal: '10', total: '10', taxes: [] }],
			feeLines: [{ name: 'Frais', total: '0.904999', total_tax: '0', taxes: [] }],
			taxRates: [],
			dp: 2,
		} as any);

		// 10 + 0.904999 = 10.904999 → 10.9. Pre-rounding the fee would give 10.91.
		expect(result.total).toBe('10.9');
		expect(result.fee_total).toBe('0.9');
	});
});

describe('calculateOrderTotals — deleted items (order 57051)', () => {
	// Tax rates from the real order (VAT 20% compound + Surcharge 2% compound)
	const taxRates = [
		{ id: 10, name: 'VAT', rate: '20', compound: true },
		{ id: 7, name: 'Surcharge', rate: '2', compound: true },
	] as any;

	// Active line items from the real order (filtered: product_id !== null)
	const activeLineItems = [
		{
			// "Producto" — misc product (product_id: 0, NOT null)
			product_id: 0,
			quantity: 1,
			subtotal: '1.633987',
			subtotal_tax: '0.366013',
			total: '0',
			total_tax: '0',
			taxes: [
				{ id: 10, subtotal: '0.326797', total: '0' },
				{ id: 7, subtotal: '0.039216', total: '0' },
			],
		},
		{
			// "Belt" — active product
			product_id: 67,
			quantity: 1,
			subtotal: '44.934640',
			subtotal_tax: '10.065359',
			total: '40.024509',
			total_tax: '8.965491',
			taxes: [
				{ id: 10, subtotal: '8.986928', total: '8.165' },
				{ id: 7, subtotal: '1.078431', total: '0.80049' },
			],
		},
	] as any;

	// The deleted line item (Hoodie with Pocket — product_id: null)
	const deletedLineItem = {
		id: 221488,
		product_id: null,
		quantity: 1,
		subtotal: '28.594772',
		subtotal_tax: '6.405229',
		total: '28.594772',
		total_tax: '6.405228',
		taxes: [
			{ id: 10, subtotal: '5.718954', total: '5.833333' },
			{ id: 7, subtotal: '0.686275', total: '0.571895' },
		],
	} as any;

	// Active coupon lines (code !== null)
	const activeCouponLines = [
		{ code: 'penny', discount: '0.00817', discount_tax: '0.00183' },
		{ code: 'band25to75', discount: '6.535948', discount_tax: '1.464052' },
	] as any;

	// The deleted coupon line (code: null)
	const deletedCouponLine = {
		id: 221486,
		code: null,
		discount: '0.00817',
		discount_tax: '0.00183',
	} as any;

	it('calculates correct totals with only active items', () => {
		const result = calculateOrderTotals({
			lineItems: activeLineItems,
			couponLines: activeCouponLines,
			taxRates,
			pricesIncludeTax: true,
			dp: 2,
		});

		expect(result.total).toBe('48.98');
		expect(result.total_tax).toBe('8.96');
		expect(result.discount_total).toBe('6.54');
		expect(result.discount_tax).toBe('1.47');
	});

	it('filters deleted line items (product_id: null) internally', () => {
		const result = calculateOrderTotals({
			lineItems: [...activeLineItems, deletedLineItem],
			couponLines: activeCouponLines,
			taxRates,
			pricesIncludeTax: true,
			dp: 2,
		});

		// Deleted Hoodie (total: 28.59, total_tax: 6.41) must NOT be included
		expect(result.total).toBe('48.98');
		expect(result.total_tax).toBe('8.96');
		expect(result.discount_total).toBe('6.54');
		expect(result.discount_tax).toBe('1.47');
	});

	it('filters deleted coupon lines (code: null) internally', () => {
		const result = calculateOrderTotals({
			lineItems: activeLineItems,
			couponLines: [...activeCouponLines, deletedCouponLine],
			taxRates,
			pricesIncludeTax: true,
			dp: 2,
		});

		expect(result.coupon_total).toBe('6.54');
		expect(result.coupon_tax).toBe('1.47');
		expect(result.total).toBe('48.98');
	});

	it('filters deleted fee lines (name: null)', () => {
		const feeLines = [
			{ name: 'Service Fee', total: '5', total_tax: '1', taxes: [{ id: 10, total: '1' }] },
			{ id: 999, name: null, total: '10', total_tax: '2', taxes: [{ id: 10, total: '2' }] },
		] as any;

		const result = calculateOrderTotals({
			lineItems: activeLineItems,
			feeLines,
			couponLines: activeCouponLines,
			taxRates,
			pricesIncludeTax: true,
			dp: 2,
		});

		expect(result.fee_total).toBe('5');
		expect(result.fee_tax).toBe('1');
	});

	it('filters deleted shipping lines (method_id: null)', () => {
		const shippingLines = [
			{
				method_id: 'flat_rate',
				total: '10',
				total_tax: '2',
				taxes: [{ id: 10, total: '2' }],
			},
			{
				id: 888,
				method_id: null,
				total: '20',
				total_tax: '4',
				taxes: [{ id: 10, total: '4' }],
			},
		] as any;

		const result = calculateOrderTotals({
			lineItems: activeLineItems,
			shippingLines,
			couponLines: activeCouponLines,
			taxRates,
			pricesIncludeTax: true,
			dp: 2,
		});

		expect(result.shipping_total).toBe('10');
		expect(result.shipping_tax).toBe('2');
	});

	it('handles all deletion types simultaneously', () => {
		const feeLines = [{ id: 777, name: null, total: '10', total_tax: '2', taxes: [] }] as any;
		const shippingLines = [
			{ id: 888, method_id: null, total: '20', total_tax: '4', taxes: [] },
		] as any;

		const result = calculateOrderTotals({
			lineItems: [...activeLineItems, deletedLineItem],
			feeLines,
			shippingLines,
			couponLines: [...activeCouponLines, deletedCouponLine],
			taxRates,
			pricesIncludeTax: true,
			dp: 2,
		});

		expect(result.total).toBe('48.98');
		expect(result.fee_total).toBe('0');
		expect(result.shipping_total).toBe('0');
		expect(result.coupon_total).toBe('6.54');
	});
});

describe('crash fix (b): unknown tax rate id', () => {
	it('lazily initializes a bucket instead of throwing', () => {
		const warnings: unknown[] = [];
		const result = calculateOrderTotals(
			{
				lineItems: [
					{
						product_id: 1,
						subtotal: '10',
						total: '10',
						subtotal_tax: '1',
						total_tax: '1',
						taxes: [{ id: 999, subtotal: '1', total: '1' }],
					} as any,
				],
				taxRates: [],
			},
			(w) => warnings.push(w)
		);
		expect(result.tax_lines).toEqual([
			expect.objectContaining({ rate_id: 999, label: '', rate_percent: 0, tax_total: '1' }),
		]);
		expect(warnings).toEqual([{ code: 'unknown_tax_rate_id', rateId: 999 }]);
	});
	it('drops a lazily-created bucket when both totals are zero', () => {
		const result = calculateOrderTotals({
			lineItems: [
				{
					product_id: 1,
					subtotal: '10',
					total: '10',
					taxes: [{ id: 999, subtotal: '0', total: '0' }],
				} as any,
			],
			taxRates: [],
		});
		expect(result.tax_lines).toEqual([]);
	});
});
