import * as React from 'react';

import { type OrderCouponLine, useDocField } from '@wcpos/query';

import { extractLineItemData } from './utils';
import { useAppState } from '../../../../contexts/app-state';
import { useCurrentOrderOptional } from '../contexts/current-order/context';

type LineItem = import('@wcpos/query').OrderLineItem;

/**
 * Custom hook to handle LineItem data.
 */
export const useLineItemData = () => {
	const { store } = useAppState();
	const pricesIncludeTax = useDocField(store, (value) => value.prices_include_tax) === 'yes';
	const order = useCurrentOrderOptional();
	const couponLines: OrderCouponLine[] | undefined = useDocField(
		order,
		(value) => value.payload.coupon_lines
	);
	const orderHasCoupons = (couponLines ?? []).some((line) => line.code != null);

	/**
	 * Retrieves and processes the line item data.
	 */
	const getLineItemData = React.useCallback(
		(item: LineItem) => extractLineItemData(item, pricesIncludeTax, orderHasCoupons),
		[pricesIncludeTax, orderHasCoupons]
	);

	return { getLineItemData };
};
