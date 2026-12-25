import type { RemoteId } from '@wcpos/sync-core';

import {
	SUPPORTED_TARGETED_ORDER_QUERY_KEY_PREFIX,
	WRITE_PATH_ORDER_REPULL_PRIORITY,
} from './engine-scheduler-drain';
import { RxSchedulerTaskStateRepository } from './rx-scheduler-task-state-repository';

import type { RxdbSyncEngine } from '../create-rxdb-sync-engine';

export const isOwedOrderFetch = (row: {
	queryKey: string;
	priority: number;
	status: string;
}): boolean =>
	row.queryKey.startsWith(SUPPORTED_TARGETED_ORDER_QUERY_KEY_PREFIX) &&
	row.priority >= WRITE_PATH_ORDER_REPULL_PRIORITY &&
	row.status !== 'completed';

// A task ledger that cannot be read counts as holding every order.
export async function ordersAwaitingRepull(
	database: NonNullable<ReturnType<RxdbSyncEngine['active']>>['database'] | undefined
): Promise<ReadonlySet<RemoteId> | null> {
	const collections = database?.collections;
	if (!collections?.schedulerTaskStates) return null;
	try {
		const repository = new RxSchedulerTaskStateRepository(collections);
		const rows = await repository.readForCollections(['orders']);
		const ids = new Set<RemoteId>();
		for (const row of rows) {
			if (isOwedOrderFetch(row)) {
				for (const id of row.remoteIds ?? []) ids.add(id);
			}
		}
		return ids;
	} catch {
		return null;
	}
}
