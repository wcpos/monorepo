import * as React from 'react';

import { calculateCartLine } from '@wcpos/order-math';
import { POS_META_KEYS } from '@wcpos/sync-core';
import { getLogger } from '@wcpos/utils/logger';

import { reportCartFailure } from './cart-failure';
import { useAddItemToOrder } from './use-add-item-to-order';
import { showCountingNotice, showPriceCheckNotice } from './use-add-product';
import { useCartConfig } from './use-cart-config';
import { useT } from '../../../../contexts/translations';
import { useCurrentOrderActions } from '../contexts/current-order';
import { useReportEngineWarnings } from '../contexts/order-engine-warnings';

const cartLogger = getLogger(['wcpos', 'pos', 'cart']);

type ShippingLine = import('@wcpos/query').OrderShippingLine;

/**
 * No `tax_class`: WooCommerce has no per-line shipping tax class, so the POS does not
 * author one. The class comes from the store's `shipping_tax_class` setting, which the
 * engine reads off `cartConfig`. See `extractShippingLineData` in @wcpos/order-math.
 */
interface ShippingData {
	method_title: string;
	method_id: string;
	amount: string;
	prices_include_tax: boolean;
	tax_status: 'taxable' | 'none';
	meta_data?: { key: string; value: unknown }[];
}

/**
 *
 */
export const useAddShipping = () => {
	const { addItemToOrder, readCounting, readPriceCheck } = useAddItemToOrder();
	const t = useT();
	const cartConfig = useCartConfig();
	// Resolved at the press, not subscribed in render (current-order ledger 1).
	const { getCurrentOrderRecord } = useCurrentOrderActions();
	const reportEngineWarnings = useReportEngineWarnings();

	/**
	 * NOTE: be careful not to mutate the data object passed in, especially the meta_data array.
	 */
	const addShipping = React.useCallback(
		async (data: ShippingData): Promise<boolean> => {
			if (await readCounting()) {
				showCountingNotice(t);
				return false;
			}
			const priceCheck = await readPriceCheck();
			if (priceCheck) {
				showPriceCheckNotice(t, priceCheck);
				return false;
			}
			const currentOrderRecord = getCurrentOrderRecord();
			const orderLogger = cartLogger.with({
				orderUUID: currentOrderRecord.uuid,
				orderID: currentOrderRecord.payload.id,
				orderNumber: currentOrderRecord.payload.number,
			});
			try {
				const meta_data = Array.isArray(data.meta_data) ? [...data.meta_data] : [];

				meta_data.push({
					key: POS_META_KEYS.posData,
					value: {
						amount: data.amount,
						prices_include_tax: data.prices_include_tax,
						tax_status: data.tax_status,
					},
				});

				const { line: newShippingLine, warnings } = calculateCartLine(
					{
						kind: 'shipping',
						line: {
							method_title: data.method_title,
							method_id: data.method_id,
							meta_data,
						},
						cartLineItems: currentOrderRecord.getLatest().payload.line_items ?? [],
					},
					cartConfig
				);
				reportEngineWarnings(warnings, {
					orderId: currentOrderRecord.uuid,
					site: 'useAddShipping',
				});

				// The engine speaks structural line types; this boundary writes back to the
				// DB document they came from.
				const added = await addItemToOrder('shipping_lines', newShippingLine as ShippingLine);
				// Only `null` (refused by the cart scope) is reported here: `false` and
				// `undefined` have already told the cashier.
				if (added === null) {
					reportCartFailure(orderLogger, 'Failed to add shipping to cart', {
						toastTitle: t('pos.error_adding_shipping_to_cart'),
						context: {
							methodTitle: data.method_title,
							methodId: data.method_id,
						},
					});
				}
				if (!added) {
					return false;
				}

				// Log shipping added success
				orderLogger.info(t('pos.shipping_added', { methodTitle: data.method_title }), {
					context: {
						methodTitle: data.method_title,
						methodId: data.method_id,
						amount: data.amount,
						total: newShippingLine.total,
					},
				});
				return true;
			} catch (error) {
				reportCartFailure(orderLogger, 'Failed to add shipping to cart', {
					toastTitle: t('pos.error_adding_shipping_to_cart'),
					context: {
						methodTitle: data.method_title,
						methodId: data.method_id,
					},
					error,
				});
				return false;
			}
		},
		[
			addItemToOrder,
			cartConfig,
			getCurrentOrderRecord,
			readCounting,
			readPriceCheck,
			reportEngineWarnings,
			t,
		]
	);

	return { addShipping };
};
