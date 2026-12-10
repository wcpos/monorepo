import { calculateCartLine, createCartConfig, type LineItemInput } from '@wcpos/order-math';

import {
	cartConfigForOrder,
	cartConfigFromLocation,
	orderTaxLocation,
} from './cart-config-for-order';

import type { TaxRateData } from '../../contexts/tax-rates/provider';

const base = { country: 'US', state: 'CA', city: 'LA', postcode: '90001' };

describe('orderTaxLocation', () => {
	it('uses the billing address when tax is based on shipping and the shipping country is empty', () => {
		const result = orderTaxLocation(base, 'shipping', {
			billing: { country: 'GB', state: '', city: 'London', postcode: 'N1' },
			shipping: { country: '', state: '', city: '', postcode: '' },
		});

		expect(result.location).toEqual({ country: 'GB', state: '', city: 'London', postcode: 'N1' });
		expect(result.addressUsed).toBe('billing');
		expect(result.taxBasedOn).toBe('shipping');
	});

	it('uses the shop base when neither order address has a country', () => {
		const result = orderTaxLocation(base, 'shipping', {
			billing: { country: '', state: 'NY' },
			shipping: { country: '', state: '', city: '', postcode: '' },
		});

		expect(result.location).toEqual(base);
		expect(result.addressUsed).toBe('base');
	});

	it('uses the shop base when tax is based on billing and the billing country is empty', () => {
		const result = orderTaxLocation(base, 'billing', {
			billing: { country: '', postcode: 'N1' },
			shipping: { country: 'GB' },
		});

		expect(result.location).toEqual(base);
		expect(result.addressUsed).toBe('base');
	});

	it('follows a meta override to billing and falls back from it', () => {
		const result = orderTaxLocation(base, 'shipping', {
			meta_data: [{ key: '_woocommerce_pos_tax_based_on', value: 'billing' }],
			billing: { country: '' },
			shipping: { country: 'GB' },
		});

		expect(result.taxBasedOn).toBe('billing');
		expect(result.location).toEqual(base);
		expect(result.addressUsed).toBe('base');
	});

	const billing = { country: 'GB', state: '', city: 'London', postcode: 'N1' };
	const shipping = { country: 'FR', state: '', city: 'Paris', postcode: '75001' };
	it.each([
		{ stamp: 'shipping', store: 'billing', location: shipping },
		{ stamp: 'base', store: 'billing', location: base },
		{ stamp: 'billing', store: 'shipping', location: billing },
	])('a $stamp stamp wins over a $store store basis', ({ stamp, store, location }) => {
		const result = orderTaxLocation(base, store, {
			meta_data: [{ key: '_woocommerce_pos_tax_based_on', value: stamp }],
			billing,
			shipping,
		});

		expect(result.taxBasedOn).toBe(stamp);
		expect(result.location).toEqual(location);
		expect(result.addressUsed).toBe(stamp);
	});

	it('keeps the shipping address once it has a country', () => {
		const result = orderTaxLocation(base, 'shipping', {
			billing: { country: 'FR' },
			shipping: { country: 'GB' },
		});

		expect(result.location.country).toBe('GB');
		expect(result.addressUsed).toBe('shipping');
	});

	it('uses the shop base without an order', () => {
		const result = orderTaxLocation(base, 'shipping');

		expect(result.location).toEqual(base);
		expect(result.addressUsed).toBe('base');
	});
});

const settings = {
	calcTaxes: true,
	pricesIncludeTax: false,
	taxRoundAtSubtotal: false,
	priceNumDecimals: 2,
	shippingTaxClass: '',
	taxClassSlugs: [],
	calcDiscountsSequentially: false,
	taxBasedOn: 'base',
};
it.each([
	['yes', true],
	['no', false],
	['other', false],
	[undefined, false],
])('carries the exact exemption flag %s', (value, expected) => {
	const order = { meta_data: value === undefined ? [] : [{ key: 'is_vat_exempt', value }] };
	expect(cartConfigForOrder({ settings, rates: [], baseLocation: base, order }).vatExempt).toBe(
		expected
	);
});
it('defaults a location-only config to taxable', () => {
	expect(cartConfigFromLocation(settings, [], base).vatExempt).toBe(false);
});

it('ignores server exemption on inclusive-price stores', () => {
	expect(
		cartConfigForOrder({
			settings: { ...settings, pricesIncludeTax: true },
			rates: [],
			baseLocation: base,
			order: { meta_data: [{ key: 'is_vat_exempt', value: 'yes' }] },
		}).vatExempt
	).toBe(false);
});

describe('#4137 orderHasCoupons', () => {
	type Coupons = { code: string | null }[] | null | undefined;
	const configWith = (coupon_lines: Coupons) =>
		cartConfigForOrder({
			settings,
			rates: [],
			baseLocation: base,
			order: { coupon_lines } as never,
		});

	it.each([
		['[{code: x}]', [{ code: 'x' }]],
		['[{code: null}, {code: x}]', [{ code: null }, { code: 'x' }]],
	])('row 15: is true for an order with an active coupon line %s', (_name, lines) => {
		expect(configWith(lines).orderHasCoupons).toBe(true);
	});

	// The config `main` builds today for these orders, written out field by field.
	const baseConfig = createCartConfig({
		vatExempt: false,
		rates: [],
		allRates: [],
		calcTaxes: true,
		pricesIncludeTax: false,
		taxRoundAtSubtotal: false,
		dp: 2,
		shippingTaxClass: '',
		taxClassSlugs: [],
		calcDiscountsSequentially: false,
	});

	it.each([
		['undefined', undefined],
		['null', null],
		['[]', []],
		['[{code: null}]', [{ code: null }]],
	])('row 16: is absent for coupon_lines %s, and the config is unchanged', (_name, lines) => {
		const config = configWith(lines as Coupons);
		expect('orderHasCoupons' in config).toBe(false);
		expect(config).toEqual(baseConfig);
	});

	it('row 16: is absent with no order at all', () => {
		const config = cartConfigForOrder({ settings, rates: [], baseLocation: base });
		expect('orderHasCoupons' in config).toBe(false);
		expect(config).toEqual(baseConfig);
		expect('orderHasCoupons' in cartConfigFromLocation(settings, [], base)).toBe(false);
	});

	describe('row 17: a quantity edit on a no-pos_data line, end to end', () => {
		const rates = [
			{
				id: 1,
				rate: '19.0000',
				class: 'standard',
				compound: false,
				priority: 1,
				order: 1,
				shipping: true,
				country: '',
				state: '',
				postcodes: [],
				cities: [],
			},
		] as unknown as TaxRateData[];
		// A web-checkout line, as WooCommerce stores it: subtotal 10, total 8 after a 20% coupon.
		const line: LineItemInput = {
			product_id: 1,
			quantity: 1,
			tax_class: '',
			subtotal: '10',
			subtotal_tax: '1.9',
			total: '8',
			total_tax: '1.52',
			taxes: [{ id: 1, subtotal: '1.9', total: '1.52' }],
			meta_data: [],
		};
		const posPrice = (coupon_lines: Coupons) => {
			const config = cartConfigForOrder({
				settings,
				rates,
				baseLocation: base,
				order: { coupon_lines } as never,
			});
			const out = calculateCartLine(
				{ kind: 'line_item', line, changes: { quantity: 2 } },
				config
			).line;
			const posData = out.meta_data?.find((m) => m.key === '_woocommerce_pos_data')?.value as
				{ price?: number } | undefined;
			return posData?.price;
		};

		it('writes pos_data price 10 (the subtotal) when the order has an active coupon', () => {
			expect(posPrice([{ code: 'x' }])).toBe(10);
		});

		it('writes pos_data price 8 (base) when it has none', () => {
			expect(posPrice([])).toBe(8);
			expect(posPrice([{ code: null }])).toBe(8);
		});
	});
});
