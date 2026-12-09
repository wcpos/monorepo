/** @jest-environment jsdom */
import * as React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { EditFeeLineForm } from './form';

const mockUpdate = jest.fn();
const mockMarkSaved = jest.fn();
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
	useMarkSaved: () => mockMarkSaved,
	useMarkFailed: () => jest.fn(),
	useSavedName: () => '',
	FormItem: mockWrap,
	FormLabel: mockWrap,
	FormInput: ({
		name,
		value,
		onChange,
		testID,
		disabled,
	}: {
		name: string;
		value?: string;
		onChange: (value: string) => void;
		testID?: string;
		disabled?: boolean;
	}) => (
		<input
			aria-label={name}
			data-testid={testID}
			disabled={disabled}
			value={value ?? ''}
			onChange={(e) => onChange(e.target.value)}
		/>
	),
	FormSelect: () => null,
	FormSwitch: ({ testID, disabled }: { testID?: string; disabled?: boolean }) => (
		<input type="checkbox" data-testid={testID} disabled={disabled} />
	),
	FormSegmentedControl: () => null,
}));
jest.mock('@wcpos/components/hstack', () => ({ HStack: mockWrap }));
jest.mock('../../../../../../contexts/translations', () => ({ useT: () => (key: string) => key }));
// A form's amount stands in as the form's own input mock: the rows are under test, not the field.
jest.mock('../../../../components/amount-field', () => ({
	AmountField: () => null,
	// The fee's amount is Woo's text in the form, as in Add fee: the field hands a text form text.
	FormAmountField: (props: object) => {
		const { FormInput } = jest.requireMock('@wcpos/components/form');
		return <FormInput {...props} />;
	},
}));
jest.mock('../../../../components/tax-select', () => ({
	TaxSelect: ({ testID, disabled }: { testID?: string; disabled?: boolean }) => (
		<select data-testid={testID} disabled={disabled} />
	),
}));
jest.mock('../../../../components/amount-unit-toggle', () => ({
	AmountUnitToggle: ({
		testID,
		onChange,
		'aria-disabled': ariaDisabled,
	}: {
		testID?: string;
		onChange: (next: boolean) => void;
		'aria-disabled'?: boolean;
	}) => <button data-testid={testID} aria-disabled={ariaDisabled} onClick={() => onChange(true)} />,
}));
const allCaps = (value: boolean) => ({ canEditPrices: value, canEditTaxes: value });
let mockCaps: Record<string, boolean> = allCaps(true);
jest.mock('../../../../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ known: true, caps: mockCaps }),
}));
jest.mock('../../../../components/meta-data-form', () => ({
	MetaDataForm: () => null,
	metaDataSchema: jest.requireActual('zod').array(jest.requireActual('zod').unknown()),
}));
jest.mock('../../../../components/form-errors', () => ({
	FormErrors: () => {
		const { errors } = jest.requireActual('react-hook-form').useFormState();
		return <span>{errors.amount?.message}</span>;
	},
}));
jest.mock('../../../contexts/current-order', () => ({
	useCurrentOrder: () => ({ currentOrderRecord: { uuid: 'order-1' } }),
}));
jest.mock('../../../hooks/use-update-cart-line', () => ({
	useUpdateCartLine: () => ({ updateCartLine: mockUpdate }),
}));
jest.mock('../../../hooks/use-fee-line-data', () => ({
	useFeeLineData: () => ({
		getFeeLineData: () => ({
			amount: '10',
			percent: false,
			prices_include_tax: false,
			percent_of_cart_total_with_tax: false,
		}),
	}),
}));

beforeEach(() => {
	jest.clearAllMocks();
	mockUpdate.mockResolvedValue(true);
	mockCaps = allCaps(true);
});
describe('action permissions (roadmap#627)', () => {
	it('without edit_woocommerce_pos_prices the fee amount and its percent toggle are disabled', () => {
		mockCaps = { ...allCaps(true), canEditPrices: false };
		render(<EditFeeLineForm uuid="fee-1" item={{ name: 'Fee', meta_data: [] }} />);
		expect((screen.getByTestId('edit-fee-line-amount-input') as HTMLInputElement).disabled).toBe(
			true
		);
		const toggle = screen.getByTestId('fee-line-percent-switch');
		expect(toggle.getAttribute('aria-disabled')).toBe('true');
		fireEvent.click(toggle);
		expect(mockUpdate).not.toHaveBeenCalled();
		// The tax controls stay with their own capability.
		expect(
			(screen.getByTestId('edit-fee-line-includes-tax-switch') as HTMLInputElement).disabled
		).toBe(false);
	});

	it('without edit_woocommerce_pos_taxes the fee tax select and includes-tax switch are disabled', () => {
		mockCaps = { ...allCaps(true), canEditTaxes: false };
		render(<EditFeeLineForm uuid="fee-1" item={{ name: 'Fee', meta_data: [] }} />);
		expect((screen.getByTestId('fee-line-tax-select') as HTMLSelectElement).disabled).toBe(true);
		expect(
			(screen.getByTestId('edit-fee-line-includes-tax-switch') as HTMLInputElement).disabled
		).toBe(true);
		expect((screen.getByTestId('edit-fee-line-amount-input') as HTMLInputElement).disabled).toBe(
			false
		);
	});
});
it('autosaves only the amount as a wire string and marks it saved', async () => {
	render(<EditFeeLineForm uuid="fee-1" item={{ name: 'Fee', meta_data: [] }} />);
	fireEvent.change(screen.getByRole('textbox', { name: 'amount' }), { target: { value: '12.5' } });
	await waitFor(() =>
		expect(mockUpdate).toHaveBeenCalledWith(
			'fee_lines',
			'fee-1',
			{ amount: '12.5' },
			{ record: { uuid: 'order-1' } }
		)
	);
	expect(mockMarkSaved).toHaveBeenCalledWith(['amount']);
});
it('rejects a negative amount without writing it', async () => {
	render(<EditFeeLineForm uuid="fee-1" item={{ name: 'Fee', meta_data: [] }} />);
	fireEvent.change(screen.getByRole('textbox', { name: 'amount' }), { target: { value: '-5' } });
	await screen.findByText('pos_cart.fee_amount_negative');
	expect(mockUpdate).not.toHaveBeenCalled();
	expect(mockMarkSaved).not.toHaveBeenCalled();
});
