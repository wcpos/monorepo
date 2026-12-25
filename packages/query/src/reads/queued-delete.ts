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

// A queue that cannot be read counts as holding every order.
export async function ordersWithQueuedWrite(
	database: NonNullable<ReturnType<RxdbSyncEngine['active']>>['database'] | undefined
): Promise<ReadonlySet<string> | null> {
	const queue = database?.collections[MUTATION_QUEUE_RXDB_COLLECTION];
	if (!queue) return null;
	try {
		const rows = await queue.find({ selector: { collectionName: 'orders' } }).exec();
		return new Set<string>(
			rows.filter((row) => row.status !== 'internal').map((row) => row.recordId)
		);
	} catch {
		return null;
	}
}
