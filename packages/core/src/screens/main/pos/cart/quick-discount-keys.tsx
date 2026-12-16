import * as React from 'react';
import { View } from 'react-native';

import { useFormControlAria } from '@wcpos/components/form/aria';
import { FormDescription, FormItem, FormLabel } from '@wcpos/components/form/common';
import { cn } from '@wcpos/components/lib/utils';
import { QUICK_KEYS } from '@wcpos/components/price-keypad';

import { useT } from '../../../../contexts/translations';
import { AmountField, type AmountFieldHandle } from '../../components/amount-field';
import { ensureNumberArray } from './cells/ensure-number-array';

type Props = {
	/** As stored: the array, or a legacy comma list, read as the cart's keypads read it. */
	value: number[] | string | undefined;
	onChange: (next: number[]) => void;
	label: string;
	testID?: string;
};

/**
 * The Quick Discounts setting uses the price keypad's own keys (Paul 2026-10-29, board B): one
 * slot per quick key, each reading the key as the cashier sees it and growing into the percent
 * keypad (native: the typed field, decision 16). Slot order is key order; a typed 0 empties a
 * slot, and the blanks are dropped from what is written.
 */
export function QuickDiscountKeys({ value, onChange, label, testID }: Props) {
	const t = useT();
	const [refused, setRefused] = React.useState<'range' | 'duplicate'>();
	const slots = [...new Set(ensureNumberArray(value ?? []))]
		.sort((left, right) => left - right)
		.slice(0, QUICK_KEYS);
	let description =
		slots.length === QUICK_KEYS
			? t('pos_cart.quick_discounts_full')
			: slots.length
				? t('pos_cart.quick_discounts_help')
				: t('pos_cart.quick_discounts_none');
	if (refused === 'range') description = t('pos_cart.discount_percent_invalid');
	if (refused === 'duplicate') description = t('pos_cart.quick_discount_duplicate');
	const first = React.useRef<AmountFieldHandle>(null);
	const toggle = () => (first.current?.isFocused() ? first.current.blur() : first.current?.focus());
	const { itemNativeID, labelNativeID, ariaProps } = useFormControlAria({
		label,
		description,
		onLabelPress: toggle,
	});

	const write = (index: number, next: number | undefined) => {
		const keys = slots.filter((_, position) => position !== index);
		if (next !== undefined) keys.push(next);
		setRefused(undefined);
		onChange(keys.sort((left, right) => left - right));
	};
	// The keypad types no minus, but native's typed field can.
	const commit = (index: number) => (next: number) => {
		if (next < 0 || next > 100) {
			setRefused('range');
			return false;
		}
		if (slots.some((key, position) => position !== index && key === next)) {
			setRefused('duplicate');
			return false;
		}
		write(index, next);
	};

	return (
		<FormItem nativeID={itemNativeID}>
			<FormLabel nativeID={labelNativeID} onPress={toggle}>
				{label}
			</FormLabel>
			<View className="border-border bg-card flex-row flex-wrap overflow-hidden rounded-lg border">
				{Array.from({ length: Math.min(slots.length + 1, QUICK_KEYS) }, (_, i) => (
					<View
						key={i}
						className={cn(
							'border-border h-12 w-1/4',
							i % 4 !== 0 && 'border-l',
							i >= 4 && 'border-t'
						)}
					>
						<AmountField
							ref={i === 0 ? first : undefined}
							{...ariaProps}
							aria-invalid={!!refused}
							kind="percent"
							look="key"
							value={slots[i]}
							placeholder={i === slots.length ? '+' : undefined}
							onCommit={commit(i)}
							onRemove={() => write(i, undefined)}
							testID={testID && `${testID}-${i === slots.length ? 'add' : i}`}
						/>
					</View>
				))}
			</View>
			<FormDescription className={cn(refused && 'text-bad')}>{description}</FormDescription>
		</FormItem>
	);
}
