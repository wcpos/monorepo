/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import { BehaviorSubject } from 'rxjs';

import { calculateCartLine } from '@wcpos/order-math';
import { recalculateCoupons } from '@wcpos/order-math/internal';

import { useLineItemData } from './use-line-item-data';
import { extractLineItemData } from './utils';
import { cartConfigForOrder } from '../commands/cart-config-for-order';

const webLine = {
	product_id: 1,
	quantity: 2,
	price: 8,
	tax_class: '',
	subtotal: '20',
	subtotal_tax: '3.80',
	total: '16',
	total_tax: '3.04',
	taxes: [{ id: 1, subtotal: '3.80', total: '3.04' }],
	meta_data: [],
};
const activeOrder = { coupon_lines: [{ code: 'save' }] };
type Payload = { coupon_lines: { code: string | null }[] };
let mockOrder: { $: BehaviorSubject<{ payload: Payload }> } | undefined;
const mockStore = { prices_include_tax: 'no' };

jest.mock('../contexts/current-order/context', () => ({
	useCurrentOrderOptional: () => mockOrder,
}));
jest.mock('../../../../contexts/app-state', () => ({
	useAppState: () => ({ store: mockStore }),
}));
jest.mock('@wcpos/query', () => ({
	useDocField: jest.requireActual('@wcpos/core-test/mock-use-doc-field').mockUseDocField,
}));

function renderOrder(payload?: Payload) {
	mockOrder = payload && { $: new BehaviorSubject({ payload }) };
	return renderHook(useLineItemData);
}

beforeEach(() => {
	mockStore.prices_include_tax = 'no';
});

it('reads the pre-coupon unit price on a web line', () => {
	const { result } = renderOrder(activeOrder);
	expect(result.current.getLineItemData(webLine)).toMatchObject({ price: 10, regular_price: 10 });
});

it('applies the 10% quick key to the shown price before replaying the 20% coupon', () => {
	const { result } = renderOrder(activeOrder);
	const price = result.current.getLineItemData(webLine).price * 0.9;
	// On base the shown 8 gives a quick-key price of 7.20 and a replayed total of 11.52.
	expect(price).toBe(9);
	const rates = [
		{ id: 1, rate: '19', class: 'standard', compound: false, order: 1, shipping: true },
	];
	const config = cartConfigForOrder({
		order: activeOrder,
		settings: {
			calcTaxes: true,
			pricesIncludeTax: false,
			taxRoundAtSubtotal: false,
			priceNumDecimals: 2,
			shippingTaxClass: '',
			taxClassSlugs: ['standard'],
			calcDiscountsSequentially: false,
			taxBasedOn: 'base',
		},
		rates,
		baseLocation: {},
	});
	const { line } = calculateCartLine(
		{ kind: 'line_item', line: webLine, changes: { price } },
		config
	);
	const { lineItems } = recalculateCoupons({
		...config,
		lineItems: [line],
		couponLines: activeOrder.coupon_lines,
		couponConfigs: new Map([
			[
				'save',
				{
					discount_type: 'percent',
					amount: '20',
					limit_usage_to_x_items: null,
					product_ids: [],
					excluded_product_ids: [],
					product_categories: [],
					excluded_product_categories: [],
					exclude_sale_items: false,
				},
			],
		]),
		taxRates: rates,
		productCategories: new Map(),
	});
	expect(Number(lineItems[0].subtotal)).toBe(18);
	expect(Number(lineItems[0].total)).toBe(14.4);
});

it('includes the pre-coupon tax in both displayed prices for an inclusive store', () => {
	mockStore.prices_include_tax = 'yes';
	const { result } = renderOrder(activeOrder);
	expect(result.current.getLineItemData(webLine)).toMatchObject({
		price: 11.9,
		regular_price: 11.9,
	});
});

it.each([
	['a coupon-free order', { coupon_lines: [] }],
	['an order with only tombstones', { coupon_lines: [{ code: null }, { code: null }] }],
	['no order provider', undefined],
] as const)('preserves the wp-admin sale price with %s', (_name, payload) => {
	const { result } = renderOrder(payload && { coupon_lines: [...payload.coupon_lines] });
	const data = result.current.getLineItemData(webLine);
	expect(data).toMatchObject({ price: 8, regular_price: 10 });
	expect(data).toStrictEqual(extractLineItemData(webLine, false));
});

it('keeps app-created line data unchanged with and without coupons', () => {
	const appLine = {
		...webLine,
		meta_data: [
			{
				key: '_woocommerce_pos_data',
				value: JSON.stringify({ price: 9, regular_price: 10, tax_status: 'taxable' }),
			},
		],
	};
	const base = extractLineItemData(appLine, false);
	const { result } = renderOrder(activeOrder);
	expect(result.current.getLineItemData(appLine)).toStrictEqual(base);
	act(() => mockOrder!.$.next({ payload: { coupon_lines: [] } }));
	expect(result.current.getLineItemData(appLine)).toStrictEqual(base);
});

it('updates the displayed price when a coupon is added to the mounted order', () => {
	const { result } = renderOrder({ coupon_lines: [] });
	expect(result.current.getLineItemData(webLine)).toMatchObject({ price: 8, regular_price: 10 });
	act(() => mockOrder!.$.next({ payload: activeOrder }));
	expect(result.current.getLineItemData(webLine)).toMatchObject({ price: 10, regular_price: 10 });
});
