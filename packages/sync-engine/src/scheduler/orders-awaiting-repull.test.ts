import { createRxDatabase, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ordersAwaitingRepull } from './orders-awaiting-repull';
import { seedTargetedOrderSchedulerTask } from './rx-order-scheduler-task-seeder';
import { runPersistedSchedulerTasks } from './rx-scheduler-task-runner';
import { RxSchedulerTaskStateRepository } from './rx-scheduler-task-state-repository';
import { schedulerTaskStateSchema } from './scheduler-task-state-schema';
import { remoteId } from '../testing';

import type { PersistedSchedulerTaskState } from './persisted-scheduler-state';
import type { PersistedSchedulerTaskRunnerInput } from './rx-scheduler-task-runner';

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

it.each([
	{ status: 'in-flight', ownerId: 'runner@boot:dead', claimedUntilMs: 3000, retryAfterMs: null },
	{ status: 'in-flight', ownerId: 'runner', claimedUntilMs: 1500, retryAfterMs: null },
	{ status: 'failed', ownerId: null, claimedUntilMs: null, retryAfterMs: 3000 },
] as const)('keeps an owed fetch when requeueing $status ($ownerId)', async (row) => {
	await db.addCollections({ schedulerTaskStates: { schema: schedulerTaskStateSchema } });
	const repository = new RxSchedulerTaskStateRepository(db.collections);
	const seed = { database: db.collections, remoteIds: [remoteId(42)], completedDedupeForMs: 0 };
	const { taskIds } = await seedTargetedOrderSchedulerTask({
		...seed,
		priority: 1000,
		nowMs: 1000,
	});
	const [queued] = await repository.readForTaskIds(taskIds);
	await repository.upsert({ ...queued, ...row });

	await seedTargetedOrderSchedulerTask({
		...seed,
		priority: 600,
		nowMs: 2000,
		wakeFailed: row.status === 'failed',
	});

	const [requeued] = await repository.readForTaskIds(taskIds);
	expect(requeued).toMatchObject({ status: 'queued', priority: 1000 });
	expect(await ordersAwaitingRepull(db)).toEqual(new Set(['42']));
});

it.each([
	{ status: 'completed', priority: 1000, ownerId: null, claimedUntilMs: null },
	{ status: 'in-flight', priority: 900, ownerId: 'runner', claimedUntilMs: 1500 },
] as const)('uses the new priority for a $status fetch at $priority', async (row) => {
	await db.addCollections({ schedulerTaskStates: { schema: schedulerTaskStateSchema } });
	const repository = new RxSchedulerTaskStateRepository(db.collections);
	const seed = { database: db.collections, remoteIds: [remoteId(42)], completedDedupeForMs: 0 };
	const { taskIds } = await seedTargetedOrderSchedulerTask({
		...seed,
		priority: row.priority,
		nowMs: 1000,
	});
	const [queued] = await repository.readForTaskIds(taskIds);
	await repository.upsert({ ...queued, ...row });

	await seedTargetedOrderSchedulerTask({ ...seed, priority: 600, nowMs: 2000 });

	const [requeued] = await repository.readForTaskIds(taskIds);
	expect(requeued).toMatchObject({ status: 'queued', priority: 600 });
	expect(await ordersAwaitingRepull(db)).toEqual(new Set());
});

it.each([
	['succeeds', 600],
	['succeeds', 1000],
	['renews and succeeds', 600],
	['fails', 600],
] as const)(
	'raises a running fetch until it %s (initial priority %i)',
	async (outcome, priority) => {
		await db.addCollections({ schedulerTaskStates: { schema: schedulerTaskStateSchema } });
		const repository = new RxSchedulerTaskStateRepository(db.collections);
		const seed = { database: db.collections, remoteIds: [remoteId(42)], completedDedupeForMs: 0 };
		const { taskIds } = await seedTargetedOrderSchedulerTask({ ...seed, priority });
		let claimed!: PersistedSchedulerTaskState;
		let raised!: PersistedSchedulerTaskState;
		let awaited!: Awaited<ReturnType<typeof ordersAwaitingRepull>>;
		let renewed: PersistedSchedulerTaskState | undefined;
		let nowMs = Date.now();
		let runs = 0;
		const input: PersistedSchedulerTaskRunnerInput = {
			repository,
			ownerId: 'runner',
			nowMs,
			getNowMs: () => nowMs,
			leaseForMs: outcome === 'renews and succeeds' ? 150 : 30_000,
			retryAfterMs: 1000,
			fetcher: async (task) => {
				runs++;
				const success = { taskId: task.id, completed: true, requestCount: 1, documentCount: 1 };
				if (runs > 1) return success;
				[claimed] = await repository.readForTaskIds(taskIds);
				await seedTargetedOrderSchedulerTask({
					...seed,
					priority: 1000,
					raisePriority: true,
					nowMs,
				});
				[raised] = await repository.readForTaskIds(taskIds);
				awaited = await ordersAwaitingRepull(db);
				if (outcome === 'fails') throw new Error('fetch failed');
				if (outcome === 'renews and succeeds') {
					nowMs += 50;
					renewed = await vi.waitFor(async () => {
						const [row] = await repository.readForTaskIds(taskIds);
						expect(row.claimedUntilMs).toBeGreaterThan(raised.claimedUntilMs!);
						return row;
					});
				}
				return success;
			},
		};

		const result = await runPersistedSchedulerTasks(input);
		expect(claimed).toMatchObject({ status: 'in-flight', priority, ownerId: 'runner' });
		expect(raised).toEqual({ ...claimed, priority: 1000, rerunRequested: true });
		expect(awaited).toEqual(new Set(['42']));
		if (outcome === 'fails') {
			expect(result).toMatchObject({ failed: 1, failureLost: 0 });
			const [failed] = await repository.readForTaskIds(taskIds);
			expect(failed).toMatchObject({ status: 'failed', priority: 1000, rerunRequested: true });
			expect(await ordersAwaitingRepull(db)).toEqual(new Set(['42']));
			return;
		}
		if (outcome === 'renews and succeeds') {
			expect(renewed).toMatchObject({ status: 'in-flight', priority: 1000 });
		}
		expect(result).toMatchObject({ succeeded: 1, completionLost: 0, renewalLost: 0 });
		const [queued] = await repository.readForTaskIds(taskIds);
		expect(queued).toMatchObject({ status: 'queued', priority: 1000, rerunRequested: false });
		expect(await ordersAwaitingRepull(db)).toEqual(new Set(['42']));

		const rerun = await runPersistedSchedulerTasks(input);
		expect(rerun.succeeded).toBe(1);
		expect(runs).toBe(2);
		const [completed] = await repository.readForTaskIds(taskIds);
		expect(completed).toMatchObject({ status: 'completed', priority: 1000 });
		expect(await ordersAwaitingRepull(db)).toEqual(new Set());
	}
);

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
