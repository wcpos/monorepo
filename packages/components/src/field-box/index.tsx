import * as React from 'react';
import { View, type ViewProps } from 'react-native';

import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '../lib/utils';
import { TextClassContext } from '../text/context';

/**
 * What a field holds reads in the foreground, its placeholder muted. On the web react-native-web's
 * own `::placeholder` rule reads `--placeholderTextColor` and, with the variable unset, falls back to
 * the text colour over uniwind's `placeholder:` utility (same specificity, later in the cascade), so
 * every placeholder drew in the foreground; the variable is set here to the muted token.
 */
const FIELD_TEXT =
	'text-foreground placeholder:text-muted-foreground [--placeholderTextColor:var(--color-muted-foreground)] text-base';

/**
 * The closed face of every control: Input, Textarea, the pickers' triggers and the keypads'.
 * A TextInput cannot be wrapped, so this class string is the interface; `FieldBox` draws the
 * same box as a View. One ring while the control is open or focused, one dim when disabled,
 * a red border while its form holds an error on it.
 */
const fieldBoxVariants = cva(
	`border-chip-border bg-chip rounded-field border-[length:var(--shape-ctl-border)] ${FIELD_TEXT}`,
	{
		variants: {
			state: {
				rest: '',
				// A state that must be seen keeps a 1 px border even where the theme draws no resting
				// outline (Bold money, Codex on #3139): the later width wins over the token's.
				open: 'border-ring web:ring-1 web:ring-ring border',
				disabled: 'web:cursor-not-allowed opacity-45',
				invalid: 'border-bad border',
				// Focused or open while invalid: the one ring, in the error's red, so focus still shows.
				'invalid-open': 'border-bad web:ring-1 web:ring-bad border',
				/** Its number needs a look (a cart line over stock). */
				attention: 'border-attention bg-attention/15 border',
			},
			/** A Textarea grows from one control's height. */
			multiline: { false: 'h-ctl', true: 'min-h-ctl' },
			figure: { false: '', true: 'h-tile' },
		},
		defaultVariants: { state: 'rest', multiline: false, figure: false },
	}
);

/** What a control knows about itself; the box draws one state from it. */
type FieldBoxLook = Omit<VariantProps<typeof fieldBoxVariants>, 'state'> & {
	disabled?: boolean;
	/** The form holds an error on the field: what the control receives as `aria-invalid`. */
	invalid?: boolean;
	/** Focused, or its list is open. */
	open?: boolean;
	/** Its number needs a look (a cart line over stock). */
	tone?: 'attention';
};

/** The one place a box's state is resolved: disabled, then invalid, then open, then the tone. */
function boxState({ disabled, invalid, open, tone }: FieldBoxLook) {
	if (disabled) return 'disabled';
	if (invalid) return open ? 'invalid-open' : 'invalid';
	if (open) return 'open';
	return tone ?? 'rest';
}

/** Merged, so a state's border replaces the resting one rather than racing it in the CSS. */
function fieldBox({ multiline, figure, ...flags }: FieldBoxLook = {}) {
	return cn(fieldBoxVariants({ state: boxState(flags), multiline, figure }));
}

/**
 * A picker's trigger dims itself when disabled, around the box it holds; it says so here, so the
 * box keeps disabled first and draws no red under the dim.
 */
const TriggerDisabledContext = React.createContext(false);

type FieldBoxProps = ViewProps &
	Omit<FieldBoxLook, 'multiline'> & {
		/** Nothing chosen: the text inside reads as a placeholder. */
		empty?: boolean;
		/** Layout only (width, flex, padding); the look is the box's. */
		className?: string;
	};

/** The box around a control's own content; text inside takes the field's tone. */
function FieldBox({
	disabled,
	invalid,
	open,
	tone,
	figure,
	empty = false,
	className,
	...props
}: FieldBoxProps) {
	const triggerDisabled = React.useContext(TriggerDisabledContext);
	return (
		<TextClassContext.Provider value={cn(FIELD_TEXT, empty && 'text-muted-foreground')}>
			<View
				className={cn(
					fieldBox({ disabled, invalid: invalid && !triggerDisabled, open, tone, figure }),
					'flex-row items-center',
					className
				)}
				{...props}
			/>
		</TextClassContext.Provider>
	);
}

/** A form's error on the field, as the form wrappers hand it to every control (`form/aria.ts`). */
type InvalidAria = { 'aria-invalid'?: boolean };

export { FieldBox, fieldBox, TriggerDisabledContext };
export type { InvalidAria };
