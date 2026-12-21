import { MUTATION_QUEUE_RXDB_COLLECTION, type RxdbSyncEngine } from '@wcpos/sync-engine';

export async function orderHasQueuedDelete(engine: Pick<RxdbSyncEngine, 'active'>, uuid: string) {
	const db = engine.active()?.database;
	// Thrown, not guessed: the caller keeps its state and the next pass retries.
	if (!db) throw new Error('No active scope to read the write queue from');
	const rows = await db.collections[MUTATION_QUEUE_RXDB_COLLECTION].find({
		selector: { collectionName: 'orders', recordId: uuid, operation: 'delete' },
	}).exec();
	return rows.some(
		(row) => row.status !== 'internal' && !row.supersededBy?.startsWith('coalesce:')
	);
}

/**
 * Whether the write queue still holds anything for these orders. Any row that can still be
 * sent, resolved or discarded counts. A queue that cannot be read counts as holding.
 */
export async function ordersHaveQueuedWrite(
	database: NonNullable<ReturnType<RxdbSyncEngine['active']>>['database'] | undefined,
	uuids: string[]
): Promise<boolean> {
	const queue = database?.collections[MUTATION_QUEUE_RXDB_COLLECTION];
	if (!queue) return true;
	const rows = await queue
		.find({ selector: { collectionName: 'orders', recordId: { $in: uuids } } })
		.exec();
	return rows.some((row) => row.status !== 'internal');
}
