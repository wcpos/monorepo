import { serverOwnsMoney } from '@wcpos/order-math';
import { awaitWriteOutcome, type EngineRecord, readVetoAnswer } from '@wcpos/query';
import { pushRecord } from '@wcpos/query/mutations';
import { hasPendingLocalWork, residentRevision } from '@wcpos/sync-engine';

import { readCouponContext } from '../hooks/use-coupon-context';
import { getOrderSaveState } from './checkout-mode';

import type { SaleContext } from './sale-completion';

/** Contract T3: a declared line's tender waits this long for a fresh ack, then refuses. */
export const STORE_CREDIT_ACK_BUDGET_MS = 5_000;
const failedPushes = new Map<string, string>();
export function forgetFailedStoreCreditPushes(): void {
	failedPushes.clear();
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
	const pending = record.getLatest().local?.pendingMutationIds;
	if (Array.isArray(pending) && pending.length) {
		const outcome = await awaitWriteOutcome(ctx.runtime.engine, pending[pending.length - 1], {
			timeoutMs: STORE_CREDIT_ACK_BUDGET_MS,
		}).catch(() => null);
		if (!outcome || !fresh()) return needsConnection;
	} else if (save?.kind === 'saving' || !fresh()) {
		const revision = JSON.stringify(record.getLatest().payload);
		if (failedPushes.get(record.uuid) === revision) return needsConnection;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const push = pushRecord(ctx.runtime, record);
			void push.catch(() => failedPushes.set(record.uuid, revision));
			await Promise.race([
				push,
				new Promise<never>((_, reject) => {
					timer = setTimeout(reject, STORE_CREDIT_ACK_BUDGET_MS);
				}),
			]);
		} catch {
			return needsConnection;
		} finally {
			clearTimeout(timer);
		}
		if (!fresh()) return needsConnection;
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
		serverOwnsMoney(latest.payload.meta_data) &&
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
