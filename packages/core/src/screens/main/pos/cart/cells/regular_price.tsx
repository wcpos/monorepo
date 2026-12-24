import * as React from 'react';

import { Text } from '@wcpos/components/text';
import { useDocField } from '@wcpos/query';
import type { CellContext } from '@wcpos/core/table-types';

import { AmountField } from '../../../components/amount-field';
import { useUISettings } from '../../../contexts/ui-settings';
import { useLineItemData } from '../../hooks/use-line-item-data';
import { useUpdateCartLine } from '../../hooks/use-update-cart-line';
import { ensureNumberArray } from './ensure-number-array';
import { useCurrentOrderCurrencyFormat } from '../../../hooks/use-current-order-currency-format';
import { useUserCapabilities } from '../../../hooks/use-user-capabilities';
import { useCartTableReadOnly } from './read-only';

type LineItem = import('@wcpos/query').OrderLineItem;
interface Props {
	uuid: string;
	item: LineItem;
	type: 'line_items';
}

export function RegularPrice(props: CellContext<Props, 'regular_price'>) {
	const readOnly = useCartTableReadOnly();
	const { caps } = useUserCapabilities();
	// Without edit_woocommerce_pos_prices the regular price is read-only text (§3).
	return readOnly || !caps.canEditPrices ? (
		<ReadOnlyRegularPrice {...props} />
	) : (
		<EditableRegularPrice {...props} />
	);
}

function ReadOnlyRegularPrice({ row }: CellContext<Props, 'regular_price'>) {
	const { getLineItemData } = useLineItemData();
	const { regular_price: value } = getLineItemData(row.original.item);
	const { format } = useCurrentOrderCurrencyFormat();
	return (
		<Text className="text-muted-foreground text-right tabular-nums">
			{format(Number(value ?? 0))}
		</Text>
	);
}

function EditableRegularPrice({ row }: CellContext<Props, 'regular_price'>) {
	const item = row.original.item;
	const uuid = row.original.uuid;
	const { updateCartLine } = useUpdateCartLine();
	const { getLineItemData } = useLineItemData();
	const { regular_price: value } = getLineItemData(item);

	/**
	 * Discounts
	 */
	const { uiSettings } = useUISettings('pos-cart');
	const quickDiscounts = useDocField(uiSettings, (settings) => settings.quickDiscounts);
	const { caps } = useUserCapabilities();

	/**
	 *
	 */
	return (
		<AmountField
			kind="money"
			look="quiet"
			testID="cart-regular-price"
			value={value}
			textClassName="text-muted-foreground text-right"
			onCommit={(regular_price) => updateCartLine('line_items', uuid, { regular_price })}
			discounts={caps.canApplyDiscounts ? ensureNumberArray(quickDiscounts) : []}
		/>
	);
}
