import * as React from 'react';
import { View } from 'react-native';

import { FieldFrame } from './frame';
import { Checkbox } from '../checkbox';

import type { FormItemProps } from './common';

export function FormCheckbox({
	label,
	description,
	value,
	onChange,
	onCheckedChange: _onCheckedChange,
	checked: _checked,
	...props
}: FormItemProps<boolean> & Partial<React.ComponentProps<typeof Checkbox>>) {
	function handleOnLabelPress() {
		onChange?.(!value);
	}

	return (
		// No side padding: the box's left edge is the column's, as a form switch's is.
		<FieldFrame
			label={label}
			description={description}
			onLabelPress={handleOnLabelPress}
			labelPlacement="caller"
		>
			{({ aria, label: drawLabel }) => (
				<View className="flex-row items-center gap-3">
					<Checkbox {...aria} onCheckedChange={onChange} checked={value ?? false} {...props} />
					{drawLabel('pb-0')}
				</View>
			)}
		</FieldFrame>
	);
}
