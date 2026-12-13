import * as React from 'react';
import type { TextInputInstance } from 'react-native';

import { FieldFrame } from './frame';
import { Textarea } from '../textarea';

import type { FormItemProps } from './common';

export function FormTextarea({
	label,
	description,
	onChange,
	customComponent: Component = Textarea,
	ref,
	...props
}: FormItemProps<string> &
	Partial<React.ComponentProps<typeof Textarea>> & { ref?: React.Ref<TextInputInstance> }) {
	const textareaRef = React.useRef<TextInputInstance>(null);

	React.useImperativeHandle(ref, () => {
		if (!textareaRef.current) {
			return {} as TextInputInstance;
		}
		return textareaRef.current;
	}, []);

	function handleOnLabelPress() {
		if (!textareaRef.current) {
			return;
		}
		if (textareaRef.current.isFocused()) {
			textareaRef.current.blur();
		} else {
			textareaRef.current.focus();
		}
	}

	return (
		<FieldFrame label={label} description={description} onLabelPress={handleOnLabelPress}>
			{({ aria }) => <Component ref={textareaRef} {...aria} onChangeText={onChange} {...props} />}
		</FieldFrame>
	);
}
