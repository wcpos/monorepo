/** @jest-environment jsdom */
import * as React from 'react';

import { render, screen } from '@testing-library/react';

import { Price } from './price';
import { RegularPrice } from './regular_price';

const allCaps = (value: boolean) => ({ canEditPrices: value, canApplyDiscounts: value });
let mockCaps: Record<string, boolean> = allCaps(true);

jest.mock('../../../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ known: true, caps: mockCaps }),
}));
jest.mock('@wcpos/query', () => ({
	useDocField: (_doc: unknown, select: (value: unknown) => unknown) =>
		select({ quickDiscounts: [5, 10] }),
}));
jest.mock('../../../hooks/use-current-order-currency-format', () => ({
	useCurrentOrderCurrencyFormat: () => ({ format: (value: number) => `$${value.toFixed(2)}` }),
}));
jest.mock('../../hooks/use-line-item-data', () => ({
	useLineItemData: () => ({ getLineItemData: () => ({ price: 45, regular_price: 55 }) }),
}));
jest.mock('../../../contexts/ui-settings', () => ({
	useUISettings: () => ({ uiSettings: {} }),
}));
jest.mock('../../hooks/use-update-cart-line', () => ({
	useUpdateCartLine: () => ({ updateCartLine: jest.fn() }),
}));
// The field shows its quick discount keys as a data attribute, so a test can read them.
jest.mock('../../../components/amount-field', () => ({
	AmountField: ({ testID, discounts }: { testID?: string; discounts?: number[] }) => (
		<input data-testid={testID} data-discounts={(discounts ?? []).join(',')} />
	),
}));
jest.mock('@wcpos/components/text', () => ({
	Text: ({ children, testID }: React.PropsWithChildren<{ testID?: string }>) => (
		<span data-testid={testID}>{children}</span>
	),
}));
jest.mock('@wcpos/components/vstack', () => ({
	VStack: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));

const item = { id: 7, quantity: 1, total: '45.00', subtotal: '55.00' };
const props = {
	row: { original: { uuid: 'line-1', type: 'line_items', item } },
	column: { columnDef: { meta: { show: () => false } } },
} as unknown as React.ComponentProps<typeof Price> & React.ComponentProps<typeof RegularPrice>;

beforeEach(() => {
	mockCaps = allCaps(true);
});

describe('action permissions (roadmap#627)', () => {
	it('without edit_woocommerce_pos_prices the line price and regular price are text, with no cart-price field', () => {
		mockCaps = { ...allCaps(true), canEditPrices: false };
		const { container } = render(
			<>
				<Price {...props} />
				<RegularPrice {...props} />
			</>
		);
		expect(screen.queryByTestId('cart-price')).toBeNull();
		expect(screen.queryByTestId('cart-regular-price')).toBeNull();
		expect(container.textContent).toContain('$45.00');
		expect(container.textContent).toContain('$55.00');
	});

	it('without apply_woocommerce_pos_discounts the price field has no quick discount keys', () => {
		mockCaps = { ...allCaps(true), canApplyDiscounts: false };
		render(
			<>
				<Price {...props} />
				<RegularPrice {...props} />
			</>
		);
		expect(screen.getByTestId('cart-price').dataset.discounts).toBe('');
		expect(screen.getByTestId('cart-regular-price').dataset.discounts).toBe('');
	});

	it('a cashier with every permission sees no change', () => {
		render(
			<>
				<Price {...props} />
				<RegularPrice {...props} />
			</>
		);
		expect(screen.getByTestId('cart-price').dataset.discounts).toBe('5,10');
		expect(screen.getByTestId('cart-regular-price').dataset.discounts).toBe('5,10');
	});
});
