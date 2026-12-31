import {
	combineLatest,
	concatMap,
	distinctUntilChanged,
	finalize,
	firstValueFrom,
	map,
	type Observable,
	of,
	startWith,
	Subject,
	type Subscription,
	switchMap,
	tap,
} from 'rxjs';

import type {
	CashMovementRow,
	ClosureDocument,
	ClosureRow,
	RefundDocumentType,
	RegisterSessionRow,
} from '@wcpos/database';
import { fromMinor, readLedger, toMinor } from '@wcpos/order-math';
import { mintRemoteId, POS_META_KEYS } from '@wcpos/sync-core';
import type { RequirementHandle, RxdbSyncEngine } from '@wcpos/sync-engine';
import { getLogger } from '@wcpos/utils/logger';

import { openSessionSelector } from './session-store';
import { isoGmt } from './register-document';
import { type JoinedSession, joinedSessions } from './joined';
import { observeEngineQuery } from '../engine-query';
import { declareRequirements } from '../requirement-bridge';
import { observeFollowedCollection } from '../use-local-collection';

import type { RxCollection } from 'rxdb';
import type { ReadonlyEngineRecord } from '../records/readonly-engine-record';
import type { RegisterStoreDatabase } from './store-database';

const logger = getLogger(['wcpos', 'registerSession']);

/** Absent → null. Keep reactive documents until the closure/report consumers move in PR D. */
export function observeRegisterSessions(storeDB: RegisterStoreDatabase, registerId: string | null) {
	return observeFollowedCollection<RegisterSessionRow>(storeDB, 'register_sessions').pipe(
		switchMap((sessions) =>
			sessions && registerId
				? combineLatest([
						sessions.find({
							selector: { register_id: registerId, status: { $in: ['open', 'counting'] } },
						}).$,
						sessions.find({ selector: { register_id: registerId, status: 'closed' } }).$,
					]).pipe(
						map(([active, closed]) => ({
							active,
							closed,
							// An old render may outlive a replacement's first (asynchronous) answer.
							isCurrent: () => storeDB?.collections.register_sessions === sessions,
						})),
						startWith(null)
					)
				: of(null)
		)
	);
}

/** Absent → null, not an empty/loaded drawer. Intentionally unscoped for refused movements. */
export function observeCashMovements(storeDB: RegisterStoreDatabase) {
	return observeFollowedCollection<CashMovementRow>(storeDB, 'cash_movements').pipe(
		switchMap((movements) => (movements ? movements.find().$.pipe(startWith(null)) : of(null)))
	);
}

/** Absent → null; closures belong to the selected register. */
export function observeRegisterClosures(storeDB: RegisterStoreDatabase, registerId: string | null) {
	return observeFollowedCollection<ClosureRow>(storeDB, 'closures').pipe(
		switchMap((closures) =>
			closures && registerId
				? closures.find({ selector: { register_id: registerId } }).$.pipe(startWith(null))
				: of(null)
		)
	);
}

/** Absent → empty. Register id → the name its newest closure recorded. */
export function observeClosureRegisterNames(
	storeDB: RegisterStoreDatabase
): Observable<Record<string, string>> {
	return observeFollowedCollection<ClosureRow>(storeDB, 'closures').pipe(
		switchMap((closures) =>
			closures
				? closures.find().$.pipe(
						map((rows) => {
							const names: Record<string, string> = {};
							// Ascending, so a register's newest closure is written last and wins.
							for (const row of [...rows].sort((a, b) => a.number - b.number)) {
								const name: unknown = row.breakdowns?.register_name;
								if (typeof name === 'string' && name) names[row.register_id] = name;
							}
							return names;
						})
					)
				: of({})
		)
	);
}

/** Absent → false. Bridge cycles also follow in-place register collection replacements. */
export function observeRegisterSessionAvailability(storeDB: RegisterStoreDatabase) {
	return combineLatest(
		['register_sessions', 'cash_movements', 'closures'].map((name) =>
			observeFollowedCollection(storeDB, name)
		)
	).pipe(
		map((collections) => collections.every(Boolean)),
		startWith(false)
	);
}

/** Reactive closure identity without storage or mutation doors. */
export type ReadonlyClosureDocument = Readonly<ClosureRow> &
	Pick<ClosureDocument, 'toJSON' | 'toMutableJSON'> & {
		getLatest(): ReadonlyClosureDocument;
		readonly $: Observable<ReadonlyClosureDocument>;
	};
export type ClosureIdentity =
	{ id: string; serverClosureId?: string } | { serverClosureId: string; id?: string };

function closureQuery(closures: RxCollection<ClosureRow>, identity: ClosureIdentity) {
	return closures.findOne(
		'serverClosureId' in identity
			? {
					selector: {
						$or: [
							{ id: identity.id ?? identity.serverClosureId },
							{ server_closure_id: identity.serverClosureId ?? identity.id },
						],
					},
				}
			: identity.id
	).$ as unknown as Observable<ReadonlyClosureDocument | null>;
}

/** The live form of `readClosure`: the closure of this identity, or null. */
export function observeClosure(storeDB: RegisterStoreDatabase, identity: ClosureIdentity) {
	if (!storeDB?.collections.closures) return of(null);
	return observeFollowedCollection<ClosureRow>(storeDB, 'closures').pipe(
		switchMap((closures) => (closures ? closureQuery(closures, identity) : of(null)))
	);
}

/**
 * Fresh one-shot answer for print callbacks: the first ANSWERED query of the collection that
 * is current when it answers. A reset landing before the first answer moves the lookup to the
 * replacement (switchMap drops the superseded query), so a loading emission is never mistaken
 * for "no such closure" (CodeRabbit, #2700).
 */
export function readClosure(storeDB: RegisterStoreDatabase, identity: ClosureIdentity) {
	return firstValueFrom(observeClosure(storeDB, identity), { defaultValue: null });
}

/** Absent → null (unavailable), not [] (loaded empty); the Reports list is unscoped. */
export function observeClosures(storeDB: RegisterStoreDatabase): Observable<ClosureRow[] | null> {
	return observeFollowedCollection<ClosureRow>(storeDB, 'closures').pipe(
		switchMap((closures) =>
			closures
				? closures.find().$.pipe(
						map((rows) => rows.map((row) => row.toMutableJSON())),
						startWith(null)
					)
				: of(null)
		)
	);
}

/** Absent → null; only an answered query may invalidate or reopen checkout. */
export function observeOpenSessionPresence(
	storeDB: RegisterStoreDatabase,
	scope: { sessionId: string } | { registerId: string }
): Observable<boolean | null> {
	return observeFollowedCollection<RegisterSessionRow>(storeDB, 'register_sessions').pipe(
		switchMap((sessions) =>
			sessions
				? sessions
						.findOne({
							selector: {
								...openSessionSelector,
								...('sessionId' in scope
									? { id: scope.sessionId }
									: { register_id: scope.registerId }),
							},
						})
						.$.pipe(map(Boolean), startWith(null))
				: of(null)
		)
	);
}

/** Shared across read rebindings so an in-flight close keeps receiving parent accounting. */
function createSessionAccountingState() {
	const missingParentKey = { current: '' };
	const pendingParents = { current: [] as RequirementHandle[] };
	const accountingChanges = new Subject<void>();
	const latestAccounting: {
		current: {
			orders: ReadonlyEngineRecord<'orders'>[];
			refundRecords: RefundDocumentType[];
			refundSources: ReadonlyEngineRecord<'refunds'>[];
		} | null;
	} = { current: null };
	return { missingParentKey, pendingParents, accountingChanges, latestAccounting };
}

/** One list, so a session with none keeps the same list between emissions. */
const NONE_JOINED: readonly JoinedSession[] = [];

/**
 * A session's sales, refunds and refund parents, with those of the sessions joined to it; a
 * missing parent is asked of the engine.
 */
export function observeSessionAccounting(
	engine: RxdbSyncEngine,
	current: Observable<RegisterSessionRow | undefined | null>
) {
	const state = createSessionAccountingState();
	return combineLatest([current, joinedSessions]).pipe(
		map(([session, bySession]) => ({
			session,
			joined: (session && bySession.get(session.id)) ?? NONE_JOINED,
		})),
		distinctUntilChanged(
			(previous, next) =>
				previous.joined === next.joined &&
				(previous.session === null) === (next.session === null) &&
				previous.session?.id === next.session?.id
		),
		switchMap(({ session, joined }) => sessionAccounting(engine, of(session), state, [], joined))
	);
}

export async function readSessionSales(
	engine: RxdbSyncEngine,
	session: { id: string; opened_at_gmt: string }
): Promise<{ count: number; total: string }> {
	const { hits } = await firstValueFrom(
		observeEngineQuery(engine, {
			collection: 'orders',
			selector: { date_modified_gmt: { $gte: isoGmt(session.opened_at_gmt) } },
			limit: Number.MAX_SAFE_INTEGER,
		})
	);
	let count = 0;
	let total = 0;
	for (const { record } of hits) {
		const captured = readLedger(record.payload.meta_data).filter(
			(row) => row.session_id === session.id && row.status === 'captured'
		);
		if (captured.length) count++;
		for (const row of captured) total += toMinor(row.amount, 4) - toMinor(row.refunded_amount, 4);
	}
	return { count, total: fromMinor(total, 4) };
}

function sessionAccounting(
	engine: RxdbSyncEngine,
	current: Observable<RegisterSessionRow | undefined | null>,
	state: ReturnType<typeof createSessionAccountingState>,
	trashedOrderIds: number[] = [],
	joined: readonly JoinedSession[] = []
) {
	const { missingParentKey, pendingParents, accountingChanges, latestAccounting } = state;
	const stream: Observable<{
		orders: { hits: { record: ReadonlyEngineRecord<'orders'> }[] };
		refundRecords: RefundDocumentType[];
		refundSources: ReadonlyEngineRecord<'refunds'>[];
	} | null> = current.pipe(
		distinctUntilChanged((previous, current) =>
			previous === null || current === null ? previous === current : previous?.id === current?.id
		),
		switchMap((current) => {
			if (current === null) return of(null);
			if (!current)
				return of({
					orders: { hits: [] as never[] },
					refundRecords: [] as RefundDocumentType[],
					refundSources: [] as ReadonlyEngineRecord<'refunds'>[],
				});
			const sessions = [current, ...joined];
			const sessionIds = sessions.map(({ id }) => id);
			const sessionFilter = joined.length ? { $in: sessionIds } : current.id;
			const opened = sessions.map(({ opened_at_gmt }) => isoGmt(opened_at_gmt)).sort()[0];
			return observeEngineQuery(engine, {
				collection: 'orders',
				selector: { date_modified_gmt: { $gte: opened } },
				limit: Number.MAX_SAFE_INTEGER,
			}).pipe(
				switchMap((recent) => {
					const ids = recent.hits.flatMap(({ record }) =>
						readLedger(record.payload.meta_data)
							.filter((row) => sessionIds.includes(row.session_id!))
							.flatMap((row) => (row.refunds ?? []).map(({ id }) => id))
					);
					return observeEngineQuery(engine, {
						collection: 'refunds',
						selector: {
							$or: [{ session_id: sessionFilter }, { id: { $in: ids } }],
						},
						limit: Number.MAX_SAFE_INTEGER,
					}).pipe(
						switchMap((refunds) => {
							const refundRecords = refunds.hits.map(
								({ record }) => record.payload as RefundDocumentType
							);
							const parentIds = refundRecords
								.filter((refund) =>
									refund.meta_data?.some(
										({ key, value }) =>
											key === POS_META_KEYS.session && sessionIds.includes(value as string)
									)
								)
								.map((refund) => refund.parent_id);
							const parents$: ReturnType<typeof observeEngineQuery> = parentIds.length
								? observeEngineQuery(engine, {
										collection: 'orders',
										selector: { id: { $in: parentIds } },
										limit: Number.MAX_SAFE_INTEGER,
									})
								: of({ count: 0, hits: [] });
							let missingKey = '';
							let parentRequirements: RequirementHandle[] = [];
							return parents$.pipe(
								tap((parents) => {
									const held = new Set(parents.hits.map(({ record }) => record.payload.id));
									const missing = [...new Set(parentIds)]
										.filter((id) => !held.has(id) && !trashedOrderIds.includes(id))
										.sort((a, b) => a - b);
									const key = missing.join(',');
									missingParentKey.current = key;
									if (key === missingKey) return;
									missingKey = key;
									parentRequirements.forEach((handle) => handle.release());
									parentRequirements = missing.length
										? declareRequirements(engine, [
												{
													id: 'register-session:refund-parents',
													ownTasksOnly: true,
													kind: 'targeted-records',
													collection: 'orders',
													remoteIds: missing.map((id) => mintRemoteId(id, 'refund parent')),
												},
											])
										: [];
									pendingParents.current = parentRequirements;
								}),
								finalize(() => {
									parentRequirements.forEach((handle) => handle.release());
									if (pendingParents.current === parentRequirements) pendingParents.current = [];
								}),
								map((parents) => ({
									orders: {
										hits: [
											...new Map(
												[...recent.hits, ...parents.hits].map((hit) => [hit.record.uuid, hit])
											).values(),
										],
									},
									refundRecords,
									refundSources: refunds.hits.map(({ record }) => record),
								}))
							);
						})
					);
				}),
				tap((accounting) => {
					latestAccounting.current = {
						orders: accounting.orders.hits.map(({ record }) => record),
						refundRecords: accounting.refundRecords,
						refundSources: accounting.refundSources,
					};
					accountingChanges.next();
				}),
				// Preserve the existing asynchronous accounting emission boundary.
				concatMap(async (accounting) => accounting)
			);
		})
	);
	return stream;
}

// A drain that has not answered in fifteen seconds is offline or stalled, and the till must
// still close; the closure then carries the fallback and the parent arrives later.
const REFUND_PARENT_WAIT_MS = 15_000;

/**
 * The session's accounting once its missing refund parents have arrived, or the deadline has
 * passed (§ 4.9 invariant 2: a close waits for its accounting). The read is the close's own,
 * so no rebinding of another read can end the wait early.
 */
export async function settleSessionAccounting(
	engine: RxdbSyncEngine,
	session: RegisterSessionRow,
	trashedOrderIds: number[] = [],
	joined: readonly JoinedSession[] = []
) {
	const state = createSessionAccountingState();
	const { missingParentKey, pendingParents, accountingChanges, latestAccounting } = state;
	let subscription: Subscription | undefined;
	try {
		await new Promise<void>((resolve, reject) => {
			subscription = sessionAccounting(
				engine,
				of(session),
				state,
				trashedOrderIds,
				joined
			).subscribe({
				next: () => resolve(),
				error: reject,
			});
		});
		const handles = pendingParents.current;
		if (handles.length > 0) {
			let timeout: ReturnType<typeof setTimeout> | undefined;
			let timedOut = false;
			const deadline = new Promise<void>((resolve) => {
				timeout = setTimeout(() => {
					timedOut = true;
					logger.warn('Refund parent wait timed out; closing with available accounting');
					resolve();
				}, REFUND_PARENT_WAIT_MS);
			});
			try {
				let generation = handles;
				do {
					await Promise.race([
						Promise.allSettled(generation.map((handle) => handle.ready)),
						deadline,
					]);
					if (timedOut || !missingParentKey.current) break;
					if (pendingParents.current === generation) {
						// Readiness precedes RxDB's query emission. Unrelated accounting
						// emissions must not end the wait for a changed missing-parent set.
						const key = missingParentKey.current;
						let changed: Subscription | undefined;
						try {
							await Promise.race([
								new Promise<void>((resolve) => {
									changed = accountingChanges.subscribe(() => {
										if (missingParentKey.current !== key) resolve();
									});
								}),
								deadline,
							]);
						} finally {
							changed?.unsubscribe();
						}
					}
					generation = pendingParents.current;
				} while (!timedOut && generation.length > 0);
			} finally {
				clearTimeout(timeout);
			}
		}
		return latestAccounting.current!;
	} finally {
		subscription?.unsubscribe();
	}
}
