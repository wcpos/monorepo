/**
 * The write plane's intent layer: `write(intent)` durable-enqueue semantics
 * per ADR 0018 — resolves when the mutation is IN the per-scope queue, never
 * when pushed; push outcomes are events. Ports the lab web host's order
 * write-intent semantics behind the descriptor write facet.
 *
 * Only collections whose descriptor carries a `write` facet are writeable —
 * orders, products, variations, customers, and coupons today. `write()` on
 * any other collection is caller misuse: an exception (invariant 5).
 *
 * `operation: 'delete'` is a SERVER delete — durable, replayed across
 * restarts, drained to a wc/v3 DELETE (#1093). It is NEVER a cache
 * eviction: local record removal rides `scope.resetCollection()` (or a
 * future targeted evict primitive), which refuses to destroy pending queue
 * work and touches no server state. UI callers go through
 * requestServerDelete() (packages/core), enforced by lint.
 *
 * Same-record coalescing (#507, tightened by gate2 #516): the incoming intent
 * coalesces into the LAST (highest-seq) PENDING queue entry for the record —
 * and ONLY when that entry has never been claimed or pushed (`attempts === 0`).
 * Targeting anything but the last row would let a new edit jump the queue past
 * an interim edit (the executed R3 reordering); coalescing an ever-pushed row
 * under a fresh mutationId would replay an intent the server may already hold,
 * whose born-twice/dedupe guard then returns the EXISTING document and
 * silently discards the new payload (the executed R2 replay hole). Every
 * ineligible case queues BEHIND instead. Shapes: update∘update = one update
 * carrying the LATEST full-document snapshot; create∘update = still a create
 * (the server hasn't seen the record) with the latest snapshot;
 * anything∘delete = a delete. The coalesced entry keeps the ORIGINAL queue
 * position (`seq`), ORIGINAL `baseRevision`, and original `queuedAt` (unless
 * the incoming write is explicit, which stamps its own), but a FRESH
 * `mutationId` — the server replays by mutationId, so one is never reused
 * with a different payload.
 *
 * ANNIHILATION (#516 rules 2–3): a delete arriving at a record whose queued
 * work is a NEVER-PUSHED local chain (a pending create head plus any pending
 * successors, all `attempts === 0`, nothing claimed/terminal) cancels the
 * WHOLE chain — create + updates + delete → nothing is ever sent — and, because
 * the caller asked for deletion, REMOVES the local resident row. The facade
 * emits a terminal 'write-annihilated' event for the returned receipt
 * mutationId. If ANY link was ever claimed/pushed (the server may already hold
 * the create), nothing annihilates: the delete queues behind, its base
 * deferred to the drain-time re-stamp from the create ack's anchored revision.
 *
 * The coalesced SNAPSHOT is re-materialized, not taken from the intent:
 * `WriteIntent.payload` is by type an arbitrary PARTIAL object, so replacing
 * the prior payload with it would drop the earlier edit's fields. The
 * replacement payload layers the RESIDENT record's stored `payload` (the
 * local truth — producers insert/update the local row before enqueuing),
 * then the prior entry's payload (covers a producer that enqueued without
 * writing locally), then the incoming intent's payload. A prior DELETE
 * payload (`{id}`) is never layered — it is a tombstone, not a snapshot.
 *
 * Every transition applies through the queue's CONDITIONAL (CAS) operations
 * inside a bounded re-read/retry loop: `coalesceInto`/`removePending` refuse
 * when the prior row is no longer pending (claimed by the drain, or consumed
 * by a concurrent write) and the whole decision re-runs against the fresh
 * queue — a delete never annihilates a claimed create (it queues behind it,
 * base deferred to the drain-time re-stamp), and two concurrent writes can
 * never both coalesce onto one row.
 */

import {
	buildCreateMutation,
	buildDeleteMutation,
	buildUpdateMutation,
	RecordMutationQueue,
	remoteIdOrNull,
	RxRecordMutationStorage,
} from '@wcpos/sync-core';
import type { QueuedMutation, RxRecordMutationCollection, SyncObserver } from '@wcpos/sync-core';

import {
	MUTATION_QUEUE_RXDB_COLLECTION,
	type SyncCollectionName,
} from '../collections/engine-collections';
import { writeFacetFor } from '../collections/collection-descriptors';
import { sanitizeOutboundOrderPayload } from '../materialization/sanitize-outbound-order-payload';
import { sanitizeOutboundProductPayload } from '../materialization/sanitize-outbound-product-payload';
import { rejectionSuggestsServerRecord } from './conflict-resolution';
import { conflictRepushReopensClosedOrder } from './order-pull-guard';
import { coalescedPayload, decideWritePlacement } from './write-placement';

import type { RxCollection, RxDatabase } from 'rxdb';

export type WriteIntent =
	| {
			collection: SyncCollectionName;
			operation: 'create';
			payload: Record<string, unknown>;
			recordId: string;
			explicit?: boolean;
	  }
	| {
			collection: SyncCollectionName;
			operation: 'update';
			recordId: string;
			payload: Record<string, unknown>;
			baseRevision?: string;
			explicit?: boolean;
	  }
	| {
			collection: SyncCollectionName;
			operation: 'delete';
			recordId: string;
			baseRevision?: string;
	  };

type MutationDoc = {
	incrementalModify(
		fn: (data: Record<string, unknown>) => Record<string, unknown>
	): Promise<unknown>;
	remove(): Promise<unknown>;
	toJSON(): Record<string, unknown>;
};

/** Drop a dead letter's id from a resident's pending marker (#507 D); dirty only while ids remain. */
export function withoutPendingId(mutationId: string) {
	return (data: Record<string, unknown>): Record<string, unknown> => {
		const local = (data.local ?? {}) as { pendingMutationIds?: string[] };
		const pendingMutationIds = (local.pendingMutationIds ?? []).filter((id) => id !== mutationId);
		return {
			...data,
			local: { ...local, pendingMutationIds, dirty: pendingMutationIds.length > 0 },
		};
	};
}

function collectionOf(db: RxDatabase, name: string): RxCollection {
	const collection = db.collections[name];
	if (!collection) throw new Error(`Engine scope database is missing collection "${name}"`);
	return collection;
}

function sanitizeOutboundPayload(
	collectionName: string,
	payload: Record<string, unknown>
): Record<string, unknown> {
	if (collectionName === 'orders') return sanitizeOutboundOrderPayload(payload);
	if (collectionName === 'products' || collectionName === 'variations') {
		return sanitizeOutboundProductPayload(payload);
	}
	return payload;
}

/**
 * Every queue row crosses a structured-clone boundary: on web the RxDB storage
 * lives in a Worker (`getRxStorageWorker`) and on Electron behind
 * `getRxStorageIpcRenderer`, so `bulkUpsert` ends in a `postMessage`. A value
 * that cannot be cloned fails the whole enqueue.
 *
 * `RxDocument.get(path)` returns a **Proxy** for object-valued paths (rxdb's
 * `getDocumentProperty`), and a Proxy is not cloneable — a caller handing one
 * through as a payload kills the write with "#<Object> could not be cloned"
 * — the failure that broke customer create, which unlike orders/products has no
 * rewriting sanitizer above to incidentally launder the proxy away.
 *
 * Callers pass plain snapshots (`toMutableJSON()`). This rebuilds one anyway so
 * the mistake can only ever be a wasted copy, never a dead write. Payloads are
 * JSON-shaped Woo records; `Date` is carried explicitly because the storage
 * clone would carry it too.
 */
function toPlainValue(value: unknown): unknown {
	if (value === null || typeof value !== 'object') return value;
	if (Array.isArray(value)) return value.map(toPlainValue);
	if (value instanceof Date) return new Date(value.getTime());
	// `Object.fromEntries`, not `plain[key] = …`: `sanitize_key` keeps `_`, so a
	// payload key literally spelled `__proto__` reaches here as OWN data (JSON.parse
	// mints it that way) — the same case `filterPayloadFields` guards in
	// fakePullServer. Plain assignment would run Object.prototype's setter, dropping
	// the field and re-parenting the accumulator; `fromEntries` defines an own data
	// property, so the key survives as the ordinary payload data it is.
	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, toPlainValue(item)])
	);
}

function storablePayload(
	collectionName: string,
	payload: Record<string, unknown>
): Record<string, unknown> {
	return toPlainValue(sanitizeOutboundPayload(collectionName, payload)) as Record<string, unknown>;
}

type RenewStage = 'before-enqueue' | 'before-dirty-mark';
// Avoid burning the stale-placement budget while another local writer finishes its enqueue.
const WRITER_ADMISSION_BACKOFF_MS = 20;
const queues = new WeakMap<object, RecordMutationQueue>();
export function queueFor(
	db: RxDatabase,
	recovery: { now?: () => number; observe?: SyncObserver } = {}
): RecordMutationQueue {
	const existing = queues.get(db);
	if (existing) return existing;
	const queue = new RecordMutationQueue(
		new RxRecordMutationStorage(
			() =>
				collectionOf(db, MUTATION_QUEUE_RXDB_COLLECTION) as unknown as RxRecordMutationCollection
		),
		{
			...recovery,
			restoreCoalesced: async (prior, replacementId) => {
				const doc = await collectionOf(db, prior.collectionName).findOne(prior.recordId).exec();
				await doc?.incrementalModify((data: Record<string, unknown>) => {
					const local = (data.local ?? {}) as { pendingMutationIds?: string[] };
					const pendingMutationIds = [
						...new Set(
							(local.pendingMutationIds ?? []).map((id: string) =>
								id === replacementId ? prior.mutationId : id
							)
						),
					];
					return {
						...data,
						local: { ...local, pendingMutationIds, dirty: pendingMutationIds.length > 0 },
					};
				});
			},
			removeResident: async (row) => {
				const resident = await collectionOf(db, row.collectionName).findOne(row.recordId).exec();
				if (!resident) return;
				const stored = resident.toJSON();
				const facet = writeFacetFor(row.collectionName);
				if (
					stored.sync?.revision ||
					(facet && remoteIdOrNull(stored[facet.remoteIdField]) !== null)
				) {
					recovery.observe?.({
						type: 'void.recovery.identity-appeared',
						level: 'warn',
						collection: row.collectionName,
						fields: { recordId: row.recordId },
					});
					return false;
				}
				await resident.remove();
			},
		}
	);
	queues.set(db, queue);
	return queue;
}

/**
 * Build + durably enqueue one intent against the ACTIVE scope database, and
 * mark the local record dirty (`local.pendingMutationIds` bookkeeping — the
 * pull-apply guard and the reset confirmation both key off it). Update/delete
 * require the record resident; update's baseRevision defaults to the record's
 * stored `sync.revision` (the same sourcing as the web host).
 *
 * `provenance` (#832) rides onto whatever row this call produces — a plain
 * enqueue or a coalesced replacement — so a dead letter's rebuilt requeue is
 * traceable back to the row it replaces without duplicating any of the build,
 * sanitize, coalesce, or dirty-mark logic below.
 */
export async function enqueueWriteIntent(input: {
	db: RxDatabase;
	intent: WriteIntent;
	mintUuid: () => string;
	now: () => string;
	observe?: SyncObserver;
	/** `source` / `live`: the dead letter's payload and the record's queued row ids a recovery
	 * was built from; neither may move before the append. */
	provenance?: {
		requeuedFrom: string;
		requeueCount: number;
		source?: Record<string, unknown>;
		live?: readonly string[];
	};
	/** False for a web follower whose cross-tab `_rev` cache cannot safely CAS an
	 * existing queue row. It may only append a fresh mutation. Default true. */
	canCoalesce?: boolean;
}): Promise<{
	mutationId: string;
	recordId: string;
	annihilated?: boolean;
	annihilatedMutationIds?: string[];
	/** The pending row this enqueue coalesced INTO and replaced — its id is now orphaned. */
	supersededMutationId?: string;
}> {
	const requested: WriteIntent =
		input.intent.operation !== 'delete'
			? {
					...input.intent,
					payload: storablePayload(input.intent.collection, input.intent.payload),
				}
			: input.intent;
	const deps = { mintUuid: input.mintUuid, now: input.now };
	const canCoalesce = input.canCoalesce ?? true;
	const collection = collectionOf(input.db, requested.collection);
	const queue = queueFor(input.db);
	const { collection: name, recordId } = requested;
	const nowMs = () => Date.parse(input.now());

	const isRecordRow = (item: QueuedMutation) =>
		item.collectionName === requested.collection && item.recordId === requested.recordId;
	const liveRecordRows = async (rows: QueuedMutation[]) => {
		const live: QueuedMutation[] = [];
		for (const row of rows.filter(isRecordRow)) {
			if (row.status === 'rejected' || (await queue.admissionState(row, nowMs())) !== 'lost')
				live.push(row);
		}
		return live;
	};
	const mark = (row: QueuedMutation, token: string) =>
		queue.markForAnnihilation(row.mutationId, token, nowMs());
	const phase = (token: string, value: 'preparing' | 'committed') =>
		queue.setVoidPhase(name, recordId, token, value);
	const unmark = async (marked: QueuedMutation[], token: string) => {
		if (!(await phase(token, 'preparing'))) return;
		for (const row of marked) await queue.unmarkForAnnihilation(row.mutationId, token);
		await queue.releaseVoidFence(name, recordId, token);
	};
	const annihilationReceipt = (marked: QueuedMutation[]) => ({
		mutationId: input.mintUuid(),
		recordId,
		annihilated: true,
		annihilatedMutationIds: marked
			.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
			.map((row) => row.mutationId),
	});
	const cleanupCommittedVoid = async (marked: QueuedMutation[], token: string) => {
		let step = 'removeMarked';
		try {
			for (const row of marked) await queue.removeMarked(row.mutationId, token);
			step = 'releaseVoidFence';
			await queue.releaseVoidFence(name, recordId, token);
		} catch (error) {
			// The resident is gone: retain the committed fence for expiry recovery,
			// rather than reporting failure for a void that already took effect.
			try {
				input.observe?.({
					type: 'void.cleanup-failed',
					level: 'warn',
					collection: name,
					fields: { token, step, error: String(error) },
				});
			} catch {
				/* Telemetry cannot undo a committed void either. */
			}
		}
	};
	// A void owns no resolution claim, so every live holder is foreign to it.
	// Check both annihilation paths; retrying a recovery create would otherwise
	// reclassify it as an ordinary never-pushed chain and destroy its resident.
	const guardAnnihilation = async (
		successors: readonly QueuedMutation[],
		token?: string,
		marked?: QueuedMutation[]
	) => {
		const fresh = await liveRecordRows(await queue.all());
		const ownIds = new Set(
			successors.filter((row) => !row.requeuedFrom).map((row) => row.mutationId)
		);
		const deadLetters = fresh.filter((row) => row.status === 'rejected');
		const refuse = () =>
			Object.assign(new Error('write(delete): dead-letter-resolution-in-progress'), {
				status: 428 as const,
				reason: 'dead-letter-resolution-in-progress' as const,
			});
		if (
			fresh.some((row) =>
				row.status === 'rejected'
					? row.resolutionClaimBy !== undefined &&
						Date.parse(row.resolutionClaimUntil ?? '') > nowMs()
					: !ownIds.has(row.mutationId) || (token !== undefined && row.supersededBy !== token)
			)
		)
			throw refuse();
		if (token !== undefined) {
			for (const row of (await queue.pending()).filter(isRecordRow)) {
				if ((await queue.admissionState(row, nowMs())) !== 'lost') continue;
				if (!(await queue.markForAnnihilation(row.mutationId, token, nowMs(), 'lost')))
					throw refuse();
				marked!.push(row);
			}
			for (const row of deadLetters) {
				if (!(await queue.markForAnnihilation(row.mutationId, token, nowMs(), 'rejected')))
					throw refuse();
				marked!.push(row);
			}
		}
		return deadLetters.length;
	};

	const refusal = <R extends string>(reason: R, stage?: RenewStage) =>
		Object.assign(new Error(`write: ${reason}${stage ? ` (${stage})` : ''}`), {
			status: 428 as const,
			reason,
			...(stage ? { stage } : {}),
		});
	const voidInProgress = (stage?: RenewStage) => refusal('void-in-progress', stage);
	const writerAdmissionLapsed = (stage: RenewStage) => refusal('writer-admission-lapsed', stage);
	const fence = async (token: string) => {
		if (!(await queue.fenceForVoid(name, recordId, token, nowMs()))) throw voidInProgress();
	};

	// The bounded CAS retry loop: each iteration re-reads the queue, decides
	// (annihilate / coalesce / plain enqueue), and applies the decision through
	// the queue's CONDITIONAL transitions. A refused transition means the queue
	// moved mid-decision — a drain claimed the row, or a concurrent write()
	// consumed it — so the decision is stale and must be re-made against the
	// fresh queue, never forced through. Contention is microtask-scale, so the
	// bound is generous; hitting it means something is livelocking the queue.
	for (let attempt = 0; attempt < 10; attempt += 1) {
		if (await queue.hasVoidFence(name, recordId, nowMs())) throw voidInProgress();
		const rows = await queue.pending();
		const recordRows = await liveRecordRows(rows);
		// Read the resident before placement so delete deferral sees the same
		// explicit-or-stored revision fallback used when the mutation is built.
		const doc = (await collection.findOne(requested.recordId).exec()) as MutationDoc | null;
		const stored = doc
			? (doc.toJSON() as {
					sync?: { revision?: string };
					payload?: Record<string, unknown>;
					remoteId?: unknown;
				})
			: undefined;
		// CREATE OR UPDATE IS SETTLED HERE, by the one read every placement decision uses: a create
		// for a record whose resident already carries a server id (an earlier create was
		// acknowledged — e.g. a caller that chose 'create' from a read taken just before that ack
		// landed) is enqueued as an UPDATE of that record. Belt and braces, not the only defence:
		// the server's born-twice contract already matches a create under the same uuid
		// (`_woocommerce_pos_uuid`) and answers with the existing record. The receipt is the
		// enqueued mutation's, so a caller waiting on its outcome is still answered.
		const intent: WriteIntent =
			requested.operation === 'create' && remoteIdOrNull(stored?.remoteId) !== null
				? {
						collection: requested.collection,
						operation: 'update',
						recordId: requested.recordId,
						payload: requested.payload,
						...(requested.explicit ? { explicit: true } : {}),
					}
				: requested;
		const storedRevision = stored?.sync?.revision ?? '';
		const facet = writeFacetFor(intent.collection);
		const remoteId = facet ? stored?.[facet.remoteIdField] : undefined;
		const placement = decideWritePlacement({
			rows: recordRows,
			operation: intent.operation,
			isRecovery: input.provenance !== undefined,
			canCoalesce,
			hasBaseRevision: intent.operation !== 'delete' || !!(intent.baseRevision ?? storedRevision),
		});
		// QUEUED-DELETE GUARD (ordinary writes and recovery), checked inside the loop, against
		// the same `rows` read that decides coalescing — because checking it before
		// the loop is not enough: a delete enqueued in between would become the
		// coalesce target, and coalescing takes the INCOMING operation
		// (delete∘update = update), so the delete row would be swapped away and the
		// cashier's deletion silently cancelled. A recovery replays an OLD intent;
		// it must never win over a newer deletion. If a delete lands after this read
		// the CAS below refuses and the next iteration re-reads and finds it.
		if (placement.kind === 'refuse-recovery-superseded-by-delete') {
			throw Object.assign(
				new Error(
					`write: ${intent.collection}/${intent.recordId} is queued for deletion — sending another change would undo that; discard instead`
				),
				{ code: 'write-superseded-by-delete' }
			);
		}
		// A recovered UPDATE never coalesces into a live successor (#832 follow-up,
		// R7a). Coalescing REPLACES that row, so the successor's edit stops having a
		// queue row of its own — and if the rebuilt payload is refused again, the
		// drain dead-letters the merged row and the successor's still-VALID edit is
		// entombed inside it, where discard destroys both. Appending behind it keeps
		// the two independently resolvable: the successor pushes first and survives on
		// its own, and a second refusal dead-letters only the recovery. A recovered
		// CREATE must still coalesce — the server has never seen the record, so an
		// update may not reach it ahead of its create (#516 rules 1–2).
		//
		// The BLOCK IS SYMMETRIC (PR #1016 review): a pending recovery row is not a
		// coalesce target for a later ordinary write either. A recovery can sit
		// pending for a long time — offline, held, backing off — and an edit landing
		// meanwhile would REPLACE it, merging the refused fields into the cashier's
		// new valid edit and dropping the requeue provenance with them. One more
		// refusal then dead-letters the merged row and discarding it loses the new
		// edit: exactly the entombment the outbound half of this rule prevents.
		// Keeping recovery rows unmergeable in both directions is what makes
		// "recovered work stays independently resolvable" actually hold.
		const prior = placement.kind === 'coalesce' ? placement.prior : undefined;
		// A create still ahead in the queue (pending or in flight): a delete queued
		// behind it defers its baseRevision to the drain-time re-stamp. Append can
		// consume the base-aware decision; other modes need the raw create-ahead fact
		// while building a coalesced or conditional mutation.
		const createAhead =
			placement.kind === 'append'
				? placement.deferBaseRevision
				: recordRows.some(
						(item) =>
							item.operation === 'create' &&
							(item.status === undefined || item.status === 'pending' || item.status === 'claimed')
					);

		// never-pushed-chain ∘ delete = ANNIHILATION (#516 rules 2–3): the server
		// never saw the record, so nothing is sent — the WHOLE chain (create head +
		// pending successors + this delete) cancels, and the resident row is
		// removed (the caller asked for deletion). Preconditions: every row for the
		// record is pending with attempts === 0 (nothing claimed, ever-pushed, or
		// terminal). Mark successors first, settle dead letters, remove the resident,
		// then remove successors last. A failed decision only unmarks existing rows.
		if (placement.kind === 'annihilate' && !storedRevision && remoteIdOrNull(remoteId) === null) {
			await guardAnnihilation(placement.chain);
			const token = input.mintUuid();
			const marked: QueuedMutation[] = [];
			try {
				let refused = false;
				for (const row of [...placement.chain].reverse()) {
					if (await mark(row, token)) marked.push(row);
					else {
						refused = true;
						break;
					}
				}
				if (refused) {
					await unmark(marked, token);
					continue;
				}
				await fence(token);
				await guardAnnihilation(placement.chain, token, marked);
				const resident = (await collection.findOne(intent.recordId).exec()) as MutationDoc | null;
				if (JSON.stringify(resident?.toJSON()) !== JSON.stringify(stored)) {
					await unmark(marked, token);
					continue;
				}
				if (!(await phase(token, 'committed'))) throw voidInProgress();
				if (resident) await resident.remove();
			} catch (error) {
				if (await collection.findOne(recordId).exec()) await unmark(marked, token);
				throw error;
			}
			// After resident removal, keep any failed cleanup marked, never deliverable.
			await cleanupCommittedVoid(marked, token);
			input.observe?.({
				type: 'queue.write.annihilate',
				level: 'info',
				collection: intent.collection,
				fields: { recordId: intent.recordId, removed: marked.length },
			});
			return annihilationReceipt(marked);
		}

		let mutation: QueuedMutation;
		if (intent.operation === 'create') {
			// A create must target a RESIDENT born-local row (the web contract): the
			// ack write-back reconciles the server id/revision ONTO that row — a
			// payload-only create would be acknowledged with nothing to reconcile.
			if (!doc) {
				throw new Error(
					`write(create): record "${intent.recordId}" is not resident in "${intent.collection}" — insert the born-local row first`
				);
			}
			const built = buildCreateMutation(
				{
					collectionName: intent.collection,
					payload: intent.payload as never,
					currentId: intent.recordId,
				},
				deps
			);
			mutation = intent.explicit ? { ...built, explicit: true } : built;
		} else {
			if (!doc) {
				throw new Error(
					`write(${intent.operation}): record "${intent.recordId}" is not resident in "${intent.collection}"`
				);
			}
			if (intent.operation === 'update') {
				const built = buildUpdateMutation(
					{
						collectionName: intent.collection,
						recordId: intent.recordId,
						payload: intent.payload as never,
						baseRevision: (intent.baseRevision ?? storedRevision) || null,
					},
					deps
				);
				mutation = intent.explicit ? { ...built, explicit: true } : built;
			} else {
				const baseRevision = intent.baseRevision ?? storedRevision;
				if (!baseRevision && !createAhead) {
					// A record with no stored revision or canonical/payload server id is born-local
					// and never acknowledged (materialization stamps a revision on every
					// pulled record; zero is the born-local payload's placeholder id): its
					// create was pushed, refused and dead-lettered, so the server has nothing
					// to delete and a void only discards local state — the resident and the
					// `rejected` rows that recorded the refusal. One verdict says otherwise:
					// a create rejected because the server matched MORE than one record
					// (`rejectionSuggestsServerRecord`) proves a server-side sale may exist,
					// so that resident is kept for pull reconciliation and the caller gets
					// the 428 contract below, exactly as dead-letter discard treats it.
					const payloadId = stored?.payload?.id;
					const deadLetters = (await queue.all()).filter(
						(row) =>
							row.collectionName === intent.collection &&
							row.recordId === intent.recordId &&
							row.status === 'rejected'
					);
					const bornLocal =
						!storedRevision &&
						remoteIdOrNull(remoteId) === null &&
						(payloadId === 0 || typeof payloadId !== 'number') &&
						!deadLetters.some((row) => rejectionSuggestsServerRecord(row.rejectedReason));
					if (bornLocal) {
						// As above, retain successors until dead letters and resident are settled.
						const successors = (await liveRecordRows(await queue.pending())).filter(
							(row) => row.operation !== 'create'
						);
						await guardAnnihilation(successors);
						const token = input.mintUuid();
						const marked: QueuedMutation[] = [];
						let settledDeadLetters = 0;
						try {
							let refused = false;
							for (const row of [...successors].reverse()) {
								if (await mark(row, token)) {
									marked.push(row);
								} else {
									refused = true;
									break;
								}
							}
							if (refused) {
								await unmark(marked, token);
								continue;
							}
							await fence(token);
							settledDeadLetters = await guardAnnihilation(successors, token, marked);
							// A pull can give a rejected-only resident server identity while we mark.
							const resident = await collection.findOne(recordId).exec();
							if (JSON.stringify(resident?.toJSON()) !== JSON.stringify(stored)) {
								await unmark(marked, token);
								continue;
							}
							if (!(await phase(token, 'committed'))) throw voidInProgress();
							await resident.remove();
						} catch (error) {
							if (await collection.findOne(recordId).exec()) await unmark(marked, token);
							throw error;
						}
						await cleanupCommittedVoid(marked, token);
						input.observe?.({
							type: 'queue.write.annihilate',
							level: 'info',
							collection: intent.collection,
							fields: {
								recordId: intent.recordId,
								removed: marked.length,
								deadLetters: settledDeadLetters,
							},
						});
						return annihilationReceipt(marked);
					}
					throw new Error(
						'write(delete): a baseRevision is required — the server 428s an unconditional delete'
					);
				}
				mutation = baseRevision
					? buildDeleteMutation(
							{ collectionName: intent.collection, recordId: intent.recordId, baseRevision },
							deps
						)
					: {
							// A delete queued behind a create still ahead in the queue (in
							// flight, or pending-but-ever-pushed) has no revision yet: the
							// create's ack will anchor one, and the drain re-stamps this
							// delete from `sync.revision` at push time. Defer the base rather
							// than reject the caller or annihilate maybe-applied work.
							mutationId: deps.mintUuid(),
							collectionName: intent.collection,
							operation: 'delete',
							recordId: intent.recordId,
							origin: 'existing',
							payload: { id: intent.recordId },
							baseRevision: null,
							queuedAt: deps.now(),
						};
			}
		}

		// Requeue provenance (#832) rides on the row this iteration produces, whether
		// it is enqueued plainly or swapped into a coalesce replacement below.
		if (input.provenance) {
			mutation = {
				...mutation,
				requeuedFrom: input.provenance.requeuedFrom,
				requeueCount: input.provenance.requeueCount,
			};
		}

		mutation = { ...mutation, admittedBy: mutation.mutationId };
		const residentSnapshot = JSON.stringify(stored);
		const queueSnapshot = JSON.stringify(recordRows);
		// Hold admission through bookkeeping/compensation as well as the append: a
		// void cannot remove the resident while this writer still owns its changes.
		if (!(await queue.admitWriter(name, recordId, mutation.mutationId, nowMs()))) {
			if (await queue.hasVoidFence(name, recordId, nowMs())) throw voidInProgress();
			await new Promise((resolve) => setTimeout(resolve, WRITER_ADMISSION_BACKOFF_MS));
			attempt -= 1;
			continue;
		}
		let committed = false;
		let writeFailed = false;
		// Our own expired row means no other holder took it, so that alone proves a
		// lapse. Anything else stays void-in-progress: a void can run and clear its
		// fence before this writer looks, so an absent row proves nothing.
		const renew = async (stage: RenewStage) => {
			const at = nowMs();
			if (await queue.renewWriter(name, recordId, mutation.mutationId, at)) return;
			if (await queue.writerHoldLapsed(name, recordId, mutation.mutationId, at))
				throw writerAdmissionLapsed(stage);
			throw voidInProgress(stage);
		};
		try {
			const freshDoc = await collection.findOne(recordId).exec();
			if (JSON.stringify(await liveRecordRows(await queue.pending())) !== queueSnapshot) continue;
			if (doc && !freshDoc) throw voidInProgress();
			if (JSON.stringify(freshDoc?.toJSON()) !== residentSnapshot) continue;
			await renew('before-enqueue');
			if (prior) {
				const operation = placement.kind === 'coalesce' ? placement.operation : mutation.operation;
				// Re-materialize the coalesced SNAPSHOT (intent payloads are partial):
				// resident stored payload (local truth) ⊕ the prior entry's payload
				// (covers an enqueue that never wrote locally; a delete tombstone is
				// not a snapshot, so it never layers) ⊕ the incoming intent's payload.
				// A delete replacement stays the bare `{id}` tombstone. The order
				// display-field strip re-applies AFTER the merge: the resident layer
				// may predate the strip and still carry object display fields.
				const mergedPayload = coalescedPayload({
					operation,
					residentPayload: stored?.payload,
					prior,
					incomingPayload: mutation.payload,
				});
				const payload =
					operation === 'delete'
						? mutation.payload
						: sanitizeOutboundPayload(mutation.collectionName, mergedPayload);
				const replacement = {
					...mutation,
					operation,
					payload,
					baseRevision: prior.baseRevision,
					// A cashier action is stamped with its own time: the drain releases a record's
					// backoff once for an explicit row queued after the chain's last attempt.
					queuedAt:
						intent.operation !== 'delete' && intent.explicit ? mutation.queuedAt : prior.queuedAt,
					seq: prior.seq,
					coalesced: (prior.coalesced ?? 0) + 1,
					...(prior.explicit || (intent.operation !== 'delete' && intent.explicit)
						? { explicit: true }
						: {}),
					status: 'pending' as const,
				};
				// Conditional swap: refuses when the prior row is no longer pending
				// (drain-claimed or consumed by a concurrent write) — re-decide then.
				if (!(await queue.coalesceInto(prior.mutationId, replacement, nowMs()))) continue;
				input.observe?.({
					type: 'queue.write.coalesce',
					level: 'debug',
					collection: mutation.collectionName,
					fields: { recordId: mutation.recordId, removed: 1, added: 1 },
				});
			} else if (placement.kind === 'append-if-unchanged') {
				// CONDITIONAL append for a recovery (#832), the same idiom
				// requeueBornTwiceSnapshot uses: prove the record's row-set is unchanged
				// INSIDE the queue's serialized turn. Without it, a delete enqueued
				// between the read above and this append would sit AHEAD of the rebuilt
				// intent — and a rebuilt CREATE ordered after a delete recreates a record
				// the cashier just deleted. On mismatch, re-read and re-decide; the
				// delete guard at the top of the loop then refuses.
				const observedIds = (input.provenance?.live ?? placement.observedIds).join('|');
				const source = input.provenance?.source;
				const queued = await queue.enqueueWhen(
					mutation,
					(fresh) =>
						(source === undefined ||
							JSON.stringify(
								fresh.find((item) => item.mutationId === input.provenance?.requeuedFrom)?.payload
							) === JSON.stringify(source)) &&
						fresh
							.filter(
								(item) =>
									item.collectionName === intent.collection &&
									item.recordId === intent.recordId &&
									item.status !== 'rejected'
							)
							.map((item) => item.mutationId)
							.sort()
							.join('|') === observedIds
				);
				// A recovery's payload is layered from what it read: rebuild it, never re-decide.
				if (queued === null && source)
					throw Object.assign(new Error('write: recovery moved'), { code: 'rebuild' });
				if (queued === null) continue;
			} else {
				await queue.enqueue(mutation);
			}

			// Dirty-mark the resident record (create may target a record inserted by the
			// caller beforehand; absent is fine for a payload-only create). Enqueue is
			// ATOMIC-BY-COMPENSATION: if this second write fails, the queue insert is
			// rolled back (and a coalesced-away prior restored) so `write()` rejecting
			// means "nothing changed". A future schema may derive the dirty state FROM
			// the durable queue and delete this second write (and the compensation)
			// entirely.
			if (doc) {
				try {
					await renew('before-dirty-mark');
					await doc.incrementalModify((data) => {
						const local = (data.local ?? {}) as { dirty?: boolean; pendingMutationIds?: string[] };
						const pending = (
							Array.isArray(local.pendingMutationIds) ? local.pendingMutationIds : []
						).filter((id) => id !== prior?.mutationId);
						return {
							...data,
							local: {
								...local,
								dirty: true,
								pendingMutationIds: [...pending, mutation.mutationId],
							},
						};
					});
				} catch (error) {
					// CAS-CONDITIONAL compensation (#516 item 5): unwind ONLY a row the
					// drain has not touched. If the drain claimed the just-enqueued row in
					// the microtask window, it is in-flight work — deleting it would cancel
					// a push the server may be applying, and restoring `prior` would
					// resurrect a superseded intent alongside it. In that case adapt: leave
					// the queue as-is (the enqueue stands; only the dirty-mark is missing,
					// and the drain's ack/reject bookkeeping self-heals it) and rethrow.
					const unwound =
						(await queue.renewWriter(name, recordId, mutation.mutationId, nowMs(), true)) &&
						(await queue.removePending(mutation.mutationId));
					if (unwound && prior) await queue.replace(prior);
					throw error;
				}
			}

			committed = true;
			return {
				mutationId: mutation.mutationId,
				recordId: mutation.recordId,
				...(prior ? { supersededMutationId: prior.mutationId } : {}),
			};
		} catch (error) {
			writeFailed = true;
			throw error;
		} finally {
			try {
				try {
					await queue.releaseWriter(name, recordId, mutation.mutationId, nowMs());
				} catch (error) {
					if (!committed) throw error;
					await queue.releaseWriter(name, recordId, mutation.mutationId, nowMs());
				}
			} catch (error) {
				if (!committed && !writeFailed) throw error;
				if (committed) await queue.recordWriterReceipt(mutation.mutationId);
				try {
					input.observe?.({
						type: 'write.admission-release-failed',
						level: 'warn',
						collection: name,
						fields: { mutationId: mutation.mutationId, error: String(error) },
					});
				} catch {
					/* Telemetry cannot undo a durable write either. */
				}
			}
		}
	}
	throw new Error(
		`write(${requested.operation}): the mutation queue kept changing under "${requested.recordId}" — retry the intent`
	);
}

/**
 * Fields no dead-letter recovery may assert: every top-level key claimed by a
 * LIVE (non-rejected) queue row for the same record.
 *
 * A recovery revives an intent the server has already REFUSED. Every row still in
 * `pending()` is an intent the server has NOT refused — pending, claimed,
 * conflicted, or parked. Between the two, the live one owns any field they both
 * touch, and the recovery must carry none of them: whatever it carries is merged
 * LAST (`{...resident, ...prior, ...incoming}` in the coalescer, and a tail append
 * pushes after every live row), so a field it keeps is a field it OVERWRITES.
 *
 * This deliberately replaces an earlier `seq`-based "is it newer than the dead
 * letter" test, which was unsound in two ways the review found:
 *  - a coalesced replacement KEEPS the original `seq` and is distinguished only by
 *    the `coalesced` generation, so a crash that strands both generations
 *    (`coalesceInto` appends then removes — two storage ops) leaves a strictly
 *    newer row at an EQUAL seq that the comparison read as older;
 *  - the same keeping-the-original-seq rule means a newer edit can coalesce into a
 *    row whose seq is BELOW the dead letter's, so "newer intent" and "higher seq"
 *    are not the same relation at all.
 * Rather than reconstruct an ordering the queue does not actually guarantee, this
 * asks a question with no ordering in it. It is strictly more conservative: the
 * worst case is that a field the recovery wanted back is left to a live row that
 * also mentions it — visible, and the cashier can edit again — instead of a live
 * cart edit being silently rolled back.
 */
function fieldsOwnedByLiveRows(sameRecordQueued: readonly QueuedMutation[]): Set<string> {
	return new Set(
		sameRecordQueued
			.filter((row) => row.operation !== 'delete')
			.flatMap((row) => Object.keys(row.payload ?? {}))
	);
}

/**
 * The rebuilt outbound payload for a dead-letter recovery (#832 follow-up, R7a).
 *
 * For a CREATE this is the current resident, exactly as #1011 built it. For an
 * UPDATE the resident alone is not enough: a rejected row stops guarding its
 * record (`pendingRecordIds` skips it — #507 regression 4, deliberate), so a pull
 * adopts server truth over the resident. That is CORRECT — the server's
 * calculation is the source of truth and pulls are not re-blocked — but the
 * resident is then no longer a witness to what the cashier asked for, and a
 * rebuild taken purely from it sends the server its own values back. The edit
 * vanishes with nothing anywhere saying so. It survives in exactly one place: the
 * frozen payload on the rejected row, re-applied here on top of the resident.
 *
 * GRANULARITY — the queue row's TOP-LEVEL fields, and why not a diff:
 *  - There is nothing to diff against. A row stores `baseRevision` (a revision
 *    STRING, not a document); `conflictDocument` exists only for 409s, never for
 *    a 4xx dead letter. No pre-edit snapshot is persisted anywhere, so "the
 *    fields that changed" is not computable after the fact.
 *  - Top-level IS the write path's own merge granularity: `enqueueWriteIntent`'s
 *    coalescer merges `{...resident, ...prior, ...incoming}` shallowly, and the
 *    born-twice reconcile does the same. A deeper per-leaf merge would invent a
 *    semantics no other write in this engine uses, and for orders would emit
 *    hybrids (half-server, half-local `billing`) that neither side ever asserted.
 *
 * `meta_data` is NEVER recovered from the dead letter, for either operation. The
 * builders INJECT the `_woocommerce_pos_uuid` mirror into every payload
 * (`identifyRecord` → `mirrorRecordUuid`), so the field is present whether or not
 * the caller asked for it and its provenance cannot be recovered afterwards — the
 * review was right that any heuristic here guesses. Since the engine treats it as
 * one top-level array, re-applying is all-or-nothing, and a frozen array can only
 * be staler than the resident's. The resident's array is used instead, and the
 * enqueue pipeline re-mirrors the uuid into it. KNOWN LIMITATION: a meta-only edit
 * that a pull has since overwritten is therefore not recovered; recovering it
 * honestly needs the row to record which fields the caller actually asserted,
 * which is a schema change and out of scope here.
 *
 * The dropped fields go through `fieldsOwnedByLiveRows` — see there for why the
 * subtraction applies to the RESIDENT layer too, not just the recovered one.
 *
 * Nothing here bypasses sanitization: the result is handed to `enqueueWriteIntent`
 * as an ordinary intent payload, so every outbound sanitizer
 * (`sanitizeOutboundPayload`) still runs over it. That is what keeps this
 * from being the replay #832 exists to avoid — the FIELDS come back, the refused
 * SHAPE does not.
 */
function rebuiltRecoveryPayload(
	entry: QueuedMutation,
	residentPayload: Record<string, unknown>,
	sameRecordQueued: readonly QueuedMutation[]
): Record<string, unknown> {
	// A `pos-open` the drain refused over an order the store closed is never sent again.
	const refusedReopen = conflictRepushReopensClosedOrder(entry, entry.conflictDocument ?? null);
	const recovered =
		entry.operation === 'update'
			? Object.fromEntries(
					Object.entries(entry.payload ?? {}).filter(
						([key]) => key !== 'meta_data' && !(refusedReopen && key === 'status')
					)
				)
			: {};
	// Status is an intent, never an echo (ADR 0040): only the dead letter's own payload
	// names it, so a create keeps its birth status and a note edit sends none.
	const { status: _echo, ...resident } = residentPayload;
	const named =
		entry.collectionName === 'orders' && entry.payload?.status !== undefined && !refusedReopen
			? { status: entry.payload.status }
			: {};
	const merged: Record<string, unknown> =
		entry.collectionName === 'orders'
			? { ...resident, ...recovered, ...named }
			: { ...residentPayload, ...recovered };
	// Subtract from the WHOLE payload, resident layer included. The resident was
	// read before `enqueueWriteIntent` re-reads it, so it is a snapshot that a
	// concurrent cart edit can already have overtaken — and because the recovery's
	// payload merges last, keeping such a field would overwrite both the fresher
	// resident and the live row that owns it (the review's `line_items` rollback).
	for (const key of fieldsOwnedByLiveRows(sameRecordQueued)) delete merged[key];
	return merged;
}

/**
 * DEAD-LETTER RECOVERY (#832): turn one permanently-rejected row back into
 * pushable work by REBUILDING its payload from the record as it stands NOW, and
 * enqueueing that through the pipeline above.
 *
 * Rebuild, not replay. The mutation that dead-lettered is a frozen snapshot of a
 * payload the server has already refused; re-sending it earns the same 4xx
 * forever. The incident this exists for is exactly that: a guest checkout pushed
 * `billing.email: ''`, wc/v3 answered 400, the CREATE dead-lettered, and the sale
 * has lived only on the cashier's device ever since. The client no longer sends
 * that field — but only because the ENQUEUE path sanitizes it
 * (`sanitizeOutboundPayload`). So recovery routes through
 * `enqueueWriteIntent`: the resident record's stored `payload` is the local
 * truth, and running it through the normal build → sanitize → coalesce → dirty-
 * mark path means every sanitizer that has landed since the rejection applies,
 * without this function knowing what any of them are.
 *
 * For an UPDATE the resident alone is not enough (#832 follow-up, R7a). A
 * rejected row stops guarding its record, so a pull between the refusal and the
 * recovery replaces the resident with server truth — correctly, per the standing
 * "server calculation is the source of truth" ruling. Rebuilding from that
 * resident would send the server its own values back and the cashier's edit would
 * be gone with nothing anywhere recording it. So an update rebuild is
 * `current resident ⊕ the dead letter's edit fields` (`recoveredEditFields`,
 * which documents the granularity choice) — still through the same enqueue
 * pipeline, so the recovered fields are sanitized exactly like a fresh write.
 * When no pull intervened the two layers agree field-for-field and the rebuild is
 * unchanged from the resident-only one.
 *
 * Consequences of that choice, deliberately:
 *  - a FRESH `mutationId`. The payload differs from the rejected one, and the
 *    server replays by mutationId — reusing it would let a server-side dedupe
 *    answer with the old verdict or the old document.
 *  - the row lands at the queue TAIL (or coalesces into the record's last
 *    pending row, which for a rejected CREATE correctly yields one create
 *    carrying the merged snapshot). A dead letter has no queue position to
 *    defend: nothing is ordered behind a mutation the server refused.
 *  - the dead letter is removed only AFTER the replacement is durably enqueued.
 *    A crash in between leaves the dead letter listed and requeue-able — visible
 *    and recoverable — where the reverse order could drop a completed sale that
 *    exists nowhere else.
 *  - `requeueCount` increments per recovery and SURVIVES a second dead-lettering
 *    (the drain preserves it), so "requeued twice, still refused" is visible
 *    instead of reading as a fresh failure. There is no automatic retry: this
 *    runs only from an explicit `resolveConflict` call.
 *
 * Throws — leaving the dead letter untouched and still listed — in every case
 * where recovery would do harm rather than good:
 *  - the row is no longer 'rejected' (a concurrent resolution already settled
 *    it), so this call would produce a second live row for one dead letter;
 *  - the record is not resident: nothing to rebuild from, and inventing a
 *    payload from the rejected snapshot is the replay this exists to avoid;
 *  - the record has a DELETE queued, before or during the rebuild: the dead
 *    letter is an OLD intent, and recovering it would cancel a deletion the
 *    cashier asked for more recently;
 *  - a same-record push is in flight ('claimed'): the replacement could only
 *    append behind it, which for a rejected CREATE means an update reaching the
 *    server before the record exists.
 * Discard — or, for the in-flight case, a retry a moment later — is the honest
 * resolution.
 */
export async function requeueRejectedMutation(input: {
	db: RxDatabase;
	/** The dead letter to recover. Must still be status 'rejected'. */
	entry: QueuedMutation;
	mintUuid: () => string;
	now: () => string;
	observe?: SyncObserver;
}): Promise<{ mutationId: string; recordId: string }> {
	const snapshot = input.entry;
	const queue = queueFor(input.db);
	const collection = collectionOf(input.db, snapshot.collectionName);
	// Re-read the dead letter INSIDE this operation. The caller matched it from an
	// earlier snapshot, and two resolutions racing (two windows, a double-tap that
	// beat the button's disabled state) would otherwise each rebuild and each
	// remove, leaving two live rows for one dead letter. Everything below reads the
	// FRESH row, not the caller's copy — `requeueCount` in particular, or a second
	// recovery would re-report the count the first one already superseded.
	const entry = (await queue.all()).find((item) => item.mutationId === snapshot.mutationId);
	if (!entry || entry.status !== 'rejected') {
		throw new Error(
			`requeue: dead letter "${snapshot.mutationId}" was already settled — refresh the list`
		);
	}
	const doc = (await collection.findOne(entry.recordId).exec()) as MutationDoc | null;
	if (!doc) {
		throw new Error(
			`requeue: ${entry.collectionName}/${entry.recordId} is no longer on this device — there is nothing to rebuild the payload from; discard instead`
		);
	}
	const sameRecord = (rows: readonly QueuedMutation[]): QueuedMutation[] =>
		rows.filter(
			(item) => item.collectionName === entry.collectionName && item.recordId === entry.recordId
		);
	// Two rows the rebuild must never step around:
	//  - a queued DELETE supersedes the dead letter (the same rule the born-twice
	//    snapshot follows below). The rebuilt intent would COALESCE INTO it — the
	//    coalescer takes the INCOMING operation, so delete∘update = update — and
	//    silently cancel a deletion the cashier asked for more recently. A dead
	//    letter is an OLD intent being recovered; an old intent never wins.
	//  - a CLAIMED successor is a push already in flight. It cannot coalesce, so
	//    the rebuild would append BEHIND it — and for a rejected CREATE that means
	//    an update reaching the server before the record exists. Refusing and
	//    asking for a retry costs a second; guessing costs a spurious 404 dead
	//    letter on top of the one being recovered.
	const queued = sameRecord(await queue.pending());
	// The DELETE check reads EVERY same-record row, not just the pending ones
	// (PR #1016 review). `pending()` filters rejected rows out by design, so a
	// delete that itself dead-lettered was invisible here — and a dead-lettered
	// delete is still the cashier's most recent stated intent for the record.
	// Reviving an older update against it would push a change to a record they
	// have asked to remove. Recovering the DELETE is the honest way forward, so
	// this refuses and says so. (Field ownership below stays pending-only: a
	// rejected row is a refused intent with no live row to deliver it, and
	// subtracting its fields would silently gut this recovery instead.)
	const supersedingDelete = sameRecord(await queue.all()).some(
		(item) => item.operation === 'delete' && item.mutationId !== entry.mutationId
	);
	if (supersedingDelete) {
		throw new Error(
			`requeue: ${entry.collectionName}/${entry.recordId} is queued for deletion — sending the refused change again would undo that; discard instead`
		);
	}
	if (queued.some((item) => item.operation === 'delete')) {
		throw new Error(
			`requeue: ${entry.collectionName}/${entry.recordId} is queued for deletion — sending the refused change again would undo that; discard instead`
		);
	}
	if (queued.some((item) => item.status === 'claimed')) {
		throw new Error(
			`requeue: another change to ${entry.collectionName}/${entry.recordId} is being sent right now — try again in a moment`
		);
	}
	const resident = doc.toJSON() as { payload?: Record<string, unknown> };
	const residentPayload = resident.payload ?? {};
	const intent: WriteIntent =
		entry.operation === 'delete'
			? {
					collection: entry.collectionName as SyncCollectionName,
					operation: 'delete',
					recordId: entry.recordId,
				}
			: {
					collection: entry.collectionName as SyncCollectionName,
					operation: entry.operation,
					recordId: entry.recordId,
					// A create rebuilds from the resident alone; an update layers the
					// cashier's refused edit back on top of it. Either way no field a
					// LIVE queue row owns survives (R7a — see `rebuiltRecoveryPayload`).
					payload: rebuiltRecoveryPayload(entry, residentPayload, queued),
					...(entry.explicit === true ? { explicit: true } : {}),
				};
	const receipt = await enqueueWriteIntent({
		db: input.db,
		intent,
		mintUuid: input.mintUuid,
		now: input.now,
		...(input.observe ? { observe: input.observe } : {}),
		provenance: {
			requeuedFrom: entry.mutationId,
			requeueCount: (entry.requeueCount ?? 0) + 1,
			source: entry.payload,
			live: queued.map((item) => item.mutationId).sort(),
		},
	}).catch((error: { code?: string }) => {
		if (error?.code === 'rebuild') return null;
		throw error;
	});
	if (!receipt) return requeueRejectedMutation(input); // the dead letter moved: rebuild from it
	// The replacement is durable; retire the dead letter — CONDITIONALLY, so two
	// concurrent recoveries of one dead letter cannot both succeed. Exactly one
	// wins the CAS; the loser unwinds the replacement it just enqueued (still
	// pending — removePending refuses if a drain claimed it in the meantime, and
	// cancelling an in-flight push would be worse than letting the server's
	// born-twice guard absorb the duplicate) and refuses.
	if (!(await queue.removeIfStatus(entry.mutationId, 'rejected'))) {
		if (await queue.removePending(receipt.mutationId))
			await doc.incrementalModify(withoutPendingId(receipt.mutationId));
		throw new Error(
			`requeue: dead letter "${entry.mutationId}" was settled by something else mid-rebuild — refresh the list`
		);
	}
	// The dead-letter cleanup dropped this id from the record's pendingMutationIds
	// when it was rejected; enqueueWriteIntent has already re-marked the record
	// dirty under the replacement's id, so no extra bookkeeping is owed here.
	input.observe?.({
		type: 'queue.write.requeue-rebuilt',
		level: 'warn',
		collection: entry.collectionName,
		fields: {
			recordId: entry.recordId,
			mutationId: entry.mutationId,
			requeuedMutationId: receipt.mutationId,
			requeueCount: (entry.requeueCount ?? 0) + 1,
			rejectedStatus: entry.rejectedStatus,
			rejectedReason: entry.rejectedReason,
		},
	});
	return { mutationId: receipt.mutationId, recordId: receipt.recordId };
}

/**
 * The BORN-TWICE honest reconcile (gate2 #516 item 1): a create acked HTTP 200
 * means the server's born-twice guard matched an EXISTING document and
 * DISCARDED the pushed payload (201 is the only "applied" create — see
 * `PushResult.httpStatus` for why that outcome code, not a document diff, is
 * the comparison). Re-land the discarded local snapshot as a follow-up UPDATE
 * so the edit still reaches the server:
 *
 *  - a queued DELETE for the record supersedes everything — no follow-up;
 *  - a coalescable successor (last pending row, never pushed) absorbs the
 *    snapshot UNDER its own payload (the successor is newer — its fields win
 *    on overlap), via the same fresh-mutationId CAS swap as coalescing;
 *  - otherwise a fresh tail update enqueues, carrying the snapshot layered
 *    UNDER every queued successor's payload (successors push first; on overlap
 *    their newer values must win server-side too), based on the ack's revision.
 *    The append is CONDITIONAL (`enqueueWhen`): it applies only if the
 *    record's row-set is unchanged inside the serialized turn, so a racing
 *    write() can never end up BELOW the older snapshot (#516 review P1).
 *
 * Called from the drain's applyAck BEFORE the create is acknowledged: every
 * failure path THROWS — including CAS exhaustion under a hot same-record
 * writer (#516 review P2) — so the ack fails, the create stays queued, and
 * the next drain replays it into the same guard; the coalesce arm above makes
 * the retry idempotent. Only a queued delete returns null (ack completes; the
 * snapshot is moot).
 */
export async function requeueBornTwiceSnapshot(input: {
	db: RxDatabase;
	/** The pushed create whose payload the server discarded. */
	mutation: QueuedMutation;
	/** The ack's currentRevision — the EXISTING document's revision, the follow-up's base. */
	ackRevision: string | null;
	mintUuid: () => string;
	now: () => string;
	observe?: SyncObserver;
}): Promise<{ mutationId: string } | null> {
	const queue = queueFor(input.db);
	const { mutation } = input;
	// A create's status never becomes an update intent (ADR 0040): against a paid server
	// order the discarded snapshot's `pos-open` would be a reopen. A successor's named
	// status still layers over it.
	const { status: _createStatus, ...withoutStatus } = mutation.payload ?? {};
	const snapshot = mutation.collectionName === 'orders' ? withoutStatus : mutation.payload;
	const markBookkeeping = async (addId: string, dropId: string | null): Promise<void> => {
		const doc = (await collectionOf(input.db, mutation.collectionName)
			.findOne(mutation.recordId)
			.exec()) as MutationDoc | null;
		if (!doc) return;
		await doc.incrementalModify((data) => {
			const local = (data.local ?? {}) as { dirty?: boolean; pendingMutationIds?: string[] };
			const pending = (
				Array.isArray(local.pendingMutationIds) ? local.pendingMutationIds : []
			).filter((id) => id !== dropId);
			return { ...data, local: { ...local, dirty: true, pendingMutationIds: [...pending, addId] } };
		});
	};
	for (let attempt = 0; attempt < 10; attempt += 1) {
		const rows = (await queue.pending()).filter(
			(item) =>
				item.collectionName === mutation.collectionName &&
				item.recordId === mutation.recordId &&
				item.mutationId !== mutation.mutationId
		);
		// The record's fate is deletion — re-landing the snapshot would be undone anyway.
		if (rows.some((item) => item.operation === 'delete')) return null;
		const followUpId = input.mintUuid();
		const last = rows.at(-1);
		if (
			last &&
			last.explicit !== true &&
			(last.status === undefined || last.status === 'pending') &&
			(last.attempts ?? 0) === 0 &&
			(await queue.admissionState(last, Date.parse(input.now()))) === 'released'
		) {
			const replacement: QueuedMutation = {
				...last,
				// Release may have completed after the placement snapshot. Preserve its proof.
				...(last.admittedBy ? { admissionReleased: last.admittedBy } : {}),
				mutationId: followUpId,
				payload: sanitizeOutboundPayload(mutation.collectionName, {
					...snapshot,
					...last.payload,
				}),
				coalesced: (last.coalesced ?? 0) + 1,
				...(last.explicit || mutation.explicit ? { explicit: true } : {}),
				status: 'pending',
			};
			if (!(await queue.coalesceInto(last.mutationId, replacement))) continue;
			await markBookkeeping(followUpId, last.mutationId);
			input.observe?.({
				type: 'queue.write.born-twice-requeue',
				level: 'warn',
				collection: mutation.collectionName,
				fields: {
					recordId: mutation.recordId,
					mutationId: mutation.mutationId,
					followUpMutationId: followUpId,
				},
			});
			return { mutationId: followUpId };
		}
		const mergedPayload = rows.reduce<Record<string, unknown>>(
			(acc, item) => ({ ...acc, ...item.payload }),
			{ ...snapshot }
		);
		const payload = sanitizeOutboundPayload(mutation.collectionName, mergedPayload);
		// CONDITIONAL tail append (#516 review P1): the placement decision was made
		// on the `rows` read above — prove it still holds INSIDE the queue's
		// serialized turn. A concurrent write() landing between that read and this
		// append would sit at a LOWER seq than the follow-up, so the follow-up
		// (the OLDER snapshot, which also never layered that edit) would push
		// after it and overwrite its fields server-side. The precondition pins the
		// record's exact row-set (any concurrent enqueue adds an id; any coalesce
		// swaps one); on mismatch re-read and re-decide — the fresh row then
		// becomes a coalescable successor the snapshot merges UNDER.
		const observedIds = rows
			.map((item) => item.mutationId)
			.sort()
			.join('|');
		const queued = await queue.enqueueWhen(
			{
				mutationId: followUpId,
				collectionName: mutation.collectionName,
				operation: 'update',
				recordId: mutation.recordId,
				origin: 'existing',
				payload,
				baseRevision: input.ackRevision,
				queuedAt: input.now(),
				// The follow-up carries every contributor's payload, so it carries the
				// release too: one explicit contributor makes the recovery explicit.
				...(mutation.explicit === true || rows.some((item) => item.explicit === true)
					? { explicit: true }
					: {}),
			},
			(fresh) =>
				fresh
					.filter(
						(item) =>
							item.collectionName === mutation.collectionName &&
							item.recordId === mutation.recordId &&
							item.mutationId !== mutation.mutationId &&
							item.status !== 'rejected'
					)
					.map((item) => item.mutationId)
					.sort()
					.join('|') === observedIds
		);
		if (queued === null) continue;
		await markBookkeeping(followUpId, null);
		input.observe?.({
			type: 'queue.write.born-twice-requeue',
			level: 'warn',
			collection: mutation.collectionName,
			fields: {
				recordId: mutation.recordId,
				mutationId: mutation.mutationId,
				followUpMutationId: followUpId,
			},
		});
		return { mutationId: followUpId };
	}
	// Livelocked queue (#516 review P2): THROW rather than give up quietly — a
	// null return here would let applyAck COMPLETE, the drain would acknowledge
	// the create, and the discarded snapshot would silently vanish under
	// sustained same-record writes. Failing the ack keeps the create queued
	// (the docblock's promise): the next drain replays it into the same
	// born-twice guard and this reconcile re-runs against a quieter queue.
	throw new Error(
		`born-twice requeue: the mutation queue kept changing under "${mutation.recordId}" — create ack refused; the replay retries`
	);
}
