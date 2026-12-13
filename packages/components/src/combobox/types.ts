import type { ViewProps } from 'react-native';

import type { ListProps as VirtualizedListPrimitiveProps } from '@wcpos/components/virtualized-list';

import type { InvalidAria } from '../field-box';

export interface Option<T = undefined> {
	value: string;
	label: string;
	item?: T;
}

interface ComboboxRootContextType {
	multiple: boolean;
	value: Option<any> | Option<any>[] | undefined;
	onValueChange: (option: Option<any> | Option<any>[] | undefined) => void;
	isSelected: (value: string) => boolean;
	disabled?: boolean;
	/** A form's error on the field (the root's `aria-invalid`): the closed box draws it red. */
	invalid?: boolean;
	filterValue: string;
	onFilterChange: (text: string) => void;
	decodeLabels: boolean;
}

/**
 * Labels in this app are usually WooCommerce titles or term names, which arrive
 * HTML-encoded — so both halves of the widget (the list and the closed trigger)
 * decode by default. Set `decodeLabels={false}` when the label IS an opaque
 * identifier the merchant typed or the server keys on — a meta_data key, say —
 * where "shipping&copy;" must keep reading as "shipping&copy;". It is one switch
 * for both halves on purpose: decoding one and not the other is the bug this
 * flag exists to avoid.
 */
type ComboboxDecodeProps = {
	decodeLabels?: boolean;
};

type ComboboxSingleRootProps<T = undefined> = {
	children: React.ReactNode;
	multiple?: false;
	value?: Option<T>;
	defaultValue?: Option<T>;
	onValueChange?: (option: Option<T> | undefined) => void;
	onOpenChange?: (open: boolean) => void;
	disabled?: boolean;
};

type ComboboxMultiRootProps<T = undefined> = {
	children: React.ReactNode;
	multiple: true;
	value?: Option<T>[];
	defaultValue?: Option<T>[];
	onValueChange?: (options: Option<T>[]) => void;
	onOpenChange?: (open: boolean) => void;
	disabled?: boolean;
};

type ComboboxRootProps<T = undefined> = (ComboboxSingleRootProps<T> | ComboboxMultiRootProps<T>) &
	ComboboxDecodeProps &
	InvalidAria;

type ComboboxTriggerProps = object;

type ComboboxValueProps = {
	placeholder: string;
	asChild?: boolean;
	className?: string;
	/** Max character length before truncating with "+N" count. Default: 24. Only used in multi-select mode. */
	maxDisplayLength?: number;
	/** `attention` draws a changed value's box (a staged hand-over); open still wins. */
	tone?: 'attention';
};

type ComboboxInputProps = {
	value?: string;
	placeholder?: string;
	testID?: string;
	onKeyPress?: (event: any) => void;
	onChangeText?: (value: string) => void;
};

export type ComboboxListProps<T> = Omit<VirtualizedListPrimitiveProps<T>, 'data'> & {
	data: readonly T[];
	shouldFilter?: boolean;
	filter?: (data: T[], filterValue: string, threshold?: number) => T[];
};

type ComboboxEmptyProps = ViewProps & {
	children?: React.ReactNode;
};

type ComboboxItemProps = ViewProps & {
	value: string;
	label: string;
	item: any; // allow the item object to be passed in
	disabled?: boolean;
};

type ComboboxItemTextProps = {
	className?: string;
};

export type {
	ComboboxRootProps,
	ComboboxSingleRootProps,
	ComboboxMultiRootProps,
	ComboboxTriggerProps,
	ComboboxValueProps,
	ComboboxInputProps,
	ComboboxEmptyProps,
	ComboboxItemProps,
	ComboboxItemTextProps,
	ComboboxRootContextType,
};
