import { deepEqual } from 'rxdb/plugins/utils';
import { filter, firstValueFrom } from 'rxjs';

import type { SiteDocument } from '@wcpos/database';
import { toMinor } from '@wcpos/order-math';
import type { RxdbSyncEngine } from '@wcpos/sync-engine';
import { getLogger } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';

import { recordRegisterFact } from './audit';
import { closureWait, readOrderWaits, waitingMark } from './closure-wait';
import {
	closureHeld,
	type ClosureIncomplete,
	closureIncomplete,
	closureReleased,
	countRecorded,
	isLiveMovement,
	isSessionSale,
} from './drawer-rules';
import { asOneSession, joinedSessions } from './joined';
import {
	ClosureReleaseError,
	countedPayment,
	releasedOrder,
	type ReleaseItem,
	releaseItems,
	releaseLedgerRows,
} from './release';
import { adoptMovementRow } from './queue';
import { recordLiveSession } from './register-document';
import { settleSessionAccounting } from './reads';
import { fetchSessionRecords, missingSessionRecords, withTrashed } from './session-records';
import {
	closeSession,
	RegisterSessionRequiredError,
	requeueClose,
	writeClosure,
} from './session-store';
import { registerCollections } from './store-database';
import { engineCollection } from '../records/engine-collection';
import { observeSiteCredentials, PENDING_USER_DB_READ } from '../user-db/reads';

import type { CountContext } from './count';
import type { SessionHttp } from './queue';
import type { ReadonlySiteRecord } from '../user-db/records';

const logger = getLogger(['wcpos', 'registerSession']);
// The first try is immediate, so five tries span 18 minutes.
const COMPLETE_WAITS_MS = [60_000, 120_000, 300_000, 600_000];

export type CloseContext = CountContext & {
	engine: RxdbSyncEngine;
	http: SessionHttp;
	/** Its credentials name the closure's cashiers; the signed-in user's own record names the closer. */
	site: ReadonlySiteRecord | SiteDocument;
	credentials: { id?: number; display_name?: string };
	timezone: string;
	registerName: string;
};
export type RegisterCount = Omit<
	Parameters<typeof closeSession>[2],
	'closedBy' | 'timezone' | 'counted'
> & { counted: { cash: string } & Record<string, string> };
/** The closure, and the count a reused session kept when the one entered now differs (POS-30F). */
export type CloseResult = {
	closure: Awaited<ReturnType<typeof writeClosure>>;
	kept: Record<string, string> | null;
};

/**
 * The kept figure of each tender the entered count differs on, in minor units ('100' is '100.00',
 * and a tender one side lacks is zero); `null` when none differs.
 */
function keptTenders(
	kept: Readonly<Record<string, string>>,
	entered: Readonly<Record<string, string>>
) {
	const differing = [...new Set([...Object.keys(kept), ...Object.keys(entered)])]
		.filter((method) => toMinor(kept[method], 4) !== toMinor(entered[method], 4))
		.map((method): [string, string] => [method, kept[method] ?? '0']);
	return differing.length ? Object.fromEntries(differing) : null;
}

// Two closes of one session never run side by side (#3531 review), a recovery during a manual close
// or a manual close during a recovery: a second close would rewrite the closure, drop its receipt
// snapshot and record the close twice, so it joins the running one (and the bridge skips it).
const closing = new Map<string, Promise<CloseResult>>();
/** Whether `closeRegister` is still running for this session, on this device. */
export const isCloseInFlight = (sessionId: string) => closing.has(sessionId);

/**
 * Close the register, whole: the status transition, the wait for the session's accounting, the
 * closure (its expected figures derived once, by `writeClosure`), a refused close's requeue, the
 * device's live copy and the audit fact.
 */
export function closeRegister(
	ctx: CloseContext,
	sessionId: string,
	count: RegisterCount
): Promise<CloseResult> {
	// A close already running is joined, its count kept (both take the recorded count here).
	const running = closing.get(sessionId);
	if (running) return running;
	const run = closeOnce(ctx, sessionId, count).finally(() => {
		if (closing.get(sessionId) === run) closing.delete(sessionId);
	});
	closing.set(sessionId, run);
	return run;
}

export async function releaseClosure(ctx: CloseContext, sessionId: string, shown: ReleaseItem[]) {
	while (closing.has(sessionId)) await closing.get(sessionId)!.catch(() => undefined);
	const run = closeOnce(ctx, sessionId, undefined, shown).finally(() => {
		closing.delete(sessionId);
	});
	closing.set(sessionId, run);
	return run;
}

async function closeOnce(
	ctx: CloseContext,
	sessionId: string,
	count?: RegisterCount,
	shown?: ReleaseItem[]
): Promise<CloseResult> {
	const { storeDB, userDB, siteUuid, credentials } = ctx;
	// The scope whose orders this close reads; a store switch mid-close must not write its closure.
	const active = ctx.engine.active();
	const scope = active?.scopeId ?? null;
	const current = await registerCollections(storeDB).register_sessions.findOne(sessionId).exec();
	if (shown && !current) throw new ClosureReleaseError('changed');
	if (!current) throw new RegisterSessionRequiredError();
	// A retry of a refused close (#3304) closes again, so a corrected count reaches the status
	// POST; closeSession holds it out of the outbox until the closure below is rewritten.
	// A kept count without cash closes again like a fresh close: the row and the closure both take
	// the entered count, never a cash figure nobody counted.
	const reused = countRecorded(current);
	const written = await registerCollections(storeDB).closures.findOne(sessionId).exec();
	const completing = reused && closureHeld(written);
	if (shown && !completing) throw new ClosureReleaseError('changed');
	count ??= { counted: current.counted as RegisterCount['counted'] };
	let released = closureReleased(written);
	const savedName = completing && written?.breakdowns.register_name;
	const closed = reused
		? current
		: await closeSession(storeDB, sessionId, {
				...count,
				closedBy: credentials.id,
				timezone: ctx.timezone,
			});
	// The store refuses a closure whose count differs from the closed session's (POS-30F).
	const own = reused ? closed.counted : null;
	const tenders = own ?? count.counted;
	const kept = own ? keptTenders(own, count.counted) : null;
	const orders = engineCollection(active?.database, 'orders');
	const before = await readOrderWaits(active?.database, storeDB);
	if (completing && written) {
		const residents = await Promise.all(
			written.order_ids.map((id) => orders?.findOne(id).exec() ?? null)
		);
		const reason = closureWait(written.order_ids, residents, released, before);
		if (shown && reason !== 'payment') throw new ClosureReleaseError('changed');
		if (reason && !shown) {
			const previous = closureIncomplete(written);
			const closure =
				previous?.reason === reason
					? written
					: await written.incrementalModify(({ receipt_snapshot: _snapshot, ...current }) => ({
							...current,
							breakdowns: { ...current.breakdowns, incomplete: waitingMark(reason, previous) },
						}));
			return { closure, kept };
		}
	}
	const cashiers: { id?: number; display_name?: string }[] = await firstValueFrom(
		observeSiteCredentials(ctx.site).pipe(filter((value) => value !== PENDING_USER_DB_READ))
	);
	const actorName = (id: number | null | undefined) =>
		(id === credentials.id ? credentials : cashiers.find((row) => row.id === id))?.display_name ??
		'';
	const listing = await fetchSessionRecords(ctx.engine, ctx.http, closed, scope, !!shown);
	if (shown && !listing) throw new ClosureReleaseError('no_answer');
	const ledgerRows =
		shown && listing
			? await releaseLedgerRows(ctx, closed, scope, written!.order_ids, before, listing)
			: listing?.ledgerRows;
	const trashedOrderIds = listing?.trashed.orders.map(({ payload }) => payload.id!);
	let missing = listing && (await missingSessionRecords(ctx.engine, listing));
	// With no answer, the joined tills already known: the cashier counted against a drawer with them.
	const joined = listing?.joined ?? joinedSessions.value.get(sessionId) ?? [];
	const settle = () => settleSessionAccounting(ctx.engine, closed, trashedOrderIds, joined);
	let settled = await settle();
	if (listing && missing) {
		missing = await missingSessionRecords(ctx.engine, listing);
		if (!missing) settled = await settle();
	}
	// The status transition stands; the bridge recovers the unwritten close on this store's next cycle.
	if ((ctx.engine.active()?.scopeId ?? null) !== scope)
		throw new Error('The store changed while the close was settling; the closure was not written');
	const after = await readOrderWaits(active?.database, storeDB);
	const { refundSources, ...records } = withTrashed(settled, listing);
	// Every rule below matches on one session id, so the joined tills' records become this one's here.
	const accounting = asOneSession(sessionId, joined, records);
	const sessionIds = [sessionId, ...joined.map(({ id }) => id)];
	const bound = accounting.orders
		.filter((order) => isSessionSale(order, sessionId))
		.map((order) => order.uuid);
	const awaiting = [...before.awaiting, ...after.awaiting]
		.filter((entry) => sessionIds.includes(entry.sessionId!))
		.map((entry) => entry.orderUuid);
	const previousIds = shown ? written!.order_ids : [];
	const candidates = [...new Set([...bound, ...awaiting, ...previousIds])];
	const residents = new Map(
		await Promise.all(candidates.map(async (id) => [id, await orders?.findOne(id).exec()] as const))
	);
	const awaitingOrderIds = awaiting.filter((id) => residents.get(id));
	const listed = [...new Set([...bound, ...awaitingOrderIds, ...previousIds])];
	if (ledgerRows && released.length) {
		released = released.map((r) => ({
			...r,
			// A record uses its payment id as the command id.
			counted:
				r.counted ||
				countedPayment(r, ledgerRows, r.command_id === r.payment_id, accounting.orders),
		}));
	}
	const earlier = released.length;
	if (shown && ledgerRows) {
		if (!closureHeld(written!.getLatest()) || credentials.id == null)
			throw new ClosureReleaseError('changed');
		for (const waits of [before, after]) {
			const items = releaseItems(waits, residents, released, ledgerRows, accounting.orders);
			if (
				items.length !== shown.length ||
				items.some((item) => !shown.some((s) => deepEqual(s, item)))
			)
				throw new ClosureReleaseError('changed');
		}
		const released_at = new Date().toISOString();
		released = [
			...released,
			...shown.map((item) => ({
				...item,
				released_at,
				released_by: credentials.id!,
				released_by_name: ctx.actor.name,
			})),
		];
	}
	const reason = closureWait(
		listed,
		listed.map((id) => residents.get(id) ?? null),
		released,
		before,
		after
	);
	if (shown && reason) throw new ClosureReleaseError('changed');
	const ids = missing ?? { order_ids: [], refund_ids: [], ledger_row_ids: [] };
	// Read after the accounting's wait and the store's answer, so a movement either brought is in
	// the closure.
	const { cash_movements: cash } = registerCollections(storeDB);
	for (const movement of listing?.movements ?? []) await adoptMovementRow(cash, movement);
	const stored = await cash.find({ selector: { session_id: { $in: sessionIds } } }).exec();
	const unknownCash = stored.some(
		(row) =>
			['paid_in', 'paid_out'].includes(row.type) &&
			row.amount == null &&
			isLiveMovement(row, stored)
	);
	// The store's own expected cash already holds the opening float.
	const latest = closed.getLatest();
	const unknownFloat = latest.counted_float == null && !latest.server_expected;
	let incomplete: ClosureIncomplete | null = null;
	if (reason) incomplete = waitingMark(reason, closureIncomplete(written));
	else if (!listing || missing || unknownCash || unknownFloat) {
		const tries = completing ? closureIncomplete(written)!.tries + 1 : 0;
		// The store withholds the amount from this cashier on every try, so that alone is final at once.
		const final = (!!listing && !missing) || tries >= COMPLETE_WAITS_MS.length + 1;
		incomplete = {
			reason: missing ? 'missing' : 'no_answer',
			...ids,
			tries,
			next_try_at:
				tries && !final ? new Date(Date.now() + COMPLETE_WAITS_MS[tries - 1]).toISOString() : null,
			final,
		};
	}
	const { movements } = asOneSession(sessionId, joined, { movements: stored });
	const closure = await writeClosure({
		storeDB,
		userDB,
		siteUuid,
		resolveCashierName: actorName,
		timezone: ctx.timezone,
		labels: {
			register_name: typeof savedName === 'string' && savedName ? savedName : ctx.registerName,
			closed_by_name: actorName(closed.closed_by),
			opened_by_name: actorName(closed.opened_by),
			approved_by_name: actorName(closed.approved_by),
		},
		session: closed,
		// The session as it stands after the wait: a refresh may have moved the server's snapshot.
		baseline: { session: closed.getLatest(), refundSources },
		counted: own ? own.cash : count.counted.cash,
		note: own ? (closed.count_note ?? '') : (count.note ?? closed.count_note ?? ''),
		denominations: own
			? (closed.count_denominations ?? [])
			: (count.denominations ?? closed.count_denominations ?? []),
		otherTenders: Object.fromEntries(
			Object.entries(tenders).filter(([method]) => method !== 'cash')
		),
		movements,
		orders: released.length
			? accounting.orders.map((order) => releasedOrder(order, released, sessionId))
			: accounting.orders,
		released,
		awaitingOrderIds,
		refundRecords: accounting.refundRecords,
		incomplete,
		joinedSessionIds: joined.map(({ id }) => id),
		revise: true,
	});
	if (shown)
		recordRegisterFact({
			kind: 'closure-released',
			actor: ctx.actor,
			sessionId,
			registerId: closed.register_id,
			closureId: closure.id,
			released: released.slice(earlier),
		});
	if (incomplete?.final) {
		const { id: closureId, number } = closure;
		logger.error('Closure sent with incomplete figures', {
			code: ERROR_CODES.SYNC_UNEXPECTED,
			context: { sessionId, closureId, number, reason: incomplete.reason, ...ids },
		});
	}
	// The closure now matches this close: let the outbox send both.
	if (closed.sync_status === 'failed')
		await requeueClose(storeDB, sessionId, closed.toMutableJSON());
	if (completing) return { closure, kept };
	await recordLiveSession(userDB, siteUuid, closed.register_id, null);
	recordRegisterFact({
		kind: 'session-closed',
		actor: ctx.actor,
		sessionId: closed.id,
		registerId: closed.register_id,
		closureId: closure.id,
		counted: closure.counted,
		variance: closure.variance,
	});
	return { closure, kept };
}
