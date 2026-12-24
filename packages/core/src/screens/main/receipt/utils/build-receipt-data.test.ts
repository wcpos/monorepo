import { createInstance } from 'i18next';
import { setI18n } from 'react-i18next';

import { mapReceiptData, ReceiptDataSchema, renderPreview } from '@wcpos/printer/encoder';

import en from '../../../../contexts/translations/locales/en/core.json';
import { buildReceiptData } from './build-receipt-data';

const mockOrder = {
	id: 123,
	number: '1234',
	status: 'completed',
	currency: 'USD',
	date_created: '2026-03-06T10:00:00',
	total: '25.00',
	total_tax: '2.50',
	discount_total: '5.00',
	shipping_total: '0.00',
	billing: {
		first_name: 'John',
		last_name: 'Doe',
		email: 'john@example.com',
		phone: '555-1234',
		address_1: '123 Main St',
		address_2: '',
		city: 'Springfield',
		state: 'IL',
		postcode: '62701',
		country: 'US',
		company: '',
	},
	shipping: {
		first_name: 'John',
		last_name: 'Doe',
		address_1: '123 Main St',
		address_2: '',
		city: 'Springfield',
		state: 'IL',
		postcode: '62701',
		country: 'US',
		company: '',
		phone: '',
	},
	payment_method: 'pos_cash',
	payment_method_title: 'Cash',
	transaction_id: 'txn_001',
	line_items: [
		{
			id: 1,
			name: 'Widget',
			quantity: 2,
			price: 12.5,
			total: '20.00',
			total_tax: '2.00',
			subtotal: '25.00',
			subtotal_tax: '2.50',
			sku: 'WDG-001',
		},
	],
};

const mockStore = {
	name: 'My POS Store',
	store_address: '456 Commerce Ave',
	store_city: 'Springfield',
	store_state: 'IL',
	store_postcode: '62701',
	store_country: 'US',
	phone: '555-9876',
	email: 'store@example.com',
};

const aliasOrder = {
	...mockOrder,
	total: '24.00',
	total_tax: '4.00',
	discount_total: '5.00',
	discount_tax: '1.00',
	line_items: [
		{
			id: 2,
			name: 'Taxed Widget',
			quantity: 2,
			price: 12.5,
			total: '20.00',
			total_tax: '4.00',
			subtotal: '25.00',
			subtotal_tax: '5.00',
			sku: 'TAX-001',
			meta_data: [{ key: 'color', value: 'red' }],
		},
	],
};

const inclStore = {
	...mockStore,
	tax_display_cart: 'incl',
	prices_include_tax: 'yes',
	locale: 'en_US',
};

const exclStore = {
	...mockStore,
	tax_display_cart: 'excl',
	prices_include_tax: 'no',
	locale: 'en_US',
};

const orderLevelDiscountOrder = {
	...aliasOrder,
	total: '22.00',
	total_tax: '4.00',
	discount_total: '7.00',
	discount_tax: '1.00',
};

const orderWithAdjustments = {
	...aliasOrder,
	fee_lines: [{ name: 'Service Fee', total: '2.00', total_tax: '0.20' }],
	shipping_lines: [{ method_title: 'Flat Rate', total: '3.00', total_tax: '0.30' }],
	coupon_lines: [{ code: 'SPRING', discount: '1.50', discount_tax: '0.15' }],
};

describe('buildReceiptData', () => {
	describe('stored value', () => {
		const gift = {
			extension: 'pimwick/pw-gift-cards',
			order_shape: 'reduces_total',
			kind: 'pw_gift_card',
			line_id: '418',
			code: 'PRIVATE-H3TB',
			display: 'Gift card ••••H3TB',
			amount: '30.00',
		};
		const credit = {
			extension: 'storeapps/smart-coupons',
			order_shape: 'coupon_line',
			kind: 'coupon',
			line_id: '419',
			code: 'PRIVATE-9Q7Z',
			display: 'Store credit …9Q7Z',
			amount: '20.00',
		};
		const giftOrder = {
			...mockOrder,
			total: '19.50',
			total_tax: '4.50',
			discount_total: '0.00',
			stored_value: [gift],
			line_items: [
				{
					quantity: 1,
					subtotal: '45.00',
					subtotal_tax: '4.50',
					total: '45.00',
					total_tax: '4.50',
					meta_data: [
						{
							key: '_woocommerce_pos_data',
							value: { price: 45, regular_price: 45, tax_status: 'taxable' },
						},
					],
				},
			],
		};
		const coupon = {
			id: 419,
			code: credit.code,
			discount: '20.00',
			discount_tax: '0.00',
			meta_data: [{ key: 'coupon_info', value: [419, credit.code, 'smart_coupon'] }],
		};
		const creditOrder = {
			...giftOrder,
			total: '29.50',
			discount_total: '20.00',
			stored_value: [credit],
			coupon_lines: [coupon],
		};

		it('gift card plus cash: lines sum to the total', () => {
			const data = buildReceiptData(giftOrder, inclStore);
			expect(data.discounts).toEqual([
				{
					label: gift.display,
					total: '30.00',
					total_incl: '30.00',
					total_excl: '30.00',
					stored_value: true,
				},
			]);
			expect(data.totals).toMatchObject({
				subtotal: '49.50',
				tax_total: '4.50',
				discount_total: '30.00',
				discount_total_incl: '30.00',
				discount_total_excl: '30.00',
				total: '19.50',
				total_saved: '0.00',
				total_saved_incl: '0.00',
				total_saved_excl: '0.00',
			});
			const { totals, fees, shipping } = buildReceiptData(giftOrder, exclStore);
			const extras = [...fees, ...shipping].reduce((sum, row) => sum + Number(row.total), 0);
			expect(
				Number(totals.subtotal) - Number(totals.discount_total) + Number(totals.tax_total) + extras
			).toBe(Number(data.totals.total));
			expect(data.payments).toEqual([
				{ method: 'Cash', amount: '19.50', transaction_id: 'txn_001' },
			]);
			expect(data.payments.reduce((sum, row) => sum + Number(row.amount), 0)).toBe(
				Number(data.totals.total)
			);
		});

		it.each([coupon, { ...coupon, id: undefined, code: credit.code.toLowerCase() }])(
			'store credit keeps its coupon row, relabelled',
			(line) => {
				const data = buildReceiptData({ ...creditOrder, coupon_lines: [line] }, inclStore);
				expect(data.discounts).toEqual([
					{
						label: credit.display,
						stored_value: true,
						total: '20.00',
						total_incl: '20.00',
						total_excl: '20.00',
					},
				]);
				expect(data.totals).toMatchObject({
					discount_total: '20.00',
					discount_total_incl: '20.00',
					discount_total_excl: '20.00',
					total: '29.50',
					total_saved: '0.00',
				});
				expect(data.payments).toEqual([
					{ method: 'Cash', amount: '29.50', transaction_id: 'txn_001' },
				]);
				expect(JSON.stringify(data).toLowerCase()).not.toContain(credit.code.toLowerCase());
			}
		);

		it('store credit is not counted in total saved', () => {
			const withCoupon = {
				...creditOrder,
				total: '24.50',
				discount_total: '25.00',
				coupon_lines: [...creditOrder.coupon_lines, { id: 420, code: 'SAVE5', discount: '5.00' }],
			};
			for (const [order, saved] of [
				[creditOrder, '0.00'],
				[withCoupon, '5.00'],
			] as const) {
				expect(buildReceiptData(order, inclStore).totals).toMatchObject({
					total_saved: saved,
					total_saved_incl: saved,
					total_saved_excl: saved,
				});
			}
		});

		it('store credit never prints its raw code', () => {
			expect(JSON.stringify(buildReceiptData(creditOrder, inclStore)).toLowerCase()).not.toContain(
				credit.code.toLowerCase()
			);
		});

		it('store credit with no matching coupon line changes nothing', () => {
			const order = { ...creditOrder, coupon_lines: [{ ...coupon, id: 42, code: 'OTHER' }] };
			jest.useFakeTimers();
			try {
				expect(buildReceiptData(order, inclStore)).toEqual(
					buildReceiptData({ ...order, stored_value: undefined }, inclStore)
				);
			} finally {
				jest.useRealTimers();
			}
		});

		it('local balance rides on its row', () => {
			const data = buildReceiptData(
				{ ...creditOrder, stored_value: [gift, credit] },
				inclStore,
				2,
				{ storedValueBalances: { '418': '0.00', '419': '1.23' } }
			);
			expect(data.discounts.map(({ label, balance_after }) => [label, balance_after])).toEqual([
				[credit.display, '1.23'],
				[gift.display, '0.00'],
			]);
		});

		it('no local balance, no balance line', () => {
			expect(buildReceiptData(giftOrder, inclStore).discounts[0]).not.toHaveProperty(
				'balance_after'
			);
		});
	});

	it('maps order section from order', () => {
		const result = buildReceiptData(mockOrder, mockStore);
		expect(result.order.id).toBe(123);
		expect(result.order.number).toBe('1234');
		expect(result.order.currency).toBe('USD');
		expect(result.order.wc_status).toBe('completed');
		expect(result.order.created.datetime).toBe('2026-03-06T10:00:00');
	});

	it('maps order payment-state fields from order', () => {
		const result = buildReceiptData(
			{
				...mockOrder,
				status: 'pending',
				needs_payment: false,
				payment_url: 'https://example.test/checkout/order-pay/1234',
			},
			mockStore
		);

		expect(result.order.needs_payment).toBe(true);
		expect(result.payments).toEqual([]);
		expect(result.order.payment_url).toBe('https://example.test/checkout/order-pay/1234');
	});

	it('defaults order payment-state fields when omitted', () => {
		const result = buildReceiptData(mockOrder, mockStore);

		expect(result.order.needs_payment).toBe(false);
		expect(result.payments).toHaveLength(1);
		expect(result.order.payment_url).toBe('');
	});

	it('omits payment for an unsaved pos-open cart', () => {
		const { id, number, ...unsavedOrder } = mockOrder;
		const result = buildReceiptData({ ...unsavedOrder, status: 'pos-open' }, mockStore);

		expect(result.order.id).toBe(0);
		expect(result.order.number).toBe('');
		expect(result.order.needs_payment).toBe(true);
		expect(result.payments).toEqual([]);
	});

	it('does not need payment for a pending order with a zero total', () => {
		const result = buildReceiptData({ ...mockOrder, status: 'pending', total: '0.00' }, mockStore);

		expect(result.order.needs_payment).toBe(false);
		expect(result.payments).toHaveLength(1);
	});

	it('emits a render-time order.printed datetime', () => {
		const result = buildReceiptData(mockOrder, mockStore);
		expect(result.order.printed.datetime).not.toBe('');
		expect(result.order.printed.datetime).toContain(String(new Date().getFullYear()));
	});

	it('formats order.printed in the configured store timezone', () => {
		const printedAt = new Date('2026-03-06T12:34:00Z');
		jest.useFakeTimers();
		jest.setSystemTime(printedAt);

		try {
			// Choose two timezones with a >12h offset so the rendered hour differs
			// regardless of the runtime's local zone.
			const earlyZone = buildReceiptData(mockOrder, { ...mockStore, timezone: 'Pacific/Auckland' });
			const lateZone = buildReceiptData(mockOrder, { ...mockStore, timezone: 'Pacific/Honolulu' });
			expect(earlyZone.order.printed.datetime).not.toBe(lateZone.order.printed.datetime);
		} finally {
			jest.useRealTimers();
		}
	});

	it('falls back when the configured store timezone is invalid', () => {
		const printedAt = new Date('2026-03-06T12:34:00Z');
		jest.useFakeTimers();
		jest.setSystemTime(printedAt);

		try {
			const result = buildReceiptData(mockOrder, { ...mockStore, timezone: 'Invalid/Zone' });
			expect(result.order.printed.datetime).toBe(
				new Intl.DateTimeFormat('en-US', {
					year: 'numeric',
					month: 'short',
					day: 'numeric',
					hour: 'numeric',
					minute: '2-digit',
					hour12: true,
				}).format(printedAt)
			);
		} finally {
			jest.useRealTimers();
		}
	});

	it('falls back to capitalized status_label when no resolver is provided', () => {
		const result = buildReceiptData({ ...mockOrder, status: 'on-hold' }, mockStore);
		expect(result.order.wc_status).toBe('on-hold');
		expect(result.order.status_label).toBe('On Hold');
	});

	it('coerces malformed order status before capitalizing status_label', () => {
		const result = buildReceiptData({ ...mockOrder, status: 123 }, mockStore);
		expect(result.order.wc_status).toBe('123');
		expect(result.order.status_label).toBe('123');
	});

	it('uses the getStatusLabel callback when provided', () => {
		const result = buildReceiptData(mockOrder, mockStore, 2, {
			getStatusLabel: (status) => (status === 'completed' ? 'Terminé' : status),
		});
		expect(result.order.status_label).toBe('Terminé');
	});

	it('uses the capitalized fallback when getStatusLabel returns the raw status', () => {
		// useOrderStatusLabel.getLabel returns the raw status when it has no
		// match — verify we capitalize that fall-through rather than emitting
		// the raw lowercase value.
		const result = buildReceiptData({ ...mockOrder, status: 'pending' }, mockStore, 2, {
			getStatusLabel: (status) => status,
		});
		expect(result.order.status_label).toBe('Pending');
	});

	it('maps store section from store document', () => {
		const result = buildReceiptData(mockOrder, mockStore);
		expect(result.store.name).toBe('My POS Store');
		expect(result.store.phone).toBe('555-9876');
		expect(result.store.email).toBe('store@example.com');
		expect(result.store.address).toContain('456 Commerce Ave');
		expect(result.store.tax_id).toBe('');
		expect(result.store.tax_ids).toEqual([]);
	});

	it('carries the advertised logo on store', () => {
		const result = buildReceiptData(mockOrder, {
			...mockStore,
			display: { contract: 1, signaling: '/wcpos/v2/display', logo: 'https://shop.test/logo.png' },
		});
		expect(result.store.logo).toBe('https://shop.test/logo.png');
	});

	it.each([undefined, { contract: 1 }, { contract: 1, logo: '' }, { contract: 1, logo: 5 }])(
		'emits an empty logo when the store advertises none (%p)',
		(display) => {
			const result = buildReceiptData(mockOrder, { ...mockStore, display });
			expect(result.store.logo).toBe('');
		}
	);

	it("carries the store's personal notes, policies and footer imprint", () => {
		const result = buildReceiptData(mockOrder, {
			...mockStore,
			personal_notes: 'Thanks for shopping local!',
			policies_and_conditions: 'Returns accepted within 30 days.',
			footer_imprint: 'My POS Store Ltd · Reg. 12345',
		});
		expect(result.store.personal_notes).toBe('Thanks for shopping local!');
		expect(result.store.policies_and_conditions).toBe('Returns accepted within 30 days.');
		expect(result.store.footer_imprint).toBe('My POS Store Ltd · Reg. 12345');
	});

	it.each([undefined, null])(
		'emits empty personal notes, policies and footer imprint when the store has %p',
		(value) => {
			const result = buildReceiptData(mockOrder, {
				...mockStore,
				personal_notes: value,
				policies_and_conditions: value,
				footer_imprint: value,
			});
			expect(result.store.personal_notes).toBe('');
			expect(result.store.policies_and_conditions).toBe('');
			expect(result.store.footer_imprint).toBe('');
		}
	);

	it.each([0, 3, undefined])('carries server price decimals (%s) into receipt data', (decimals) => {
		const result = buildReceiptData(mockOrder, {
			...mockStore,
			wc_price_decimals: decimals,
			price_num_decimals: 2,
		});
		expect(result.store).toMatchObject({ price_decimals: decimals });
		expect(ReceiptDataSchema.parse(mapReceiptData(result)).store).toMatchObject({
			price_decimals: decimals,
		});
	});

	it('defaults an absent billing first name to an empty string', () => {
		const result = buildReceiptData({ ...mockOrder, billing: { last_name: 'Doe' } }, mockStore);
		expect(result.customer).toMatchObject({ first_name: '' });
	});

	it('includes translated receipt labels from the store', () => {
		const result = buildReceiptData(mockOrder, {
			...mockStore,
			receipt_i18n: { order: 'Bestelling', total: 'Totaal' },
		});

		expect(result.i18n).toEqual({ order: 'Bestelling', total: 'Totaal' });
	});

	it.each([mockStore, { ...mockStore, receipt_i18n: {} }])(
		'omits empty receipt labels',
		(store) => {
			const result = buildReceiptData(mockOrder, store);

			expect(result).not.toHaveProperty('i18n');
		}
	);

	it('drops non-string receipt label values', () => {
		const result = buildReceiptData(mockOrder, {
			...mockStore,
			receipt_i18n: { order: 'Bestelling', junk: 5 },
		});

		expect(result.i18n).toEqual({ order: 'Bestelling' });
	});

	it('drops blank receipt labels so the English default still applies', () => {
		// A passed-through '' would override formatReceiptData's default and print
		// an unlabelled row — the symptom #1252 exists to remove. Whitespace-only
		// prints just as blank, so it counts as absent too.
		const result = buildReceiptData(mockOrder, {
			...mockStore,
			receipt_i18n: { order: 'Bestelling', total: '', subtotal: '   ', tax: '\n' },
		});

		expect(result.i18n).toEqual({ order: 'Bestelling' });
	});

	it('prefers the receiptI18n option over the store field', () => {
		// The renderer passes a reactively-subscribed dictionary so a store sync
		// mid-screen rebuilds memoized receipt data (see BuildReceiptDataOptions).
		const result = buildReceiptData(
			mockOrder,
			{ ...mockStore, receipt_i18n: { order: 'Stale' } },
			2,
			{ receiptI18n: { order: 'Bestelling' } }
		);

		expect(result.i18n).toEqual({ order: 'Bestelling' });
	});

	it('maps customer section from billing', () => {
		const result = buildReceiptData(mockOrder, mockStore);
		expect(result.customer.name).toBe('John Doe');
		expect(result.customer).toMatchObject({ first_name: 'John' });
		expect(ReceiptDataSchema.parse(mapReceiptData(result)).customer).toMatchObject({
			first_name: 'John',
		});
		expect(result.customer.email).toBe('john@example.com');
		expect(result.customer.phone).toBe('555-1234');
	});

	it('carries the customer id, null for a guest sale', () => {
		// The guest customer is written onto the order with a real billing name
		// ("Guest"), so `customer.id` is the only way a template can tell a
		// known customer from a guest — same contract as the PHP builder.
		expect(buildReceiptData({ ...mockOrder, customer_id: 7 }, mockStore).customer.id).toBe(7);
		expect(buildReceiptData({ ...mockOrder, customer_id: 0 }, mockStore).customer.id).toBeNull();
		expect(buildReceiptData(mockOrder, mockStore).customer.id).toBeNull();
	});

	it('maps line items', () => {
		const result = buildReceiptData(mockOrder, mockStore);
		expect(result.lines).toHaveLength(1);
		expect(result.lines[0].name).toBe('Widget');
		expect(result.lines[0].quantity).toBe(2);
		expect(result.lines[0].price).toBe(12.5);
		expect(result.lines[0].sku).toBe('WDG-001');
		expect(result.lines[0].total).toBe('20.00');
	});

	it('excludes internal line-item metadata', () => {
		const result = buildReceiptData(
			{
				...mockOrder,
				line_items: [
					{
						...mockOrder.line_items[0],
						meta_data: [
							{ key: '_woocommerce_pos_data', value: 'x' },
							{ key: '_woocommerce_pos_uuid', value: 'y' },
							{ key: 'Size', value: 'XL' },
						],
					},
				],
			},
			mockStore
		);

		expect(result.lines[0].meta).toEqual([{ key: 'Size', value: 'XL' }]);
	});

	it('shows variation attributes written with display_key/display_value only', () => {
		// The POS writes a variation's attributes this way (pos/hooks/utils.ts and
		// every add-variation caller); a server round-trip adds the display pair
		// beside a taxonomy key. Either way the customer sees "Size: XL", never ": ".
		const result = buildReceiptData(
			{
				...mockOrder,
				line_items: [
					{
						...mockOrder.line_items[0],
						meta_data: [
							{ attr_id: 3, display_key: 'Size', display_value: 'XL' },
							{ key: 'pa_colour', value: 'red', display_key: 'Colour', display_value: 'Red' },
							{ key: '_woocommerce_pos_data', value: { price: 5 } },
							{ key: 'note', value: { nested: true } },
						],
					},
				],
			},
			mockStore
		);

		expect(result.lines[0].meta).toEqual([
			{ key: 'Size', value: 'XL' },
			{ key: 'Colour', value: 'Red' },
			{ key: 'note', value: '' },
		]);
	});

	it('maps totals', () => {
		const result = buildReceiptData(mockOrder, mockStore);
		expect(result.totals.subtotal).toBe('25.00');
		expect(result.totals.total_incl).toBe('25.00');
		expect(result.totals.tax_total).toBe('2.50');
		expect(result.totals.discount_total).toBe('5.00');
	});

	it('exposes item-count summaries in totals', () => {
		const result = buildReceiptData(mockOrder, mockStore);
		// Mock order has a single line item with quantity 2.
		expect(result.totals.total_qty).toBe(2);
		expect(result.totals.line_count).toBe(1);
	});

	it('maps payments', () => {
		const result = buildReceiptData(mockOrder, mockStore);
		expect(result.payments).toHaveLength(1);
		expect(result.payments[0].method).toBe('Cash');
		expect(result.payments[0].amount).toBe('25.00');
		expect(result.payments[0].transaction_id).toBe('txn_001');
	});

	it('handles missing billing gracefully', () => {
		const orderNoBilling = { ...mockOrder, billing: undefined };
		const result = buildReceiptData(orderNoBilling, mockStore);
		expect(result.customer.name).toBe('');
		expect(result.customer).toMatchObject({ first_name: '' });
		expect(result.customer.email).toBe('');
	});

	it('handles empty line_items', () => {
		const orderNoLines = { ...mockOrder, line_items: [] };
		const result = buildReceiptData(orderNoLines, mockStore);
		expect(result.lines).toHaveLength(0);
		expect(result.totals.subtotal).toBe('0.00');
	});

	it('handles malformed subtotal without producing NaN', () => {
		const orderBadSubtotal = {
			...mockOrder,
			line_items: [
				{ ...mockOrder.line_items[0], subtotal: 'not-a-number' },
				{ ...mockOrder.line_items[0], subtotal: '10.00' },
			],
		};
		const result = buildReceiptData(orderBadSubtotal, mockStore);
		expect(result.totals.subtotal).toBe('10.00');
	});

	// The gallery receipts gate their tax row on {{#totals.tax_total}}. The string "0.00" built
	// here would be true to Mustache; the app renders through mapReceiptData, whose number is not.
	it.each([
		['0.00', ''],
		['1.50', 'TAX 1.5'],
	])('a total_tax of %s renders the tax_total section as %j', (total_tax, row) => {
		const data = buildReceiptData({ ...mockOrder, total_tax }, mockStore);
		const { html } = renderPreview({
			template: '{{#totals.tax_total}}TAX {{totals.tax_total}}{{/totals.tax_total}}',
			engine: 'logicless',
			data,
		});
		expect(html.trim()).toBe(row);
	});

	it('formats tax_total using the requested decimal precision', () => {
		const result = buildReceiptData({ ...mockOrder, total_tax: '2.5' }, mockStore, 3);
		expect(result.totals.tax_total).toBe('2.500');
	});

	it('adds display aliases and hints for tax-inclusive cart display', () => {
		const result = buildReceiptData(aliasOrder, inclStore);
		const line = result.lines[0];

		expect(line.unit_price).toBe('15.00');
		expect(line.line_subtotal).toBe('30.00');
		expect(line.discounts).toBe('6.00');
		expect(line.line_total).toBe('24.00');
		expect(line.meta).toEqual([{ key: 'color', value: 'red' }]);

		expect(result.totals.subtotal).toBe('30.00');
		expect(result.totals.discount_total).toBe('6.00');
		expect(result.totals.total).toBe('24.00');
		expect(result.presentation_hints.display_tax).toBe('incl');
		expect(result.presentation_hints.prices_entered_with_tax).toBe(true);
		expect(result.presentation_hints.locale).toBe('en_US');
	});

	it('adds display aliases for tax-exclusive cart display', () => {
		const result = buildReceiptData(aliasOrder, exclStore);
		const line = result.lines[0];

		expect(line.unit_price).toBe('12.50');
		expect(line.line_subtotal).toBe('25.00');
		expect(line.discounts).toBe('5.00');
		expect(line.line_total).toBe('20.00');
		expect(line.meta).toEqual([{ key: 'color', value: 'red' }]);

		expect(result.totals.subtotal).toBe('25.00');
		expect(result.totals.discount_total).toBe('5.00');
		expect(result.totals.total).toBe('20.00');
		expect(result.presentation_hints.display_tax).toBe('excl');
		expect(result.presentation_hints.prices_entered_with_tax).toBe(false);
	});

	describe('a returned line (−1 × 4.00 inside the sale)', () => {
		const returnOrder = {
			...mockOrder,
			total: '-4.40',
			total_tax: '-0.40',
			line_items: [
				{
					id: 3,
					name: 'Returned Widget',
					quantity: -1,
					price: 4,
					total: '-4.00',
					total_tax: '-0.40',
					subtotal: '-4.00',
					subtotal_tax: '-0.40',
				},
			],
		};

		it.each([
			['excl', exclStore, '4.00', '-4.00'],
			['incl', inclStore, '4.40', '-4.40'],
		])('prints qty −1 and its positive unit price, tax %s', (_, store, unit, lineTotal) => {
			const [line] = buildReceiptData(returnOrder, store).lines;
			expect(line.quantity).toBe(-1);
			expect(line.unit_price).toBe(unit);
			expect(line.unit_price_excl).toBe('4.00');
			expect(line.unit_price_incl).toBe('4.40');
			expect(line.line_total).toBe(lineTotal);
		});
	});

	it('uses order-level discount totals when they differ from summed line discounts', () => {
		const inclResult = buildReceiptData(orderLevelDiscountOrder, inclStore);
		const exclResult = buildReceiptData(orderLevelDiscountOrder, exclStore);

		expect(inclResult.lines[0].discounts).toBe('6.00');
		expect(exclResult.lines[0].discounts).toBe('5.00');

		expect(inclResult.totals.discount_total).toBe('8.00');
		expect(inclResult.totals.discount_total_incl).toBe('8.00');
		expect(inclResult.totals.discount_total_excl).toBe('7.00');

		expect(exclResult.totals.discount_total).toBe('7.00');
		expect(exclResult.totals.discount_total_incl).toBe('8.00');
		expect(exclResult.totals.discount_total_excl).toBe('7.00');
	});

	describe('store.tax_ids mapping', () => {
		it('defaults tax_id to empty string and tax_ids to [] when tax_ids is missing', () => {
			const storeNoTaxIds = { ...mockStore };
			const result = buildReceiptData(mockOrder, storeNoTaxIds);
			expect(result.store.tax_id).toBe('');
			expect(result.store.tax_ids).toEqual([]);
		});

		it('defaults tax_id to empty string and tax_ids to [] when tax_ids is an empty array', () => {
			const storeEmptyTaxIds = { ...mockStore, tax_ids: [] };
			const result = buildReceiptData(mockOrder, storeEmptyTaxIds);
			expect(result.store.tax_id).toBe('');
			expect(result.store.tax_ids).toEqual([]);
		});

		it('derives tax_id from the first entry and preserves the full tax_ids array', () => {
			const taxIds = [
				{ type: 'eu_vat', value: 'DE123', country: 'DE' },
				{ type: 'de_steuernummer', value: '05/123/45678', country: 'DE' },
			];
			const storeWithTaxIds = { ...mockStore, tax_ids: taxIds };
			const result = buildReceiptData(mockOrder, storeWithTaxIds);
			expect(result.store.tax_id).toBe('DE123');
			expect(result.store.tax_ids).toEqual(taxIds);
		});
	});

	it('serializes fee, shipping, and coupon rows for offline templates', () => {
		const inclResult = buildReceiptData(orderWithAdjustments, inclStore);
		const exclResult = buildReceiptData(orderWithAdjustments, exclStore);

		expect(inclResult.fees).toEqual([
			{ label: 'Service Fee', total: '2.20', total_incl: '2.20', total_excl: '2.00' },
		]);
		expect(inclResult.shipping).toEqual([
			{ label: 'Flat Rate', total: '3.30', total_incl: '3.30', total_excl: '3.00' },
		]);
		expect(inclResult.discounts).toEqual([
			{ label: 'SPRING', total: '1.65', total_incl: '1.65', total_excl: '1.50' },
		]);

		expect(exclResult.fees).toEqual([
			{ label: 'Service Fee', total: '2.00', total_incl: '2.20', total_excl: '2.00' },
		]);
		expect(exclResult.shipping).toEqual([
			{ label: 'Flat Rate', total: '3.00', total_incl: '3.30', total_excl: '3.00' },
		]);
		expect(exclResult.discounts).toEqual([
			{ label: 'SPRING', total: '1.50', total_incl: '1.65', total_excl: '1.50' },
		]);
	});

	describe('tax summary and tax section', () => {
		// Mirrors a UK order with two rates (VAT 20% + Surcharge 2%) applied to
		// a single 35.00 line — the shape produced by WC REST orders.
		const orderWithTaxLines = {
			...mockOrder,
			total: '42.84',
			total_tax: '7.84',
			discount_total: '0.00',
			line_items: [
				{
					id: 3,
					name: 'Hoodie with Pocket',
					quantity: 1,
					price: 35,
					total: '35.00',
					total_tax: '7.84',
					subtotal: '45.00',
					subtotal_tax: '9.84',
					sku: 'woo-hoodie-with-pocket',
					taxes: [
						{ id: 10, total: '7.00', subtotal: '9.00' },
						{ id: 7, total: '0.84', subtotal: '1.08' },
					],
				},
			],
			tax_lines: [
				{
					id: 100,
					rate_code: 'GB-VAT-1',
					rate_id: 10,
					label: 'VAT',
					compound: false,
					tax_total: '7.00',
					shipping_tax_total: '0.00',
					rate_percent: 20,
				},
				{
					id: 101,
					rate_code: 'GB-SURCHARGE-2',
					rate_id: 7,
					label: 'Surcharge',
					compound: true,
					tax_total: '0.84',
					shipping_tax_total: '0.00',
					rate_percent: 2,
				},
			],
		};
		const taxStore = { ...inclStore, calc_taxes: 'yes', tax_total_display: 'itemized' };

		it('builds per-rate tax_summary rows from tax_lines with taxable bases', () => {
			const result = buildReceiptData(orderWithTaxLines, taxStore);

			expect(result.has_tax_summary).toBe(true);
			expect(result.tax_summary).toEqual([
				{
					code: '10',
					rate: 20,
					label: 'VAT',
					compound: false,
					taxable_amount_excl: 35,
					tax_amount: 7,
					taxable_amount_incl: 42,
				},
				{
					code: '7',
					rate: 2,
					label: 'Surcharge',
					compound: true,
					taxable_amount_excl: 35,
					tax_amount: 0.84,
					taxable_amount_incl: 35.84,
				},
			]);
		});

		it('includes shipping tax in tax_amount and shipping lines in taxable bases', () => {
			const order = {
				...orderWithTaxLines,
				shipping_lines: [
					{
						method_title: 'Flat Rate',
						total: '5.00',
						total_tax: '1.00',
						taxes: [{ id: 10, total: '1.00', subtotal: '1.00' }],
					},
				],
				tax_lines: [
					{
						rate_id: 10,
						label: 'VAT',
						compound: false,
						tax_total: '7.00',
						shipping_tax_total: '1.00',
						rate_percent: 20,
					},
				],
			};

			const result = buildReceiptData(order, taxStore);

			expect(result.tax_summary).toHaveLength(1);
			expect(result.tax_summary[0].tax_amount).toBe(8);
			expect(result.tax_summary[0].taxable_amount_excl).toBe(40);
			expect(result.tax_summary[0].taxable_amount_incl).toBe(48);
		});

		it('skips empty-string tax totals when summing taxable bases', () => {
			const order = {
				...orderWithTaxLines,
				line_items: [
					{
						...orderWithTaxLines.line_items[0],
						taxes: [
							{ id: 10, total: '7.00', subtotal: '9.00' },
							{ id: 7, total: '', subtotal: '' },
						],
					},
				],
			};

			const result = buildReceiptData(order, taxStore);
			const surcharge = result.tax_summary.find((row) => row.code === '7');

			expect(surcharge?.taxable_amount_excl).toBeNull();
			expect(surcharge?.taxable_amount_incl).toBeNull();
		});

		it('emits rate null when rate_percent is missing', () => {
			const order = {
				...orderWithTaxLines,
				tax_lines: [{ rate_id: 10, label: 'VAT', tax_total: '7.00', shipping_tax_total: '0.00' }],
			};

			const result = buildReceiptData(order, taxStore);

			expect(result.tax_summary[0].rate).toBeNull();
		});

		it('returns empty tax_summary and has_tax_summary false without tax_lines', () => {
			const result = buildReceiptData(mockOrder, taxStore);

			expect(result.tax_summary).toEqual([]);
			expect(result.has_tax_summary).toBe(false);
		});

		it('builds the tax section from store settings', () => {
			const result = buildReceiptData(orderWithTaxLines, taxStore);

			expect(result.tax).toEqual({
				display: 'incl',
				display_incl: true,
				display_excl: false,
				breakdown: 'itemized',
				breakdown_hidden: false,
				breakdown_single: false,
				breakdown_itemized: true,
			});
		});

		it('hides the tax breakdown when taxes are disabled', () => {
			const result = buildReceiptData(orderWithTaxLines, {
				...exclStore,
				calc_taxes: 'no',
				tax_total_display: 'itemized',
			});

			expect(result.tax.display).toBe('excl');
			expect(result.tax.breakdown).toBe('hidden');
			expect(result.tax.breakdown_hidden).toBe(true);
		});

		it('defaults breakdown to itemized when tax_total_display is invalid', () => {
			const result = buildReceiptData(orderWithTaxLines, {
				...inclStore,
				calc_taxes: 'yes',
				tax_total_display: 'bogus',
			});

			expect(result.tax.breakdown).toBe('itemized');
		});
	});

	describe('Receipt Data v1.1 savings', () => {
		const posData = (price: number, regularPrice: number, taxStatus = 'taxable') => ({
			key: '_woocommerce_pos_data',
			value: JSON.stringify({ price, regular_price: regularPrice, tax_status: taxStatus }),
		});

		it('accepts typed-object pos data (next stores meta as objects, not strings)', () => {
			const objectPosData = {
				key: '_woocommerce_pos_data',
				value: { price: 15, regular_price: 20, tax_status: 'taxable' },
			};
			const result = buildReceiptData(
				{
					...aliasOrder,
					line_items: [
						{
							...aliasOrder.line_items[0],
							quantity: 1,
							meta_data: [objectPosData],
						},
					],
				} as never,
				inclStore
			);
			expect(result.totals.total_saved_complete).toBe(true);
		});

		it('preserves signed refund quantities in lines and totals', () => {
			const result = buildReceiptData(
				{
					...aliasOrder,
					line_items: [
						{
							...aliasOrder.line_items[0],
							quantity: -2,
							// A returned line's money is signed with its quantity, so its unit price is positive.
							subtotal: '-25.00',
							subtotal_tax: '-5.00',
							total: '-20.00',
							total_tax: '-4.00',
							meta_data: [posData(15, 18)],
						},
					],
				},
				inclStore
			);

			expect(result.lines[0]).toMatchObject({
				quantity: -2,
				unit_price: '15.00',
				// A returned line carries no savings fields (plugin #2684), so the sale saved nothing.
				line_regular_total: null,
				line_savings: null,
			});
			expect(result.totals).toMatchObject({
				total_qty: -2,
				sale_savings_total: '0.00',
			});
		});

		it('builds on-sale prices and savings on both tax bases and parses canonically', () => {
			const result = buildReceiptData(
				{
					...aliasOrder,
					line_items: [
						{
							...aliasOrder.line_items[0],
							meta_data: [posData(15, 18)],
						},
					],
				},
				inclStore
			);

			expect(result.lines[0]).toMatchObject({
				regular_price: '18.00',
				regular_price_incl: '18.00',
				regular_price_excl: '15.00',
				selling_price: '15.00',
				selling_price_incl: '15.00',
				selling_price_excl: '12.50',
				unit_savings: '3.00',
				unit_savings_incl: '3.00',
				unit_savings_excl: '2.50',
				line_regular_total_incl: '36.00',
				line_regular_total_excl: '30.00',
				line_selling_total_incl: '30.00',
				line_selling_total_excl: '25.00',
				line_savings: '6.00',
				line_savings_incl: '6.00',
				line_savings_excl: '5.00',
				savings_in_discounts: false,
			});
			expect(result.totals).toMatchObject({
				sale_savings_total: '6.00',
				sale_savings_total_incl: '6.00',
				sale_savings_total_excl: '5.00',
				total_saved: '12.00',
				total_saved_incl: '12.00',
				total_saved_excl: '10.00',
				total_saved_complete: true,
			});

			const canonical = mapReceiptData(result as unknown as Record<string, unknown>);
			const parsed = ReceiptDataSchema.safeParse(canonical);
			if (!parsed.success) throw new Error(parsed.error.message);
			expect(parsed.success).toBe(true);
		});

		it('converts recorded prices on the order tax basis, not the store setting', () => {
			const result = buildReceiptData(
				{
					...aliasOrder,
					prices_include_tax: false,
					line_items: [
						{
							...aliasOrder.line_items[0],
							meta_data: [posData(12.5, 15)],
						},
					],
				},
				inclStore
			);

			// Recorded prices are exclusive (the order's basis) even though the
			// store currently enters prices inclusive: incl = value * 30 / 25.
			expect(result.lines[0]).toMatchObject({
				regular_price_incl: '18.00',
				regular_price_excl: '15.00',
				selling_price_incl: '15.00',
				selling_price_excl: '12.50',
				unit_savings_incl: '3.00',
				unit_savings_excl: '2.50',
			});
			expect(result.totals).toMatchObject({
				sale_savings_total_incl: '6.00',
				sale_savings_total_excl: '5.00',
				total_saved_complete: true,
			});
		});

		it('preserves unknown savings when a line has no valid POS price metadata', () => {
			const result = buildReceiptData(
				{
					...aliasOrder,
					line_items: [
						{ ...aliasOrder.line_items[0], id: 1, meta_data: [posData(15, 18)] },
						{
							...aliasOrder.line_items[0],
							id: 2,
							quantity: 1,
							total: '10.00',
							total_tax: '2.00',
							subtotal: '10.00',
							subtotal_tax: '2.00',
							meta_data: [
								{
									key: '_woocommerce_pos_data',
									value: '{"price":10,"regular_price":"0x10","tax_status":"taxable"}',
								},
							],
						},
					],
				},
				inclStore
			);

			expect(result.lines[1]).toMatchObject({
				regular_price: null,
				regular_price_incl: null,
				regular_price_excl: null,
				selling_price: '12.00',
				selling_price_incl: '12.00',
				selling_price_excl: '10.00',
				unit_savings: null,
				line_savings: null,
			});
			expect(result.totals).toMatchObject({
				sale_savings_total: null,
				sale_savings_total_incl: null,
				sale_savings_total_excl: null,
				total_saved: null,
				total_saved_incl: null,
				total_saved_excl: null,
				total_saved_complete: false,
			});
		});

		it('emits known zero savings when recorded regular and selling prices match', () => {
			const result = buildReceiptData(
				{
					...mockOrder,
					line_items: [
						{
							...mockOrder.line_items[0],
							total: '25.00',
							total_tax: '2.50',
							meta_data: [posData(12.5, 12.5, 'none')],
						},
					],
				},
				exclStore
			);

			expect(result.lines[0]).toMatchObject({
				unit_savings: '0.00',
				unit_savings_incl: '0.00',
				unit_savings_excl: '0.00',
				line_savings: '0.00',
				line_savings_incl: '0.00',
				line_savings_excl: '0.00',
			});
			expect(result.totals.sale_savings_total).toBe('0.00');
		});

		describe('a returned line of a sale-priced product (plugin #2684)', () => {
			const saleLine = (quantity: number, money: string, total = money) => ({
				...mockOrder.line_items[0],
				quantity,
				subtotal: money,
				subtotal_tax: '0.00',
				total,
				total_tax: '0.00',
				meta_data: [posData(15, 20, 'none')],
			});
			const order = (discountTotal: string, returned: ReturnType<typeof saleLine>) => ({
				...mockOrder,
				total: '0.00',
				total_tax: '0.00',
				discount_total: discountTotal,
				discount_tax: '0.00',
				line_items: [saleLine(1, '15.00'), returned],
			});

			it('the −1 line carries no savings, and the +1 line’s savings are the sale’s', () => {
				const result = buildReceiptData(order('0.00', saleLine(-1, '-15.00')), exclStore);
				expect(result.lines[0]).toMatchObject({ line_savings: '5.00', unit_savings: '5.00' });
				expect(result.lines[1]).toMatchObject({
					quantity: -1,
					unit_savings: null,
					unit_savings_incl: null,
					unit_savings_excl: null,
					line_regular_total: null,
					line_selling_total: null,
					line_savings: null,
					line_savings_incl: null,
					line_savings_excl: null,
					savings_in_discounts: false,
				});
				expect(result.totals.sale_savings_total).toBe('5.00');
				expect(result.totals.total_saved).toBe('5.00');
			});

			it('the saved total nets the lines but never goes below 0', () => {
				// The returned line gave back 8.00 of discount: 5.00 saved − 8.00 nets to −3.00.
				const result = buildReceiptData(order('-8.00', saleLine(-1, '-15.00', '-7.00')), exclStore);
				expect(result.totals.total_saved).toBe('0.00');
				expect(result.totals.total_saved_incl).toBe('0.00');
				expect(result.totals.total_saved_excl).toBe('0.00');
				expect(result.totals.total_saved_complete).toBe(true);
			});
		});

		it('detects legacy savings already included in WooCommerce discounts', () => {
			const result = buildReceiptData(
				{
					...mockOrder,
					total: '14.50',
					total_tax: '0.00',
					discount_total: '2.50',
					discount_tax: '0.00',
					line_items: [
						{
							...mockOrder.line_items[0],
							quantity: 1,
							subtotal: '17.00',
							subtotal_tax: '0.00',
							total: '14.50',
							total_tax: '0.00',
							meta_data: [posData(14.5, 17, 'none')],
						},
					],
				},
				exclStore
			);

			expect(result.lines[0].savings_in_discounts).toBe(true);
			expect(result.totals.sale_savings_total).toBe('2.50');
			expect(result.totals.total_saved).toBe('2.50');
			expect(result.totals.total_saved_complete).toBe(true);
		});

		it('converts recorded prices excl-to-incl and keeps tax-status none unchanged', () => {
			const taxable = buildReceiptData(
				{
					...aliasOrder,
					line_items: [{ ...aliasOrder.line_items[0], meta_data: [posData(12.5, 15)] }],
				},
				exclStore
			);
			const nonTaxable = buildReceiptData(
				{
					...aliasOrder,
					line_items: [{ ...aliasOrder.line_items[0], meta_data: [posData(12.5, 15, 'none')] }],
				},
				exclStore
			);

			expect(taxable.lines[0]).toMatchObject({
				regular_price_incl: '18.00',
				regular_price_excl: '15.00',
				selling_price_incl: '15.00',
				selling_price_excl: '12.50',
			});
			expect(nonTaxable.lines[0]).toMatchObject({
				regular_price_incl: '15.00',
				regular_price_excl: '15.00',
				selling_price_incl: '12.50',
				selling_price_excl: '12.50',
			});
		});
	});
});

it.each([
	['fixed_cart', 'Discount'],
	['percent', 'Discount (10%)'],
])('labels quick %s discounts for receipts and printers', async (discount_type, label) => {
	const i18n = createInstance();
	await i18n.init({
		lng: 'en',
		keySeparator: false,
		resources: { en: { translation: en } },
		interpolation: { prefix: '{', suffix: '}', escapeValue: false },
	});
	setI18n(i18n);
	const receipt = buildReceiptData(
		{
			...mockOrder,
			coupon_lines: [
				{
					code: 'pos-discount',
					discount: '10',
					discount_tax: '0',
					meta_data: [
						{
							key: '_wcpos_quick_discount',
							value: JSON.stringify({ discount_type, amount: '10.00' }),
						},
					],
				},
				{ code: 'SAVE10', discount: '1', discount_tax: '0' },
			],
		},
		mockStore
	);
	expect(receipt.discounts.map((line) => line.label)).toEqual([label, 'SAVE10']);
	expect(mapReceiptData(receipt as unknown as Record<string, unknown>).discounts[0].label).toBe(
		label
	);
});

it('names the refused coupon on its recorded discount row, as the store does', async () => {
	const i18n = createInstance();
	await i18n.init({
		lng: 'en',
		keySeparator: false,
		resources: { en: { translation: en } },
		interpolation: { prefix: '{', suffix: '}', escapeValue: false },
	});
	setI18n(i18n);
	const intent = {
		key: '_wcpos_quick_discount',
		value: { discount_type: 'fixed_cart', amount: '1.6' },
	};
	const receipt = buildReceiptData(
		{
			...mockOrder,
			coupon_lines: [
				{
					code: 'pos-discount',
					discount: '1.6',
					discount_tax: '0',
					meta_data: [
						intent,
						{ key: '_wcpos_refused_coupon', value: { code: 'save10', reason: 'Expired.' } },
					],
				},
				{ code: 'pos-discount-2', discount: '1.6', discount_tax: '0', meta_data: [intent] },
				{ code: 'valid5', discount: '5', discount_tax: '0' },
			],
		},
		mockStore
	);
	// The shape woocommerce-pos Receipt_Data_Builder serves for the row (wcpos/woocommerce-pos#3149).
	expect(
		receipt.discounts.map(({ label, code, cashier_label }) => ({ label, code, cashier_label }))
	).toEqual([
		{ label: 'Discount (save10)', code: 'pos-discount', cashier_label: 'Discount (save10)' },
		{ label: 'Discount', code: undefined, cashier_label: undefined },
		{ label: 'valid5', code: undefined, cashier_label: undefined },
	]);
	const printed = ReceiptDataSchema.parse(
		mapReceiptData(receipt as unknown as Record<string, unknown>)
	);
	expect(printed.discounts.map((row) => [row.label, row.cashier_label])).toEqual([
		['Discount (save10)', 'Discount (save10)'],
		['Discount', undefined],
		['valid5', undefined],
	]);
});

it.each(['incl', 'excl'])(
	'prints historical negative fees with signed totals (%s)',
	(tax_display_cart) => {
		const receipt = buildReceiptData(
			{ ...mockOrder, fee_lines: [{ name: 'Legacy discount', total: '-5', total_tax: '-1' }] },
			{ ...mockStore, tax_display_cart }
		);
		expect(receipt.fees).toEqual([
			{
				label: 'Legacy discount',
				total_excl: '-5.00',
				total_incl: '-6.00',
				total: tax_display_cart === 'incl' ? '-6.00' : '-5.00',
			},
		]);
	}
);

it('builds completed local sale identity and copy marking', () => {
	const { AppInfo } = jest.requireActual('@wcpos/utils/app-info');
	const receipt = buildReceiptData(
		{
			...mockOrder,
			meta_data: [
				{ key: '_wcpos_sale_time', value: '2026-09-11T10:30:00+02:00' },
				{ key: '_wcpos_sale_tz', value: 'Europe/Madrid' },
				{ key: '_wcpos_sale_counter', value: '42' },
				{ key: '_wcpos_register', value: 'register-1' },
			],
		},
		mockStore,
		2,
		{
			register: { id: 'register-1', name: 'Front till' },
			pluginVersion: 'plugin',
			printCount: 2,
		}
	);
	expect(receipt.software).toEqual({
		name: 'WCPOS',
		plugin_version: 'plugin',
		app_version: AppInfo.version,
		app_build: AppInfo.buildNumber,
	});
	expect(receipt.register).toEqual({ id: 'register-1', name: 'Front till' });
	expect(receipt.fiscal).toMatchObject({
		document_type: 'sale',
		sale_tz: 'Europe/Madrid',
		sale_counter: 42,
		is_reprint: true,
		reprint_count: 1,
	});
	expect(receipt.fiscal.sale_time?.datetime).toBe('Sep 11, 2026, 10:30 AM');
	expect(ReceiptDataSchema.parse(mapReceiptData(receipt))).toMatchObject({
		software: receipt.software,
		register: receipt.register,
		fiscal: receipt.fiscal.sale_time ? { sale_time: receipt.fiscal.sale_time } : {},
	});
});

it('a bad stamped zone or time never aborts the render', () => {
	const badZone = buildReceiptData(
		{
			...mockOrder,
			meta_data: [
				{ key: '_wcpos_sale_time', value: '2026-09-11T10:30:00+02:00' },
				{ key: '_wcpos_sale_tz', value: 'Not/AZone' },
			],
		},
		mockStore,
		2
	);
	expect(badZone.fiscal.sale_time?.datetime).toEqual(expect.any(String));
	const badTime = buildReceiptData(
		{ ...mockOrder, meta_data: [{ key: '_wcpos_sale_time', value: 'yesterday-ish' }] },
		mockStore,
		2
	);
	expect(badTime.fiscal.sale_time).toBeNull();
});
