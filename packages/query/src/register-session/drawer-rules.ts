import { readCompletions, readLedger, toMinor } from '@wcpos/order-math';
import { isClosedOrderStatus, POS_META_KEYS } from '@wcpos/sync-core';
import { hasPendingLocalWork } from '@wcpos/sync-engine';

import { afterBaseline } from './baseline';

import type { ClosureOrder } from './session-store';

type SessionRef = {
	id: string;
	sync_status: string;
	closure_id?: string | null;
	sync_error?: string | null;
};
type ClosureRef = { id: string; sync_status: string };

export type ClosureIncomplete = {
	// Waiting reasons (sale and payment) never count a try and are never final.
	reason: 'no_answer' | 'missing' | 'sale' | 'payment';
	order_ids: number[];
	refund_ids: number[];
	ledger_row_ids: string[];
	/** Tries made to complete it since the close. */
	tries: number;
	/** ISO time of the next try; null is due at once. */
	next_try_at: string | null;
	/** Out of tries: sent as it stands, and it keeps this mark. */
	final: boolean;
};

/** The closure's mark, or null when its figures are complete. */
export const closureIncomplete = (
	closure: { breakdowns?: Record<string, unknown> } | null | undefined
): ClosureIncomplete | null =>
	(closure?.breakdowns?.incomplete as ClosureIncomplete | undefined) ?? null;

/** Made before this till had read the store's totals: its running total is not checked (#4420). */
export const closureTotalsUnread = (closure: Parameters<typeof closureIncomplete>[0]): boolean =>
	closure?.breakdowns?.totals_unread === true;

export type ReleasedPayment = {
	command_id: string;
	kind: 'payment' | 'change';
	payment_id: string | null;
	order_uuid: string;
	order_number: string;
	amount: string | null;
	currency: string;
	counted: boolean;
	released_by: number;
	released_by_name: string;
	released_at: string;
};

export const closureReleased = (row: Parameters<typeof closureIncomplete>[0]): ReleasedPayment[] =>
	(row?.breakdowns?.released as ReleasedPayment[] | undefined) ?? [];

/** An unsent closure still waiting for records. */
export const closureHeld = (
	closure: { sync_status: string; breakdowns?: Record<string, unknown> } | null | undefined
): boolean => closure?.sync_status === 'pending' && closureIncomplete(closure)?.final === false;

/** A closure the store has not taken: neither accepted (`synced`) nor already on file there. */
export const unaccepted = (closure: { sync_status: string } | null | undefined) =>
	!!closure && !['synced', 'superseded'].includes(closure.sync_status);

type FiledClosure = { closed_at?: string; counted?: Readonly<Record<string, string>> | null };
/** Is the store's closure of this id the till's own? Another device can close the same session (#4482).
 *  Both are compared: two devices can count the same, or close in the same second. */
export function ownClosure(
	closure: FiledClosure,
	server: FiledClosure & { closed_at_gmt?: string | null; till_closed_at_gmt?: string | null }
): boolean {
	const [mine, theirs] = [closure.counted, server.counted];
	const differs = (tender: string) => toMinor(mine?.[tender], 4) !== toMinor(theirs?.[tender], 4);
	if (mine && theirs && Object.keys({ ...mine, ...theirs }).some(differs)) return false;
	const second = (time?: string | null) => time?.slice(0, 19).replace(' ', 'T');
	const closed = second(closure.closed_at);
	const filed = second(server.till_closed_at_gmt ?? server.closed_at_gmt);
	return !closed || !filed || closed === filed;
}

/** The marker a set-aside row carries (#3753): kept on the device, never sent again. */
export const SESSION_SET_ASIDE = 'set_aside:wcpos_session_not_found';
export const SESSION_JOINED = 'joined:wcpos_session_already_open';
export const sessionJoined = (row: { sync_error?: string | null }) =>
	row.sync_error === SESSION_JOINED;
const setAside = (row: { sync_error?: string | null }) => row.sync_error === SESSION_SET_ASIDE;
/** The store answered 404 for the session (#3753): no retry will ever land; set it aside. */
export const sessionUnreachable = (row: { sync_status: string; sync_error?: string | null }) =>
	row.sync_status === 'failed' && row.sync_error === 'wcpos_session_not_found';

/** A closed session whose count is written (an interrupted close): closing again uses it (POS-30F). */
export const countRecorded = (
	session:
		| { status?: string; sync_status?: string; counted?: Readonly<{ cash?: unknown }> | null }
		| null
		| undefined
) =>
	session?.status === 'closed' &&
	session.sync_status !== 'failed' &&
	typeof session.counted?.cash === 'string';

/**
 * The register's current session. Recover only a close this till made and never got
 * acknowledged whose closure write was interrupted (closure_id stamped, no local closure row);
 * imported closed history is synced and is never current, and a written closure needs no current
 * session. #2016, the one exception: a refused close is not history until the store has accepted
 * it or the cashier has abandoned it, so a refused (`failed`) close stays current. So does a
 * session whose status POST was refused while its closure is unaccepted (a refused abandon), at
 * whatever status it holds, until the next refresh. A set-aside session (#3753) is history.
 * A session the store answered 404 for stays current, so its one way out, Set aside, is offered.
 */
export function currentSession<T extends SessionRef>(
	all: { active: readonly T[]; closed: readonly T[] },
	closures: readonly ClosureRef[]
): T | null {
	const rows = {
		active: all.active.filter((row) => !setAside(row)),
		closed: all.closed.filter((row) => !setAside(row)),
	};
	const unacceptedClosure = (id: string) => unaccepted(closures.find((row) => row.id === id));
	return (
		rows.active.find((row) => row.sync_status !== 'failed') ??
		rows.active.find(
			(row) =>
				row.sync_status === 'failed' && (unacceptedClosure(row.id) || sessionUnreachable(row))
		) ??
		rows.closed.find(
			(row) =>
				row.closure_id === row.id &&
				row.sync_status !== 'synced' &&
				(!closures.some((closure) => closure.id === row.id) ||
					(row.sync_status === 'failed' && unacceptedClosure(row.id)))
		) ??
		null
	);
}

/** A session order carries the session stamp or a ledger row from the session. */
export function isSessionOrder(
	order: { payload: { meta_data?: Parameters<typeof readLedger>[0] } },
	sessionId: string
) {
	return (
		!!order.payload.meta_data?.some(
			({ key, value }: { key?: string; value?: unknown }) =>
				key === POS_META_KEYS.session && value === sessionId
		) || readLedger(order.payload.meta_data).some((row) => row.session_id === sessionId)
	);
}

/** Include session orders and sales last completed here without a subsequent reopening. */
export function isSessionSale(order: Parameters<typeof isSessionOrder>[0], sessionId: string) {
	if (isSessionOrder(order, sessionId)) return true;
	const history = readCompletions(order.payload.meta_data);
	const last = history[history.length - 1];
	return last?.session === sessionId && !last.reopened_at_gmt;
}

const WOO_PAID_STATUSES = ['processing', 'completed'];

/** A held or custom status alone cannot prove payment. Captures covering the total can. */
const completed = ({ date_paid_gmt, status, total, meta_data }: ClosureOrder['payload']) => {
	if (date_paid_gmt || WOO_PAID_STATUSES.includes(status ?? '')) return true;
	if (!isClosedOrderStatus(status) && status !== 'trash') return false;
	const due = toMinor(total, 4);
	const captured = readLedger(meta_data)
		.filter((row) => row.status === 'captured')
		.reduce((sum, row) => sum + toMinor(row.amount, 4), 0);
	return due > 0 && captured >= due;
};

/** Count each completion here, or one sale here for the last captured payment without history. */
export function saleCount(payload: ClosureOrder['payload'], sessionId: string): number {
	const history = readCompletions(payload.meta_data);
	if (history.length) return history.filter((c) => c.session === sessionId).length;
	return saleSession(payload) === sessionId ? 1 : 0;
}

/** The last completion that names a session. One without a session takes the sale from nobody. */
export const lastNamedCompletion = (history: ReturnType<typeof readCompletions>) =>
	history.findLast(
		(entry): entry is typeof entry & { session: string } => typeof entry.session === 'string'
	);

/** Sale facts follow the last completion that names a session or, without history, the last captured payment. */
export function saleSession(payload: ClosureOrder['payload']): string | null {
	const history = readCompletions(payload.meta_data);
	if (history.length) return lastNamedCompletion(history)?.session ?? null;
	if (!completed(payload)) return null;
	const captured = readLedger(payload.meta_data).filter(
		(row) => row.status === 'captured' && row.entry !== 'tender_correction'
	);
	if (!captured.length) return null;
	const latest = captured.reduce((last, row) =>
		afterBaseline(last.created_at_gmt, row.created_at_gmt) ? last : row
	);
	return latest.session_id ?? null;
}

/** A movement still in the drawer: not a reversal row, and no reversal names it. */
export function isLiveMovement(
	row: { id: string; type: string; voided_by?: string | null },
	movements: readonly { voids?: string | null }[]
) {
	return (
		row.type !== 'void' && !row.voided_by && !movements.some((entry) => entry.voids === row.id)
	);
}

/** Of one session's movements, the cash the store refused (#3271). A no-sale moves no cash. */
export const refusedCashOf = <T extends { sync_status: string; amount?: string | null }>(
	movements: readonly T[]
) => movements.filter((row) => row.sync_status === 'failed' && Number(row.amount) > 0);

/** A movement the server has not accepted: on its way, or refused (#3271). */
export const isUnsyncedMovement = (row: { sync_status: string }) =>
	row.sync_status === 'pending' || row.sync_status === 'failed';

/** The closure row's unsynced count; a held retry (#3304) is `failed` until rewritten: unsynced. */
export function unsyncedCount(
	session: { sync_status: string },
	orders: readonly unknown[],
	movements: readonly { sync_status: string }[]
) {
	return (
		orders.filter(hasPendingLocalWork).length +
		movements.filter(isUnsyncedMovement).length +
		(['pending', 'failed'].includes(session.sync_status) ? 1 : 0)
	);
}
