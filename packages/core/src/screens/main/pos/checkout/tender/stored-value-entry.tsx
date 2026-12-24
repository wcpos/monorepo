import * as React from 'react';
import { View } from 'react-native';

import { Button, ButtonText } from '@wcpos/components/button';
import { Input } from '@wcpos/components/input';
import { Text } from '@wcpos/components/text';

import { useT } from '../../../../../contexts/translations';

import type { TenderFlow } from './use-tender-flow';

export function StoredValueEntry({
	entry,
	format,
}: {
	entry: NonNullable<TenderFlow['storedValue']>;
	format: (amount: string) => string;
}) {
	const t = useT();
	const { quote, refusal } = entry;
	const label = t('pos_checkout.stored_value_code');
	return (
		<View className="w-full max-w-md gap-3">
			{entry.sales.map(({ state, body, display, amount }) =>
				state === 'confirmed' ? (
					<View key={body.confirm_key} className="flex-row items-center gap-2">
						<Text testID="checkout-stored-value-taken">
							{t('pos_checkout.stored_value_taken', { display, amount: format(amount!) })}
						</Text>
						<Button
							variant="outline"
							testID="checkout-stored-value-remove"
							onPress={() => void entry.returnSale(body.confirm_key)}
						>
							<ButtonText>{t('common.remove')}</ButtonText>
						</Button>
					</View>
				) : (
					<Text key={body.confirm_key}>{t('pos_checkout.stored_value_still_checking')}</Text>
				)
			)}
			<View className="gap-1">
				<Text variant="help">{label}</Text>
				<Input
					testID="checkout-stored-value-code"
					accessibilityLabel={label}
					autoCorrect={false}
					autoCapitalize="none"
					value={entry.code}
					onChangeText={entry.setCode}
				/>
			</View>
			<Button
				testID="checkout-stored-value-check"
				disabled={entry.checking || !entry.code.trim()}
				onPress={entry.check}
			>
				<ButtonText>{t('pos_checkout.stored_value_check')}</ButtonText>
			</Button>
			{quote ? (
				<Text testID="checkout-stored-value-quote">
					{quote.balanceAfter === null
						? t('pos_checkout.stored_value_quote_no_balance', {
								display: quote.display,
								applied: format(quote.applied),
							})
						: t('pos_checkout.stored_value_quote', {
								display: quote.display,
								applied: format(quote.applied),
								left: format(quote.balanceAfter),
							})}
				</Text>
			) : refusal ? (
				<Text testID="checkout-stored-value-refusal" className="text-bad text-xs">
					{refusal}
				</Text>
			) : null}
		</View>
	);
}
