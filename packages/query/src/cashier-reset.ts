import type { QueuedMutation } from '@wcpos/sync-core';
import {
	findAllUncached,
	hasPendingLocalWork,
	MUTATION_QUEUE_RXDB_COLLECTION,
	type RxdbSyncEngine,
} from '@wcpos/sync-engine';

import { runResetRefill } from './requirement-bridge';

import type { RxCollection } from 'rxdb';

export type CashierResetCollection = 'products' | 'variations' | 'orders' | 'refunds' | 'customers';

export async function resetCashierCollections(
	engine: RxdbSyncEngine,
	collections: readonly CashierResetCollection[],
	options: { scopeId: string; withheld: ReadonlySet<string> }
): Promise<void> {
	if (collections.length === 0) return;
	await engine.sync('write-drain');
	const wanted = new Set(collections);
	if (wanted.has('products')) wanted.add('variations');
	const ordered = (['variations', 'products', 'orders', 'refunds', 'customers'] as const).filter(
		(name) => wanted.has(name)
	);
	for (const name of ordered) {
		const outcome = await engine.scope.resetCollection(name, {
			expectScopeId: options.scopeId,
			keepLocalWork: { withheld: options.withheld },
		});
		if (outcome === 'needs-confirmation')
			throw new Error(`Unexpected reset confirmation for ${name}`);
	}
	if (wanted.has('orders')) await engine.sync('order-window-seed');
	await runResetRefill(engine, ordered);
}

/** Whether any resident of `collection` in the active scope still carries `payload.<field>`. Throws `Error('scopeHoldsField: active scope changed')` when the active scope is not `scopeId`. */
export async function scopeHoldsField(
	engine: RxdbSyncEngine,
	collection: CashierResetCollection,
	field: string,
	scopeId: string,
	options: { syncedOnly?: boolean } = {}
): Promise<boolean> {
	const active = await engine.whenActive();
	if (active.scopeId !== scopeId) throw new Error('scopeHoldsField: active scope changed');
	const { collections } = active.database;
	const query = { selector: { [`payload.${field}`]: { $exists: true } } };
	if (!options.syncedOnly) return (await collections[collection].findOne(query).exec()) !== null;

	const residents = await findAllUncached(collections[collection], query);
	const queue = collections[MUTATION_QUEUE_RXDB_COLLECTION] as RxCollection<QueuedMutation>;
	const queued = await findAllUncached(queue, {
		selector: { collectionName: collection, status: { $ne: 'internal' } },
	});
	const recordIds = new Set(queued.map((row) => row.toJSON().recordId));
	// The first three conditions match captureLocalWork. The fourth skips a value the till
	// kept itself. A real loss still clears it.
	return residents.some((resident) => {
		const doc = resident.toJSON();
		return (
			!hasPendingLocalWork(doc) &&
			!recordIds.has(doc.uuid) &&
			doc.remoteId !== null &&
			!doc.sync?.keptFields?.includes(field)
		);
	});
}
