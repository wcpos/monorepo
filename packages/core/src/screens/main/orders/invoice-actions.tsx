import * as React from 'react';

import type { FooterButton } from '@wcpos/components/dialog';
import { useOnlineStatus } from '@wcpos/hooks/use-online-status';
import type { AwaitingCustomerStamp } from '@wcpos/order-math';
import type { EngineRecord } from '@wcpos/query';
import { getErrorMessage, getLogger } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';

import { useT } from '../../../contexts/translations';
import { useExclusive } from '../hooks/use-exclusive';
import { useUserCapabilities } from '../hooks/use-user-capabilities';
import { setTenderMethod } from '../pos/checkout/checkout-mode';
import { useGatewayPayment } from '../pos/checkout/payments/use-gateway-payment';
import { useReopenOrder } from './use-reopen-order';

const logger = getLogger(['wcpos', 'orders', 'invoice']);

/**
 * Spec §4.3, after `sent`: *Send again* re-opens the order at this till with the gateway
 * already chosen, so the pane comes up on its helpers (a new attempt replaces the stamp's);
 * *Cancel invoice* names the attempt the store holds, and the order comes back pos-open.
 */
export function useInvoiceActions({
	order,
	stamp,
}: {
	order: EngineRecord<'orders'>;
	stamp: AwaitingCustomerStamp | null;
}) {
	const t = useT();
	const { reopen, reopening } = useReopenOrder(order);
	const gateway = useGatewayPayment();
	const online = useOnlineStatus().status === 'online-website-available';
	const { busy, exclusive } = useExclusive();
	const { caps } = useUserCapabilities();
	const runCancel = React.useCallback(async () => {
		if (!stamp) return;
		try {
			const outcome = await gateway.cancel(order, stamp);
			if (outcome.kind === 'refused') {
				logger.error(outcome.message, {
					code: ERROR_CODES.PAYMENT_GATEWAY_REFUSED,
					showToast: true,
					context: { orderId: order.uuid, method: stamp.method_id, refusal: outcome.code },
				});
				return;
			}
			// Answered, but the order is not open again: the invoice stands (it may have been paid),
			// whether or not the mirror landed.
			if (!outcome.reopened) {
				logger.warn(t('pos_checkout.invoice_not_cancelled'), {
					showToast: true,
					context: { orderId: order.uuid, method: stamp.method_id, status: outcome.order.status },
				});
				return;
			}
			logger.info(t('pos_checkout.invoice_cancelled'), {
				...(outcome.notMirrored ? {} : { showToast: true }),
				context: {
					orderId: order.uuid,
					type: 'checkout.cancelled',
					method: stamp.method_id,
					attemptId: stamp.attempt_id,
					voided: 0,
				},
			});
			if (outcome.notMirrored)
				logger.warn(t('pos_checkout.invoice_cancelled_not_synced'), {
					code: ERROR_CODES.PAYMENT_INVOICE_NOT_MIRRORED,
					showToast: true,
					toast: { title: t('pos_checkout.invoice_cancelled_not_synced') },
					context: {
						orderId: order.uuid,
						error: getErrorMessage(outcome.notMirrored.cause),
					},
				});
		} catch (error) {
			logger.error(t('pos_checkout.invoice_cancel_failed'), {
				code: ERROR_CODES.PAYMENT_UNEXPECTED,
				showToast: true,
				context: {
					orderId: order.uuid,
					error: error instanceof Error ? error.message : String(error),
				},
			});
		}
	}, [gateway, order, stamp, t]);
	const cancel = () => exclusive('cancel', runCancel);
	// Send again and Cancel invoice both reopen the sale: gone without reopen_woocommerce_pos_sales (§3).
	if (!stamp || !caps.canReopenSales) return { destructive: [], secondary: [] };
	return {
		destructive: [
			{
				label: t('pos_checkout.cancel_invoice'),
				testID: 'orders-cancel-invoice',
				disabled: busy || !online,
				loading: busy,
				onPress: () => void cancel(),
			},
		] satisfies FooterButton[],
		secondary: [
			{
				label: t('pos_checkout.send_again'),
				testID: 'orders-send-again',
				disabled: busy || reopening,
				loading: reopening,
				onPress: () => {
					setTenderMethod(order.uuid, stamp.method_id);
					void reopen();
				},
			},
		] satisfies FooterButton[],
	};
}
