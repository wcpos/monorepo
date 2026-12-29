/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import * as React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { AddFee } from './add-fee';
import { AddMiscProduct } from './add-misc-product';
import { AddShipping } from './add-shipping';

const mockAddFee = jest.fn(() => Promise.resolve(true));
const mockAddProduct = jest.fn(() => Promise.resolve(true));
const mockAddShipping = jest.fn((_data?: Record<string, unknown>) => Promise.resolve(true));
const mockClose = jest.fn();

jest.mock('@wcpos/query', () => ({
	useDocField: jest.requireActual('@wcpos/core-test/mock-use-doc-field').mockUseDocField,
}));

jest.mock('@wcpos/components/dialog', () => ({
	DialogAction: ({
		children,
		disabled,
		onPress,
		testID,
	}: React.PropsWithChildren<{
		disabled?: boolean;
		onPress?: () => void;
		testID?: string;
	}>) => (
		<button type="button" data-testid={testID} disabled={disabled} onClick={onPress}>
			{children}
		</button>
	),
	DialogClose: ({ children }: React.PropsWithChildren) => <>{children}</>,
	DialogBody: ({ children }: React.PropsWithChildren) => <>{children}</>,
	DialogFooter: jest.requireActual('../../../../../jest/footer.test-utils').DialogFooter,
	useDialog: () => ({ close: mockClose }),
}));

jest.mock('@wcpos/components/form', () => ({
	Form: ({ children }: React.PropsWithChildren) => <>{children}</>,
	FormField: jest.requireActual('react-hook-form').Controller,
	FormInput: () => null,
	FormItem: ({ children }: React.PropsWithChildren) => <>{children}</>,
	FormSegmentedControl: () => null,
	FormSelect: () => null,
	FormSwitch: () => null,
	FormTreeCombobox: () => null,
}));

jest.mock('@wcpos/components/hstack', () => ({
	HStack: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));

jest.mock('@wcpos/components/vstack', () => ({
	VStack: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));

// The store's shipping_tax_class, as read through mockUseDocField's observable path.
let mockShippingTaxClass = '';

jest.mock('observable-hooks', () => ({
	useObservableEagerState: () => mockShippingTaxClass,
}));

jest.mock('../../../../contexts/app-state', () => ({
	useAppState: () => ({ store: { shipping_tax_class$: {} } }),
}));

jest.mock('../../../../contexts/translations', () => ({
	useT: () => (key: string) => key,
}));

jest.mock('../../components/amount-field', () => ({
	AmountField: () => null,
	FormAmountField: ({
		value,
		onChange,
		testID,
	}: {
		value?: string;
		onChange: (value: string) => void;
		testID?: string;
	}) => (
		<input
			data-testid={testID}
			value={value ?? ''}
			onChange={(event) => onChange(event.target.value)}
		/>
	),
}));
jest.mock('../../components/form-errors', () => ({ FormErrors: () => null }));
jest.mock('../../components/product/category-select', () => ({ CategoryTreeLoader: () => null }));
jest.mock('../../components/shipping-method-select', () => ({ ShippingMethodSelect: () => null }));
jest.mock('../../components/tax-select', () => ({ TaxSelect: () => null }));
jest.mock('../../components/amount-unit-toggle', () => ({ AmountUnitToggle: () => null }));
jest.mock('../hooks/use-add-fee', () => ({ useAddFee: () => ({ addFee: mockAddFee }) }));
jest.mock('../hooks/use-add-product', () => ({
	useAddProduct: () => ({ addProduct: mockAddProduct }),
}));
jest.mock('../hooks/use-add-shipping', () => ({
	useAddShipping: () => ({ addShipping: mockAddShipping }),
}));

function deferredWrite() {
	let resolve: () => void = () => undefined;
	const promise = new Promise<boolean>((done) => {
		resolve = () => done(true);
	});
	return { promise, resolve };
}

describe('cart line dialogs', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockShippingTaxClass = '';
	});

	it.each([
		{ Dialog: AddFee, input: 'fee-amount-input', add: mockAddFee },
		{ Dialog: AddShipping, input: 'shipping-amount-input', add: mockAddShipping },
		{ Dialog: AddMiscProduct, input: 'misc-product-price-input', add: mockAddProduct },
	])('keeps $input and the dialog open when refused', async ({ Dialog, input, add }) => {
		render(<Dialog />);
		fireEvent.change(screen.getByTestId(input), { target: { value: '12.50' } });
		add.mockResolvedValueOnce(false);

		const submit = screen.getByTestId('add-to-cart-submit');
		fireEvent.click(submit);
		await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(submit).toBeEnabled());

		expect(mockClose).not.toHaveBeenCalled();
		expect(screen.getByTestId(input)).toHaveValue('12.50');
	});

	it('prevents duplicate fee submissions while addFee is pending', async () => {
		const write = deferredWrite();
		mockAddFee.mockReturnValueOnce(write.promise);
		render(<AddFee />);

		const submit = screen.getByTestId('add-to-cart-submit');
		fireEvent.change(screen.getByTestId('fee-amount-input'), { target: { value: '5' } });
		fireEvent.click(submit);
		await waitFor(() => expect(mockAddFee).toHaveBeenCalledTimes(1));
		expect(submit).toBeDisabled();

		fireEvent.click(submit);
		expect(mockAddFee).toHaveBeenCalledTimes(1);

		await act(async () => {
			write.resolve();
			await write.promise;
		});
		await waitFor(() => expect(mockClose).toHaveBeenCalledWith());
	});

	it('prevents duplicate miscellaneous-product submissions while addProduct is pending', async () => {
		const write = deferredWrite();
		mockAddProduct.mockReturnValueOnce(write.promise);
		render(<AddMiscProduct />);

		const submit = screen.getByTestId('add-to-cart-submit');
		fireEvent.click(submit);
		await waitFor(() => expect(mockAddProduct).toHaveBeenCalledTimes(1));
		expect(submit).toBeDisabled();

		fireEvent.click(submit);
		expect(mockAddProduct).toHaveBeenCalledTimes(1);

		await act(async () => {
			write.resolve();
			await write.promise;
		});
		await waitFor(() => expect(mockClose).toHaveBeenCalledWith());
	});

	it('prevents duplicate shipping submissions while addShipping is pending', async () => {
		const write = deferredWrite();
		mockAddShipping.mockReturnValueOnce(write.promise);
		render(<AddShipping />);

		const submit = screen.getByTestId('add-to-cart-submit');
		fireEvent.click(submit);
		await waitFor(() => expect(mockAddShipping).toHaveBeenCalledTimes(1));
		expect(submit).toBeDisabled();

		fireEvent.click(submit);
		expect(mockAddShipping).toHaveBeenCalledTimes(1);

		await act(async () => {
			write.resolve();
			await write.promise;
		});
		await waitFor(() => expect(mockClose).toHaveBeenCalledWith());
	});

	/**
	 * The Add shipping dialog used to seed a tax-class field from the store setting and
	 * stamp it into the line's pos_data. There is no such field any more, and no
	 * `tax_class` in what it submits: WooCommerce has no per-line shipping tax class
	 * (`WC_Order_Item_Shipping::get_tax_class()` returns the store option and nothing
	 * else), so a class authored on the line was discarded by the store and the cashier
	 * got a totals-changed banner — dev-pro order 99866.
	 *
	 * The engine reads the store's setting off the cart config, 'inherit' sentinel and
	 * all, so nothing is lost by not carrying it on the line.
	 */
	describe('never authors a tax class on the shipping line', () => {
		it.each(['inherit', '', 'reduced-rate'])(
			'submits no tax_class when the store setting is %p',
			async (storeValue) => {
				mockShippingTaxClass = storeValue;
				render(<AddShipping />);

				fireEvent.click(screen.getByTestId('add-to-cart-submit'));

				await waitFor(() => expect(mockAddShipping).toHaveBeenCalledTimes(1));
				// Absence of the KEY, not absence of a value. `expect.anything()` excludes
				// undefined, so `not.objectContaining({ tax_class: expect.anything() })` would
				// still pass on a regression that submitted `tax_class: undefined`.
				expect(mockAddShipping.mock.calls[0][0]).not.toHaveProperty('tax_class');
			}
		);
	});
});
