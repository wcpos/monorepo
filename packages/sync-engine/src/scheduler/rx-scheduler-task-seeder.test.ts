// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	type SchedulerTaskSeederRepository,
	seedPersistedSchedulerTasks,
} from './rx-scheduler-task-seeder';
import { __resetSchedulerBootIdForTests, mintSchedulerOwnerId } from './scheduler-owner-id';

import type { RerunOrReseedOutcome } from './rx-scheduler-task-state-repository';
import type { PersistedSchedulerTaskState } from './persisted-scheduler-state';
import type { FetchTask } from './replication-policy';

function task(overrides: Partial<FetchTask> & Pick<FetchTask, 'id' | 'requirementId'>): FetchTask {
	return {
		id: overrides.id,
		requirementId: overrides.requirementId,
		collection: overrides.collection ?? 'orders',
		queryKey: overrides.queryKey ?? overrides.id,
		documentIds: overrides.documentIds,
		limit: overrides.limit ?? 25,
		priority: overrides.priority ?? 100,
		mode: overrides.mode ?? 'windowed',
	};
}

function state(
	overrides: Partial<PersistedSchedulerTaskState> &
		Pick<PersistedSchedulerTaskState, 'taskId' | 'requirementId'>
): PersistedSchedulerTaskState {
	return {
		taskId: overrides.taskId,
		requirementId: overrides.requirementId,
		collection: overrides.collection ?? 'orders',
		queryKey: overrides.queryKey ?? overrides.taskId,
		documentIds: overrides.documentIds,
		limit: overrides.limit ?? 25,
		priority: overrides.priority ?? 100,
		mode: overrides.mode ?? 'windowed',
		status: overrides.status ?? 'queued',
		ownerId: overrides.ownerId ?? null,
		claimedUntilMs: overrides.claimedUntilMs ?? null,
		attempt: overrides.attempt ?? 0,
		retryAfterMs: overrides.retryAfterMs ?? null,
		updatedAtMs: overrides.updatedAtMs ?? 1_000,
	};
}

function repository(
	existingStates: PersistedSchedulerTaskState[] = [],
	rerunOutcome: RerunOrReseedOutcome = 'rerun-requested'
): SchedulerTaskSeederRepository {
	return {
		readForTaskIds: vi.fn(async () => existingStates),
		claimNew: vi.fn(async () => true),
		claim: vi.fn(async () => true),
		raiseRunningOrReseed: vi.fn(async () => 'raised' as const),
		requestRerunOrReseed: vi.fn(async () => rerunOutcome),
	};
}

describe('seedPersistedSchedulerTasks', () => {
	it('inserts absent tasks as queued scheduler state without claiming them', async () => {
		const repo = repository([]);

		const result = await seedPersistedSchedulerTasks({
			repository: repo,
			tasks: [
				task({
					id: 'orders:custom-pull:greedy',
					requirementId: 'orders.background',
					mode: 'greedy',
					limit: 100,
					priority: 100,
				}),
			],
			nowMs: 10_000,
			completedDedupeForMs: 300_000,
		});

		expect(repo.readForTaskIds).toHaveBeenCalledWith(['orders:custom-pull:greedy']);
		expect(repo.claimNew).toHaveBeenCalledWith({
			taskId: 'orders:custom-pull:greedy',
			requirementId: 'orders.background',
			collection: 'orders',
			queryKey: 'orders:custom-pull:greedy',
			ids: undefined,
			limit: 100,
			priority: 100,
			mode: 'greedy',
			status: 'queued',
			ownerId: null,
			claimedUntilMs: null,
			attempt: 0,
			retryAfterMs: null,
			updatedAtMs: 10_000,
		});
		expect(repo.claim).not.toHaveBeenCalled();
		expect(result).toEqual({
			inserted: 1,
			requeued: 0,
			skippedActive: 0,
			skippedCompleted: 0,
			skippedRunnable: 0,
			claimLost: 0,
			rerunRequested: 0,
			taskIds: ['orders:custom-pull:greedy'],
		});
	});

	it('counts lost claims when inserting an absent task loses the guarded insert race', async () => {
		const repo = repository([]);
		vi.mocked(repo.claimNew).mockResolvedValueOnce(false);

		const result = await seedPersistedSchedulerTasks({
			repository: repo,
			tasks: [
				task({
					id: 'orders:claim-new-lost',
					requirementId: 'orders.background',
					mode: 'greedy',
					limit: 100,
					priority: 100,
				}),
			],
			nowMs: 10_000,
			completedDedupeForMs: 300_000,
		});

		expect(repo.readForTaskIds).toHaveBeenCalledWith(['orders:claim-new-lost']);
		expect(repo.claimNew).toHaveBeenCalledWith({
			taskId: 'orders:claim-new-lost',
			requirementId: 'orders.background',
			collection: 'orders',
			queryKey: 'orders:claim-new-lost',
			ids: undefined,
			limit: 100,
			priority: 100,
			mode: 'greedy',
			status: 'queued',
			ownerId: null,
			claimedUntilMs: null,
			attempt: 0,
			retryAfterMs: null,
			updatedAtMs: 10_000,
		});
		expect(repo.claim).not.toHaveBeenCalled();
		expect(result).toEqual({
			inserted: 0,
			requeued: 0,
			skippedActive: 0,
			skippedCompleted: 0,
			skippedRunnable: 0,
			claimLost: 1,
			rerunRequested: 0,
			taskIds: ['orders:claim-new-lost'],
		});
	});

	it('keeps recently completed tasks completed during the dedupe window', async () => {
		const existing = state({
			taskId: 'orders:custom-pull:greedy',
			requirementId: 'orders.background',
			status: 'completed',
			updatedAtMs: 9_000,
			attempt: 4,
		});
		const repo = repository([existing]);

		const result = await seedPersistedSchedulerTasks({
			repository: repo,
			tasks: [task({ id: 'orders:custom-pull:greedy', requirementId: 'orders.background' })],
			nowMs: 10_000,
			completedDedupeForMs: 5_000,
		});

		expect(repo.claimNew).not.toHaveBeenCalled();
		expect(repo.claim).not.toHaveBeenCalled();
		expect(result).toEqual({
			inserted: 0,
			requeued: 0,
			skippedActive: 0,
			skippedCompleted: 1,
			skippedRunnable: 0,
			claimLost: 0,
			rerunRequested: 0,
			taskIds: ['orders:custom-pull:greedy'],
		});
	});

	it('disables completed-dedupe on a non-positive window — re-seeds even at delta 0 (fresh change-signal pull)', async () => {
		// A change-signal pull seeds with completedDedupeForMs: 0. A task completed at
		// the EXACT same nowMs (delta 0, e.g. a fixed injected clock) must still re-seed
		// rather than be dropped by a `<= 0` window (codex review round-2).
		const existing = state({
			taskId: 'products:ids:7',
			requirementId: 'products.targeted.7',
			status: 'completed',
			updatedAtMs: 10_000,
			attempt: 0,
		});
		const repo = repository([existing]);

		const result = await seedPersistedSchedulerTasks({
			repository: repo,
			tasks: [task({ id: 'products:ids:7', requirementId: 'products.targeted.7' })],
			nowMs: 10_000,
			completedDedupeForMs: 0,
		});

		expect(result.skippedCompleted).toBe(0);
		expect(result.requeued).toBe(1);
	});

	it('requeues stale completed tasks with a guarded write and preserves attempt count', async () => {
		const existing = state({
			taskId: 'orders:custom-pull:greedy',
			requirementId: 'orders.old',
			status: 'completed',
			updatedAtMs: 1_000,
			attempt: 4,
			priority: 50,
			limit: 25,
		});
		const repo = repository([existing]);

		const result = await seedPersistedSchedulerTasks({
			repository: repo,
			tasks: [
				task({
					id: 'orders:custom-pull:greedy',
					requirementId: 'orders.background',
					mode: 'greedy',
					limit: 100,
					priority: 100,
				}),
			],
			nowMs: 10_000,
			completedDedupeForMs: 5_000,
		});

		expect(repo.claimNew).not.toHaveBeenCalled();
		expect(repo.claim).toHaveBeenCalledWith(existing, {
			...existing,
			requirementId: 'orders.background',
			queryKey: 'orders:custom-pull:greedy',
			limit: 100,
			priority: 100,
			mode: 'greedy',
			status: 'queued',
			ownerId: null,
			claimedUntilMs: null,
			attempt: 4,
			retryAfterMs: null,
			updatedAtMs: 10_000,
		});
		expect(result).toEqual({
			inserted: 0,
			requeued: 1,
			skippedActive: 0,
			skippedCompleted: 0,
			skippedRunnable: 0,
			claimLost: 0,
			rerunRequested: 0,
			taskIds: ['orders:custom-pull:greedy'],
		});
	});

	it('counts lost claims when requeueing a stale completed task loses the guarded write race', async () => {
		const existing = state({
			taskId: 'orders:claim-lost',
			requirementId: 'orders.old',
			status: 'completed',
			updatedAtMs: 1_000,
			attempt: 4,
			priority: 50,
			limit: 25,
		});
		const repo = repository([existing]);
		vi.mocked(repo.claim).mockResolvedValueOnce(false);

		const result = await seedPersistedSchedulerTasks({
			repository: repo,
			tasks: [
				task({
					id: 'orders:claim-lost',
					requirementId: 'orders.background',
					mode: 'greedy',
					limit: 100,
					priority: 100,
				}),
			],
			nowMs: 10_000,
			completedDedupeForMs: 5_000,
		});

		expect(repo.claimNew).not.toHaveBeenCalled();
		expect(repo.claim).toHaveBeenCalledWith(existing, {
			...existing,
			requirementId: 'orders.background',
			queryKey: 'orders:claim-lost',
			limit: 100,
			priority: 100,
			mode: 'greedy',
			status: 'queued',
			ownerId: null,
			claimedUntilMs: null,
			attempt: 4,
			retryAfterMs: null,
			updatedAtMs: 10_000,
		});
		expect(result).toEqual({
			inserted: 0,
			requeued: 0,
			skippedActive: 0,
			skippedCompleted: 0,
			skippedRunnable: 0,
			claimLost: 1,
			rerunRequested: 0,
			taskIds: ['orders:claim-lost'],
		});
	});

	it.each(['queued', 'failed'] as const)('raises only a %s task’s priority', async (status) => {
		const existing = state({
			taskId: 'orders:42',
			requirementId: 'orders.targeted.42',
			status,
			priority: 500,
			attempt: 2,
			retryAfterMs: status === 'failed' ? 40_000 : null,
		});
		const repo = repository([existing]);

		const result = await seedPersistedSchedulerTasks({
			repository: repo,
			tasks: [task({ id: 'orders:42', requirementId: 'orders.targeted.42', priority: 1_000 })],
			nowMs: 10_000,
			completedDedupeForMs: 0,
			raisePriority: true,
		});

		expect(repo.claim).toHaveBeenCalledWith(existing, { ...existing, priority: 1_000 });
		expect(result).toMatchObject({ skippedRunnable: 1, claimLost: 0 });
	});

	it.each([
		{ priority: 1_000, raisePriority: undefined },
		{ priority: 500, raisePriority: true },
		{ priority: 100, raisePriority: true },
	])('leaves priority 500 alone for %o', async ({ priority, raisePriority }) => {
		const repo = repository([
			state({ taskId: 'orders:42', requirementId: 'orders.targeted.42', priority: 500 }),
		]);

		const result = await seedPersistedSchedulerTasks({
			repository: repo,
			tasks: [task({ id: 'orders:42', requirementId: 'orders.targeted.42', priority })],
			nowMs: 10_000,
			completedDedupeForMs: 0,
			raisePriority,
		});

		expect(repo.claim).not.toHaveBeenCalled();
		expect(result).toMatchObject({ skippedRunnable: 1, claimLost: 0 });
	});

	it.each([
		{ priority: 1000, raisePriority: true, outcome: 'raised' },
		{ priority: 1000, raisePriority: true, outcome: 'requeued' },
		{ priority: 1000, raisePriority: true, outcome: 'skipped' },
		{ priority: 1000, raisePriority: undefined, outcome: null },
		{ priority: 600, raisePriority: true, outcome: 'raised' },
		{ priority: 500, raisePriority: true, outcome: 'raised' },
	] as const)('handles a live claim for %o', async ({ priority, raisePriority, outcome }) => {
		const existing = state({
			taskId: 'orders:42',
			requirementId: 'orders.targeted.42',
			status: 'in-flight',
			priority: 600,
			ownerId: 'runner',
			claimedUntilMs: 20_000,
			attempt: 2,
		});
		const repo = repository([existing]);
		if (outcome) vi.mocked(repo.raiseRunningOrReseed).mockResolvedValueOnce(outcome);

		const result = await seedPersistedSchedulerTasks({
			repository: repo,
			tasks: [task({ id: existing.taskId, requirementId: existing.requirementId, priority })],
			nowMs: 10_000,
			completedDedupeForMs: 0,
			raisePriority,
		});

		if (outcome) {
			expect(repo.raiseRunningOrReseed).toHaveBeenCalledTimes(1);
			expect(repo.raiseRunningOrReseed).toHaveBeenCalledWith(
				existing,
				expect.objectContaining({ status: 'queued', priority, attempt: 2, ownerId: null })
			);
		} else {
			expect(repo.raiseRunningOrReseed).not.toHaveBeenCalled();
		}
		expect(repo.claim).not.toHaveBeenCalled();
		expect(repo.requestRerunOrReseed).not.toHaveBeenCalled();
		expect(result).toMatchObject({
			requeued: outcome === 'requeued' ? 1 : 0,
			skippedActive: outcome === 'requeued' ? 0 : 1,
		});
	});

	it('counts a lost priority raise as claimLost', async () => {
		const repo = repository([
			state({ taskId: 'orders:42', requirementId: 'orders.targeted.42', priority: 500 }),
		]);
		vi.mocked(repo.claim).mockResolvedValueOnce(false);

		const result = await seedPersistedSchedulerTasks({
			repository: repo,
			tasks: [task({ id: 'orders:42', requirementId: 'orders.targeted.42', priority: 1_000 })],
			nowMs: 10_000,
			completedDedupeForMs: 0,
			raisePriority: true,
		});

		expect(result).toMatchObject({ skippedRunnable: 0, claimLost: 1 });
	});

	it('flags an in-flight row for coalesced re-run when coalesceInFlight is set, leaving queued/failed runnable', async () => {
		// Coalescing is an EXPLICIT opt-in (only change-signal refresh lanes set it). An in-flight
		// row is handed to requestRerunOrReseed so the running fetch re-runs (it may have read
		// past this change). Queued/failed rows are already runnable and left as-is.
		const queued = state({
			taskId: 'orders:queued',
			requirementId: 'orders.queued',
			status: 'queued',
		});
		const inFlight = state({
			taskId: 'orders:in-flight',
			requirementId: 'orders.in-flight',
			status: 'in-flight',
			ownerId: 'tab-a',
			claimedUntilMs: 11_000,
			attempt: 1,
		});
		const failed = state({
			taskId: 'orders:failed',
			requirementId: 'orders.failed',
			status: 'failed',
			retryAfterMs: 9_000,
			attempt: 2,
		});
		const repo = repository([queued, inFlight, failed]);

		const result = await seedPersistedSchedulerTasks({
			repository: repo,
			tasks: [
				task({ id: 'orders:queued', requirementId: 'orders.queued' }),
				task({ id: 'orders:in-flight', requirementId: 'orders.in-flight' }),
				task({ id: 'orders:failed', requirementId: 'orders.failed' }),
			],
			nowMs: 10_000,
			completedDedupeForMs: 0,
			coalesceInFlight: true,
		});

		expect(repo.claimNew).not.toHaveBeenCalled();
		expect(repo.claim).not.toHaveBeenCalled();
		expect(repo.requestRerunOrReseed).toHaveBeenCalledTimes(1);
		expect(repo.requestRerunOrReseed).toHaveBeenCalledWith(
			inFlight,
			expect.objectContaining({ taskId: 'orders:in-flight', status: 'queued', attempt: 1 }),
			10_000
		);
		expect(result).toEqual({
			inserted: 0,
			requeued: 0,
			skippedActive: 0,
			skippedCompleted: 0,
			skippedRunnable: 2,
			claimLost: 0,
			rerunRequested: 1,
			taskIds: ['orders:failed', 'orders:in-flight', 'orders:queued'],
		});
	});

	it('keeps skippedActive for a non-opted-in seed — even with a zero dedupe window (bootstrap/F11/targeted)', async () => {
		// Coalescing is gated on the EXPLICIT coalesceInFlight flag, NOT on completedDedupeForMs.
		// A zero-dedupe startup/bootstrap seed (which is NOT a server mutation) must keep the old
		// skippedActive behavior so a reload while a greedy lane is in-flight doesn't force an
		// extra rerun (codex P2 — the dedupe heuristic was too broad).
		const inFlight = state({
			taskId: 'orders:in-flight',
			requirementId: 'orders.in-flight',
			status: 'in-flight',
			ownerId: 'tab-a',
			claimedUntilMs: 11_000,
			attempt: 1,
		});
		const repo = repository([inFlight]);

		const result = await seedPersistedSchedulerTasks({
			repository: repo,
			tasks: [task({ id: 'orders:in-flight', requirementId: 'orders.in-flight' })],
			nowMs: 10_000,
			completedDedupeForMs: 0, // zero dedupe, but NOT opted into coalescing
		});

		expect(repo.requestRerunOrReseed).not.toHaveBeenCalled();
		expect(result).toEqual({
			inserted: 0,
			requeued: 0,
			skippedActive: 1,
			skippedCompleted: 0,
			skippedRunnable: 0,
			claimLost: 0,
			rerunRequested: 0,
			taskIds: ['orders:in-flight'],
		});
	});

	it('re-queues (not flags) when the in-flight task settled to completed between read and write', async () => {
		// Race: the owner completed between our batch read and the atomic op. requestRerunOrReseed
		// returns 'requeued' (it re-seeded a fresh run directly), counted under requeued.
		const inFlight = state({
			taskId: 'orders:in-flight',
			requirementId: 'orders.in-flight',
			status: 'in-flight',
			ownerId: 'tab-a',
			claimedUntilMs: 11_000,
			attempt: 1,
		});
		const repo = repository([inFlight], 'requeued');

		const result = await seedPersistedSchedulerTasks({
			repository: repo,
			tasks: [task({ id: 'orders:in-flight', requirementId: 'orders.in-flight' })],
			nowMs: 10_000,
			completedDedupeForMs: 0,
			coalesceInFlight: true,
		});

		expect(result).toEqual({
			inserted: 0,
			requeued: 1,
			skippedActive: 0,
			skippedCompleted: 0,
			skippedRunnable: 0,
			claimLost: 0,
			rerunRequested: 0,
			taskIds: ['orders:in-flight'],
		});
	});
});

/**
 * A repository holding rows, whose claim is a compare-and-set against the stored row (the
 * shape of the real guarded write), so "the stored row" can be read back after the seed.
 */
function storedRepository(rows: PersistedSchedulerTaskState[]) {
	const stored = new Map(rows.map((row) => [row.taskId, { ...row }]));
	const repo: SchedulerTaskSeederRepository = {
		readForTaskIds: vi.fn(async (taskIds: string[]) =>
			taskIds.flatMap((taskId) => {
				const row = stored.get(taskId);
				return row ? [{ ...row }] : [];
			})
		),
		claimNew: vi.fn(async () => true),
		claim: vi.fn(async (expected, next) => {
			if (JSON.stringify(stored.get(expected.taskId)) !== JSON.stringify(expected)) return false;
			stored.set(next.taskId, { ...next });
			return true;
		}),
		raiseRunningOrReseed: vi.fn(async () => 'raised' as const),
		requestRerunOrReseed: vi.fn(async () => 'rerun-requested' as const),
	};
	return { repo, stored };
}

describe('seedPersistedSchedulerTasks: in-flight rows a killed launch left behind (#3500)', () => {
	const uuid = () => globalThis.crypto.randomUUID();
	const taskId = 'orders:in-flight';
	const requirementId = 'orders.in-flight';

	afterEach(() => __resetSchedulerBootIdForTests());

	function inFlightRow(ownerId: string, claimedUntilMs: number) {
		return state({
			taskId,
			requirementId,
			status: 'in-flight',
			ownerId,
			claimedUntilMs,
			attempt: 1,
		});
	}

	function seed(repo: SchedulerTaskSeederRepository) {
		return seedPersistedSchedulerTasks({
			repository: repo,
			tasks: [task({ id: taskId, requirementId })],
			nowMs: 10_000,
			completedDedupeForMs: 0,
		});
	}

	it('(a) re-queues a row whose owner comes from another boot, while its lease is still live', async () => {
		const deadOwner = mintSchedulerOwnerId('require-plane', uuid);
		__resetSchedulerBootIdForTests();
		mintSchedulerOwnerId('require-plane', uuid);
		const { repo, stored } = storedRepository([inFlightRow(deadOwner, 40_000)]);

		const result = await seed(repo);

		expect(result.requeued).toBe(1);
		expect(result.skippedActive).toBe(0);
		expect(stored.get(taskId)).toMatchObject({
			status: 'queued',
			ownerId: null,
			claimedUntilMs: null,
			attempt: 1,
		});
	});

	it('(b) skips a row whose owner comes from this boot while its lease is live', async () => {
		const row = inFlightRow(mintSchedulerOwnerId('require-plane', uuid), 40_000);
		const { repo, stored } = storedRepository([row]);

		const result = await seed(repo);

		expect(result.skippedActive).toBe(1);
		expect(result.requeued).toBe(0);
		expect(repo.claim).not.toHaveBeenCalled();
		expect(stored.get(taskId)).toEqual(row);
	});

	it('(c) skips a legacy constant-owner row while its lease is live', async () => {
		mintSchedulerOwnerId('require-plane', uuid);
		const row = inFlightRow('require-plane', 40_000);
		const { repo, stored } = storedRepository([row]);

		const result = await seed(repo);

		expect(result.skippedActive).toBe(1);
		expect(repo.claim).not.toHaveBeenCalled();
		expect(stored.get(taskId)).toEqual(row);
	});

	it.each([
		['a legacy owner', () => 'require-plane'],
		['an owner from this boot', () => mintSchedulerOwnerId('require-plane', uuid)],
	])(
		'(d) re-queues a row whose lease has expired, whatever the owner (%s)',
		async (_name, owner) => {
			const { repo, stored } = storedRepository([inFlightRow(owner(), 10_000)]);

			const result = await seed(repo);

			expect(result.requeued).toBe(1);
			expect(result.skippedActive).toBe(0);
			expect(stored.get(taskId)).toMatchObject({ status: 'queued', ownerId: null });
		}
	);

	it('(e) counts claimLost when the row changes between the read and the re-queue', async () => {
		const { repo, stored } = storedRepository([inFlightRow('owner-a', 9_000)]);
		const read = repo.readForTaskIds;
		repo.readForTaskIds = vi.fn(async (taskIds: string[]) => {
			const rows = await read(taskIds);
			// A live owner heartbeats its lease after our read.
			stored.set(taskId, { ...stored.get(taskId)!, claimedUntilMs: 40_000 });
			return rows;
		});

		const result = await seed(repo);

		expect(result.claimLost).toBe(1);
		expect(result.requeued).toBe(0);
		expect(stored.get(taskId)).toMatchObject({ status: 'in-flight', claimedUntilMs: 40_000 });
	});
});
