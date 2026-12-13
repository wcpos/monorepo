/** @jest-environment jsdom */
import * as React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { useForm } from 'react-hook-form';

import { CouponForm, type couponFormSchema } from './coupon-form';

import type * as z from 'zod';

/**
 * The Discount row holds two controls that its key names: the discount type and the amount. A
 * press on the key focuses the discount type, as it does on `main`; the amount never claims it.
 * The real row and the real form controls, so the key's press is the one the app wires.
 */
jest.mock('@wcpos/components/property-row', () =>
	jest.requireActual('@wcpos/components/property-row/index')
);
jest.mock('@wcpos/components/form', () => {
	const R = jest.requireActual('react');
	const { Controller, FormProvider } = jest.requireActual('react-hook-form');
	const { FormFieldContext } = jest.requireActual('@wcpos/components/form/context');
	return {
		...jest.requireActual('@wcpos/components/form/common'),
		...jest.requireActual('@wcpos/components/form/input'),
		...jest.requireActual('@wcpos/components/form/segmented-control'),
		// The switch's and the status picker's primitives do not load here; the row under test holds neither.
		FormSwitch: () => null,
		FormSelect: () => null,
		Form: FormProvider,
		FormField: (props: { name: string }) =>
			R.createElement(
				FormFieldContext.Provider,
				{ value: { name: props.name } },
				R.createElement(Controller, props)
			),
	};
});
jest.mock('react-native-reanimated', () => ({
	...jest.requireActual('react-native-reanimated'),
	FadeInDown: undefined,
	FadeOut: { duration: () => undefined },
}));
jest.mock('@wcpos/components/docs-link', () => ({ DocsLink: () => null }));
jest.mock('@wcpos/components/icon', () => ({ Icon: () => null }));
jest.mock('@wcpos/components/loader', () => ({ Loader: () => null }));
jest.mock('../../../../contexts/app-state', () => ({ useAppState: () => ({ store: {} }) }));
const mockStore = {
	price_decimal_sep: '.',
	price_thousand_sep: ',',
	price_num_decimals: 2,
	thousands_group_style: 'thousand',
	currency: 'USD',
	currency_pos: 'left',
};
jest.mock('@wcpos/query', () => ({
	useDocField: (_doc: unknown, select: (store: typeof mockStore) => unknown) => select(mockStore),
	useRecordField: () => undefined,
}));
jest.mock('../../../../contexts/translations', () => ({
	useT: () => jest.requireActual('../../../../../jest/translate').createTestT(),
}));
jest.mock('../form-errors', () => ({ FormErrors: () => null }));
jest.mock('../meta-data-form', () => ({ META_DATA_DEFAULT_ROW: {}, MetaDataForm: () => null }));
jest.mock('./expiry-preset-chips', () => ({ ExpiryPresetChips: () => null }));

type Values = z.infer<typeof couponFormSchema>;
function Harness() {
	const form = useForm<Values>({
		defaultValues: { discount_type: 'percent', amount: '10' } as Values,
	});
	return <CouponForm form={form} footer={{}} />;
}

it('pressing the Discount key focuses the discount type, never the amount', () => {
	render(<Harness />);
	const key = document.getElementById('coupon-discount-form-item') as HTMLElement;
	const amount = screen.getByTestId('coupon-amount');
	// The key still names the amount.
	expect(amount.getAttribute('aria-labelledby')).toBe(key.id);
	fireEvent.click(key);
	expect(document.activeElement).toBe(screen.getByTestId('coupon-discount-type-percent'));
	expect(document.activeElement).not.toBe(amount);
});
