import * as React from 'react';
import { Platform, View } from 'react-native';

import { useFormControlAria } from './aria';
import { FormDescription, FormItem, FormLabel, FormMessage } from './common';

/** What the control spreads: its label, its rendered description / message, its error. */
export type ControlAria = ReturnType<typeof useFormControlAria>['ariaProps'];

type FieldFrameProps = {
	label?: string;
	description?: string;
	/** The description's tone: `warning` for advice that does not block (a format mismatch). */
	descriptionTone?: 'warning';
	/**
	 * What a label press does (focus, toggle). Unset: the first enabled control inside takes
	 * focus (web), and the frame wraps the control in the View it searches.
	 */
	onLabelPress?: () => void;
	/** 'above' (default): the frame draws the label over the control. 'caller': the control's row places it. */
	labelPlacement?: 'above' | 'caller';
	children: (field: {
		aria: ControlAria;
		/** The wired label (id, press, error tone), or nothing when the field has no label. */
		label: (className?: string) => React.ReactNode;
	}) => React.ReactNode;
};

/**
 * A label press lands on the control's tab stop: the first enabled focusable inside the wrapper,
 * preferring the one at `tabindex="0"` (a radiogroup's roving stop). Disabled parts never take it.
 */
function focusFirstControl(ref: React.RefObject<React.ComponentRef<typeof View> | null>) {
	if (Platform.OS !== 'web') return;
	const root = ref.current as unknown as HTMLElement | null;
	const enabled = Array.from(
		root?.querySelectorAll<HTMLElement>(
			'button, [role="combobox"], [role="radio"], [tabindex], input'
		) ?? []
	).filter(
		(node) => !node.hasAttribute('disabled') && node.getAttribute('aria-disabled') !== 'true'
	);
	(enabled.find((node) => node.getAttribute('tabindex') === '0') ?? enabled[0])?.focus();
}

/**
 * Every form wrapper's frame: the item and its ids, the label, the description and the
 * message. A wrapper keeps only its control and its value conversion; the field's aria and
 * label reach the control through `children`.
 */
export function FieldFrame({
	label,
	description,
	descriptionTone,
	onLabelPress,
	labelPlacement = 'above',
	children,
}: FieldFrameProps) {
	const controlRef = React.useRef<React.ComponentRef<typeof View>>(null);
	const press = onLabelPress ?? (() => focusFirstControl(controlRef));
	const { itemNativeID, labelNativeID, ariaProps } = useFormControlAria({
		label,
		description,
		onLabelPress: press,
	});
	const drawLabel = (className?: string) =>
		!!label && (
			<FormLabel className={className} nativeID={labelNativeID} onPress={press}>
				{label}
			</FormLabel>
		);
	const control = children({ aria: ariaProps, label: drawLabel });

	return (
		<FormItem nativeID={itemNativeID}>
			{labelPlacement === 'above' && drawLabel()}
			{onLabelPress ? control : <View ref={controlRef}>{control}</View>}
			{!!description && (
				<FormDescription
					className={descriptionTone === 'warning' ? 'text-warning-text' : undefined}
				>
					{description}
				</FormDescription>
			)}
			<FormMessage />
		</FormItem>
	);
}
