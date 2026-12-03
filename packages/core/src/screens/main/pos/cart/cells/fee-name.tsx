import * as React from 'react';
import { View } from 'react-native';

import type { MetaDataInput } from '@wcpos/order-math';
import { Text } from '@wcpos/components/text';
import { VStack } from '@wcpos/components/vstack';
import type { CellContext } from '@wcpos/core/table-types';
import { EditableField } from '@wcpos/components/editable-field';

import { formatMetaDataValue } from '../../../components/format-meta-data-value';
import { useUpdateCartLine } from '../../hooks/use-update-cart-line';
import { useCartTableReadOnly } from './read-only';
import { useStripClear } from './strip-clear';

type FeeLine = import('@wcpos/query').OrderFeeLine;
interface Props {
	uuid: string;
	item: FeeLine;
	type: 'line_items';
}

/** The v2 cart's fee name: the old cell without the edit icon (the strip's Edit owns it). */
export function FeeName({ row }: CellContext<Props, 'name'>) {
	const { item, uuid } = row.original;
	const { updateCartLine } = useUpdateCartLine();
	const readOnly = useCartTableReadOnly();
	const clear = useStripClear();

	/**
	 * filter out the private meta data
	 */
	const metaData = React.useMemo(
		() =>
			(item.meta_data ?? []).filter((meta) => {
				if (meta.key) {
					return !meta.key.startsWith('_');
				}
				return true;
			}),
		[item.meta_data]
	);

	/**
	 *
	 */
	return (
		<VStack className="w-full">
			{/* No edit icon here: the line strip's Edit owns the dialog (Paul, 2026-09-29). */}
			<View className="w-full" {...clear.box('name')}>
				{readOnly ? (
					<Text className="my-1.5" numberOfLines={2} decodeHtml>
						{item.name ?? ''}
					</Text>
				) : (
					<EditableField
						variant="ghost"
						bold={false}
						numberOfLines={clear.lines('name', 2)}
						value={item.name ?? undefined}
						onChangeText={(name) => updateCartLine('fee_lines', uuid, { name })}
					/>
				)}
			</View>

			{metaData.length > 0 && (
				/* The product cell's subline ends clear of an open strip (strip-clear). */
				<Text
					variant="key"
					className="leading-tight"
					numberOfLines={clear.lines('meta', 2)}
					testID="cart-fee-meta"
					{...clear.box('meta')}
				>
					{metaData.map((meta: MetaDataInput, index) => (
						<React.Fragment key={meta.id || meta.key || meta.display_key}>
							{index > 0 && ' · '}
							{/* Same meta the line-item cell decodes next door — a fee's meta is
							    no less server-supplied than a product's. */}
							<Text variant="key" className="leading-tight" decodeHtml>
								{`${meta.display_key || meta.key}: `}
							</Text>
							<Text
								variant="key"
								className="leading-tight"
								decodeHtml
								testID={`cart-fee-meta-${meta.display_key || meta.key}`}
							>
								{formatMetaDataValue(meta.display_value || meta.value)}
							</Text>
						</React.Fragment>
					))}
				</Text>
			)}
		</VStack>
	);
}
