import * as React from 'react';
import { View } from 'react-native';

import { useFormControlAria } from '@wcpos/components/form/aria';
import { FormItem, FormMessage } from '@wcpos/components/form/common';
import { HStack } from '@wcpos/components/hstack';
import { Text } from '@wcpos/components/text';

import { AmountField } from '../../components/amount-field';
import { useCurrencyFormat } from '../../hooks/use-currency-format';

interface DiscountAmountInputProps {
	discountType: 'percent' | 'fixed_cart' | 'fixed_product';
	value?: string | number;
	onChange?: (value: number) => void;
	testID?: string;
}

/**
 * The affix sits *next to* the field, not inside it, so the field's own value stays
 * numeric (it is parsed back to a number on blur). Affix side and symbol are
 * locale-correct via the hook's `prefix`/`suffix` (a right-positioned currency
 * renders on the right).
 *
 * A form field: its row's key names it, and the form's error describes it and turns its box red.
 * It passes no label press, so the key keeps focusing the row's discount type.
 */
export function DiscountAmountInput({
	discountType,
	value,
	onChange,
	testID = 'coupon-amount',
}: DiscountAmountInputProps) {
	const { prefix, suffix } = useCurrencyFormat();
	const { itemNativeID, ariaProps } = useFormControlAria({});
	const isPercent = discountType === 'percent';
	const before = isPercent ? '' : prefix.trim();
	const after = isPercent ? '%' : suffix.trim();

	return (
		<FormItem nativeID={itemNativeID}>
			<HStack className="items-center gap-2">
				{!!before && <Text className="text-muted-foreground text-lg font-semibold">{before}</Text>}
				<View className="flex-1">
					<AmountField
						{...ariaProps}
						kind={isPercent ? 'percent' : 'money'}
						value={value}
						onCommit={(next) => onChange?.(next)}
						testID={testID}
					/>
				</View>
				{!!after && <Text className="text-muted-foreground text-lg font-semibold">{after}</Text>}
			</HStack>
			<FormMessage />
		</FormItem>
	);
}
