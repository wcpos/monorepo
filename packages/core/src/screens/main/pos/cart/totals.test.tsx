/**
 * @jest-environment jsdom
 */
import * as React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { Totals } from './totals';

/**
 * The cart's hidden money markers (#1507).
 *
 * Since the POS stopped pushing the order aggregate — WooCommerce authors it,
 * and the wc/v3 schema discards what a client sends — the push body is no
 * longer a witness to what the till computed. These markers are the E2E's
 * client-side referent for every aggregate assertion, so what they carry is a
 * contract: the RAW persisted value, and an empty string (never a fabricated
 * `0.00`) when the order has not settled one. A spec must be able to tell "no
 * total yet" from "a total of zero".
 */
const mockRemoveCoupon = jest.fn();
let orderPayload: Record<string, unknown> = {};
let couponLines: {
	code?: string;
	discount?: string;
	discount_tax?: string;
	meta_data?: { key: string; value: unknown }[];
}[] = [];

jest.mock('@wcpos/query', () => ({
	useRecordField: (record: unknown, select: (order: unknown) => unknown) => select(record),
}));

jest.mock('@wcpos/components/text', () => {
	const { Text } = jest.requireActual('react-native');
	return { Text };
});
jest.mock('@wcpos/components/hstack', () => {
	const { View } = jest.requireActual('react-native');
	return { HStack: View };
});
jest.mock('@wcpos/components/vstack', () => {
	const { View } = jest.requireActual('react-native');
	return { VStack: View };
});
jest.mock('@wcpos/components/error-boundary', () => ({
	ErrorBoundary: ({ children }: React.PropsWithChildren) => children,
}));
jest.mock('@wcpos/components/chip', () => {
	const React = jest.requireActual('react');
	// Expose the remove control's accessible name so the label assertions can see it.
	function Chip({
		clearLabel,
		label,
		onClear,
	}: {
		clearLabel?: string;
		label: string;
		onClear: () => void;
	}) {
		return React.createElement(
			'button',
			{ 'aria-label': clearLabel, onClick: onClear, 'data-testid': 'coupon-chip' },
			label
		);
	}
	return { Chip };
});

const mockTaxes = jest.fn();
let mockTotalTax = '0';
jest.mock('./totals/taxes', () => ({
	Taxes: (props: unknown) => {
		mockTaxes(props);
		return null;
	},
}));

jest.mock('../../../../contexts/translations', () => {
	const i18n = jest.requireActual('i18next').createInstance();
	i18n.init({
		lng: 'en',
		initImmediate: false,
		keySeparator: false,
		resources: {
			en: {
				translation: jest.requireActual('../../../../contexts/translations/locales/en/core.json'),
			},
		},
		interpolation: { prefix: '{', suffix: '}', escapeValue: false },
	});
	return { useT: () => i18n.t };
});
jest.mock('../../hooks/use-current-order-currency-format', () => ({
	useCurrentOrderCurrencyFormat: () => ({ format: (value: number) => `$${value.toFixed(2)}` }),
}));
// A comma-locale store: the percent inside the discount label must follow it.
jest.mock('../../hooks/use-number-format', () => ({
	useNumberFormat: () => ({ format: (value: number) => String(value).replace('.', ',') }),
}));
jest.mock('../../hooks/use-tax-incl-or-excl', () => ({
	useTaxInclOrExcl: () => ({ inclOrExcl: 'excl' }),
}));
jest.mock('../hooks/use-order-totals', () => ({
	useOrderTotals: () => ({
		subtotal: '29.97',
		subtotal_tax: '0',
		fee_total: '0',
		fee_tax: '0',
		tax_lines: [],
		total_tax: mockTotalTax,
		shipping_tax: '0',
		shipping_total: '0',
	}),
}));
jest.mock('../hooks/use-cart-lines', () => ({
	useCartLines: () => ({ coupon_lines: couponLines }),
}));
jest.mock('../hooks/use-remove-coupon', () => ({
	useRemoveCoupon: () => ({ removeCoupon: mockRemoveCoupon }),
}));
const allCaps = (value: boolean) => ({ canApplyDiscounts: value, canApplyCoupons: value });
let mockCaps: Record<string, boolean> = allCaps(true);
jest.mock('../../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ known: true, caps: mockCaps }),
}));
jest.mock('../contexts/current-order', () => ({
	useCurrentOrder: () => ({ currentOrderRecord: { payload: orderPayload } }),
}));

const markers = () => ({
	total: screen.getByTestId('cart-order-total').textContent,
	discountTotal: screen.getByTestId('cart-discount-total').textContent,
});

describe('the cart money markers', () => {
	beforeEach(() => {
		orderPayload = {};
		couponLines = [];
	});

	it('carry the persisted aggregate verbatim, at full stored precision', () => {
		orderPayload = { total: '36.680000', discount_total: '3.330000' };
		couponLines = [{ code: 'probe', discount: '3.33', discount_tax: '0' }];

		render(<Totals />);

		expect(markers()).toEqual({ total: '36.680000', discountTotal: '3.330000' });
	});

	it('are EMPTY, not zero, before the order has settled anything', () => {
		render(<Totals />);

		expect(markers()).toEqual({ total: '', discountTotal: '' });
	});

	it('distinguish a genuine zero from an absent value', () => {
		orderPayload = { total: '0.00', discount_total: '0.00' };

		render(<Totals />);

		expect(markers()).toEqual({ total: '0.00', discountTotal: '0.00' });
	});

	it('render even for an empty cart, so a spec never waits on a marker that will not appear', () => {
		render(<Totals />);

		expect(screen.getByTestId('cart-order-total')).toBeTruthy();
		expect(screen.getByTestId('cart-discount-total')).toBeTruthy();
	});
});

it.each([
	['fixed_cart', '10.00', 'Discount'],
	['percent', '10.00', 'Discount (10%)'],
	// The store formats numbers with a comma; the label follows the store, not the wire.
	['percent', '12.5', 'Discount (12,5%)'],
])('labels %s %s pills and keeps plain coupon codes', (discount_type, amount, label) => {
	couponLines = [
		{
			code: 'pos-discount',
			discount: '10',
			meta_data: [{ key: '_wcpos_quick_discount', value: { discount_type, amount } }],
		},
		{ code: 'SAVE10', discount: '1' },
	];
	render(<Totals />);
	expect(screen.getByText(label)).toBeTruthy();
	expect(screen.getByLabelText(`Remove ${label}`)).toBeTruthy();
	expect(screen.getByText('SAVE10')).toBeTruthy();
	expect(screen.queryByText('pos-discount')).toBeNull();
});

it('has no visible Total row and clears a coupon chip', () => {
	couponLines = [{ code: 'SAVE10', discount: '1' }];
	render(<Totals />);
	expect(screen.queryByText(/^Total:?$/)).toBeNull();
	expect(screen.getByTestId('cart-subtotal')).toBeTruthy();
	fireEvent.click(screen.getByLabelText('Remove coupon SAVE10'));
	expect(mockRemoveCoupon).toHaveBeenCalledWith('SAVE10');
});

it('read-only (the stilled cart) shows the coupon with no remove control', () => {
	mockRemoveCoupon.mockClear();
	couponLines = [{ code: 'SAVE10', discount: '1' }];
	render(<Totals readOnly />);
	fireEvent.click(screen.getByTestId('coupon-chip'));
	expect(mockRemoveCoupon).not.toHaveBeenCalled();
});

describe('action permissions (roadmap#627)', () => {
	const quickAndCoupon = () => [
		{
			code: 'pos-discount',
			discount: '10',
			meta_data: [
				{ key: '_wcpos_quick_discount', value: { discount_type: 'fixed_cart', amount: '10.00' } },
			],
		},
		{ code: 'SAVE10', discount: '1' },
	];

	beforeEach(() => {
		mockRemoveCoupon.mockClear();
		couponLines = quickAndCoupon();
	});
	afterEach(() => {
		mockCaps = allCaps(true);
	});

	it('without apply_woocommerce_pos_coupons a coupon chip has no remove control, a quick discount chip keeps its own', () => {
		mockCaps = { ...allCaps(true), canApplyCoupons: false };
		render(<Totals />);
		fireEvent.click(screen.getByLabelText('Remove coupon SAVE10'));
		expect(mockRemoveCoupon).not.toHaveBeenCalled();
		fireEvent.click(screen.getByLabelText('Remove Discount'));
		expect(mockRemoveCoupon).toHaveBeenCalledWith('pos-discount');
	});

	it('without apply_woocommerce_pos_discounts a quick discount chip has no remove control, a coupon chip keeps its own', () => {
		mockCaps = { ...allCaps(true), canApplyDiscounts: false };
		render(<Totals />);
		fireEvent.click(screen.getByLabelText('Remove Discount'));
		expect(mockRemoveCoupon).not.toHaveBeenCalled();
		fireEvent.click(screen.getByLabelText('Remove coupon SAVE10'));
		expect(mockRemoveCoupon).toHaveBeenCalledWith('SAVE10');
	});
});

it('prints every row as label then amount, the refunds and the net payment last', () => {
	couponLines = [{ code: 'SAVE10', discount: '1' }];
	orderPayload = { total: '27.97', refunds: [{ id: 5, total: '-2.00' }] };
	const { container } = render(<Totals />);
	const text = container.textContent ?? '';
	for (const row of ['Subtotal$29.97', 'SAVE10$-1.00', 'Refund #5$-2.00', 'Net Payment$25.97']) {
		expect(text).toContain(row);
	}
	expect(text.indexOf('Net Payment')).toBeGreaterThan(text.indexOf('Refund #5'));
});

describe('a tax exempt order', () => {
	const exemptMeta = [{ key: 'is_vat_exempt', value: 'yes' }];
	const untaxed = {
		meta_data: exemptMeta,
		line_items: [
			{ product_id: 1, taxes: [] },
			// A removed line (tombstone) is not counted.
			{ product_id: null, taxes: [{ id: 1, total: '1.00' }] },
		],
		fee_lines: [{ name: 'Fee', taxes: [{ id: 1, total: '0' }] }],
		shipping_lines: [{ method_id: 'flat_rate', taxes: [] }],
	};
	beforeEach(() => {
		mockTaxes.mockClear();
		mockTotalTax = '0';
		couponLines = [];
	});

	it('with every line untaxed hands Taxes the exemption, at zero tax', () => {
		orderPayload = untaxed;
		render(<Totals />);
		expect(mockTaxes).toHaveBeenLastCalledWith(expect.objectContaining({ exempt: true }));
	});

	it('with a line still carrying tax (repair pending) shows the real rows', () => {
		mockTotalTax = '0.50';
		orderPayload = {
			...untaxed,
			shipping_lines: [{ method_id: 'flat_rate', taxes: [{ id: 1, total: '0.50' }] }],
		};
		render(<Totals />);
		expect(mockTaxes).toHaveBeenLastCalledWith(
			expect.objectContaining({ exempt: false, totalTax: '0.50' })
		);
	});

	it('with a line whose tax lives only in total_tax (no rate rows yet) shows the real rows', () => {
		mockTotalTax = '0.50';
		orderPayload = {
			...untaxed,
			line_items: [{ product_id: 1, total_tax: '0.50', taxes: [] }],
		};
		render(<Totals />);
		expect(mockTaxes).toHaveBeenLastCalledWith(expect.objectContaining({ exempt: false }));
	});

	it('is not exempt without the flag', () => {
		orderPayload = { ...untaxed, meta_data: [] };
		render(<Totals />);
		expect(mockTaxes).not.toHaveBeenCalled();
	});
});
