import { createRxDatabase, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ordersAwaitingRepull } from './orders-awaiting-repull';
import { RxSchedulerTaskStateRepository } from './rx-scheduler-task-state-repository';
import { schedulerTaskStateSchema } from './scheduler-task-state-schema';
import { remoteId } from '../testing';

let db: RxDatabase;

beforeEach(async () => {
	db = await createRxDatabase({
		name: 'repulls',
		storage: getRxStorageMemory(),
		multiInstance: false,
	});
});

afterEach(async () => {
	await db.remove();
});

it('returns only unfinished write-path order fetches', async () => {
	await db.addCollections({ schedulerTaskStates: { schema: schedulerTaskStateSchema } });
	const repository = new RxSchedulerTaskStateRepository(db.collections);
	for (const [id, status, priority, queryKey, collection] of [
		[1, 'queued', 1000, 'orders:ids:1,8', 'orders'],
		[2, 'in-flight', 1000, 'orders:ids:2', 'orders'],
		[3, 'failed', 1000, 'orders:ids:3', 'orders'],
		[4, 'completed', 1000, 'orders:ids:4', 'orders'],
		[5, 'queued', 900, 'orders:ids:5', 'orders'],
		[6, 'queued', 1000, 'orders:custom-pull', 'orders'],
		[7, 'queued', 1000, 'products:ids:7', 'products'],
	] as const) {
		await repository.upsert({
			taskId: queryKey,
			requirementId: queryKey,
			collection,
			queryKey,
			remoteIds: id === 1 ? [remoteId(1), remoteId(8)] : [remoteId(id)],
			limit: 2,
			priority,
			mode: 'on-demand',
			status,
			ownerId: null,
			claimedUntilMs: null,
			attempt: 0,
			retryAfterMs: null,
			updatedAtMs: 1,
		});
	}
	expect(await ordersAwaitingRepull(db)).toEqual(new Set(['1', '2', '3', '8']));
});

it('returns null without a database, collection or readable ledger', async () => {
	expect(await ordersAwaitingRepull(undefined)).toBeNull();
	expect(await ordersAwaitingRepull(db)).toBeNull();
	await db.addCollections({ schedulerTaskStates: { schema: schedulerTaskStateSchema } });
	vi.spyOn(db.collections.schedulerTaskStates, 'find').mockImplementation(() => {
		throw new Error('unreadable');
	});
	expect(await ordersAwaitingRepull(db)).toBeNull();
});
