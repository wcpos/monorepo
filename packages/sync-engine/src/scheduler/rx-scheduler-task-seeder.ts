import { isOwnerFromAnotherBoot } from './scheduler-owner-id';

import type { PersistedSchedulerTaskState } from './persisted-scheduler-state';
import type { FetchTask } from './replication-policy';
import type { RerunOrReseedOutcome } from './rx-scheduler-task-state-repository';

export type SchedulerTaskSeederRepository = {
	readForTaskIds(taskIds: string[]): Promise<PersistedSchedulerTaskState[]>;
	claimNew(state: PersistedSchedulerTaskState): Promise<boolean>;
	claim(
		expectedState: PersistedSchedulerTaskState,
		queuedState: PersistedSchedulerTaskState
	): Promise<boolean>;
	raiseRunningOrReseed(
		expectedInFlight: PersistedSchedulerTaskState,
		reseededState: PersistedSchedulerTaskState
	): Promise<'raised' | 'requeued' | 'skipped'>;
	requestRerunOrReseed(
		expectedInFlight: PersistedSchedulerTaskState,
		reseededState: PersistedSchedulerTaskState,
		nowMs: number
	): Promise<RerunOrReseedOutcome>;
};

export type SeedPersistedSchedulerTasksInput = {
	repository: SchedulerTaskSeederRepository;
	tasks: FetchTask[];
	nowMs: number;
	/**
	 * How long after a task COMPLETED to suppress an identical re-seed (absorbs UI
	 * request spam). A NON-POSITIVE value disables completed-dedupe entirely — used
	 * by change-signal pulls, where each seed is a fresh server mutation and a
	 * same-millisecond completion (delta 0, or a fixed injected clock) must still
	 * re-pull rather than be dropped by a `<= 0` window (codex review round-2).
	 */
	completedDedupeForMs: number;
	/**
	 * Opt in to change-signal coalescing (#318): when an in-flight task is re-seeded, flag
	 * it to re-run once on completion (the running fetch may have read past the change)
	 * instead of the default skippedActive drop. ONLY the change-signal greedy refresh lanes
	 * set this; everything else (bootstrap, F11, UI/query, targeted pulls) leaves it false.
	 */
	coalesceInFlight?: boolean;
	/** Explicit refresh can retry failed work immediately instead of waiting for backoff. */
	wakeFailed?: boolean;
	raisePriority?: boolean;
	owedPriority?: number;
};

export type SeedPersistedSchedulerTasksResult = {
	inserted: number;
	requeued: number;
	skippedActive: number;
	skippedCompleted: number;
	skippedRunnable: number;
	claimLost: number;
	/**
	 * Change-signal coalescing (#318): a fresh change arrived while the task was actively
	 * in-flight, so the running fetch was flagged to re-run once on completion (it may have
	 * read past the change). Replaces the old silent `skippedActive` drop for that case.
	 */
	rerunRequested: number;
	/**
	 * The task ids this seed is responsible for, whatever the per-task disposition was
	 * (inserted, requeued, or skipped). Callers that then drain and must report on THEIR OWN
	 * work read the drain's per-task outcomes through these ids — deriving the id again at the
	 * call site would duplicate each seeder's id grammar and drift from it silently.
	 */
	taskIds: string[];
};

/**
 * A seed that did nothing. Also the neutral result a seed returns when a ledger
 * rebuild aborts it mid-flight (#956) — the tasks are re-seedable, so the next
 * cadence enqueues them again against the rebuilt store.
 */
export function emptySeedPersistedSchedulerTasksResult(): SeedPersistedSchedulerTasksResult {
	return {
		inserted: 0,
		requeued: 0,
		skippedActive: 0,
		skippedCompleted: 0,
		skippedRunnable: 0,
		claimLost: 0,
		rerunRequested: 0,
		taskIds: [],
	};
}

function queuedStateFromTask(
	task: FetchTask,
	nowMs: number,
	attempt = 0
): PersistedSchedulerTaskState {
	return {
		taskId: task.id,
		requirementId: task.requirementId,
		collection: task.collection,
		queryKey: task.queryKey,
		documentIds: task.documentIds,
		remoteIds: task.remoteIds,
		limit: task.limit,
		priority: task.priority,
		mode: task.mode,
		status: 'queued',
		ownerId: null,
		claimedUntilMs: null,
		attempt,
		retryAfterMs: null,
		updatedAtMs: nowMs,
	};
}

function taskPriority(left: FetchTask, right: FetchTask): number {
	return right.priority - left.priority || left.id.localeCompare(right.id);
}

function uniqueOrderedTasks(tasks: FetchTask[]): FetchTask[] {
	const byId = new Map<string, FetchTask>();
	for (const task of [...tasks].sort(taskPriority)) {
		if (!byId.has(task.id)) byId.set(task.id, task);
	}
	return [...byId.values()];
}

export async function seedPersistedSchedulerTasks(
	input: SeedPersistedSchedulerTasksInput
): Promise<SeedPersistedSchedulerTasksResult> {
	const tasks = uniqueOrderedTasks(input.tasks);
	const existingStates = await input.repository.readForTaskIds(tasks.map((task) => task.id));
	const existingByTaskId = new Map(existingStates.map((state) => [state.taskId, state] as const));
	const result = emptySeedPersistedSchedulerTasksResult();
	// Every task this seed owns, regardless of disposition — a task skipped as already-active
	// is still this caller's task, and its drain outcome is still the one to report on.
	result.taskIds = tasks.map((task) => task.id);

	for (const task of tasks) {
		const existing = existingByTaskId.get(task.id);
		if (!existing) {
			const inserted = await input.repository.claimNew(queuedStateFromTask(task, input.nowMs));
			if (inserted) result.inserted += 1;
			else result.claimLost += 1;
			continue;
		}

		// A closure still waits for an unfinished owed fetch after requeueing.
		const { priority, status } = existing;
		const owed = input.owedPriority !== undefined && priority >= input.owedPriority;
		const reseed =
			owed && status !== 'completed' && priority > task.priority ? { ...task, priority } : task;
		if (existing.status === 'completed' || (input.wakeFailed && existing.status === 'failed')) {
			// A non-positive window disables completed-dedupe (so a same-millisecond
			// completion is NOT treated as a duplicate); otherwise skip within the window.
			if (
				existing.status === 'completed' &&
				input.completedDedupeForMs > 0 &&
				input.nowMs - existing.updatedAtMs <= input.completedDedupeForMs
			) {
				result.skippedCompleted += 1;
				continue;
			}

			const requeued = await input.repository.claim(
				existing,
				queuedStateFromTask(reseed, input.nowMs, existing.attempt)
			);
			if (requeued) result.requeued += 1;
			else result.claimLost += 1;
			continue;
		}

		if (existing.status === 'in-flight') {
			// Coalescing (#318) is an EXPLICIT opt-in (coalesceInFlight) — only the change-signal
			// greedy refresh lanes set it. Every other caller (bootstrap startup, F11 periodic
			// reference refresh, UI/query seeds, targeted pulls) keeps the old skippedActive
			// behavior: an in-flight fetch already serves them, and re-seeding is not a server
			// mutation, so it must not force a redundant re-run. (Do NOT infer this from
			// completedDedupeForMs — bootstrap also uses a 0 window; codex review.)
			// #3500: a claim from another boot (a killed or crashed launch, which can never release)
			// or one whose lease has expired has no live owner, so re-queue it now instead of
			// waiting for the scheduler-drain tick. Same-boot and unminted owners keep skippedActive.
			if (!input.coalesceInFlight) {
				const leaseExpired =
					existing.claimedUntilMs !== null && existing.claimedUntilMs <= input.nowMs;
				if (isOwnerFromAnotherBoot(existing.ownerId) || leaseExpired) {
					const requeued = await input.repository.claim(
						existing,
						queuedStateFromTask(reseed, input.nowMs, existing.attempt)
					);
					if (requeued) result.requeued += 1;
					else result.claimLost += 1;
					continue;
				}
				if (input.raisePriority && task.priority > existing.priority) {
					const queued = queuedStateFromTask(task, input.nowMs, existing.attempt);
					const outcome = await input.repository.raiseRunningOrReseed(existing, queued);
					result[outcome === 'requeued' ? 'requeued' : 'skippedActive'] += 1;
					continue;
				}
				result.skippedActive += 1;
				continue;
			}
			// Change-signal seed: don't silently drop the change. If the task is still actively
			// owned, flag it to re-run once on completion (the running fetch may have read past
			// this change); if it completed between our read and now, re-queue a fresh run.
			const outcome = await input.repository.requestRerunOrReseed(
				existing,
				queuedStateFromTask(task, input.nowMs, existing.attempt),
				input.nowMs
			);
			if (outcome === 'rerun-requested') result.rerunRequested += 1;
			else if (outcome === 'requeued') result.requeued += 1;
			else result.skippedActive += 1;
			continue;
		}

		if (input.raisePriority && task.priority > existing.priority) {
			const raised = await input.repository.claim(existing, {
				...existing,
				priority: task.priority,
			});
			if (!raised) {
				result.claimLost += 1;
				continue;
			}
		}
		result.skippedRunnable += 1;
	}

	return result;
}
