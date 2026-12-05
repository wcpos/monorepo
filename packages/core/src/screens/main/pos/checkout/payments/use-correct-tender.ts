import * as React from 'react';

import { useOnlineStatus } from '@wcpos/hooks/use-online-status';
import type { OrderPaymentSummary, PaymentRow } from '@wcpos/order-math';
import { moneyCommandPoster, useQueryRuntime } from '@wcpos/query';
import type { EngineRecord } from '@wcpos/query';
import { getErrorMessage, getLogger } from '@wcpos/utils/logger';

import { useStoreSession } from '../../../../../contexts/app-state';
import { useT } from '../../../../../contexts/translations';
import { usePaymentMethods } from '../../../hooks/use-payment-methods';
import { useRestHttpClient } from '../../../hooks/use-rest-http-client';
import { correctionFailureMessage } from './correction-failure';

const logger = getLogger(['wcpos', 'pos', 'checkout', 'payments', 'correct']);

/**
 * Change a captured manual leg's tender: one `correct` money command through the poster (which
 * adds `command_id` and `revision`). Only the answer's order summary is mirrored, never R+: the
 * settle's pull brings R- and R+ together, so the ledger never holds R+ alone. Online only, and
 * only for an order the store has; never journaled for later.
 */
export function useCorrectTender(): (
	order: EngineRecord<'orders'>,
	paymentId: string,
	method: { id: string; title: string; reference?: string }
) => Promise<'done' | 'refused' | 'unconfirmed'> {
	const t = useT();
	const http = useRestHttpClient();
	const onlineStatus = useOnlineStatus();
	const manager = useQueryRuntime();
	const { storeDB } = useStoreSession();
	const { methods } = usePaymentMethods();

	return React.useCallback(
		async (order, paymentId, method) => {
			const orderId = (order.getLatest?.().payload ?? order.payload).id;
			const context = { orderUUID: order.uuid, orderId, paymentId, method: method.id };
			if (onlineStatus.status !== 'online-website-available' || !orderId) {
				logger.warn(t('orders.change_tender_offline'), { showToast: true, context });
				return 'refused';
			}
			const post = moneyCommandPoster({
				runtime: manager,
				storeDB,
				orderUuid: order.uuid,
				post: (url, body) => http.post(url, body),
			});
			try {
				const response = await post(`orders/${orderId}/payments/${paymentId}/correct`, {
					method_id: method.id,
					// #3651: an optional reference for a target that is not plain manual.
					...(typeof method.reference === 'string' && method.reference !== ''
						? { reference: method.reference }
						: {}),
				});
				const answer = response.data as { payment: PaymentRow; order: OrderPaymentSummary };
				// The store has changed the money: a failed mirror stays journaled and the pull fixes it.
				await post.mirror({ order: answer.order }).catch((error: unknown) =>
					logger.warn('Tender correction answered but not mirrored', {
						context: { ...context, error: getErrorMessage(error) },
					})
				);
				// A re-press re-sends the journaled first pick: the answer names the method that took it.
				const answered = answer.payment?.method_id ?? method.id;
				const title = methods.find(({ id }) => id === answered)?.title ?? answered;
				logger.success(t('orders.change_tender_done', { method: title }), {
					showToast: true,
					context,
				});
				return 'done';
			} catch (error) {
				const { refused, message } = correctionFailureMessage(error, t);
				// No code: its summary and action hint would replace these sentences in the toast.
				logger.warn(message, {
					toast: { title: refused ? message : t('orders.change_tender_unconfirmed') },
					showToast: true,
					context: { ...context, error: getErrorMessage(error) },
				});
				return refused ? 'refused' : 'unconfirmed';
			} finally {
				// A refusal settles too: its corrective refresh brings what the store holds.
				await post.settle().catch(() => undefined);
			}
		},
		[http, onlineStatus.status, manager, storeDB, t, methods]
	);
}
