import * as React from 'react';

import { FieldFrame } from './frame';
import {
	TreeCombobox,
	TreeComboboxContent,
	TreeComboboxTrigger,
	TreeComboboxValue,
} from '../tree-combobox';

import type { Option } from '../combobox/types';
import type { HierarchicalOption } from '../tree-combobox/use-hierarchy';
import type { TreeComboboxContentProps } from '../tree-combobox/types';
import type { FormItemProps } from './common';

type FormTreeComboboxProps = FormItemProps<Option[]> &
	Pick<
		TreeComboboxContentProps,
		'searchPlaceholder' | 'emptyMessage' | 'estimatedItemSize' | 'renderItem' | 'portalHost'
	> & {
		options: HierarchicalOption[];
		placeholder?: string;
		cascadeSelection?: boolean;
		maxDepth?: number;
		parentSelectable?: boolean;
		searchMode?: 'tree' | 'flat';
	};

export function FormTreeCombobox({
	children,
	label,
	description,
	value,
	onChange,
	options,
	placeholder = 'Select...',
	searchPlaceholder,
	emptyMessage,
	estimatedItemSize,
	renderItem,
	portalHost,
	...treeProps
}: FormTreeComboboxProps & { children?: React.ReactNode }) {
	const selected = value ?? [];
	const hasValue = selected.length > 0;

	const displayText = React.useMemo(() => {
		if (selected.length === 0) return placeholder;
		return selected.map((s) => s.label).join(', ');
	}, [selected, placeholder]);

	return (
		<FieldFrame label={label} description={description}>
			{({ aria }) => (
				<TreeCombobox
					options={options}
					multiple
					value={selected}
					onValueChange={onChange}
					{...aria}
					{...treeProps}
				>
					<TreeComboboxTrigger>
						<TreeComboboxValue hasValue={hasValue}>{displayText}</TreeComboboxValue>
					</TreeComboboxTrigger>
					<TreeComboboxContent
						matchWidth
						searchPlaceholder={searchPlaceholder}
						emptyMessage={emptyMessage}
						estimatedItemSize={estimatedItemSize}
						renderItem={renderItem}
						portalHost={portalHost}
					>
						{children}
					</TreeComboboxContent>
				</TreeCombobox>
			)}
		</FieldFrame>
	);
}
