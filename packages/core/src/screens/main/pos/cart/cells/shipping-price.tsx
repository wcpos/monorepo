import * as React from 'react';

import { Text } from '@wcpos/components/text';
import type { CellContext } from '@wcpos/core/table-types';

import { AmountField } from '../../../components/amount-field';
import { useShippingLineData } from '../../hooks/use-shipping-line-data';
import { useUpdateCartLine } from '../../hooks/use-update-cart-line';
import { useCurrentOrderCurrencyFormat } from '../../../hooks/use-current-order-currency-format';
import { useUserCapabilities } from '../../../hooks/use-user-capabilities';
import { useCartTableReadOnly } from './read-only';

type ShippingLine = import('@wcpos/query').OrderShippingLine;
interface Props {
	uuid: string;
	item: ShippingLine;
	type: 'line_items';
}

export function ShippingPrice(props: CellContext<Props, 'total'>) {
	return useCartTableReadOnly() ? (
		<ReadOnlyShippingPrice {...props} />
	) : (
		<EditableShippingPrice {...props} />
	);
}

function ReadOnlyShippingPrice({ row }: CellContext<Props, 'total'>) {
	const { getShippingLineData } = useShippingLineData();
	const { amount } = getShippingLineData(row.original.item);
	const { format } = useCurrentOrderCurrencyFormat();
	return (
		<Text className="text-muted-foreground text-right tabular-nums">
			{format(Number(amount) || 0)}
		</Text>
	);
}

function EditableShippingPrice({ row }: CellContext<Props, 'total'>) {
	const { item, uuid } = row.original;
	const { updateCartLine } = useUpdateCartLine();
	const { getShippingLineData } = useShippingLineData();
	const { amount } = getShippingLineData(item);
	const { caps } = useUserCapabilities();

	/**
	 *
	 */
	return (
		<AmountField
			kind="money"
			look="quiet"
			testID="cart-shipping-price"
			// A shipping amount follows edit_woocommerce_pos_prices (§3).
			disabled={!caps.canEditPrices}
			value={amount}
			textClassName="text-muted-foreground text-right"
			onCommit={(amount) => updateCartLine('shipping_lines', uuid, { amount })}
		/>
	);
}
