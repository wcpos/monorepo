import * as React from 'react';

import { render } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';

import { FormCombobox } from './combobox';
import { FormFieldContext } from './context';
import { FormInput } from './input';
import { FormSelect } from './select';
import { FormTextarea } from './textarea';
import { FormTreeCombobox } from './tree-combobox';
import { ComboboxTrigger, ComboboxValue } from '../combobox';

/**
 * Owner ruling 2026-12-08 (Q3 A): every field box draws the red `invalid` state when its form
 * reports an error on the field. These run each form wrapper with its real control. react-native-web
 * drops `className` from the DOM, so the box's classes are read where they are made: every class
 * string the field box draws is recorded, through `fieldBox` and `FieldBox` alike.
 */
const mockBoxes: string[] = [];
jest.mock('../field-box', () => {
	const actual = jest.requireActual('../field-box');
	return {
		...actual,
		fieldBox: (look: object) => {
			const classes = actual.fieldBox(look);
			mockBoxes.push(classes);
			return classes;
		},
		FieldBox: (props: object) => {
			mockBoxes.push(actual.fieldBox(props));
			return actual.FieldBox(props);
		},
	};
});
jest.mock('../icon', () => ({ Icon: () => null }));
jest.mock(
	'@wcpos/hooks/use-merged-ref',
	() => ({ useMergedRef: (...refs: unknown[]) => refs.find((ref) => ref !== null) }),
	{ virtual: true }
);
// ESM-only, and the closed pickers never render their lists.
jest.mock('react-native-gesture-handler', () => ({ ScrollView: () => null }));
jest.mock('../keyboard-controller', () => ({
	KeyboardAvoidingView: jest.requireActual('react-native').View,
	useKeyboardState: () => false,
}));
jest.mock('react-native-safe-area-context', () => ({
	SafeAreaInsetsContext: jest.requireActual('react').createContext(null),
	useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

const drewInvalid = () => mockBoxes.some((box) => box.split(/\s+/).includes('border-bad'));

beforeEach(() => {
	mockBoxes.length = 0;
});

// One object for every render: `useForm` re-applies a new `errors` object and renders again.
const ERRORS = { field: { type: 'required', message: 'Required' } };

function Harness({ error, children }: { error: boolean; children: React.ReactNode }) {
	const form = useForm({ defaultValues: { field: '' }, errors: error ? ERRORS : undefined });
	return (
		<FormProvider {...form}>
			<FormFieldContext.Provider value={{ name: 'field' }}>{children}</FormFieldContext.Provider>
		</FormProvider>
	);
}

const field = { name: 'field', onBlur: jest.fn() };

const KINDS: [string, () => React.ReactElement][] = [
	['input', () => <FormInput {...field} value="" onChange={jest.fn()} />],
	['textarea', () => <FormTextarea {...field} value="" onChange={jest.fn()} />],
	[
		'select',
		() => (
			<FormSelect
				{...field}
				value=""
				onChange={jest.fn()}
				placeholder="Status"
				options={[{ value: 'draft', label: 'Draft' }]}
			/>
		),
	],
	[
		'combobox',
		() => (
			<FormCombobox {...field} value="" onChange={jest.fn()}>
				<ComboboxTrigger>
					<ComboboxValue placeholder="Customer" />
				</ComboboxTrigger>
			</FormCombobox>
		),
	],
	[
		'tree combobox',
		() => <FormTreeCombobox {...field} value={[]} options={[]} onChange={jest.fn()} />,
	],
];

describe.each(KINDS)('a form %s', (_kind, Field) => {
	it('draws its box invalid when the form holds an error on the field', () => {
		render(
			<Harness error>
				<Field />
			</Harness>
		);
		expect(mockBoxes.length).toBeGreaterThan(0);
		expect(drewInvalid()).toBe(true);
	});

	it('draws no invalid box without an error', () => {
		render(
			<Harness error={false}>
				<Field />
			</Harness>
		);
		expect(mockBoxes.length).toBeGreaterThan(0);
		expect(drewInvalid()).toBe(false);
	});
});
