import { awaitWriteOutcome, type EngineRecord } from '@wcpos/query';
import { pushRecord } from '@wcpos/query/mutations';
import { hasPendingLocalWork, type QueueRow, residentRevision } from '@wcpos/sync-engine';

import { readCouponContext } from '../hooks/use-coupon-context';
import { getOrderSaveState } from './checkout-mode';

import type { SaleContext } from './sale-completion';

/** Contract T3: a declared line's tender waits this long for a fresh ack, then refuses. */
export const STORE_CREDIT_ACK_BUDGET_MS = 5_000;
const failedPushes = new Map<string, string>();
const inFlightPushes = new Map<string, Promise<unknown>>();
export function forgetFailedStoreCreditPushes(): void {
	failedPushes.clear();
	inFlightPushes.clear();
}

export interface StoreCreditFacts {
	needsConnection: boolean;
	emptyCodes: string[];
}

export async function readStoreCreditFacts(
	ctx: { runtime: SaleContext['runtime']; storeCalculatedTypes: ReadonlySet<string> | undefined },
	record: EngineRecord<'orders'>,
	reachable: boolean
): Promise<StoreCreditFacts | null> {
	const { storeCalculatedTypes } = ctx;
	if (!storeCalculatedTypes?.size) return null;
	const couponLines = (record.getLatest().payload.coupon_lines ?? []).filter(
		(line): line is typeof line & { code: string } =>
			typeof line.code === 'string' && line.code !== ''
	);
	if (!couponLines.length) return null;
	const { storeCalculated } = await readCouponContext(ctx.runtime, {
		lineItems: [],
		couponLines,
		storeCalculatedTypes,
	});
	const declared = new Set(
		couponLines.map((line) => line.code.toLowerCase()).filter((code) => storeCalculated.has(code))
	);
	if (!declared.size) return null;
	const save = getOrderSaveState(record.uuid);
	const needsConnection = { needsConnection: true, emptyCodes: [] };
	if (!reachable || save?.kind === 'queued-offline' || save?.kind === 'rejected')
		return needsConnection;
	const fresh = () => {
		const latest = record.getLatest();
		return !hasPendingLocalWork(latest) && residentRevision(latest).holdsDocument();
	};
	if (save?.kind === 'saving' || !fresh()) {
		const revision = JSON.stringify(record.getLatest().payload);
		if (failedPushes.get(record.uuid) === revision) return needsConnection;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const pending = record.getLatest().local?.pendingMutationIds ?? [];
			const deadline = Date.now() + STORE_CREDIT_ACK_BUDGET_MS;
			const budget = new Promise<never>((_, reject) => {
				timer = setTimeout(reject, STORE_CREDIT_ACK_BUDGET_MS);
			});
			// Push once per revision. A held hint isn't explicit and never drains by itself.
			let wait = inFlightPushes.get(record.uuid);
			if (pending.length) {
				if (inFlightPushes.has(record.uuid)) {
					// Our push is an explicit row: it releases the record's whole chain, so the tail settles.
					wait = awaitWriteOutcome(ctx.runtime.engine, pending[pending.length - 1], {
						timeoutMs: Math.max(0, deadline - Date.now()),
					});
				} else {
					let unsubscribe: (() => void) | undefined;
					// Null, onError or a thrown subscribe mean no known explicit row: push instead.
					const snapshot = new Promise<readonly QueueRow[] | null>((resolve, reject) => {
						unsubscribe = ctx.runtime.engine.queueRows$(resolve, reject);
					}).catch(() => null);
					const rows = await Promise.race([snapshot, budget]).finally(() => unsubscribe?.());
					if (
						rows?.some(
							(row) =>
								row.collectionName === 'orders' &&
								row.recordId === record.uuid &&
								row.explicit === true &&
								(row.status === 'pending' || row.status === 'claimed')
						)
					) {
						wait = awaitWriteOutcome(ctx.runtime.engine, pending[pending.length - 1], {
							timeoutMs: Math.max(0, deadline - Date.now()),
						});
					}
				}
			}
			if (!wait) {
				const push = pushRecord(ctx.runtime, record);
				inFlightPushes.set(record.uuid, push);
				void push
					.catch(() => failedPushes.set(record.uuid, revision))
					.finally(() => {
						if (inFlightPushes.get(record.uuid) === push) inFlightPushes.delete(record.uuid);
					});
				wait = push;
			}
			await Promise.race([wait, budget]);
		} catch {
			return needsConnection;
		} finally {
			clearTimeout(timer);
		}
		if (!fresh()) return needsConnection;
	}
	const emptyCodes = (record.getLatest().payload.coupon_lines ?? []).flatMap((line) =>
		line.code &&
		declared.has(line.code.toLowerCase()) &&
		Number(line.discount) + Number(line.discount_tax) === 0
			? [line.code]
			: []
	);
	return { needsConnection: false, emptyCodes };
}
