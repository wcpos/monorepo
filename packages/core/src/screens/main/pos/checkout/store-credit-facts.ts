import { awaitWriteOutcome, type EngineRecord, readVetoAnswer } from '@wcpos/query';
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

/** T3's freshness: no pending local work, and the resident is adopted whole under its revision. */
export const isStoreAnswer = (latest: unknown) =>
	!hasPendingLocalWork(latest) && residentRevision(latest as { sync?: unknown }).holdsDocument();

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
		return isStoreAnswer(latest);
	};
	if (save?.kind === 'saving' || !fresh()) {
		const revision = JSON.stringify(record.getLatest().payload);
		if (failedPushes.get(record.uuid) === revision) return needsConnection;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const deadline = Date.now() + STORE_CREDIT_ACK_BUDGET_MS;
			const budget = new Promise<never>((_, reject) => {
				timer = setTimeout(reject, STORE_CREDIT_ACK_BUDGET_MS);
			});
			const waited = new Set<string>();
			// Wait on an explicit row or our push, never the tail: a held hint cannot release itself.
			while (true) {
				let wait = inFlightPushes.get(record.uuid);
				let ownPush = wait !== undefined;
				if (!wait) {
					let unsubscribe: (() => void) | undefined;
					const snapshot = new Promise<readonly QueueRow[] | null>((resolve, reject) => {
						unsubscribe = ctx.runtime.engine.queueRows$(resolve, reject);
					}).catch(() => null);
					const rows = await Promise.race([snapshot, budget]).finally(() => unsubscribe?.());
					const explicit = rows?.findLast(
						(row) =>
							row.collectionName === 'orders' &&
							row.recordId === record.uuid &&
							row.explicit === true &&
							(row.status === 'pending' || row.status === 'claimed') &&
							!waited.has(row.mutationId)
					);
					if (explicit) {
						waited.add(explicit.mutationId);
						wait = awaitWriteOutcome(ctx.runtime.engine, explicit.mutationId, {
							timeoutMs: Math.max(0, deadline - Date.now()),
						});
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
					ownPush = true;
					wait = push;
				}
				await Promise.race([wait, budget]);
				if (fresh()) break;
				if (ownPush) return needsConnection;
			}
		} catch {
			return needsConnection;
		} finally {
			clearTimeout(timer);
		}
	}
	const latest = record.getLatest();
	const answer = readVetoAnswer(record.uuid);
	const detail = answer?.detail;
	const credit =
		detail && typeof detail === 'object'
			? (detail as { store_credit?: Record<string, unknown> }).store_credit
			: undefined;
	const amount = credit?.applied_now;
	const vetoCode =
		answer &&
		answer.revision === residentRevision(latest).revision &&
		typeof credit?.code === 'string' &&
		(typeof amount === 'number' || (typeof amount === 'string' && amount.trim() !== '')) &&
		Number(amount) === 0
			? credit.code.toLowerCase()
			: null;
	const emptyCodes = (latest.payload.coupon_lines ?? []).flatMap((line) =>
		line.code &&
		declared.has(line.code.toLowerCase()) &&
		line.code.toLowerCase() !== vetoCode &&
		Number(line.discount) + Number(line.discount_tax) === 0
			? [line.code]
			: []
	);
	return { needsConnection: false, emptyCodes };
}
