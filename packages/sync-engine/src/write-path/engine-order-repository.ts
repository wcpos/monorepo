/** The apps/main order repository: local-work guards, delete/resync reconciliation,
 * and the custom-pull checkpoint and epoch store used by the scheduler fetcher. */

import {
	assertBulkSuccess,
	hasPosRefundStamp,
	normalizeCheckpoint,
	type OrderDocument,
	reconcileRefundIds,
	type RemoteId,
	type SyncCheckpoint,
	withOrderColumns,
	wooIdOf,
} from '@wcpos/sync-core';

import { findAllUncached } from '../collections/find-all-uncached';
import { engineWarn } from '../engine-logger';
import { stripOrderManifestDigest } from '../local-coverage/existence-manifest-population';
import { removeCollectionCoverageLanes } from '../local-coverage/remove-collection-coverage-lanes';
import {
	type ManifestCollection,
	removeManifestByWooIds,
	upsertManifestRows,
} from '../local-coverage/rx-existence-manifest-repository';
import { mergeProtectedOrderMeta } from './merge-protected-order-meta';
import { createOrderPendingMutationIds } from './order-pull-guard';
import { orderStorageIdsForWooDeletes } from './order-tombstones';
import { hasPendingLocalWork, stampedRevision, withoutUnchanged } from './local-work-guard';
import { adoptedSync, carriedFacts, readoptRequested, residentRevision } from './order-revision';
import { type RefundChildrenCollection, removeRefundChildren } from './refund-children';
// Direct import: the scheduler index evaluates the drain and the descriptors, which read this
// module's constants while it is still initialising (see package-seam.test.ts).
import { seedRefundParentLane } from '../scheduler/rx-refund-scheduler-task-seeder';
import { RxSchedulerTaskStateRepository } from '../scheduler/rx-scheduler-task-state-repository';

import type { ExistenceManifestDocument } from '../local-coverage/existence-manifest-schema';
import type { LocalRefundDocument } from '../collections/refund-schema';
export { POS_ORDER_IDENTITY_META_KEYS } from './merge-protected-order-meta';

const CUSTOM_PULL_CHECKPOINT_ID = 'custom-pull';
/**
 * The orders collection's local document holding receipt print counts for orders not resident
 * yet: `upsertMany` (the pull's materialisation) applies an entry when its order lands, then
 * deletes it. A resync stashes counts here before clearing orders; the previous-generation drain
 * stashes the counts its database held for orders the current one does not hold yet.
 */
export const RESYNC_RECEIPT_PRINT_COUNTS_ID = 'resync-receipt-print-counts';

type StoredOrderDoc = {
	toJSON(): unknown;
	/** rxdb's write queue: the modifier runs against the CURRENT document when the write lands. */
	incrementalModify?(
		modifier: (
			data: Record<string, unknown>
		) => Record<string, unknown> | Promise<Record<string, unknown>>
	): Promise<unknown>;
};

type PrintCountStash = { counts: Record<string, number> };

type OrdersCollection = {
	getLocal(id: string): Promise<{
		get(key: 'counts'): Record<string, number>;
		remove(): Promise<unknown>;
		/** rxdb's write queue: the modifier re-runs on the LATEST data until it lands. */
		incrementalModify(
			modifier: (data: PrintCountStash) => PrintCountStash | Promise<PrintCountStash>
		): Promise<unknown>;
	} | null>;
	insertLocal(id: string, data: PrintCountStash): Promise<unknown>;
	upsertLocal(id: string, data: PrintCountStash): Promise<unknown>;
	bulkInsert(docs: unknown[]): Promise<{ error: { status: number; documentId: string }[] }>;
	bulkUpsert(docs: unknown[]): Promise<unknown>;
	bulkRemove(ids: string[]): Promise<unknown>;
	findByIds(ids: string[]): { exec(): Promise<Map<string, StoredOrderDoc>> };
	find(query?: unknown): { exec(): Promise<StoredOrderDoc[]> };
	count(): { exec(): Promise<number> };
};

type SyncCheckpointDoc = {
	checkpoint?: Partial<SyncCheckpoint> | null;
	epoch?: string;
};

type SyncCheckpointsCollection = {
	findOne(id: string): { exec(): Promise<SyncCheckpointDoc | null> };
	upsert(doc: Record<string, unknown>): Promise<unknown>;
};

/** Structural: the collections the order repository touches — any engine scope database satisfies it. */
export type OrderRepositoryDatabase = {
	recordMutations?: unknown;
	// The scope database always has it; only structural test fakes omit it.
	coverageLanes?: Parameters<typeof removeCollectionCoverageLanes>[0];
	// Likewise: read through RxSchedulerTaskStateRepository, resolved when the reset runs.
	schedulerTaskStates?: unknown;
	orders: OrdersCollection;
	refunds: RefundChildrenCollection;
	existenceManifestOrders: ManifestCollection;
	syncCheckpoints: SyncCheckpointsCollection;
	close(): Promise<unknown>; // RxDatabase.close() resolves boolean; the repository only awaits it
};

/**
 * Change the print-count stash ATOMICALLY: the modifier runs inside rxdb's incremental write of
 * the latest local document (re-run on a conflict), never against a snapshot read earlier — the
 * pull and the previous-generation drain both write it, and a read-modify-write from a stale copy
 * would drop the other's entries.
 */
export async function modifyStashedPrintCounts(
	orders: Pick<OrdersCollection, 'getLocal' | 'insertLocal'>,
	modify: (
		counts: Record<string, number>
	) => Record<string, number> | Promise<Record<string, number>>,
	options: { createIfMissing: boolean }
): Promise<void> {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const doc = await orders.getLocal(RESYNC_RECEIPT_PRINT_COUNTS_ID);
		if (doc) {
			await doc.incrementalModify(async (data) => ({
				...data,
				counts: await modify({ ...data?.counts }),
			}));
			return;
		}
		if (!options.createIfMissing) return;
		try {
			await orders.insertLocal(RESYNC_RECEIPT_PRINT_COUNTS_ID, { counts: await modify({}) });
			return;
		} catch (error) {
			// Another writer created it first: modify theirs on the next turn.
			if (attempt > 0) throw error;
		}
	}
}

/** The larger of two receipt print counts; undefined only when neither has one. */
function largerPrintCount(a: unknown, b: unknown): number | undefined {
	const counts = [a, b].filter((value): value is number => typeof value === 'number');
	return counts.length === 0 ? undefined : Math.max(...counts);
}

/** `next` as written over `current`, keeping the larger receipt print count of the two. */
function withPreservedPrintCount(
	current: Record<string, unknown>,
	next: Record<string, unknown>
): Record<string, unknown> {
	const count = largerPrintCount(
		(current.local as { receiptPrintCount?: unknown } | undefined)?.receiptPrintCount,
		(next.local as { receiptPrintCount?: unknown } | undefined)?.receiptPrintCount
	);
	if (count === undefined) return next;
	return { ...next, local: { ...(next.local as object), receiptPrintCount: count } };
}

/**
 * THE one way a stashed receipt print count reaches an order: for each stashed uuid (of `uuids`,
 * when given) whose order is resident, raise its count through the order's OWN incremental write
 * (read inside the write turn — never lowered), then retire the entry, unless it was raised again
 * meanwhile. The pull calls it after every commit; the previous-generation drain calls it right
 * after stashing. Whichever runs last applies the entry, so it is never left behind.
 */
export async function applyStashedPrintCounts(
	orders: Pick<OrdersCollection, 'getLocal' | 'insertLocal' | 'findByIds'>,
	uuids?: readonly string[]
): Promise<void> {
	const stash = await orders.getLocal(RESYNC_RECEIPT_PRINT_COUNTS_ID);
	if (!stash) return;
	const counts = { ...stash.get('counts') };
	const wanted = Object.keys(counts).filter((uuid) => uuids === undefined || uuids.includes(uuid));
	if (wanted.length === 0) return;
	const applied: Record<string, number> = {};
	for (const [uuid, doc] of await orders.findByIds(wanted).exec()) {
		const count = counts[uuid]!;
		await doc.incrementalModify?.((data) =>
			withPreservedPrintCount(data, {
				...data,
				local: { ...(data.local as object), receiptPrintCount: count },
			})
		);
		applied[uuid] = count;
	}
	await retireAppliedPrintCounts(orders, applied);
}

/**
 * Retire stash entries that reached their order, each only if it was not raised since (a larger
 * count stashed meanwhile stays for the next apply). An emptied stash goes, conditionally.
 */
async function retireAppliedPrintCounts(
	orders: Pick<OrdersCollection, 'getLocal' | 'insertLocal' | 'findByIds'>,
	applied: Readonly<Record<string, number>>
): Promise<void> {
	if (Object.keys(applied).length === 0) return;
	await modifyStashedPrintCounts(
		orders,
		async (current) => {
			// Verified INSIDE the stash's write turn: an entry goes only while the order it was
			// applied to is still resident and still holds at least that count. A reset-for-resync
			// that removed the order meanwhile (keeping the entry for the repull) keeps it here too.
			const residents = await orders.findByIds(Object.keys(applied)).exec();
			for (const uuid of Object.keys(applied)) {
				const resident = residents.get(uuid)?.toJSON() as
					{ local?: { receiptPrintCount?: unknown } } | undefined;
				const held = resident?.local?.receiptPrintCount;
				if (resident && typeof held === 'number' && held >= (current[uuid] ?? 0)) {
					delete current[uuid];
				}
			}
			return current;
		},
		{ createIfMissing: false }
	);
	const latest = await orders.getLocal(RESYNC_RECEIPT_PRINT_COUNTS_ID);
	if (latest && Object.keys(latest.get('counts') ?? {}).length === 0) {
		await latest.remove().catch(() => undefined);
	}
}

/** Drop applied entries from the print-count stash (atomically — see `modifyStashedPrintCounts`). */
export async function retireStashedPrintCounts(
	orders: Pick<OrdersCollection, 'getLocal' | 'insertLocal'>,
	uuids: readonly string[]
): Promise<void> {
	await modifyStashedPrintCounts(
		orders,
		(counts) => {
			for (const uuid of uuids) delete counts[uuid];
			return counts;
		},
		{ createIfMissing: false }
	);
	// An emptied stash goes — but only if it is STILL empty: the removal is conditional on the
	// revision just read, so a concurrent stash landing first makes it refuse, and the entry stays.
	const latest = await orders.getLocal(RESYNC_RECEIPT_PRINT_COUNTS_ID);
	if (latest && Object.keys(latest.get('counts') ?? {}).length === 0) {
		await latest.remove().catch(() => undefined);
	}
}

/**
 * THE merge rule for the print-count stash, for every writer: an entry keeps the LARGER of the
 * stashed count and the incoming one — a receipt count only ever goes up.
 */
function mergePrintCounts(
	stashed: Record<string, number>,
	incoming: Readonly<Record<string, number>>
): Record<string, number> {
	for (const [uuid, count] of Object.entries(incoming)) {
		stashed[uuid] = Math.max(stashed[uuid] ?? 0, count);
	}
	return stashed;
}

/** Add entries to the print-count stash (atomically, by `mergePrintCounts`). */
export function stashPrintCounts(
	orders: Pick<OrdersCollection, 'getLocal' | 'insertLocal'>,
	entries: Readonly<Record<string, number>>
): Promise<void> {
	return modifyStashedPrintCounts(orders, (counts) => mergePrintCounts(counts, entries), {
		createIfMissing: true,
	});
}

// An absent contact key means the store withheld it from this reader, never that it is empty.
// We compare billing emails to link the order to a new customer. Losing the email would
// also drop that link.
function keepWithheldContactDetails(
	resident: Record<string, unknown> | undefined,
	incoming: Record<string, unknown>
): Record<string, unknown> {
	const isAddress = (value: unknown): value is Record<string, unknown> =>
		typeof value === 'object' && value !== null && !Array.isArray(value);
	let result = incoming;
	for (const key of ['billing', 'shipping']) {
		const previous = resident?.[key];
		const next = incoming[key];
		if (!isAddress(previous) || !isAddress(next)) {
			continue;
		}
		if (
			(previous.first_name ?? '') === (next.first_name ?? '') &&
			(previous.last_name ?? '') === (next.last_name ?? '')
		) {
			result = { ...result, [key]: { ...previous, ...next } };
		}
	}
	return result;
}

export type OrderIngestionContext =
	| { source: 'ack'; mutationId: string; recordId: string }
	/** An order handed over by a page or an answer, which may leave out contact keys. */
	| { source: 'snapshot' }
	/** `requestedAt`: when the pull's request went out, read before the fetch. */
	| { source: 'pull'; requestedAt: number };

export class EngineOrderRepository {
	constructor(private readonly db: OrderRepositoryDatabase) {}

	/** Returns the subset the storage guard actually applied, so the ingest site can
	 * record manifest rows for exactly those documents (the guard-skipped-manifest class,
	 * Greptile P1 on this PR — same contract as `collectionSchedulerRepository`). */
	async upsertMany(
		documents: OrderDocument[],
		context?: OrderIngestionContext
	): Promise<readonly OrderDocument[]> {
		if (documents.length === 0) return [];
		// Offline-first guard: a pulled server row must never clobber a local edit that hasn't drained
		// yet. Pull ingestion carries server truth with
		// `local.dirty === false`, so dropping any incoming id whose ALREADY-STORED counterpart carries
		// un-drained local work protects the edit at the storage boundary in its own right — independent
		// of the adapter-level pending-set filter, which can't see a row that is `local.dirty` (or holds
		// `pendingMutationIds`) without being in the passed pending set. This is the same protection
		// `resetForResync` (F8) and `removeDeletedOrders` (F6) already apply via `unprotectedOrders`.
		const residents = await this.db.orders
			.findByIds(documents.map((document) => document.uuid))
			.exec();
		const ack = context?.source === 'ack' ? context : undefined;
		// An ack echo carries the server's stamp of the authenticated user (#936); a read carries a reassignment.
		// An equal stamp means nothing new on the server; adopting would undo the ack's kept identity (#936).
		// A readopt is a corrective adoption and takes the server's identity (ADR 0040 §1.3).
		const identitySourceFor = (resident: unknown, incoming: { remoteId: unknown }) => {
			if (ack) return 'server';
			if (readoptRequested(this.db, incoming.remoteId)) return 'read';
			const stamp = stampedRevision(resident);
			return stamp !== null && stamp === stampedRevision(incoming) ? 'server' : 'read';
		};
		// A pull requested BEFORE the resident was adopted whole answers with an older document.
		// Measured: dev-next 2026-10-23, orders 115547/115569 — a boot pull answered mid-create
		// landed after the ack and zeroed the till's total. WooCommerce saves an order several
		// times during one create (before totals, taxes, total, status), so a read between those
		// saves is a half-made order; `date_modified_gmt` cannot tell them apart (the saves can
		// share one second). Cost: a change another till made inside that window waits for the
		// next pull or the change signal; it is never lost.
		const holdsNewerDocument = (resident: unknown) =>
			context?.source === 'pull' &&
			residentRevision(resident as { sync?: unknown }).adoptedAfter(context.requestedAt);
		const keepsResident = (id: string, resident: unknown) =>
			(id !== ack?.recordId && hasPendingLocalWork(resident)) || holdsNewerDocument(resident);
		let applicable = documents.filter(
			(document) => !keepsResident(document.uuid, residents.get(document.uuid)?.toJSON())
		);
		if (applicable.length === 0) return [];
		const stash = await this.db.orders.getLocal(RESYNC_RECEIPT_PRINT_COUNTS_ID);
		const counts = { ...stash?.get('counts') };
		// Leg-3 (ADR 0015): the order existence manifest is seeded by the INGEST SITE, which holds the
		// `Materialized` envelope and knows which documents it applied (ADR 0028 rider) — see
		// `upsertManifestRows` below. This boundary only guarantees no `_rxdb_digest` reaches storage.
		const materialized = applicable.map((document) => ({
			storedDocument: stripOrderManifestDigest(document),
		}));
		const identitySources = new Map<string, 'server' | 'read'>();
		const snapshotFields = new Map<string, readonly string[]>();
		for (const entry of materialized) {
			const resident = residents.get(entry.storedDocument.uuid)?.toJSON() as
				{ payload?: Record<string, unknown>; local?: { receiptPrintCount?: number } } | undefined;
			// Pulls replace sync bookkeeping, but must not reset prints observed by this till. A stashed
			// count applies even over a resident: a writer that stashed it may have raced this order's
			// first materialisation, and the larger count is the one the till printed.
			const residentCount = resident?.local?.receiptPrintCount;
			const stashedCount = counts[entry.storedDocument.uuid];
			const receiptPrintCount =
				residentCount === undefined
					? stashedCount
					: stashedCount === undefined
						? residentCount
						: Math.max(residentCount, stashedCount);
			if (receiptPrintCount !== undefined) {
				const local = {
					...entry.storedDocument.local,
					receiptPrintCount,
				};
				entry.storedDocument = { ...entry.storedDocument, local };
			}
			if (context?.source === 'snapshot' && resident) {
				const incoming = entry.storedDocument.payload.billing;
				entry.storedDocument = {
					...entry.storedDocument,
					payload: keepWithheldContactDetails(resident.payload, entry.storedDocument.payload),
				};
				const merged = entry.storedDocument.payload.billing;
				if (
					Object.prototype.hasOwnProperty.call(merged ?? {}, 'email') &&
					!Object.prototype.hasOwnProperty.call(incoming ?? {}, 'email')
				) {
					const sync = { ...entry.storedDocument.sync, keptFields: ['billing.email'] };
					entry.storedDocument.sync = sync;
					snapshotFields.set(entry.storedDocument.uuid, sync.keptFields);
				}
			}
			const localMeta = Array.isArray(resident?.payload?.meta_data)
				? resident.payload.meta_data
				: [];
			const identitySource = identitySourceFor(resident, entry.storedDocument);
			if (resident) identitySources.set(entry.storedDocument.uuid, identitySource);
			const serverMeta = mergeProtectedOrderMeta(
				localMeta,
				Array.isArray(entry.storedDocument.payload.meta_data)
					? entry.storedDocument.payload.meta_data
					: [],
				identitySource
			);

			if (serverMeta.length > 0) {
				entry.storedDocument = {
					...entry.storedDocument,
					payload: { ...entry.storedDocument.payload, meta_data: serverMeta },
				};
			}
		}
		// Promote the filter/sort columns at the single storage boundary so the in-flight OrderDocument
		// stays free of storage concerns and every stored order is queryable by the indexed columns.
		// The resident's own revision facts ride the comparison, so an unchanged pull stays
		// skipped; a document actually written is stamped as adopted. A corrective refresh
		// (`readopt`) writes even under an equal stamp (ADR 0040 §1.3).
		const pulled = materialized.map(({ storedDocument }) => {
			const document = withOrderColumns(storedDocument);
			const resident = residents.get(document.uuid)?.toJSON();
			return { ...document, sync: carriedFacts(document.sync, resident) };
		});
		const readopt = (document: { remoteId: unknown }) =>
			readoptRequested(this.db, document.remoteId);
		// A pull's document is as old as its request, not its landing: dated at the write, a read sent
		// before a money answer and landing after it would hold that answer (`holdsDocument`) and
		// refuse the refresh sent after the answer (`holdsNewerDocument`).
		const adoptedAt = context?.source === 'pull' ? context.requestedAt : Date.now();
		let changed = [
			...withoutUnchanged(
				this.db.orders,
				residents,
				pulled.filter((document) => !readopt(document))
			),
			...pulled.filter(readopt),
		].map((document) => {
			const sync = adoptedSync(document.sync, adoptedAt);
			const keptFields = snapshotFields.get(document.uuid);
			return { ...document, sync: keptFields ? { ...sync, keptFields } : sync };
		});
		// A new order is inserted in bulk. An order already resident is written through its OWN
		// incremental write, whose modifier reads the document CURRENT at the write — so a receipt
		// count raised since the residency read above (a receipt printed, the previous-generation
		// drain carrying one) is kept, never overwritten by this pull's older snapshot. (rxdb's
		// bulkUpsert updates an existing document the same way, one queued write per document, but
		// with a modifier that ignores the current data.)
		const skipped = new Set<string>();
		const heldIds = this.db.recordMutations
			? createOrderPendingMutationIds(this.db.recordMutations, ack?.mutationId)
			: async () => new Set<string>();
		const currentResidents =
			changed.length > 0
				? await this.db.orders.findByIds(changed.map((document) => document.uuid)).exec()
				: new Map<string, StoredOrderDoc>();
		for (const [uuid, resident] of currentResidents) residents.set(uuid, resident);
		const held = await heldIds();
		changed = changed.filter((document) => {
			if (
				held.has(document.uuid) ||
				keepsResident(document.uuid, currentResidents.get(document.uuid)?.toJSON())
			) {
				skipped.add(document.uuid);
				return false;
			}
			return true;
		});
		const inserts = changed.filter((document) => !residents.has(document.uuid));
		const updates = changed.filter((document) => residents.has(document.uuid));
		if (inserts.length > 0) {
			const result = await this.db.orders.bulkInsert(inserts);
			assertBulkSuccess(
				{ error: result.error.filter((error) => error.status !== 409) },
				'order insert'
			);
			const conflicts = new Set(result.error.map((error) => error.documentId));
			const winners = conflicts.size
				? await this.db.orders.findByIds([...conflicts]).exec()
				: new Map<string, StoredOrderDoc>();
			for (const document of inserts.filter((row) => conflicts.has(row.uuid))) {
				const winner = winners.get(document.uuid);
				if (!winner) skipped.add(document.uuid);
				else {
					residents.set(document.uuid, winner);
					updates.push(document);
				}
			}
		}
		for (const document of updates) {
			const resident = residents.get(document.uuid)!;
			if (resident.incrementalModify) {
				await resident.incrementalModify(async (current) => {
					// Re-run inside RxDB's per-record write queue, including on conflict retry.
					if (keepsResident(document.uuid, current) || (await heldIds()).has(document.uuid)) {
						skipped.add(document.uuid);
						return current;
					}
					skipped.delete(document.uuid);
					// A hint may have landed and drained since the early residency snapshot.
					const localMeta = (current.payload as Record<string, unknown> | undefined)?.meta_data;
					return withPreservedPrintCount(current, {
						...document,
						// A stamp that landed after this pull's snapshot is newer than its document.
						sync: carriedFacts(document.sync, current, adoptedAt),
						payload: {
							...document.payload,
							meta_data: mergeProtectedOrderMeta(
								Array.isArray(localMeta) ? localMeta : [],
								Array.isArray(document.payload.meta_data) ? document.payload.meta_data : [],
								// Promoted columns come from the early merge; deciding again could split meta from columns.
								identitySources.get(document.uuid) ?? identitySourceFor(current, document)
							),
						},
					});
				});
			} else {
				assertBulkSuccess(
					await this.db.orders.bulkUpsert([document]),
					'engine-order-repository upsert'
				);
			}
		}
		changed = changed.filter((document) => !skipped.has(document.uuid));
		applicable = applicable.filter((document) => !skipped.has(document.uuid));
		// Stash entries this commit wrote into its documents are retired; anything stashed since this
		// pull read the stash lands now.
		const written: Record<string, number> = {};
		for (const document of changed) {
			const stashed = counts[document.uuid];
			if (stashed !== undefined) written[document.uuid] = stashed;
		}
		await retireAppliedPrintCounts(this.db.orders, written);
		if (changed.length > 0) {
			await applyStashedPrintCounts(
				this.db.orders,
				changed.map((document) => document.uuid)
			);
		}
		const parents = applicable.filter(
			(order) => order.remoteId !== null && Array.isArray(order.payload.refunds)
		);
		const heldByParent = new Map<number, LocalRefundDocument[]>();
		if (parents.length > 0) {
			const held = await this.db.refunds
				.find({
					selector: {
						'payload.parent_id': { $in: parents.map((order) => wooIdOf(order.remoteId!)) },
					},
				})
				.exec();
			for (const doc of held) {
				const refund = doc.toJSON();
				const group = heldByParent.get(refund.payload.parent_id) ?? [];
				group.push(refund);
				heldByParent.set(refund.payload.parent_id, group);
			}
		}
		const candidates = new Set<string>();
		for (const order of parents) {
			if (order.remoteId === null || !Array.isArray(order.payload.refunds)) continue;
			const held = heldByParent.get(wooIdOf(order.remoteId)) ?? [];
			const { remove } = reconcileRefundIds(
				order.payload.refunds,
				held.map((doc) => doc.payload.id)
			);
			for (const doc of held) {
				if (remove.includes(doc.payload.id)) candidates.add(doc.uuid);
			}
		}
		// Another upsert may have stored a newer summary during the child lookup.
		// Only current stored authority can confirm deletions or request missing children.
		const currentParents =
			parents.length > 0
				? await this.db.orders.findByIds(parents.map((order) => order.uuid)).exec()
				: new Map<string, StoredOrderDoc>();
		const removeIds: string[] = [];
		const missingParents: RemoteId[] = [];
		for (const stored of currentParents.values()) {
			const order = stored.toJSON() as OrderDocument;
			if (order.remoteId === null) continue;
			const held = heldByParent.get(wooIdOf(order.remoteId)) ?? [];
			const { remove, missing } = reconcileRefundIds(
				order.payload.refunds,
				held.map((doc) => doc.payload.id)
			);
			removeIds.push(
				...held
					.filter((doc) => candidates.has(doc.uuid) && remove.includes(doc.payload.id))
					.map((doc) => doc.uuid)
			);
			if (missing.length > 0) missingParents.push(order.remoteId);
		}
		if (removeIds.length > 0)
			assertBulkSuccess(
				await this.db.refunds.bulkRemove(removeIds),
				'engine-order-repository refund reconciliation'
			);
		for (const parentRemoteId of missingParents) {
			try {
				// A summary can announce a refund after an active walk's last request.
				await seedRefundParentLane({ database: this.db, parentRemoteId, coalesceInFlight: true });
			} catch (error) {
				engineWarn('Refund parent seed failed after order ingestion', {
					context: { parentRemoteId, error: String(error) },
				});
			}
		}
		return applicable;
	}

	/**
	 * Seed the order existence manifest (Leg-3, ADR 0015) with rows the CALLER extracted from the
	 * pull's `Materialized` envelopes. The pull lanes call this AFTER their `upsertMany`, for the
	 * documents that were actually applied: rows written before their documents would leave an
	 * orphan row on an abort, and rows for skipped documents would claim local residency the store
	 * does not have.
	 */
	async upsertManifestRows(rows: readonly ExistenceManifestDocument[]): Promise<void> {
		if (rows.length === 0) return;
		await upsertManifestRows(this.db.existenceManifestOrders, [...rows]);
	}

	async count(): Promise<number> {
		return this.db.orders.count().exec();
	}

	/**
	 * Apply the server order-delete channel (F6). Resolve each deleted remoteId to its stored uuid
	 * key and remove the local order — EXCEPT any order with queued local work (pending mutation or
	 * `local.dirty`), which stays resident so an offline POS edit is never clobbered by an upstream
	 * delete (mirrors the pull-apply guard). Born-local orders (null remoteId) are never matched.
	 * Full-scan census like deleteProducts — order fields live in an unindexable payload blob.
	 *
	 * A PROTECTED order keeps its manifest row too. Dropping the row while the document survives
	 * would leave the order invisible to the existence reconcile — the manifest is the local side
	 * of that diff — so it could never be pruned again once its local work was pushed, until a
	 * boot prime happened to repair it. This mirrors removeTargeted's protected-id filter (#949).
	 */
	async removeDeletedOrders(
		remoteIds: RemoteId[],
		pendingMutationOrderIds?: ReadonlySet<string>
	): Promise<void> {
		if (remoteIds.length === 0) return;
		const { unprotected, protectedRemoteIds } = await this.orderCensus(pendingMutationOrderIds);
		const storageIds = orderStorageIdsForWooDeletes(unprotected, remoteIds);
		if (storageIds.length > 0)
			assertBulkSuccess(
				await this.db.orders.bulkRemove(storageIds),
				'engine-order-repository remove'
			);
		await removeRefundChildren(
			this.db.refunds,
			remoteIds.filter((remoteId) => !protectedRemoteIds.has(remoteId))
		);
		// Leg-3 maintenance invariant (ADR 0015): depurate the deleted remoteIds from the order
		// manifest — except the ones whose document we just declined to remove.
		await removeManifestByWooIds(
			this.db.existenceManifestOrders,
			remoteIds.filter((remoteId) => !protectedRemoteIds.has(remoteId)).map(wooIdOf)
		);
	}

	/**
	 * Reconcile local orders for a journal reset (F8). The re-pull from zero repopulates the current
	 * generation, so every local order that is NOT protected by queued local work is cleared first —
	 * otherwise an order absent from the new generation lingers as a phantom. A dirty/pending order
	 * (its uuid in the pending set) stays resident so an offline POS edit survives.
	 */
	async resetForResync(pendingMutationOrderIds?: ReadonlySet<string>): Promise<void> {
		// The orders' lanes claimed records this reset removes; demote them as Clear & Sync does (F2 B2).
		if (this.db.coverageLanes) await removeCollectionCoverageLanes(this.db.coverageLanes, 'orders');
		const removable = await this.unprotectedOrders(pendingMutationOrderIds);
		const counts: Record<string, number> = {};
		for (const document of removable) {
			const local = document.local as typeof document.local & { receiptPrintCount?: number };
			if (local?.receiptPrintCount !== undefined) counts[document.uuid] = local.receiptPrintCount;
		}
		// Persist before deleting orders: the next pull batch uses a new repository. Atomic: the
		// previous-generation drain may be stashing at the same time.
		if (Object.keys(counts).length > 0) {
			await stashPrintCounts(this.db.orders, counts);
		}
		if (removable.length > 0) {
			const removal = assertBulkSuccess(
				await this.db.orders.bulkRemove(removable.map((doc) => doc.uuid)),
				'engine-order-repository remove'
			) as { success?: { toJSON?(): unknown }[] } | undefined;
			// …and again from what was actually removed: a count raised on a resident after the read
			// above (an apply of a stashed count) must not be lost with it. Larger wins.
			const removedCounts: Record<string, number> = {};
			for (const doc of removal?.success ?? []) {
				const row = doc.toJSON?.() as
					{ uuid?: string; local?: { receiptPrintCount?: unknown } } | undefined;
				const count = row?.local?.receiptPrintCount;
				if (row?.uuid && typeof count === 'number') removedCounts[row.uuid] = count;
			}
			if (Object.keys(removedCounts).length > 0) {
				await stashPrintCounts(this.db.orders, removedCounts);
			}
		}
		// A walk that started during the scan above published a lane over orders just removed.
		if (this.db.coverageLanes) await removeCollectionCoverageLanes(this.db.coverageLanes, 'orders');
		// Forget the completed orders walks, or the seeder's completed-dedupe skips the re-walk of
		// a range this reset emptied (#3605). Completed only: an in-flight row is a running walk
		// (this reset runs inside one) whose lease renews by compare-and-replace on that row.
		if (this.db.schedulerTaskStates) {
			const tasks = new RxSchedulerTaskStateRepository(this.db);
			for (const state of await tasks.readForCollections(['orders'])) {
				// Compare-and-remove: a row re-claimed since the read is left as it is.
				if (state.status === 'completed') await tasks.remove(state);
			}
		}
		// A retry may find the parents already gone. Sweep against current residency,
		// retaining POS-stamped history even when its parent is not held locally.
		const held = (await findAllUncached(this.db.refunds, { selector: {} })).map((doc) =>
			doc.toJSON()
		);
		if (held.length === 0) return;
		const parents = await this.db.orders
			.find({
				selector: { 'payload.id': { $in: [...new Set(held.map((doc) => doc.payload.parent_id))] } },
			})
			.exec();
		const residentIds = new Set(parents.map((doc) => (doc.toJSON() as OrderDocument).payload.id));
		const orphanIds = held
			.filter(
				(doc) =>
					!residentIds.has(doc.payload.parent_id) && !hasPosRefundStamp(doc.payload.meta_data)
			)
			.map((doc) => doc.uuid);
		if (orphanIds.length > 0)
			assertBulkSuccess(
				await this.db.refunds.bulkRemove(orphanIds),
				'orders resync refund cascade'
			);
	}

	/**
	 * Full-scan census of local orders that are NOT protected by queued local work — safe to remove.
	 * Shared by the delete channel (F6) and the resync reconcile (F8). Treats a missing/non-array
	 * pendingMutationIds (the schema only requires `local` to be an object) as empty, so a partial row
	 * can't throw. An order stays protected when it is dirty, has pending mutation ids, or its uuid
	 * is in the pending-mutation set (which is keyed by record uuid — see `pendingRecordIds`).
	 */
	private async unprotectedOrders(
		pendingMutationOrderIds?: ReadonlySet<string>
	): Promise<OrderDocument[]> {
		return (await this.orderCensus(pendingMutationOrderIds)).unprotected;
	}

	/**
	 * The same census, but keeping BOTH sides: the removable orders and the Woo ids of the ones the
	 * guard protected. The delete channel needs the protected ids so it can leave their manifest
	 * rows intact — one scan, both answers.
	 */
	private async orderCensus(pendingMutationOrderIds?: ReadonlySet<string>): Promise<{
		unprotected: OrderDocument[];
		protectedRemoteIds: Set<RemoteId>;
	}> {
		const docs = (await findAllUncached(this.db.orders)).map(
			(doc) => doc.toJSON() as unknown as OrderDocument
		);
		const protectedRemoteIds = new Set<RemoteId>();
		const unprotected = docs.filter((doc) => {
			if (this.isUnprotectedOrder(doc, pendingMutationOrderIds)) return true;
			if (doc.remoteId !== null) protectedRemoteIds.add(doc.remoteId);
			return false;
		});
		return { unprotected, protectedRemoteIds };
	}

	private isUnprotectedOrder(
		doc: OrderDocument,
		pendingMutationOrderIds?: ReadonlySet<string>
	): boolean {
		if (hasPendingLocalWork(doc)) return false;
		if (pendingMutationOrderIds?.has(doc.uuid)) return false;
		return true;
	}

	async firstPageForDisplay(limit = 100): Promise<OrderDocument[]> {
		const documents = await this.db.orders
			.find({
				selector: {},
				sort: [{ uuid: 'asc' }],
				limit,
			})
			.exec();

		// Stored docs carry the promoted columns (StoredOrderDocument ⊇ OrderDocument); display only
		// needs the in-flight shape, so narrow back to OrderDocument.
		return documents.map((document) => document.toJSON() as unknown as OrderDocument);
	}

	async readCustomPullCheckpoint(): Promise<SyncCheckpoint> {
		const document = await this.db.syncCheckpoints.findOne(CUSTOM_PULL_CHECKPOINT_ID).exec();
		return normalizeCheckpoint(document?.checkpoint);
	}

	async writeCustomPullCheckpoint(checkpoint: SyncCheckpoint): Promise<void> {
		// checkpoint + epoch (F8) share one document; preserve the stored epoch so a checkpoint write
		// (including the reset-to-zero write) never clobbers the epoch that a prior epoch-write set.
		const existing = await this.db.syncCheckpoints.findOne(CUSTOM_PULL_CHECKPOINT_ID).exec();
		await this.db.syncCheckpoints.upsert({
			checkpointKey: CUSTOM_PULL_CHECKPOINT_ID,
			checkpoint: normalizeCheckpoint(checkpoint),
			updatedAt: new Date().toISOString(),
			...(existing?.epoch ? { epoch: existing.epoch } : {}),
		});
	}

	async readJournalEpoch(): Promise<string | undefined> {
		const document = await this.db.syncCheckpoints.findOne(CUSTOM_PULL_CHECKPOINT_ID).exec();
		const epoch = document?.epoch;
		return typeof epoch === 'string' && epoch !== '' ? epoch : undefined;
	}

	async writeJournalEpoch(epoch: string): Promise<void> {
		// Persist the epoch beside the checkpoint (F8), preserving the stored checkpoint.
		const existing = await this.db.syncCheckpoints.findOne(CUSTOM_PULL_CHECKPOINT_ID).exec();
		await this.db.syncCheckpoints.upsert({
			checkpointKey: CUSTOM_PULL_CHECKPOINT_ID,
			checkpoint: normalizeCheckpoint(existing?.checkpoint),
			updatedAt: new Date().toISOString(),
			epoch,
		});
	}

	getDatabase(): OrderRepositoryDatabase {
		return this.db;
	}

	async close(): Promise<void> {
		await this.db.close();
	}
}
