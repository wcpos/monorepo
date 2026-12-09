import { deepEqual } from 'rxdb/plugins/utils';

import { assertBulkSuccess, type QueuedMutation } from '@wcpos/sync-core';

import {
	MUTATION_QUEUE_RXDB_COLLECTION,
	type SyncCollectionName,
} from '../collections/engine-collections';
import { findAllUncached } from '../collections/find-all-uncached';
import { RESYNC_RECEIPT_PRINT_COUNTS_ID, stashPrintCounts } from './engine-order-repository';
import { hasPendingLocalWork } from './local-work-guard';

import type { RxCollection, RxDatabase } from 'rxdb';

export function stripWithheldKeys<T>(value: T, withheld: ReadonlySet<string>): T {
	if (withheld.size === 0 || value === null || typeof value !== 'object') return value;
	if (Array.isArray(value)) return value.map((item) => stripWithheldKeys(item, withheld)) as T;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => !withheld.has(key))
			.map(([key, item]) => [key, stripWithheldKeys(item, withheld)])
	) as T;
}

export type KeptLocalWork = {
	residents: Record<string, unknown>[];
	printCounts: Record<string, number>;
};

export async function captureLocalWork(
	database: RxDatabase,
	name: SyncCollectionName,
	withheld: ReadonlySet<string>
): Promise<KeptLocalWork> {
	const collection = database.collections[name];
	const residents = await findAllUncached(collection);
	const queue = database.collections[
		MUTATION_QUEUE_RXDB_COLLECTION
	] as RxCollection<QueuedMutation>;
	const queued = await findAllUncached(queue, {
		selector: { collectionName: name, status: { $ne: 'internal' } },
	});
	const recordIds = new Set(queued.map((row) => row.toJSON().recordId));
	const kept: KeptLocalWork = { residents: [], printCounts: {} };
	if (name === 'orders') {
		const stash = await collection.getLocal(RESYNC_RECEIPT_PRINT_COUNTS_ID);
		kept.printCounts = { ...stash?.get('counts') };
	}
	for (const resident of residents) {
		const doc = resident.toJSON();
		if (hasPendingLocalWork(doc) || recordIds.has(doc.uuid) || doc.remoteId === null) {
			kept.residents.push(stripWithheldKeys(doc, withheld));
		}
		if (name === 'orders') {
			const count = doc.local?.receiptPrintCount;
			if (typeof count === 'number' && count > 0)
				kept.printCounts[doc.uuid] = Math.max(kept.printCounts[doc.uuid] ?? 0, count);
		}
	}
	return kept;
}

export async function sanitiseQueuedWrites(
	database: RxDatabase,
	name: SyncCollectionName,
	withheld: ReadonlySet<string>
): Promise<void> {
	if (withheld.size === 0) return;
	const queue = database.collections[
		MUTATION_QUEUE_RXDB_COLLECTION
	] as RxCollection<QueuedMutation>;
	const rows = await findAllUncached(queue, {
		selector: { collectionName: name, status: { $nin: ['claimed', 'internal'] } },
	});
	for (const row of rows) {
		await row.incrementalModify((current) => {
			if (current.status === 'claimed' || current.status === 'internal') return current;
			// The server fingerprints a pushed envelope and drainMutationQueue re-sends it as persisted.
			const pushedBefore = (current.attempts ?? 0) > 0;
			const payload = pushedBefore ? current.payload : stripWithheldKeys(current.payload, withheld);
			const conflictDocument = stripWithheldKeys(current.conflictDocument, withheld);
			if (
				deepEqual(payload, current.payload) &&
				deepEqual(conflictDocument, current.conflictDocument)
			)
				return current;
			return { ...current, payload, ...(conflictDocument && { conflictDocument }) };
		});
	}
}

export async function restoreLocalWork(
	database: RxDatabase,
	name: SyncCollectionName,
	kept: KeptLocalWork
): Promise<void> {
	const collection = database.collections[name];
	if (kept.residents.length)
		assertBulkSuccess(await collection.bulkInsert(kept.residents), 'keep local work restore');
	if (name === 'orders' && Object.keys(kept.printCounts).length)
		await stashPrintCounts(collection, kept.printCounts);
}
