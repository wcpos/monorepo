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

type FeeLine = import('@wcpos/query').OrderFeeLine;

interface FeeData {
	name: string;
	amount: string;
	percent: boolean;
	prices_include_tax: boolean;
	tax_class: string;
	tax_status: 'taxable' | 'none';
	meta_data: { key: string; value: unknown }[];
}

/**
 *
 */
export const useAddFee = () => {
	const { addItemToOrder, readCounting, readPriceCheck } = useAddItemToOrder();
	const t = useT();
	const cartConfig = useCartConfig();
	// Resolved at the press, not subscribed in render (current-order ledger 1).
	const { getCurrentOrderRecord } = useCurrentOrderActions();
	const reportEngineWarnings = useReportEngineWarnings();

	/**
	 * NOTE: be careful not to mutate the data object passed in, especially the meta_data array.
	 */
	const addFee = React.useCallback(
		async (data: FeeData): Promise<boolean> => {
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
						percent: data.percent,
						prices_include_tax: data.prices_include_tax,
					},
				});

				// The percent basis is an EXPLICIT input now. The retired hook reached for
				// `currentOrderRecord.getLatest()` in the middle of its own arithmetic; read
				// it once, here, so the lines the fee is a percentage OF are visible at the
				// call site rather than fetched from under it.
				const { line: newFeeLine, warnings } = calculateCartLine(
					{
						kind: 'fee',
						line: {
							name: data.name,
							tax_class: data.tax_class,
							tax_status: data.tax_status,
							meta_data,
						},
						cartLineItems: currentOrderRecord.getLatest().payload.line_items ?? [],
					},
					cartConfig
				);
				reportEngineWarnings(warnings, {
					orderId: currentOrderRecord.uuid,
					site: 'useAddFee',
				});

				// The engine speaks structural line types; this boundary writes back to the
				// DB document they came from.
				const added = await addItemToOrder('fee_lines', newFeeLine as FeeLine);
				// Only `null` (refused by the cart scope) is reported here: `false` and
				// `undefined` have already told the cashier.
				if (added === null) {
					reportCartFailure(orderLogger, 'Failed to add fee to cart', {
						toastTitle: t('pos.error_adding_fee_to_cart'),
						context: { feeName: data.name },
					});
				}
				if (!added) {
					return false;
				}

				// Log fee added success
				orderLogger.info(t('pos.fee_added', { feeName: data.name }), {
					context: {
						feeName: data.name,
						amount: data.amount,
						isPercent: data.percent,
						total: newFeeLine.total,
					},
				});
				return true;
			} catch (error) {
				reportCartFailure(orderLogger, 'Failed to add fee to cart', {
					toastTitle: t('pos.error_adding_fee_to_cart'),
					context: { feeName: data.name },
					error,
				});
				return false;
			}
		},
		[
			cartConfig,
			getCurrentOrderRecord,
			addItemToOrder,
			readCounting,
			readPriceCheck,
			reportEngineWarnings,
			t,
		]
	);

	return { addFee };
};
