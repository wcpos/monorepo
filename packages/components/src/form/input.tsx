import * as React from 'react';

import { FieldFrame } from './frame';
import { Input } from '../input';

import type { FormItemProps } from './common';

export function FormInput({
	label,
	description,
	value,
	onChange,
	customComponent: Component = Input,
	type = 'text',
	descriptionTone,
	ref,
	...props
}: FormItemProps<string | number> &
	Omit<Partial<React.ComponentProps<typeof Input>>, 'value' | 'onChangeText'> & {
		/** The description's tone: `warning` for advice that does not block (a format mismatch) */
		descriptionTone?: 'warning';
	}) {
	const inputRef = React.useRef<React.ComponentRef<typeof Input>>(null);

	React.useImperativeHandle(ref, () => {
		if (!inputRef.current) {
			return {} as React.ComponentRef<typeof Input>;
		}
		return inputRef.current;
	}, []);

	function handleOnLabelPress() {
		if (!inputRef.current) {
			return;
		}
		if (inputRef.current.isFocused()) {
			inputRef.current?.blur();
		} else {
			inputRef.current?.focus();
		}
	}

	// Text in, text out: a number a person types is an amount field's (`FormAmountField`), never parsed here.
	function handleChangeText(text: string | number | undefined) {
		onChange?.(text != null ? String(text) : '');
	}

	return (
		<FieldFrame
			label={label}
			description={description}
			descriptionTone={descriptionTone}
			onLabelPress={handleOnLabelPress}
		>
			{({ aria }) => (
				<Component
					ref={inputRef}
					{...aria}
					onChangeText={handleChangeText}
					type={type}
					value={value != null ? String(value) : ''}
					{...props}
				/>
			)}
		</FieldFrame>
	);
}
