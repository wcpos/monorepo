import * as React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';

import { FormCheckbox } from './checkbox';
import { FormFieldContext } from './context';
import { FieldFrame } from './frame';
import { FormSwitch } from './switch';
import { CROSSFADE } from '../lib/motion';

// Keep RNW rendering; Jest does not compile Uniwind classes, so expose them on the DOM.
jest.mock('react-native', () => {
	const actual = jest.requireActual('react-native');
	return {
		...actual,
		View: ({ className, ...props }: import('react-native').ViewProps) =>
			React.createElement(actual.View, { ...props, dataSet: { classes: className } }),
		Text: ({ className, ...props }: import('react-native').TextProps) =>
			React.createElement(actual.Text, { ...props, dataSet: { classes: className } }),
	};
});
// The web label (a real `<label>`), resolved the way Metro resolves `../label` on web.
jest.mock('../label', () => jest.requireActual('../label/index.web'));
jest.mock('@rn-primitives/label', () => ({ Text: jest.requireActual('react-native').Text }));
const mockFadeOutDuration = jest.fn((_ms: number) => undefined);
jest.mock('react-native-reanimated', () => ({
	__esModule: true,
	// The class-exposing Text above, so the message's classes reach the DOM.
	default: {
		get Text() {
			return jest.requireMock<typeof import('react-native')>('react-native').Text;
		},
	},
	FadeInDown: undefined,
	FadeOut: { duration: (ms: number) => mockFadeOutDuration(ms) },
	Keyframe: jest.fn(() => ({ duration: jest.fn() })),
	Easing: { bezier: () => () => 0 },
}));
jest.mock('../switch', () => ({
	Switch: (props: Record<string, unknown>) => (
		<input type="checkbox" role="switch" aria-labelledby={props['aria-labelledby'] as string} />
	),
}));
jest.mock('../checkbox', () => ({
	Checkbox: (props: Record<string, unknown>) => (
		<input type="checkbox" aria-labelledby={props['aria-labelledby'] as string} />
	),
}));

function Harness({ error, children }: { error?: string; children: React.ReactNode }) {
	// One errors object per error: a fresh one each render makes react-hook-form set it again.
	const errors = React.useMemo(
		() => (error ? { field: { type: 'required', message: error } } : undefined),
		[error]
	);
	const form = useForm({ defaultValues: { field: '' }, errors });
	return (
		<FormProvider {...form}>
			<FormFieldContext.Provider value={{ name: 'field' }}>{children}</FormFieldContext.Provider>
		</FormProvider>
	);
}

const classes = (node: Element | null) => node?.getAttribute('data-classes') ?? '';
/** The id-bearing node that holds the text: what an aria reference resolves to. */
const idOf = (text: string) => screen.getByText(text).closest('[id]')?.id;

describe('FieldFrame', () => {
	it('points the control only at the nodes it renders', () => {
		const { rerender } = render(
			<Harness>
				<FieldFrame>{({ aria }) => <input {...aria} />}</FieldFrame>
			</Harness>
		);
		const input = screen.getByRole('textbox');
		expect(input).not.toHaveAttribute('aria-labelledby');
		expect(input).not.toHaveAttribute('aria-describedby');
		expect(input).toHaveAttribute('aria-invalid', 'false');

		rerender(
			<Harness>
				<FieldFrame label="Store name" description="Printed on the receipt">
					{({ aria }) => <input {...aria} />}
				</FieldFrame>
			</Harness>
		);
		expect(input).toHaveAttribute('aria-labelledby', idOf('Store name'));
		expect(input).toHaveAttribute('aria-describedby', idOf('Printed on the receipt'));
	});

	it("shows the field's error as the message, and the control points at it", () => {
		render(
			<Harness error="Enter a store name">
				<FieldFrame label="Store name">{({ aria }) => <input {...aria} />}</FieldFrame>
			</Harness>
		);
		const input = screen.getByRole('textbox');
		expect(input).toHaveAttribute('aria-describedby', idOf('Enter a store name'));
		expect(input).toHaveAttribute('aria-invalid', 'true');
		expect(classes(screen.getByText('Enter a store name'))).toContain('text-bad');
		expect(classes(screen.getByText('Store name').closest('label'))).toContain('text-bad');
		expect(mockFadeOutDuration).toHaveBeenCalledWith(CROSSFADE);
	});

	it('draws the description in the warning tone only when asked', () => {
		const { rerender } = render(
			<Harness>
				<FieldFrame description="Check the format">{({ aria }) => <input {...aria} />}</FieldFrame>
			</Harness>
		);
		expect(classes(screen.getByText('Check the format'))).not.toContain('text-warning-text');

		rerender(
			<Harness>
				<FieldFrame description="Check the format" descriptionTone="warning">
					{({ aria }) => <input {...aria} />}
				</FieldFrame>
			</Harness>
		);
		expect(classes(screen.getByText('Check the format'))).toContain('text-warning-text');
	});

	it('by default a label press focuses the first enabled control, preferring the tab stop', () => {
		render(
			<Harness>
				<FieldFrame label="Discount type">
					{({ aria }) => (
						<div role="radiogroup" {...aria}>
							<button disabled>Off</button>
							<button tabIndex={-1}>Percentage</button>
							<button tabIndex={0}>Amount</button>
						</div>
					)}
				</FieldFrame>
			</Harness>
		);
		fireEvent.click(screen.getByText('Discount type'));
		expect(screen.getByText('Amount')).toHaveFocus();
	});

	it("with labelPlacement 'caller' hands the control a wired label and draws none above", () => {
		const onLabelPress = jest.fn();
		render(
			<Harness>
				<FieldFrame label="Show out of stock" onLabelPress={onLabelPress} labelPlacement="caller">
					{({ aria, label }) => (
						<div data-testid="row">
							<input type="checkbox" {...aria} />
							{label('grow')}
						</div>
					)}
				</FieldFrame>
			</Harness>
		);
		const label = screen.getByText('Show out of stock').closest('label');
		expect(screen.getAllByText('Show out of stock')).toHaveLength(1);
		expect(screen.getByTestId('row')).toContainElement(label);
		expect(classes(label)).toContain('grow');
		expect(screen.getByRole('checkbox')).toHaveAttribute(
			'aria-labelledby',
			idOf('Show out of stock')
		);

		fireEvent.click(label!);
		expect(onLabelPress).toHaveBeenCalledTimes(1);
	});

	it('draws the controls-tier skin: item gap-1.5, label py-1', () => {
		render(
			<Harness>
				<FieldFrame label="Store name">{({ aria }) => <input {...aria} />}</FieldFrame>
			</Harness>
		);
		const label = screen.getByText('Store name').closest('label');
		expect(classes(label)).toMatch(/\bpy-1\b/);
		expect(label?.closest('[data-classes~="gap-1.5"]')).toContainElement(
			screen.getByRole('textbox')
		);
	});

	it.each([
		['switch', FormSwitch, 'switch'],
		['checkbox', FormCheckbox, 'checkbox'],
	] as const)(
		"a form %s's left edge is its column's: its item carries no side padding",
		(_name, Field, role) => {
			render(
				<Harness>
					<Field name="field" label="Label" value={false} onChange={jest.fn()} onBlur={jest.fn()} />
				</Harness>
			);
			const item = screen.getByRole(role).closest('[data-classes~="gap-1.5"]');
			expect(item).toBeTruthy();
			expect(classes(item)).not.toMatch(/\bpx-1\b/);
		}
	);
});
