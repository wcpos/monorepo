/** @jest-environment jsdom */
import * as React from 'react';

import { render, screen } from '@testing-library/react';

import { EditLineItemForm } from './form';

function mockWrap({ children }: React.PropsWithChildren) {
	return <>{children}</>;
}
jest.mock('@wcpos/components/form', () => ({
	Form: jest.requireActual('react-hook-form').FormProvider,
	FormField: jest.requireActual('react-hook-form').Controller,
	useFormChangeHandler: jest.requireActual('@wcpos/components/form/use-form-change-handler')
		.useFormChangeHandler,
	SavedFieldProvider: mockWrap,
	SavedMark: () => null,
	useMarkSaved: () => jest.fn(),
	useMarkFailed: () => jest.fn(),
	useSavedName: () => '',
	FormItem: mockWrap,
	FormLabel: mockWrap,
	FormInput: ({ testID, disabled }: { testID?: string; disabled?: boolean }) => (
		<input data-testid={testID} disabled={disabled} />
	),
	FormSelect: () => null,
	FormSwitch: () => null,
	FormTreeCombobox: () => null,
	FormSegmentedControl: () => null,
}));
jest.mock('@wcpos/components/hstack', () => ({ HStack: mockWrap }));
jest.mock('../../../../../../contexts/translations', () => ({ useT: () => (key: string) => key }));
jest.mock('../../../../components/amount-field', () => ({
	AmountField: () => null,
	FormAmountField: ({ testID, disabled }: { testID?: string; disabled?: boolean }) => (
		<input data-testid={testID} disabled={disabled} />
	),
}));
jest.mock('../../../../components/amount-unit-toggle', () => ({ AmountUnitToggle: () => null }));
jest.mock('../../../../components/tax-select', () => ({
	TaxSelect: ({ testID, disabled }: { testID?: string; disabled?: boolean }) => (
		<select data-testid={testID} disabled={disabled} />
	),
}));
jest.mock('../../../../components/product/category-select', () => ({
	CategoryTreeLoader: () => null,
}));
jest.mock('../../../../components/meta-data-form', () => ({
	MetaDataForm: () => null,
	metaDataSchema: jest.requireActual('zod').array(jest.requireActual('zod').unknown()),
}));
jest.mock('../../../../components/form-errors', () => ({ FormErrors: () => null }));
jest.mock('../use-cart-line-autosave', () => ({ useCartLineAutosave: () => undefined }));
// On sale, so the regular price ("was") and its Remove verb are drawn.
jest.mock('../../../hooks/use-line-item-data', () => ({
	useLineItemData: () => ({
		getLineItemData: () => ({ price: 45, regular_price: 55, tax_status: 'taxable' }),
	}),
}));
const allCaps = (value: boolean) => ({ canEditPrices: value, canEditTaxes: value });
let mockCaps: Record<string, boolean> = allCaps(true);
jest.mock('../../../../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ known: true, caps: mockCaps }),
}));

const item = { id: 7, product_id: 12, name: 'Hoodie', quantity: 1, meta_data: [] };
const renderForm = () =>
	render(
		<EditLineItemForm
			uuid="line-1"
			item={item as unknown as React.ComponentProps<typeof EditLineItemForm>['item']}
		/>
	);
const isDisabled = (testID: string) =>
	(screen.getByTestId(testID) as HTMLInputElement | HTMLSelectElement).disabled;

beforeEach(() => {
	mockCaps = allCaps(true);
});

describe('action permissions (roadmap#627)', () => {
	it("without edit_woocommerce_pos_prices the line form's prices are disabled and the regular price verb is gone", () => {
		mockCaps = { ...allCaps(true), canEditPrices: false };
		renderForm();
		expect(isDisabled('edit-line-item-price-input')).toBe(true);
		expect(isDisabled('edit-line-item-regular_price-input')).toBe(true);
		expect(screen.queryByTestId('edit-line-item-remove-regular_price')).toBeNull();
		expect(isDisabled('line-item-tax-select')).toBe(false);
	});

	it("without edit_woocommerce_pos_taxes the line form's tax select is disabled", () => {
		mockCaps = { ...allCaps(true), canEditTaxes: false };
		renderForm();
		expect(isDisabled('line-item-tax-select')).toBe(true);
		expect(isDisabled('edit-line-item-price-input')).toBe(false);
	});

	it('a cashier with every permission sees no change', () => {
		renderForm();
		expect(isDisabled('edit-line-item-price-input')).toBe(false);
		expect(isDisabled('edit-line-item-regular_price-input')).toBe(false);
		expect(screen.getByTestId('edit-line-item-remove-regular_price')).toBeTruthy();
		expect(isDisabled('line-item-tax-select')).toBe(false);
	});
});
