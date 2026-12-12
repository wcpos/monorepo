/** @jest-environment jsdom */
import * as React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { AddMiscProduct } from './add-misc-product';

const mockAddProduct = jest.fn();
const ALL_HELD = new Proxy({}, { get: () => true });
let mockCaps: object = ALL_HELD;

// Every permission held unless a test says otherwise: the gate has its own tests (roadmap#627).
jest.mock('../../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ known: true, caps: mockCaps }),
}));
jest.mock('@wcpos/components/form', () => {
	const { FormProvider, Controller } = jest.requireActual('react-hook-form');
	return {
		Form: FormProvider,
		FormItem: ({ children }: React.PropsWithChildren) => <>{children}</>,
		FormField: Controller,
		FormInput: ({
			customComponent: Component,
			value,
			onChange,
			testID,
		}: {
			customComponent?: React.ElementType;
			value: string;
			onChange: (v: string) => void;
			testID?: string;
		}) =>
			Component ? (
				<Component value={value} testID={testID} onChangeText={(v: string) => onChange(v)} />
			) : (
				<input
					data-testid={testID}
					value={value ?? ''}
					onChange={(e) => onChange(e.target.value)}
				/>
			),
		FormSwitch: ({
			value,
			onChange,
			testID,
		}: {
			value: boolean;
			onChange: (v: boolean) => void;
			testID: string;
		}) => (
			<input
				type="checkbox"
				data-testid={testID}
				checked={value}
				onChange={(e) => onChange(e.target.checked)}
			/>
		),
		FormTreeCombobox: () => null,
	};
});
jest.mock('@wcpos/components/select', () => ({ OptionSelect: () => null }));
jest.mock('../../components/amount-field', () => ({
	FormAmountField: ({ value, testID }: { value: string; testID?: string }) => (
		<input data-testid={testID} value={value} readOnly />
	),
}));
jest.mock('../../components/form-errors', () => ({ FormErrors: () => null }));
jest.mock('../../components/product/category-select', () => ({ CategoryTreeLoader: () => null }));
jest.mock('../../components/tax-class-select', () => ({ useTaxClassOptions: () => [] }));
jest.mock('../../../../contexts/translations', () => ({
	useT: () => jest.requireActual('../../../../../jest/translate').createTestT(),
}));
jest.mock('../hooks/use-add-product', () => ({
	useAddProduct: () => ({ addProduct: mockAddProduct }),
}));

const OFFERED = ['sku', 'categories', 'virtual', 'downloadable'];

beforeEach(() => {
	jest.clearAllMocks();
	mockAddProduct.mockResolvedValue(undefined);
	mockCaps = ALL_HELD;
});

const derive = (capabilities: string[], registry: boolean) =>
	jest
		.requireActual('../../hooks/user-capabilities')
		.deriveUserCapabilities(capabilities, { registry }).caps;

it('without add_woocommerce_pos_custom_lines the route renders no form and adds nothing', () => {
	mockCaps = derive(['view_woocommerce_pos_reports'], true);
	const { container } = render(<AddMiscProduct />);
	expect(container.innerHTML).toBe('');
	expect(screen.queryByTestId('add-to-cart-submit')).toBeNull();
	expect(screen.queryByTestId('misc-product-row-name')).toBeNull();
	expect(mockAddProduct).not.toHaveBeenCalled();
});

it.each([
	['with add_woocommerce_pos_custom_lines', ['add_woocommerce_pos_custom_lines'], true],
	['on a pre-registry plugin (flag off)', [], false],
])('%s the form renders and Add adds the line', async (_, capabilities, registry) => {
	mockCaps = derive(capabilities, registry);
	render(<AddMiscProduct />);
	expect(screen.getByTestId('misc-product-row-name')).toBeTruthy();
	expect(await submitted()).toEqual(expect.objectContaining({ price: '0' }));
});

async function submitted() {
	fireEvent.click(screen.getByTestId('add-to-cart-submit'));
	await waitFor(() => expect(mockAddProduct).toHaveBeenCalledTimes(1));
	return mockAddProduct.mock.calls[0][0];
}

it('asks Name, Price and Tax and offers SKU, Categories, Virtual and Downloadable', () => {
	render(<AddMiscProduct />);
	for (const name of ['name', 'price', 'tax'])
		expect(screen.getByTestId(`misc-product-row-${name}`)).toBeTruthy();
	for (const name of OFFERED) {
		expect(screen.getByTestId(`misc-product-add-${name}`)).toBeTruthy();
		expect(screen.queryByTestId(`misc-product-row-${name}`)).toBeNull();
	}
	expect(screen.queryByTestId('misc-product-sku-input')).toBeNull();
});

it('Virtual arrives switched on and submits virtual: true', async () => {
	render(<AddMiscProduct />);
	fireEvent.click(screen.getByTestId('misc-product-add-virtual'));
	expect(screen.queryByTestId('misc-product-add-virtual')).toBeNull();
	expect((screen.getByTestId('misc-product-virtual-switch') as HTMLInputElement).checked).toBe(
		true
	);
	expect(await submitted()).toEqual(expect.objectContaining({ virtual: true }));
});

it("Virtual's Remove returns its add button and submits virtual: false", async () => {
	render(<AddMiscProduct />);
	fireEvent.click(screen.getByTestId('misc-product-add-virtual'));
	fireEvent.click(screen.getByTestId('misc-product-remove-virtual'));
	expect(screen.getByTestId('misc-product-add-virtual')).toBeTruthy();
	expect(screen.queryByTestId('misc-product-row-virtual')).toBeNull();
	expect(await submitted()).toEqual(expect.objectContaining({ virtual: false }));
});

it('an added SKU submits what was typed', async () => {
	render(<AddMiscProduct />);
	fireEvent.click(screen.getByTestId('misc-product-add-sku'));
	fireEvent.change(screen.getByTestId('misc-product-sku-input'), { target: { value: 'MISC-1' } });
	expect(await submitted()).toEqual(expect.objectContaining({ sku: 'MISC-1' }));
});
