/**
 * The write-drain lane: one deterministic, scope-guarded
 * tick = drain the ACTIVE scope's durable mutation queue through the push
 * adapter with ADR 0012 backoff, applying each ack through the descriptor
 * write facet. Push outcomes surface as ENGINE EVENTS
 * (`write-acknowledged` / `write-conflict` / `write-rejected`) — `write()`
 * resolved long ago, at enqueue (ADR 0018 durable-enqueue semantics).
 *
 * Semantics carried from sync-core's drain (the single source of the loop):
 * each attempt re-stamps its baseRevision from the record's CURRENT
 * sync.revision (the `currentRevision` port below reads it) so an edit queued
 * behind an in-flight ack pushes against the re-anchored base; a 409
 * stale-revision conflict on an order is recovered once (the SAME intent
 * re-pushed under the 409's currentRevision, `autoRecoverConflict` below,
 * #1204); any other 409, or an order's second, transitions the row to durable
 * 'conflicted' (server truth stored on it — the facade's
 * conflicts()/resolveConflict surface) and LEAVES the drain, holding later
 * edits to the record; an unrecoverable 428
 * (the revision refresh below finds nothing) parks
 * as durable 'needs-revision' on the same surface (#516 item 4 — resolution
 * refreshes the revision first, never a same-base retry); a 428 that persists
 * after the one targeted refresh/retry is dead-lettered. A permanent 4xx also
 * dead-letters to durable 'rejected' — this lane then clears the record's
 * pendingMutationIds/dirty bookkeeping so the record is syncable again, while
 * the row persists into conflicts() with discard as its resolution; transient
 * failures back off with persisted attempts/nextAttemptAt. The queue itself
 * lives per scope database, so it survives switch and reset by placement
 * (invariant 2 — the mutation-queue reset confirmation is the manager's,
 * unchanged).
 */

import {
	drainMutationQueue,
	pushEndpointResolver,
	pushRecordMutation,
	reconcileCreateAck,
	remoteIdOrNull,
	withOrderColumns,
} from '@wcpos/sync-core';
import type {
	Fetcher,
	QueuedMutation,
	RecordMutationQueue,
	StoreScopeManager,
	SyncObserver,
	WooOrderPayload,
} from '@wcpos/sync-core';

import { type WriteAck, writeFacetFor } from '../collections/collection-descriptors';
import {
	classifyMoneyDivergence,
	type MoneyDivergenceField,
	type MoneyPrecisionMode,
} from './order-money-divergence';
import { compareOrderMoneyAtAck, type StoreCalculatedCouponLine } from './store-calculated-coupons';
import { rejectionSuggestsServerRecord } from './conflict-resolution';
import { isOpenCartHoldCandidate, OPEN_CART_ORDER_STATUS } from './open-cart-hold';
import { conflictRepushReopensClosedOrder } from './order-pull-guard';
import { tillAggregateFor } from './order-till-aggregate';
import { requeueBornTwiceSnapshot, withoutPendingId } from './write-intents';
import { type BarcodeSelectors, barcodeSelectorsFor } from '../materialization/barcode-selectors';
import { scopeBoundFailureStreak } from '../failure-streak';
import { deadLetterOutcomesForTick } from './dead-letter-outcome';
import {
	claimedCouponUuids,
	claimOfflineCoupons,
	type OfflineManualLeg,
	settledStamp,
} from './offline-coupon-claim';
import { fetchOrderServerRevision } from './order-server-revision';
import { rebaseOnStore } from './order-conflict-rebase';
import {
	residentRevision,
	type ResidentSync,
	stampedSync,
	withAdoptedFields,
} from './order-revision';

import type { SyncCollectionName } from '../collections/engine-collections';
import type { EngineRequest } from '../transport/engine-transport';
import type { RxDatabase } from 'rxdb';

// Transitional re-export: callers should migrate to order-server-revision.
export { fetchOrderServerRevision } from './order-server-revision';

// The plugin's 401 means no user is logged in; probe per interval, not per row per tick.
const SESSION_PROBE_BASE_MS = 30_000;
// Cap the interval between probes for the plugin's no-user-logged-in 401 at five minutes.
const SESSION_PROBE_MAX_MS = 300_000;
/** Below the 60 s claim lease, but allows a slow store's order create to finish. */
const WRITE_DRAIN_REQUEST_TIMEOUT_MS = 30_000;

/** The wire body of a grafting collection's create: the queue row keeps its line ids. */
function withoutCreateLineIds<T extends QueuedMutation>(mutation: T): T {
	if (!writeFacetFor(mutation.collectionName)?.graftAckIdentity) return mutation;
	// WOOCOMMERCE-POS-2N3: WooCommerce POST rejects line ids; born-twice discards the payload.
	const payload = { ...((mutation.payload ?? {}) as Record<string, unknown>) };
	for (const field of ['line_items', 'fee_lines', 'shipping_lines', 'coupon_lines']) {
		const lines = payload[field];
		if (!Array.isArray(lines)) continue;
		payload[field] = lines.map((line: unknown) => {
			if (typeof line !== 'object' || line === null || Array.isArray(line)) return line;
			const { id: _id, ...rest } = line as Record<string, unknown>;
			return rest;
		});
	}
	return { ...mutation, payload };
}

/**
 * The OUTGOING half of the #818 identity graft: re-stamp the record's known
 * server line ids onto the envelope about to be pushed.
 *
 * Queue payloads are FROZEN at enqueue, so a mutation enqueued before its
 * record had server identity — the classic case, an edit made while the create
 * was still in flight — carries ID-LESS `line_items`, and WooCommerce APPENDS
 * those as new items (duplicated cart, multiplied total, real money). The
 * resident learned that identity when the create was acked (`reconcile`'s
 * graft), so the resident is the authority here: whatever ids it holds are
 * stamped onto the outgoing payload. Its reconciled line_items also retire
 * stale ids in frozen snapshots; local removals retain ids as tombstones until acked.
 *
 * It runs once per push decision, just before the drain's claim persists the
 * grafted payload. A row pushed before (claimed, or attempts > 0) is re-sent as
 * persisted, never re-grafted: the server fingerprints its envelope (POS-2PN).
 * A create is returned unchanged; its line ids are stripped at push time, on the wire only.
 *
 * @param database - The active scope database.
 * @param mutation - The mutation the drain is about to claim and push.
 * @returns The mutation, payload grafted when the resident knows more.
 */
async function withGraftedLineIdentity<T extends QueuedMutation>(
	database: RxDatabase,
	mutation: T
): Promise<T> {
	const facet = writeFacetFor(mutation.collectionName);
	if (!facet?.graftAckIdentity || mutation.operation !== 'update') return mutation;
	const resident = await database.collections[mutation.collectionName]
		?.findOne(mutation.recordId)
		.exec();
	const row = resident?.toJSON() as
		{ payload?: Record<string, unknown>; remoteId?: unknown } | undefined;
	const residentPayload = row?.payload;
	if (typeof residentPayload !== 'object' || residentPayload === null) return mutation;
	const payload = (mutation.payload ?? {}) as Record<string, unknown>;
	// Pending create acks promote remoteId without adopting payload.id.
	const remoteId = Number(row?.remoteId);
	const grafted = facet.graftAckIdentity(
		payload,
		{
			...residentPayload,
			...(residentPayload.id === undefined && Number.isFinite(remoteId) ? { id: remoteId } : {}),
		},
		{ serverLinesComplete: true, orderUuid: mutation.recordId }
	);
	return grafted === payload ? mutation : { ...mutation, payload: grafted };
}

/**
 * The offline coupon claim, decided as a never-sent order row is about to go: the queued Pay save
 * is frozen before the cash press, so the claim cannot be stored on it. While the resident's
 * ledger holds offline manual money, its own id-less coupon lines are stamped (resident only,
 * never queued): that proof outlives the store's whole-order answer, which replaces the ledger
 * before the deferred payment lands, and an app restart. A voided, reversed or refused leg takes the
 * stamp off. A row's id-less line is claimed on the ledger, or when the resident's line with its
 * uuid carries the claim; a removed line never carries it. Before the identity graft, so a line the
 * row named without an id is still recognisable; a row sent before is never prepared again
 * (POS-2PN), so a retry is byte-identical, claim or not.
 */
async function withOfflineCouponClaim<T extends QueuedMutation>(
	database: RxDatabase,
	mutation: T,
	offlineManualLeg: WriteDrainLaneDeps['offlineManualLeg']
): Promise<T> {
	if (!offlineManualLeg || mutation.collectionName !== 'orders' || mutation.operation === 'delete')
		return mutation;
	const claim = await settleOfflineCouponStamp(database, mutation.recordId, offlineManualLeg);
	if (!claim) return mutation;
	const payload = (mutation.payload ?? {}) as Record<string, unknown>;
	const next = claimOfflineCoupons(payload, claim);
	return next === payload ? mutation : { ...mutation, payload: next };
}

const stampOf = (leg: 'taken' | 'revoked') => (leg === 'taken' ? 'all' : 'none');

/**
 * Settles the resident's stamp before a row is prepared.
 *
 * @returns The claim a row's id-less lines take (the ledger's, else the stamped uuids), or null
 *   when no resident order.
 */
async function settleOfflineCouponStamp(
	database: RxDatabase,
	recordId: string,
	offlineManualLeg: NonNullable<WriteDrainLaneDeps['offlineManualLeg']>
): Promise<'all' | 'none' | ReadonlySet<string> | null> {
	const resident = await database.collections.orders?.findOne(recordId).exec();
	const order = (resident?.toJSON() as { payload?: Record<string, unknown> } | undefined)?.payload;
	if (!resident || typeof order !== 'object' || order === null) return null;
	let stamped = settledStamp(order, offlineManualLeg);
	if (stamped !== order)
		await resident.incrementalModify((data: Record<string, unknown>) => {
			// Settled again on the document written: a void landing since the read is honoured.
			const current = (data.payload ?? {}) as Record<string, unknown>;
			stamped = settledStamp(current, offlineManualLeg);
			return stamped === current ? data : { ...data, payload: stamped };
		});
	const leg = offlineManualLeg(stamped);
	return leg === null ? claimedCouponUuids(stamped) : stampOf(leg);
}

/**
 * The R1 save-time mirror check, as an ack candidate.
 *
 * Compares WHAT THE TILL BELIEVED with the ACK DOCUMENT — never the resident as
 * it stands when the ack lands, which moves under an in-flight push (coupon
 * replay, a fee recalculation) and would make ordinary cart activity look like
 * server divergence. Returns null when there is nothing to report, so the caller
 * stages one event or none.
 *
 * "What the till believed" is the pushed payload PLUS the order aggregate
 * captured from the resident at push time (`tillAggregateFor`). Since #1507 the
 * aggregate is not on the wire — WooCommerce authors it and discards what a
 * client sends — but the cashier still has to be told when the store's `total`
 * is not the total they charged, so the expectation travels beside the payload
 * instead of inside it. The capture carries its own consistency guard; when it
 * declines, the line-level comparison still runs.
 *
 * @param input.mutation - The mutation whose ack just landed.
 * @param input.document - The server document from that ack, or null.
 * @param input.tillAggregate - The order aggregate the till held when this
 *   mutation was pushed, or null when it could not be paired with this push.
 * @param input.bornTwice - True when the server answered 200 to a create and
 *   DISCARDED the pushed payload; its document answers a different write, so
 *   comparing them would report a divergence that never happened.
 */
function orderMoneyDivergenceEvent(input: {
	mutation: QueuedMutation;
	document: Record<string, unknown> | null;
	tillAggregate: Record<string, unknown> | null;
	bornTwice: boolean;
	storeCalculatedCouponTypes: WriteDrainLaneDeps['storeCalculatedCouponTypes'];
}):
	| Extract<WriteOutcomeEvent, { type: 'order-money-divergence' }>
	| StoreCalculatedCouponLine[]
	| null {
	const { mutation, document, bornTwice } = input;
	if (mutation.collectionName !== 'orders' || mutation.operation === 'delete') return null;
	if (bornTwice || document === null) return null;
	const pushed = mutation.payload;
	if (typeof pushed !== 'object' || pushed === null || Array.isArray(pushed)) return null;
	const comparison = compareOrderMoneyAtAck({
		storeCalculatedCouponTypes: input.storeCalculatedCouponTypes?.() ?? null,
		pushed: { ...(pushed as Record<string, unknown>), ...(input.tillAggregate ?? {}) },
		acked: document,
	});
	if (comparison.kind === 'clean') return null;
	if (comparison.kind === 'store-calculated') return comparison.lines;
	const { divergence } = comparison;
	return {
		type: 'order-money-divergence',
		collection: mutation.collectionName,
		recordId: mutation.recordId,
		mutationId: mutation.mutationId,
		mode: divergence.mode,
		fields: divergence.fields,
		...(divergence.renameOnly ? { renameOnly: true as const } : {}),
	};
}

function revisionOf(document: Record<string, unknown> | null): string | null {
	const revision = (document?.sync as { revision?: unknown } | undefined)?.revision;
	return typeof revision === 'string' && revision !== '' ? revision : null;
}

export type WriteOutcomeEvent =
	| {
			type: 'write-acknowledged';
			collection: string;
			recordId: string;
			mutationId: string;
			currentRevision: string | null;
	  }
	| {
			type: 'write-ack-rematerialized';
			collection: string;
			recordId: string;
			mutationId: string;
			currentRevision: string | null;
	  }
	| {
			type: 'write-conflict';
			collection: string;
			recordId: string;
			mutationId: string;
			currentRevision: string | null;
	  }
	| {
			type: 'write-deferred';
			collection: string;
			recordId: string;
			mutationId: string;
			status?: number;
			reason?: string;
	  }
	| {
			type: 'write-rejected';
			collection: string;
			recordId: string;
			mutationId: string;
			status?: number;
			reason?: string;
			/** The server's human-readable message; `reason` is the machine code. */
			serverMessage?: string;
			/** The server's error `data`, whole: a refusal may name what it refused (ADR 0040). */
			data?: Record<string, unknown>;
	  }
	/**
	 * R1: the server ACKED an order the POS built, but the money it returned is not
	 * the money that was sent. WooCommerce's calculation is the source of truth and
	 * the POS mirrors it — so this is the mirror breaking, and the cashier has to see
	 * it before goods leave the counter.
	 *
	 * NOT terminal: the write succeeded, `write-acknowledged` still follows, and the
	 * server's totals stand. This is an anomaly report riding alongside the outcome,
	 * never a replacement for it.
	 */
	| {
			type: 'order-money-divergence';
			collection: string;
			recordId: string;
			mutationId: string;
			mode: MoneyPrecisionMode;
			fields: MoneyDivergenceField[];
			/** Same money, renamed rate ids; ownership consumers ignore this, only the cashier notice stays silent. */
			renameOnly?: true;
	  };

/**
 * The one LOCAL terminal outcome: the intent was satisfied without sending
 * anything. Two producers — the write plane, when an enqueue-time coalesce
 * cancels a never-pushed create→delete pair (#516 rule 3), and this lane, when
 * the LEADER-side drain cancels one a follower could not coalesce (#1059).
 * Declared here, next to the outcome union, so both producers and the cross-tab
 * bridge share one shape.
 */
export type WriteAnnihilatedEvent = {
	type: 'write-annihilated';
	collection: string;
	recordId: string;
	mutationId: string;
};

/**
 * A pending mutation was REPLACED at enqueue by a same-record coalesce
 * (`write-intents`): its queue row is gone under a FRESH mutationId, so no
 * terminal event will ever name the old id. NOT terminal — a waiter re-binds
 * to `replacedBy` and keeps waiting. Without it a checkout that waits on
 * events rather than a clock (roadmap#171) would wedge on the first cart edit
 * made while its save was still queued.
 */
export type WriteSupersededEvent = {
	type: 'write-superseded';
	collection: string;
	recordId: string;
	mutationId: string;
	replacedBy: string;
};

export type WriteDrainReport = {
	lane: 'write-drain';
	status: 'ran' | 'skipped' | 'error';
	reason?: string;
	error?: string;
	pushed?: number;
	/** Never-pushed create→delete chains cancelled at drain before any push (#1059). */
	annihilated?: number;
	held?: number;
	conflicts?: number;
	deferred?: number;
	failed?: number;
	rejected?: number;
	sessionExpired?: boolean;
};

export type WriteDrainLaneDeps = {
	manager: StoreScopeManager;
	databaseFor: (scopeId: string) => RxDatabase | null;
	request: EngineRequest;
	/** Configured versioned WCPOS sync base used by pushes and targeted revision refreshes. */
	syncBaseUrl: string;
	connectivity: () => 'online' | 'offline' | 'degraded';
	diagnostics: SyncObserver;
	/** Read the store's declared coupon types at the order ack. */
	storeCalculatedCouponTypes?: () => ReadonlySet<string> | null;
	/** The resident order's offline manual money, read from its ledger (`offline-coupon-claim.ts`). */
	offlineManualLeg?: (order: Record<string, unknown>) => OfflineManualLeg;
	onActivityChange?: (collection: SyncCollectionName, delta: 1 | -1) => void;
	emitWriteEvent: (event: WriteOutcomeEvent | WriteAnnihilatedEvent) => void;
	/** Restore server truth for a refused catalogue change (#1082): Store health's discard. */
	revert: (mutationId: string) => Promise<void>;
	mintUuid: () => string;
	queueFor: (database: RxDatabase) => RecordMutationQueue;
	drainInstanceIdFor: () => string;
	setQueueDepth: (depth: number) => void;
	setLastError: (error: string | null) => void;
	/** The store scope whose session the lane is holding, or null when none. */
	setSessionHeld?: (scopeId: string | null) => void;
	now?: () => number;
	/** THIS scope's barcode carriers — the push maps an edited `barcode` back onto
	 * the carrier field, and an ack re-materialization derives it again. */
	barcodeSelectorsFor?: (scopeId: string) => BarcodeSelectors | null;
};

export type WriteDrainLane = {
	sessionRestored(): void;
	tick(signal?: AbortSignal): Promise<WriteDrainReport>;
};

/**
 * Create the store-scoped lane that drains queued mutations: claim, push,
 * acknowledge — and HOLD the rows that must not go yet (an open cart's edits;
 * see `open-cart-hold.ts`). Leader-only, so a follower window never drains.
 */
export function createWriteDrainLane(deps: WriteDrainLaneDeps): WriteDrainLane {
	let restoredScope: string | null = null;
	let sessionHold: { scopeId: string; probeAt: number; delayMs: number } | null = null;
	// Thrown ticks in a row, stamped on queue.write.tick.error: the next tick
	// re-runs the drain, so the log treats one crash as an attempt and only a
	// streak as a failure that has persisted. A tick that RAN resets it.
	const tickFailureStreaks = scopeBoundFailureStreak(deps.manager);
	// The drain's settlement-write failure streaks (see drainMutationQueue's
	// settleFailures): they must outlive one drain to count anything.
	const settleFailures = new Map<string, number>();
	// An order's offline-coupon stamp, settled inside each write that can replace its ledger.
	const stampSettler = (collection: string) => {
		const leg = deps.offlineManualLeg;
		return leg && collection === 'orders'
			? (payload: Record<string, unknown>) => settledStamp(payload, leg)
			: undefined;
	};
	// Consecutive PUSH failures per mutation, stamped as push.error's `attempt`.
	// Not the queue row's `attempts`: that backoff counter is bumped by a failed
	// local acknowledgement too, which would make a first HTTP failure after two
	// ack failures read as a third failed push. Keyed by mutationId, which is
	// unique per scope, so no scope binding is needed.
	const pushFailures = new Map<string, number>();

	/** Drain one guarded tick for the active store scope. */
	async function runTick(signal?: AbortSignal): Promise<WriteDrainReport> {
		if (signal?.aborted) {
			return { lane: 'write-drain', status: 'skipped', reason: 'aborted' };
		}
		if (deps.connectivity() === 'offline') {
			return { lane: 'write-drain', status: 'skipped', reason: 'offline' };
		}
		if (deps.manager.activeScope === null) {
			return { lane: 'write-drain', status: 'skipped', reason: 'no active scope' };
		}
		// This tick's streak instance, read once: a switch mid-tick leaves it dead.
		const tickStreak = tickFailureStreaks();
		// This tick's dead-letter log outcomes (one per catalogue dead letter, scope-bound).
		const outcomes = deadLetterOutcomesForTick({
			diagnostics: deps.diagnostics,
			revert: deps.revert,
		});
		try {
			const tickReport = await deps.manager.runGuarded(async (bound) => {
				const database = deps.databaseFor(bound.scopeId);
				// A LIVE read, never a tick-scoped snapshot: a drain works one row at a
				// time and the change-signal lane can publish a new carrier between
				// rows, so a captured value would map a later barcode edit onto the
				// field the site stopped using.
				const scopeBarcodeSelectors = (): BarcodeSelectors | undefined =>
					deps.barcodeSelectorsFor?.(bound.scopeId) ?? undefined;
				if (!database) {
					return {
						lane: 'write-drain' as const,
						status: 'skipped' as const,
						reason: 'scope database not open',
					};
				}
				const queue = deps.queueFor(database);
				const resolveEndpoint = pushEndpointResolver(deps.syncBaseUrl);
				// A switch/reset mid-drain must read as CANCELLATION, not failure —
				// without a signal the drain would classify the aborted push as a
				// retryable error and bump the backoff. The controller mirrors the
				// scope lifecycle for exactly this tick.
				const tickAbort = new AbortController();
				const abortTick = () => tickAbort.abort();
				// Abort listeners do not replay: a caller that aborted while runTick
				// awaited runGuarded must abort the tick NOW, not never.
				if (bound.signal.aborted || signal?.aborted) {
					abortTick();
				} else {
					bound.signal.addEventListener('abort', abortTick, { once: true });
					signal?.addEventListener('abort', abortTick, { once: true });
				}
				// Per-request signal combining happens HERE, below bindFetch, with a
				// manual controller: AbortSignal.any is unavailable on RN/Expo fetch
				// polyfills (the StoreScopeManager contract — a bound fetcher must
				// never receive init.signal, which would force AbortSignal.any inside
				// scopedFetch). scopedFetch hands the TICKET signal down as
				// init.signal; merge it with this tick's controller and forward ONE
				// composite to the raw transport.
				const tickFetcher: Fetcher = async (url, init) => {
					const ticketSignal = init?.signal;
					const combined = new AbortController();
					const abort = () => combined.abort();
					if (ticketSignal?.aborted || tickAbort.signal.aborted) {
						abort();
					} else {
						ticketSignal?.addEventListener('abort', abort, { once: true });
						tickAbort.signal.addEventListener('abort', abort, { once: true });
					}
					// A request that never answers would hold the lane and every checkout
					// queued behind it: the drain's deadline is the transport's one layer.
					try {
						return await deps.request(
							url,
							{ ...init, signal: combined.signal },
							{ deadlineMs: WRITE_DRAIN_REQUEST_TIMEOUT_MS }
						);
					} finally {
						ticketSignal?.removeEventListener('abort', abort);
						tickAbort.signal.removeEventListener('abort', abort);
					}
				};
				const rawBoundFetch = bound.bindFetch(tickFetcher);
				// Pull helpers thread the tick signal for between-request cancellation,
				// but a scope-bound fetcher must not receive it: scopedFetch would use
				// AbortSignal.any, which RN/Expo does not provide. tickFetcher already
				// merges the scope ticket with tickAbort below bindFetch.
				const boundFetch: Fetcher = (url, init) => {
					const { signal: _absorbed, ...rest } = (init ?? {}) as {
						signal?: AbortSignal;
					} & Record<string, unknown>;
					return rawBoundFetch(url, rest as never);
				};
				// Ack events fire only AFTER the drain durably removed the mutation:
				// an ack whose queue-remove failed stays queued and re-pushes (the
				// server dedupes on mutationId) — eventing it early would announce an
				// acknowledgement the queue does not yet agree with.
				const ackCandidates: WriteOutcomeEvent[] = [];
				const calculatedCoupons = new Map<string, StoreCalculatedCouponLine[]>();
				const emittedAcks = new Set<WriteOutcomeEvent>();
				// What the till believed each pushed order was worth, captured at PUSH
				// time (see order-till-aggregate.ts). It cannot be read when the ack
				// lands: `facet.reconcile` runs first and adopts the server's money over
				// the resident's, so by then the cashier's figure is gone. Per tick, and
				// dropped with it — a mutation that outlives the tick simply re-captures
				// on its next push.
				const tillAggregates = new Map<string, Record<string, unknown>>();
				let report: WriteDrainReport = { lane: 'write-drain', status: 'ran' };
				let activeCollection: SyncCollectionName | null = null;
				const activateCollection = (collection: SyncCollectionName): void => {
					if (activeCollection === collection) return;
					if (activeCollection !== null) deps.onActivityChange?.(activeCollection, -1);
					activeCollection = collection;
					deps.onActivityChange?.(collection, 1);
				};
				const wrote = await bound
					.guardWrite(async () => {
						const now = deps.now !== undefined ? deps.now() : Date.now();
						const retryImmediately = restoredScope === bound.scopeId;
						if (retryImmediately) restoredScope = null;
						const result = await drainMutationQueue({
							retryImmediately,
							queue,
							signal: tickAbort.signal,
							...(sessionHold?.scopeId === bound.scopeId && now < sessionHold.probeAt
								? { sessionExpired: true }
								: {}),
							/**
							 * THE OPEN-CART HOLD: hold an eligible row only while its
							 * resident order is still open. The predicate is shared with the
							 * health counters (see open-cart-hold.ts) so a row this lane
							 * holds by design is never reported to the cashier as a change
							 * stuck waiting to send.
							 */
							// Paid snapshots discard held rows via createOrderHeldRowDiscarder.
							// A paid status must never RELEASE their stale open-cart payload.
							shouldHold: async (mutation) => {
								if (!isOpenCartHoldCandidate(mutation)) return false;
								const doc = await database.collections.orders?.findOne(mutation.recordId).exec();
								const row = doc?.toJSON() as { status?: unknown } | undefined;
								return row?.status === OPEN_CART_ORDER_STATUS;
							},
							hasServerIdentity: async (mutation) => {
								const facet = writeFacetFor(mutation.collectionName);
								const doc = await database.collections[mutation.collectionName]
									?.findOne(mutation.recordId)
									.exec();
								return !!facet && remoteIdOrNull(doc?.toJSON()[facet.remoteIdField]) !== null;
							},
							currentRevision: async (mutation) => {
								const doc = await database.collections[mutation.collectionName]
									?.findOne(mutation.recordId)
									.exec();
								return residentRevision(doc?.toJSON()).revision ?? undefined;
							},
							// DRAIN-TIME ANNIHILATION (#1059): drop the local resident when the
							// drain cancels a never-pushed create→delete chain. `onDeleteAck` is
							// exactly "the record is gone, remove the local doc" (it does one
							// `doc.remove()`, no server round-trip) — the same net local effect as
							// enqueue-time annihilation's `resident.remove()`.
							removeResident: async (mutation, signal) => {
								const facet = writeFacetFor(mutation.collectionName);
								if (!facet) return; // enqueue guards this; nothing to remove otherwise
								await facet.onDeleteAck(
									database,
									{ mutationId: mutation.mutationId, recordId: mutation.recordId },
									signal,
									(error) =>
										deps.diagnostics({
											type: 'void.cleanup-failed',
											level: 'error',
											collection: mutation.collectionName,
											message: String(error instanceof Error ? error.message : error),
											fields: { recordId: mutation.recordId, step: 'refunds' },
										})
								);
							},
							// ORDER CONFLICT AUTO-RECOVERY (#1204, ruled 2026-08-14) — the
							// engine's "no auto-resolution" invariant keeps its exactly-one
							// carve-out HERE, at the wiring, so it is visible where the policy
							// is chosen rather than buried in the collection-agnostic drain.
							// Orders only: the till owns its cart and the write plane is
							// leader-serialized, but a 409 can carry a store-side edit (orders
							// 392327/392303: a wp-admin customer note), so `reconcileConflict`
							// keeps the store's value for fields the till left alone. Every other
							// collection keeps parking on the first conflict, and so does an order
							// row whose re-push would reopen what the store closed meanwhile.
							autoRecoverConflict: (mutation) => mutation.collectionName === 'orders',
							refuseConflictRetry: (mutation, current) =>
								mutation.collectionName === 'orders' &&
								conflictRepushReopensClosedOrder(mutation, current),
							reconcileConflict: async (mutation, current) => {
								const facet = writeFacetFor(mutation.collectionName);
								if (!facet?.graftAckIdentity || mutation.operation === 'delete') return;
								const doc = await database.collections[mutation.collectionName]
									?.findOne(mutation.recordId)
									.exec();
								const settle = stampSettler(mutation.collectionName);
								let store: Record<string, unknown> | null = null;
								try {
									store = facet.documentFromServerPayload(current).payload as Record<
										string,
										unknown
									>;
								} catch {
									// A 409 document the materializer cannot key still names what the till left alone.
								}
								let rebased: ReturnType<typeof rebaseOnStore> = null;
								await doc?.incrementalModify((data: Record<string, unknown>) => {
									const resident = (data.payload ?? {}) as Record<string, unknown>;
									const sync = (data.sync ?? {}) as ResidentSync;
									rebased =
										mutation.operation === 'update'
											? rebaseOnStore({
													payload: (mutation.payload ?? {}) as Record<string, unknown>,
													resident,
													prints: sync.adopted?.fields,
													store,
												})
											: null;
									const base = rebased?.resident ?? resident;
									const next = {
										...data,
										payload: facet.graftAckIdentity!(settle ? settle(base) : base, current, {
											serverLinesComplete: true,
											orderUuid: mutation.recordId,
										}),
									};
									// Fields taken from the store move their promoted filter/sort columns with them.
									return rebased
										? withOrderColumns({
												...next,
												payload: next.payload as WooOrderPayload,
												sync: withAdoptedFields(sync, rebased.prints),
											})
										: next;
								});
								const result = rebased as ReturnType<typeof rebaseOnStore>;
								return result ? { ...mutation, payload: result.payload } : undefined;
							},
							refreshRevision: async (mutation) => {
								const facet = writeFacetFor(mutation.collectionName);
								if (!facet) {
									throw new Error(`No refresh seam for collection "${mutation.collectionName}"`);
								}
								const doc = await database.collections[mutation.collectionName]
									?.findOne(mutation.recordId)
									.exec();
								const row = doc?.toJSON() as Record<string, unknown> | undefined;
								const remoteId = remoteIdOrNull(row?.[facet.remoteIdField]);
								if (remoteId === null) return null;
								const revision =
									mutation.collectionName === 'orders'
										? await fetchOrderServerRevision({
												fetch: boundFetch,
												syncBaseUrl: deps.syncBaseUrl,
												remoteId: remoteId,
											})
										: revisionOf(
												await facet.fetchServerDocument({
													fetch: boundFetch,
													syncBaseUrl: deps.syncBaseUrl,
													remoteId,
													signal: tickAbort.signal,
												})
											);
								if (!revision) return null;
								await doc?.incrementalModify((data: Record<string, unknown>) => ({
									...data,
									sync: stampedSync((data.sync ?? {}) as ResidentSync, revision),
								}));
								return revision;
							},
							prepareOutbound: async (mutation) =>
								withGraftedLineIdentity(
									database,
									await withOfflineCouponClaim(database, mutation, deps.offlineManualLeg)
								),
							push: async (mutation) => {
								activateCollection(mutation.collectionName as SyncCollectionName);
								const outbound =
									mutation.operation === 'create' ? withoutCreateLineIds(mutation) : mutation;
								if (outbound.collectionName === 'orders' && outbound.operation !== 'delete') {
									const resident = await database.collections.orders
										?.findOne(outbound.recordId)
										.exec();
									const residentPayload = (resident?.toJSON() as { payload?: unknown } | undefined)
										?.payload;
									const till =
										residentPayload && typeof residentPayload === 'object'
											? tillAggregateFor(
													(outbound.payload ?? {}) as Record<string, unknown>,
													residentPayload as Record<string, unknown>
												)
											: null;
									if (till) tillAggregates.set(outbound.mutationId, till);
									else tillAggregates.delete(outbound.mutationId);
								}
								const attempt = (pushFailures.get(mutation.mutationId) ?? 0) + 1;
								try {
									const pushed = await pushRecordMutation({
										mutation: outbound,
										resolveEndpoint,
										barcodeSelectors: barcodeSelectorsFor(
											scopeBarcodeSelectors(),
											mutation.collectionName
										),
										fetcher: (url, init) => {
											// Absorb the adapter's signal — tickFetcher already merged
											// it; forwarding would force AbortSignal.any in scopedFetch.
											const { signal: _absorbed, ...rest } = (init ?? {}) as {
												signal?: AbortSignal;
											} & Record<string, unknown>;
											return boundFetch(url, rest as never);
										},
										signal: tickAbort.signal,
										observe: deps.diagnostics,
										attempt,
									});
									// A 409 is not the end of the sequence: the drain re-anchors and
									// re-pushes (#1204), and that push settles the streak. Clearing
									// here would make a repeating 409-then-503 forever attempt 1.
									if (pushed.outcome !== 'conflict') pushFailures.delete(mutation.mutationId);
									return pushed;
								} catch (error) {
									// Our own cancellation (a scope switch) is not a push failure.
									if (!tickAbort.signal.aborted) pushFailures.set(mutation.mutationId, attempt);
									throw error;
								}
							},
							applyAck: async (mutation, pushResult, signal) => {
								const facet = writeFacetFor(mutation.collectionName);
								if (!facet) {
									// Enqueue guards against this; a foreign row (older build) must
									// not silently ack — leave it queued and surface loudly.
									throw new Error(
										`No write facet for collection "${mutation.collectionName}" — mutation left queued`
									);
								}
								if (mutation.operation === 'delete') {
									await facet.onDeleteAck(
										database,
										{ mutationId: mutation.mutationId, recordId: mutation.recordId },
										signal
									);
								} else {
									const { recordId, remoteId } = reconcileCreateAck(mutation, pushResult.document);
									const resident = await database.collections[mutation.collectionName]
										?.findOne(recordId)
										.exec();
									if (!resident) {
										if (!pushResult.document) {
											throw new Error(
												`Cannot reconcile ${mutation.collectionName}/${recordId}: ack target is not resident and no materializable server document was returned`
											);
										}
										await facet.upsertServerDocument(
											database,
											facet.documentFromServerPayload(pushResult.document, scopeBarcodeSelectors()),
											{ source: 'ack', mutationId: mutation.mutationId, recordId }
										);
										ackCandidates.push({
											type: 'write-ack-rematerialized',
											collection: mutation.collectionName,
											recordId,
											mutationId: mutation.mutationId,
											currentRevision: pushResult.currentRevision,
										});
									}
									const bornTwiceCreate =
										mutation.operation === 'create' && pushResult.httpStatus === 200;
									const ack: WriteAck = {
										mutation: {
											mutationId: mutation.mutationId,
											operation: mutation.operation,
											recordId: mutation.recordId,
										},
										recordId,
										remoteId,
										currentRevision: pushResult.currentRevision,
										// The READER itself, never a snapshot (the contract in
										// materialization/barcode-selectors): reconcile awaits its
										// resident lookup before projecting the ack, so it must read
										// the carriers at that point of use — a value captured here
										// could predate a concurrent config-poll carrier swap.
										barcodeSelectors: scopeBarcodeSelectors,
										// A born-twice ack document is the EXISTING server record and
										// the pushed payload was DISCARDED — adopting it here would
										// overwrite the resident's local edit before the follow-up
										// below re-lands it. Withhold it from the payload adoption.
										document: bornTwiceCreate ? null : (pushResult.document ?? null),
										// …but NEVER withhold it from the IDENTITY graft (#818): the server's
										// line ids are facts about the record, safe to learn from any ack —
										// only its VALUES are unsafe to adopt over a local edit. The
										// born-twice follow-up must carry them or Woo appends the re-landed
										// snapshot as new lines.
										identityDocument: pushResult.document ?? null,
										prepareResident: stampSettler(mutation.collectionName),
									};
									await facet.reconcile(database, ack, signal);
									// R1: stage the save-time mirror check next to the outcome it
									// belongs to. STAGED, not emitted, for the same reason as the
									// ack itself — a divergence announced for a mutation the queue
									// has not yet released would fire again on the re-push.
									const divergence = orderMoneyDivergenceEvent({
										mutation,
										document: pushResult.document ?? null,
										tillAggregate: tillAggregates.get(mutation.mutationId) ?? null,
										bornTwice: bornTwiceCreate,
										storeCalculatedCouponTypes: deps.storeCalculatedCouponTypes,
									});
									tillAggregates.delete(mutation.mutationId);
									if (Array.isArray(divergence))
										calculatedCoupons.set(mutation.mutationId, divergence);
									else if (divergence) ackCandidates.push(divergence);
									// BORN-TWICE honest reconcile (gate2 #516 item 1): a create the
									// server answered 200 (not 201) matched an EXISTING document —
									// the pushed payload was DISCARDED by the born-twice guard.
									// Acking clean would silently lose the edit; re-land it as a
									// follow-up update (see requeueBornTwiceSnapshot's docblock for
									// the outcome-code comparison design and the successor layering).
									if (bornTwiceCreate) {
										await requeueBornTwiceSnapshot({
											db: database,
											mutation,
											ackRevision: pushResult.currentRevision,
											mintUuid: deps.mintUuid,
											now: () =>
												new Date(deps.now !== undefined ? deps.now() : Date.now()).toISOString(),
											observe: deps.diagnostics,
										});
									}
								}
								ackCandidates.push({
									type: 'write-acknowledged',
									collection: mutation.collectionName,
									recordId: mutation.recordId,
									mutationId: mutation.mutationId,
									currentRevision: pushResult.currentRevision,
									...(pushResult.refused ? { refused: pushResult.refused } : {}),
								});
							},
							onAcknowledged: (mutation) => {
								for (const ack of ackCandidates) {
									if (ack.mutationId === mutation.mutationId) emitAcknowledged(ack);
								}
							},
							// A deferral stays queued, so it is not subject to the acknowledgement
							// gate below and is emitted AS the drain meets it: a waiter on a 401
							// (and on any row queued behind that record) must not wait for the
							// rest of the queue to be tried first.
							onRetryableFailure: ({ mutation, status, reason }) =>
								deps.emitWriteEvent({
									type: 'write-deferred',
									collection: mutation.collectionName,
									recordId: mutation.recordId,
									mutationId: mutation.mutationId,
									status,
									reason,
								}),
							// Owed AS the drain makes it, not from the return value: a step
							// later in this drain can throw after the dead letter is durable.
							onRejected: (rejection) => outcomes.owe(bound, rejection),
							observe: outcomes.observe,
							settleFailures,
							drainInstanceId: deps.drainInstanceIdFor(),
							...(deps.now !== undefined ? { now: deps.now } : {}),
						});
						if (result.sessionExpired && restoredScope !== bound.scopeId) {
							const previous = sessionHold?.scopeId === bound.scopeId ? sessionHold : null;
							const delayMs = previous
								? Math.min(SESSION_PROBE_MAX_MS, previous.delayMs * 2)
								: SESSION_PROBE_BASE_MS;
							const time = deps.now !== undefined ? deps.now() : Date.now();
							sessionHold = { scopeId: bound.scopeId, delayMs, probeAt: time + delayMs };
							if (!previous) {
								deps.setSessionHeld?.(bound.scopeId);
								deps.diagnostics({
									type: 'queue.write.session-refused',
									level: 'error',
									message:
										'store refused the session (HTTP 401); queued changes wait until it is accepted again',
									fields: { status: 401 },
								});
							}
						} else if (result.pushed > 0) {
							if (sessionHold !== null) deps.setSessionHeld?.(null);
							sessionHold = null;
						}
						const stillPending = new Set((await queue.pending()).map((m) => m.mutationId));
						function emitAcknowledged(ack: WriteOutcomeEvent): void {
							if (emittedAcks.has(ack)) return;
							emittedAcks.add(ack);
							const lines =
								ack.type === 'write-acknowledged' && calculatedCoupons.get(ack.mutationId);
							if (lines) {
								const codes = lines.map((line) => line.code).join(',');
								const detail = lines
									.map(
										({
											code,
											sentDiscount,
											returnedDiscount,
											sentDiscountTax,
											returnedDiscountTax,
										}) =>
											`${code}: discount ${sentDiscount} -> ${returnedDiscount}, discount_tax ${sentDiscountTax} -> ${returnedDiscountTax}`
									)
									.join('; ');
								deps.diagnostics({
									type: 'push.store-calculated-coupon',
									level: 'info',
									collection: ack.collection,
									message: `order ${ack.recordId} — the store calculated coupon ${codes}`,
									fields: {
										recordId: ack.recordId,
										mutationId: ack.mutationId,
										couponCodes: codes,
										detail,
									},
								});
							}
							// A broken money mirror is a TERMINAL anomaly, not a transient step
							// the arc later settles, so it logs at error (#899's outcome-based
							// rule) and stamps its own outcome rather than letting the observer
							// derive one. It rides the same durable-ack gate as the event, so
							// the durable row and the UI alert can never disagree about whether
							// it happened.
							if (ack.type === 'order-money-divergence') {
								deps.diagnostics({
									type: 'push.money-divergence',
									level: 'error',
									collection: ack.collection,
									message: `order ${ack.recordId} — the server's totals differ from the POS calculation`,
									fields: {
										recordId: ack.recordId,
										mutationId: ack.mutationId,
										outcome: 'failed',
										mode: ack.mode,
										roundingClass: classifyMoneyDivergence(ack.fields),
										divergentFields: ack.fields.map((field) => field.field).join(','),
										detail: ack.fields
											.map((field) => `${field.field}: ${field.expected} -> ${field.got}`)
											.join('; '),
									},
								});
							}
							deps.emitWriteEvent(ack);
						}
						for (const ack of ackCandidates) {
							if (!stillPending.has(ack.mutationId)) emitAcknowledged(ack);
						}
						// #1209: a chain the LEADER cancelled at drain (#1059) is terminal
						// for every intent in it, and the tab that asked for the void is
						// usually the FOLLOWER that could not coalesce it. Announce each
						// removed row as the same local terminal outcome the write plane
						// emits when the coalesce happens at enqueue — otherwise the
						// follower's awaitWriteOutcome for a voided never-pushed order
						// simply times out and its fallback never runs.
						for (const cancelled of result.annihilatedMutations) {
							deps.emitWriteEvent({
								type: 'write-annihilated',
								collection: cancelled.collectionName,
								recordId: cancelled.recordId,
								mutationId: cancelled.mutationId,
							});
							if (cancelled.status === 'internal') await queue.acknowledge([cancelled.mutationId]);
						}
						for (const conflict of result.conflicts) {
							// A parked conflict is a terminal verdict of its own: a later
							// "retry with server base" starts a new push sequence.
							pushFailures.delete(conflict.mutation.mutationId);
							deps.emitWriteEvent({
								type: 'write-conflict',
								collection: conflict.mutation.collectionName,
								recordId: conflict.mutation.recordId,
								mutationId: conflict.mutation.mutationId,
								currentRevision: conflict.currentRevision,
							});
						}
						for (const { mutation: dead, status, reason, serverMessage, data } of result.rejected) {
							// A dead letter never pushes again: its push streak goes with it.
							pushFailures.delete(dead.mutationId);
							// Dead-letter cleanup (#507 D): the rejected mutation will never
							// push, so drop it from the record's pendingMutationIds (+ dirty
							// when empty) — the pull-apply guard frees the record and the next
							// pull restores server truth. The queue row itself persists as
							// status 'rejected' for the conflicts() surface.
							const doc = (await database.collections[dead.collectionName]
								?.findOne(dead.recordId)
								.exec()) as {
								toJSON(): Record<string, unknown>;
								incrementalModify(
									fn: (data: Record<string, unknown>) => Record<string, unknown>
								): Promise<unknown>;
							} | null;
							if (doc) await doc.incrementalModify(withoutPendingId(dead.mutationId));
							// Use the same server-existence evidence as conflict resolution: a
							// CREATE is born-local only when neither the resident nor queued payload
							// has a remote id and the rejection does not indicate a server match.
							const rejectedFacet = writeFacetFor(dead.collectionName);
							const rejectedRemoteId =
								doc !== null && rejectedFacet !== null
									? doc.toJSON()[rejectedFacet.remoteIdField]
									: undefined;
							const rejectedPayloadId = dead.payload.id;
							const bornLocalCreate =
								dead.operation === 'create' &&
								doc !== null &&
								// A zero or non-numeric id is no server identity (the #2693 class):
								// counting it would discard the only copy of a born-local record.
								remoteIdOrNull(rejectedRemoteId) === null &&
								remoteIdOrNull(rejectedPayloadId) === null &&
								!rejectionSuggestsServerRecord(reason);
							deps.emitWriteEvent({
								type: 'write-rejected',
								collection: dead.collectionName,
								recordId: dead.recordId,
								mutationId: dead.mutationId,
								status,
								reason,
								serverMessage,
								...(data ? { data } : {}),
							});
							outcomes.settle(dead.mutationId, { bornLocalCreate });
						}
						// The drain stores a dead letter before the cleanup above runs: a crash in
						// between leaves its id on the resident, and the order repository then
						// protects that order from every pull. Each tick clears any such leftover.
						const settled = new Set(result.rejected.map(({ mutation }) => mutation.mutationId));
						for (const dead of await queue.all()) {
							if (dead.status !== 'rejected' || settled.has(dead.mutationId)) continue;
							const doc = await database.collections[dead.collectionName]
								?.findOne(dead.recordId)
								.exec();
							const local = (doc?.toJSON().local ?? {}) as { pendingMutationIds?: string[] };
							if (local.pendingMutationIds?.includes(dead.mutationId))
								await doc!.incrementalModify(withoutPendingId(dead.mutationId));
						}
						deps.setQueueDepth(stillPending.size);
						report = {
							lane: 'write-drain',
							status: 'ran',
							pushed: result.pushed,
							annihilated: result.annihilated,
							held: result.held,
							conflicts: result.conflicts.length,
							deferred: result.deferred,
							failed: result.failed,
							rejected: result.rejected.length,
							...(result.sessionExpired ? { sessionExpired: true } : {}),
						};
					})
					.finally(() => {
						bound.signal.removeEventListener('abort', abortTick);
						signal?.removeEventListener('abort', abortTick);
						if (activeCollection !== null) deps.onActivityChange?.(activeCollection, -1);
					});
				if (wrote === 'dropped') {
					report = {
						lane: 'write-drain',
						status: 'skipped',
						reason: 'scope moved mid-tick (writes dropped)',
					};
				}
				deps.setLastError(null);
				return report;
			});
			if (tickReport.status === 'ran') tickStreak.reset();
			return tickReport;
		} catch (error) {
			outcomes.abandon();
			if (signal?.aborted) {
				deps.setLastError(null);
				return { lane: 'write-drain', status: 'skipped', reason: 'aborted' };
			}
			const message = error instanceof Error ? error.message : String(error);
			deps.setLastError(message);
			const consecutiveFailures = tickStreak.fail();
			deps.diagnostics({
				type: 'queue.write.tick.error',
				level: 'error',
				message,
				fields: { consecutiveFailures },
			});
			return { lane: 'write-drain', status: 'error', error: message };
		}
	}

	return {
		tick: runTick,
		sessionRestored: () => {
			restoredScope = deps.manager.activeScope;
			sessionHold = null;
			deps.setSessionHeld?.(null);
		},
	};
}
