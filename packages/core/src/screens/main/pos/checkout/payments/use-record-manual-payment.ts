import * as React from 'react';

import cloneDeep from 'lodash/cloneDeep';
import { firstValueFrom } from 'rxjs';

import { requestStateManager } from '@wcpos/hooks/use-http-client';
import { moneyCommandPoster, useDocField, useQueryRuntime } from '@wcpos/query';
import { getLogger } from '@wcpos/utils/logger';
import {
	type PaymentMethodDescriptor,
	readLedger,
	readOrderPayments,
	samePaymentId,
} from '@wcpos/order-math';
import { observeTakenOffline, readAwaitingAnswer } from '@wcpos/query/store-local';
import type { EngineRecord } from '@wcpos/query';

import { useStoreSession } from '../../../../../contexts/app-state';
import { useT } from '../../../../../contexts/translations';
import { mirrorAnswer } from '../../commands/land-answer';
import { useOrderLedgerWrite } from '../../commands/use-order-ledger-write';
import { usePaymentMethods } from '../../../hooks/use-payment-methods';
import { useRestHttpClient } from '../../../hooks/use-rest-http-client';
import { completionMetaFor, manualPressMeta, persistSaleProvenance } from '../sale-completion';
import { commandProvenance } from '../provenance/command-provenance';
import { useSaleContext } from '../hooks/use-sale-context';
import { recordFailure, sayMoneyReport } from '../money-outcome';
import { raisePaymentRefusal } from './payment-refusal-attention';
import { awaitAwake, recordManualPayment } from './record-manual-payment';
import { withTakenOffline } from './taken-offline';

import type { RecordManualPaymentInput, RecordManualPaymentOutcome } from './record-manual-payment';

const logger = getLogger(['wcpos', 'payments']);

/**
 * Wire `recordManualPayment` to the till: REST client, cashier/store
 * identity, the local-mutation seam (offline rows ride the order write) and the
 * resident-only patch (online rows mirror the server's copy).
 *
 * A refused row raises a needs-attention entry through the log ledger: the Store
 * health attention list is DERIVED from `sync.record` rows with a failed outcome
 * (`logs-logic.ts` `deriveStuckRecords`), and shows `context.reason` as its line —
 * so the cashier-readable sentence goes there, the machine reason beside it. The same sentence is
 * kept as the Orders screen's needs-attention row, which outlives the session's logs.
 */
export function useRecordManualPayment(): (
	order: EngineRecord<'orders'>,
	method: PaymentMethodDescriptor,
	input: RecordManualPaymentInput & {
		/** The ids the tender gates stamped: every manual leg passes the gates before it is written. */
		session: { registerId: string | null; sessionId: string | null };
	}
) => Promise<RecordManualPaymentOutcome> {
	const http = useRestHttpClient();
	const ctx = useSaleContext();
	const { methods } = usePaymentMethods();
	const { wpCredentials, store, storeDB } = useStoreSession();
	// The latest store document, not the session's snapshot (see use-tender-flow).
	const storeCurrency = useDocField(store, (value) => value.currency) ?? '';
	const storeDecimals = useDocField(store, (value) => value.price_num_decimals) ?? 2;
	const { stampCompletion } = useOrderLedgerWrite();
	const manager = useQueryRuntime();
	const t = useT();

	return React.useCallback(
		async (order, method, input) => {
			const { registerId, sessionId } = input.session;
			const payload = order.getLatest?.().payload ?? order.payload;
			// Taken offline, not answered yet: counted, ledger or not (`withTakenOffline`).
			const takenOffline = await firstValueFrom(observeTakenOffline(storeDB, order.uuid));
			const paymentOrder = {
				uuid: order.uuid,
				id: payload.id ?? null,
				number: payload.number,
				total: payload.total,
				// RxDB serves object fields as Proxies; the ledger helpers need plain data.
				meta_data: cloneDeep([...(withTakenOffline(payload.meta_data, takenOffline) ?? [])]),
			};
			let provenanceError: unknown;
			// A record is never approval-checked (the server re-checks the money): no approval.
			const post = moneyCommandPoster({
				runtime: manager,
				storeDB,
				orderUuid: order.uuid,
				post: (url, body) => http.post(url, body),
				provenance: (command) => commandProvenance(ctx, order, sessionId, command),
			});
			const facts = { sessionId, extraMeta: input.extraMeta };
			const mirror = mirrorAnswer({ ctx, order, poster: post, facts });
			const outcome = await recordManualPayment(paymentOrder, method, input, {
				post,
				journal: post.defer,
				awaitWake: () => awaitAwake(requestStateManager),
				// A sent online record whose row the ledger lacks, never answered. A record taken offline is
				// counted above, ledger or not: the press is the next leg and mints its own row.
				unansweredRecord: async () => {
					const awaiting = await readAwaitingAnswer(storeDB, order.uuid);
					const ledger = readLedger(
						withTakenOffline(order.getLatest().payload.meta_data, takenOffline)
					);
					const sent = awaiting.find(
						({ kind, row }) =>
							kind === 'record' && !ledger.some((r) => !!row && samePaymentId(r.id, row.id))
					);
					return sent?.row ?? null;
				},
				// Another sender settled this record (POS-31A): its answer is in the resident's ledger, so
				// the judge reads the resident's status and ledger-derived balance, as for its own 200.
				settledRecord: async (rowId) => {
					const latest = order.getLatest().payload;
					const view = readOrderPayments(latest, { dp: storeDecimals, methods });
					const found = view.rows.find((r) => samePaymentId(r.id, rowId));
					if (!found) return null;
					const summary = latest.status
						? {
								status: latest.status,
								total: String(latest.total ?? '0'),
								paid: view.paid,
								balance: view.balance,
								payment_method: view.payment_method ?? '',
								payment_method_title: view.payment_method_title,
							}
						: null;
					return { row: cloneDeep(found), status: latest.status ?? null, order: summary };
				},
				cashierId: wpCredentials.id ?? 0,
				storeId: store.id ? store.id : null,
				registerId,
				sessionId,
				persistProvenance: async ({ push }) => {
					try {
						const awaiting = await readAwaitingAnswer(storeDB, order.uuid);
						const latest = order.getLatest().payload;
						const extraMeta = manualPressMeta(latest, {
							...facts,
							owesAnswer: awaiting.length > 0,
						});
						// Offline the stamp is saved, not pushed: the deferred record's provenance is read
						// from it, and its re-send pushes it first (ADR 0040 Decided 1 rule 3).
						if (push)
							await persistSaleProvenance(ctx, {
								order,
								sessionId,
								online: true,
								extraMeta,
							});
						else {
							const meta = await completionMetaFor(ctx, cloneDeep(latest.meta_data ?? []), {
								...facts,
								extraMeta,
							});
							if (!(await stampCompletion(order, meta))) throw new Error('provenance_save_failed');
						}
					} catch (error) {
						// recordManualPayment turns this into its `provenance_save_failed` outcome;
						// the push itself reports nothing, so the cause is kept for that one report.
						provenanceError = error;
						throw error;
					}
					paymentOrder.meta_data = cloneDeep(order.getLatest().payload.meta_data ?? []);
				},
				// The order's own currency wins (see use-tender-flow); the store's only when it has none.
				currency: payload.currency || storeCurrency,
				dp: storeDecimals,
				methods,
				fetchOrderStatus: async () => {
					const response = await http.get(`orders/${paymentOrder.id}`);
					const status = (response?.data as { status?: unknown } | undefined)?.status;
					return typeof status === 'string' ? status : null;
				},
				mirror: ({ payment, status }, { accepted, local }) =>
					mirror({ payment, order: status ? ({ status } as never) : null, local }, { accepted }),
				raiseAttention: ({ row, order: summary, reason }) => {
					const { uuid: orderUuid, id: orderId, number: orderNumber } = paymentOrder;
					const facts = { row, order: summary, reason, methodTitle: method.title };
					void raisePaymentRefusal(storeDB, t, { ...facts, orderUuid, orderId, orderNumber });
				},
			});
			if (outcome.kind === 'failed' || outcome.kind === 'unknown')
				sayMoneyReport(logger, recordFailure(outcome, provenanceError, paymentOrder.id, t), {});
			// A definitive refusal: settle runs the forced refresh, so the till adopts the closed order.
			if (outcome.kind === 'refused' && outcome.reason === 'order_closed')
				await post.settle().catch(() => undefined);
			return outcome;
		},
		[
			ctx,
			http,
			wpCredentials.id,
			store,
			storeCurrency,
			storeDecimals,
			stampCompletion,
			manager,
			storeDB,
			methods,
			t,
		]
	);
}
