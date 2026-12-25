/** @jest-environment jsdom */
import * as React from 'react';

import { render, screen } from '@testing-library/react';
import { useForm } from 'react-hook-form';

import { Form, FormField } from '@wcpos/components/form';
import { PropertyList, PropertyRow } from '@wcpos/components/property-row';

import { DiscountAmountInput } from './discount-amount-input';

/**
 * Owner ruling 2026-12-08 (Q3 A): every field box draws the red `invalid` state when its form
 * reports an error on the field. The coupon's amount is the Discount row's second control: the
 * row's key names it, the form's message describes it, and its box turns red. react-native-web
 * drops `className` from the DOM, so every View's classes are recorded where they are made.
 */
const mockBoxes: string[] = [];
jest.mock('react-native', () => {
	const actual = jest.requireActual('react-native');
	const R = jest.requireActual('react');
	const View = R.forwardRef((props: { className?: string }, ref: unknown) => {
		if (props.className) mockBoxes.push(props.className);
		return R.createElement(actual.View, { ...props, ref });
	});
	return { ...actual, View };
});
// The shared inert stand-in, plus the message's entrance and exit.
jest.mock('react-native-reanimated', () => ({
	...jest.requireActual('react-native-reanimated'),
	FadeInDown: undefined,
	FadeOut: { duration: () => undefined },
}));
// The Input's Uniwind/SVG icon has ESM builds jest cannot load.
jest.mock('@wcpos/components/icon', () => ({ Icon: () => null }));
jest.mock('@wcpos/components/loader', () => ({ Loader: () => null }));
// The form's real item, label and message, without its pickers' ESM-only native modules. The row
// fake reads its `FormItem` from here too, so the amount adopts the row as it does in the app.
jest.mock('@wcpos/components/form', () => {
	const R = jest.requireActual('react');
	const { Controller, FormProvider } = jest.requireActual('react-hook-form');
	const { FormFieldContext } = jest.requireActual('@wcpos/components/form/context');
	return {
		...jest.requireActual('@wcpos/components/form/common'),
		Form: FormProvider,
		FormField: (props: { name: string }) =>
			R.createElement(
				FormFieldContext.Provider,
				{ value: { name: props.name } },
				R.createElement(Controller, props)
			),
	};
});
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

const drewInvalid = () => mockBoxes.some((box) => box.split(/\s+/).includes('border-bad'));

beforeEach(() => {
	mockBoxes.length = 0;
});

// One object for every render: `useForm` re-applies a new `errors` object and renders again.
const ERRORS = { amount: { type: 'server', message: 'Amount is invalid' } };

function Harness({ error }: { error: boolean }) {
	const form = useForm({ defaultValues: { amount: '10' }, errors: error ? ERRORS : undefined });
	return (
		<Form {...form}>
			<PropertyList prefix="coupon">
				<PropertyRow id="discount" label="Discount">
					<FormField
						control={form.control}
						name="amount"
						render={({ field }) => (
							<DiscountAmountInput
								discountType="percent"
								value={field.value}
								onChange={(value) => field.onChange(String(value))}
							/>
						)}
					/>
				</PropertyRow>
			</PropertyList>
		</Form>
	);
}

const amount = () => screen.getByTestId('coupon-amount');
const byIdRef = (attribute: string) =>
	document.getElementById(amount().getAttribute(attribute) ?? '')?.textContent;

it("a form error on the amount marks it invalid, describes it with the message, and draws its box red; the row's key names it", () => {
	render(<Harness error />);
	expect(amount().getAttribute('aria-invalid')).toBe('true');
	expect(byIdRef('aria-describedby')).toBe('Amount is invalid');
	expect(byIdRef('aria-labelledby')).toBe('Discount');
	expect(drewInvalid()).toBe(true);
});

it('without an error the amount is neither invalid nor described, and its box is not red', () => {
	render(<Harness error={false} />);
	expect(amount().getAttribute('aria-invalid')).not.toBe('true');
	expect(amount().getAttribute('aria-describedby')).toBeNull();
	expect(byIdRef('aria-labelledby')).toBe('Discount');
	expect(mockBoxes.length).toBeGreaterThan(0);
	expect(drewInvalid()).toBe(false);
});
