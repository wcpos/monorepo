import isEqual from 'lodash/isEqual';

import { fromMinor, isFailedPaymentStatus, readLedger, toMinor } from '@wcpos/order-math';
import type { EngineRecord } from '@wcpos/query';
import type { PayloadChanges } from '@wcpos/query/mutations';
import {
	pendingCompletions,
	readAwaitingAnswer,
	readJournaledRecordIds,
	type StoreLocalDatabase,
} from '@wcpos/query/store-local';

import { isPaidSale } from '../../../orders/paid-sale';
import { parsePosData } from '../../hooks/utils';

type Payload = EngineRecord<'orders'>['payload'];

/**
 * The sweep's write is explicit: nothing else pushes it, and an open cart's hold would keep the
 * fee the payment's pre-flight pushed on the store, with no money behind it, until the next press.
 */
const SWEEP_WRITE = { explicit: true } as const;

/**
 * The one answer to "may a sweep take rounding off now" (#4313), read in the order the money clears
 * them: the sale's attempt (journaled before its command is sent, ended once the sale is finished or
 * definitely refused), the commands owed an answer, the resident. Any still open: the store may hold
 * the sale paid. The write re-checks paid itself.
 */
export async function saleStillOpen(storeDB: StoreLocalDatabase, order: EngineRecord<'orders'>) {
	if ((await pendingCompletions(storeDB))[order.uuid]) return false;
	if ((await readAwaitingAnswer(storeDB, order.uuid)).length > 0) return false;
	return !isPaidSale(order.getLatest().payload);
}

/**
 * The one rounding cleanup (#66, #84), run after every settle: the press, a void and Try again.
 * A fee whose `payment_ref` names a leg with no live row comes back off, so the next tender (a
 * card) does not pay it: a voided or failed row (neither counts toward paid), or a row the ledger
 * never got that the journal no longer holds. A journaled record keeps its fee, because the
 * journal re-sends it at the rounded amount. A null ref belongs to a zero-balance sale and stays.
 * A synced fee leaves as a tombstone, and the stored total moves by the fee money alone (ADR 0032).
 */
export async function sweepDeadRounding(
	storeDB: StoreLocalDatabase,
	order: { uuid: string; payload: Payload; getLatest?: () => { payload: Payload } },
	dp: number,
	write: (resolve: PayloadChanges, options: typeof SWEEP_WRITE) => Promise<unknown>
): Promise<void> {
	const refOf = (fee: object) =>
		(parsePosData(fee)?.rounding as { payment_ref?: unknown } | undefined)?.payment_ref;
	// A fee written while the journal is read is a press's in flight: only one already here is judged.
	const judged = new Set((order.getLatest?.().payload ?? order.payload).fee_lines?.map(refOf));
	const kept = new Set(await readJournaledRecordIds(storeDB, order.uuid));
	const latest = order.getLatest?.().payload ?? order.payload;
	for (const { id, status } of readLedger(latest.meta_data ?? []))
		if (!isFailedPaymentStatus(status)) kept.add(id);
	let dropped = false;
	let droppedMinor = 0;
	const fee_lines = (latest.fee_lines ?? []).flatMap((fee) => {
		const ref = refOf(fee);
		if (fee.name == null || typeof ref !== 'string' || ref === '' || kept.has(ref)) return [fee];
		if (!judged.has(ref)) return [fee];
		dropped = true;
		droppedMinor += toMinor(fee.total, dp) + toMinor(fee.total_tax, dp);
		return fee.id ? [{ ...fee, name: null }] : [];
	});
	const changes = { fee_lines, total: fromMinor(toMinor(latest.total, dp) - droppedMinor, dp) };
	// Resolved on the order as it is at the write: one adopted paid since, or whose fees or total
	// moved since they were read, is left as it is (CodeRabbit on #4313).
	const unchanged = (now: Payload) =>
		isEqual(now.fee_lines, latest.fee_lines) && now.total === latest.total && !isPaidSale(now);
	if (dropped) await write((now) => (unchanged(now as Payload) ? changes : {}), SWEEP_WRITE);
}
