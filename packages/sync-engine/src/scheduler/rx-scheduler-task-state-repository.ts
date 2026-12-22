import {
	type SchedulerTaskStateDocument,
	schedulerTaskStateKey,
} from './scheduler-task-state-schema';
import {
	createRxKeyedRepository,
	type RxKeyedCollection,
} from '../collections/rx-keyed-repository';

import type { PersistedSchedulerTaskState } from './persisted-scheduler-state';

/** Seeder-side coalescing outcome (#318): flagged an active in-flight task, or re-queued a settled one. */
export type RerunOrReseedOutcome = 'rerun-requested' | 'requeued' | 'skipped';
/** Runner-side coalescing outcome (#318): completed, re-queued (a rerun was requested), or lost the claim. */
export type CompleteOrRequeueOutcome = 'completed' | 'requeued' | 'claim-lost';

function toDocument(state: PersistedSchedulerTaskState): SchedulerTaskStateDocument {
	// The optional fields must be ABSENT keys when unset, never `documentIds: undefined`:
	// dev-mode z-schema validation type-checks a present key's value (VD2, 422),
	// and key-absence is load-bearing downstream (migrateSchedulerTaskStateV4,
	// the sameSchedulerTaskState CAS compare). Lane/query states arrive with the
	// keys present-but-undefined (toQueuedState spreads
	// task.documentIds/task.remoteIds).
	const { collection, documentIds, remoteIds, rerunRequested, ...rest } = state;
	return {
		...rest,
		...(documentIds === undefined ? {} : { documentIds }),
		...(remoteIds === undefined ? {} : { remoteIds }),
		...(rerunRequested === undefined ? {} : { rerunRequested }),
		stateKey: schedulerTaskStateKey(state.taskId),
		collectionName: collection,
		schemaVersion: 0,
	};
}

function fromDocument(document: SchedulerTaskStateDocument): PersistedSchedulerTaskState {
	const { schemaVersion: _schemaVersion, stateKey: _stateKey, collectionName, ...state } = document;
	return { ...state, collection: collectionName };
}

function sameStringArray(left?: string[], right?: string[]): boolean {
	if (left === undefined || right === undefined) return left === right;
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

// A raise must survive the owner's next write with its original claim.
function keepRaise<T extends { priority: number }>(row: T, expected: number, next: T): T {
	if (row.priority <= expected) return next;
	return { ...next, priority: Math.max(row.priority, next.priority) };
}

function sameSchedulerTaskState(
	left: PersistedSchedulerTaskState,
	right: PersistedSchedulerTaskState
): boolean {
	return (
		left.taskId === right.taskId &&
		left.requirementId === right.requirementId &&
		left.collection === right.collection &&
		left.queryKey === right.queryKey &&
		sameStringArray(left.documentIds, right.documentIds) &&
		sameStringArray(left.remoteIds, right.remoteIds) &&
		left.limit === right.limit &&
		(left.priority === right.priority ||
			(left.status === 'in-flight' && left.priority > right.priority)) &&
		left.mode === right.mode &&
		left.status === right.status &&
		left.ownerId === right.ownerId &&
		left.claimedUntilMs === right.claimedUntilMs &&
		left.attempt === right.attempt &&
		left.retryAfterMs === right.retryAfterMs &&
		left.updatedAtMs === right.updatedAtMs
	);
}

function byTaskId(left: PersistedSchedulerTaskState, right: PersistedSchedulerTaskState): number {
	return left.taskId.localeCompare(right.taskId);
}

function byRunnablePriority(
	left: PersistedSchedulerTaskState,
	right: PersistedSchedulerTaskState
): number {
	return right.priority - left.priority || left.taskId.localeCompare(right.taskId);
}

function isRunnable(state: PersistedSchedulerTaskState, nowMs: number): boolean {
	if (state.status === 'queued') return true;
	if (state.status === 'in-flight')
		return state.claimedUntilMs !== null && state.claimedUntilMs <= nowMs;
	if (state.status === 'failed') return state.retryAfterMs !== null && state.retryAfterMs <= nowMs;
	return false;
}

/** A scope's collection map; the engine recipe guarantees schedulerTaskStates is present. */
export type SchedulerTaskStateDatabase = object;

export class RxSchedulerTaskStateRepository {
	private readonly keyed;

	constructor(db: SchedulerTaskStateDatabase) {
		const { schedulerTaskStates } = db as {
			schedulerTaskStates: RxKeyedCollection<SchedulerTaskStateDocument>;
		};
		this.keyed = createRxKeyedRepository({
			collection: schedulerTaskStates,
			keyOf: (state: PersistedSchedulerTaskState) => schedulerTaskStateKey(state.taskId),
			toDocument,
			fromDocument,
		});
	}

	async upsert(state: PersistedSchedulerTaskState): Promise<void> {
		await this.keyed.upsert(state);
	}

	async claimNew(state: PersistedSchedulerTaskState): Promise<boolean> {
		return this.keyed.insertIfAbsent(state);
	}

	async readForTaskIds(taskIds: string[]): Promise<PersistedSchedulerTaskState[]> {
		if (taskIds.length === 0) return [];
		const requested = new Set(taskIds);
		const requestedStateKeys = taskIds.map(schedulerTaskStateKey);
		const states = await this.keyed.readMany({
			selector: { stateKey: { $in: requestedStateKeys } },
			sort: [{ stateKey: 'asc' }],
		});

		return states.filter((state) => requested.has(state.taskId)).sort(byTaskId);
	}

	async readForCollections(collections: string[]): Promise<PersistedSchedulerTaskState[]> {
		if (collections.length === 0) return [];
		const requested = new Set(collections);
		const states = await this.keyed.readMany({
			selector: { collectionName: { $in: collections } },
			sort: [{ collectionName: 'asc' }, { queryKey: 'asc' }],
		});
		return states.filter((state) => requested.has(state.collection)).sort(byTaskId);
	}

	async readRunnable(nowMs: number): Promise<PersistedSchedulerTaskState[]> {
		const states = await this.keyed.readMany({
			selector: { status: { $in: ['queued', 'in-flight', 'failed'] } },
			sort: [{ priority: 'desc' }],
		});

		return states.filter((state) => isRunnable(state, nowMs)).sort(byRunnablePriority);
	}

	async claim(
		expectedState: PersistedSchedulerTaskState,
		claimedState: PersistedSchedulerTaskState
	): Promise<boolean> {
		return this.replaceIfCurrent(expectedState, claimedState);
	}

	async markFailed(
		expectedState: PersistedSchedulerTaskState,
		failedState: PersistedSchedulerTaskState
	): Promise<boolean> {
		return this.replaceIfCurrent(expectedState, failedState);
	}

	async markCompleted(
		expectedState: PersistedSchedulerTaskState,
		completedState: PersistedSchedulerTaskState
	): Promise<boolean> {
		return this.replaceIfCurrent(expectedState, completedState);
	}

	// A heartbeat or completion may have landed since the seed read the task.
	async raiseRunningOrReseed(read: PersistedSchedulerTaskState, seed: PersistedSchedulerTaskState) {
		const document = await this.keyed.findDocument(schedulerTaskStateKey(read.taskId));
		let outcome = 'skipped' as 'raised' | 'requeued' | 'skipped';
		await document?.incrementalModify?.((row) => {
			if (row.status === 'in-flight') {
				outcome = 'raised';
				return toDocument({
					...fromDocument(row),
					priority: Math.max(row.priority, seed.priority),
					rerunRequested: true,
				});
			}
			const done = row.status === 'completed';
			outcome = done ? 'requeued' : row.priority < seed.priority ? 'raised' : 'skipped';
			if (outcome === 'skipped') return row;
			return toDocument(done ? seed : { ...fromDocument(row), priority: seed.priority });
		});
		return outcome;
	}

	/**
	 * Change-signal coalescing (#318), SEEDER side. A fresh change arrived for a task
	 * that was read as in-flight. Atomically decide, against the CURRENT doc:
	 *  - still actively owned in-flight (lease valid) → set `rerunRequested` (the owner
	 *    re-queues on completion). The flag-set touches NO field `sameSchedulerTaskState`
	 *    compares, so the owner's in-flight completion CAS still matches.
	 *  - anything else (completed / lease-expired / already re-queued) → seed a fresh
	 *    queued run now (race: the owner finished between our read and this write).
	 * One atomic `incrementalModify` so the decision + write cannot tear.
	 */
	async requestRerunOrReseed(
		expectedInFlight: PersistedSchedulerTaskState,
		reseededState: PersistedSchedulerTaskState,
		nowMs: number
	): Promise<RerunOrReseedOutcome> {
		const document = await this.keyed.findDocument(schedulerTaskStateKey(expectedInFlight.taskId));
		if (!document?.incrementalModify) return 'skipped';

		let outcome: RerunOrReseedOutcome = 'skipped';
		await document.incrementalModify((currentDocument) => {
			const current = fromDocument(currentDocument);
			// Still actively owned in-flight → flag it; the owner re-runs on completion.
			if (
				current.status === 'in-flight' &&
				current.claimedUntilMs !== null &&
				current.claimedUntilMs > nowMs
			) {
				outcome = 'rerun-requested';
				// Route through toDocument so an existing invalid lane row (ids/remoteIds
				// present-but-undefined) has those keys stripped before the flag-set
				// re-writes the doc — otherwise z-schema throws VD2 (#318).
				return toDocument({ ...current, rerunRequested: true });
			}
			// Only a COMPLETED task needs a re-seed: it advanced the cursor past the change with
			// no future run scheduled. A failed / queued / lease-expired task will run again on
			// its own (retry after backoff / already runnable / re-claim) and re-fetch the change,
			// so we leave it untouched — critically preserving a just-failed task's retry backoff.
			if (current.status === 'completed') {
				outcome = 'requeued';
				return toDocument({ ...reseededState, rerunRequested: false });
			}
			outcome = 'skipped';
			return currentDocument;
		});
		return outcome;
	}

	/**
	 * Change-signal coalescing (#318), RUNNER side. Called where the runner would
	 * `markCompleted`. Atomically, against the CURRENT doc:
	 *  - not still ours (CAS on `sameSchedulerTaskState`) → claim-lost, leave as-is.
	 *  - `rerunRequested` set → re-queue a fresh run (clearing the flag) instead of
	 *    completing, so the change the in-flight fetch may have missed is re-pulled.
	 *  - otherwise → complete normally.
	 */
	async completeOrRequeue(
		expectedState: PersistedSchedulerTaskState,
		completedState: PersistedSchedulerTaskState,
		requeuedState: PersistedSchedulerTaskState
	): Promise<CompleteOrRequeueOutcome> {
		if (
			expectedState.taskId !== completedState.taskId ||
			expectedState.taskId !== requeuedState.taskId
		)
			return 'claim-lost';

		const document = await this.keyed.findDocument(schedulerTaskStateKey(expectedState.taskId));
		if (!document?.incrementalModify) return 'claim-lost';

		let outcome: CompleteOrRequeueOutcome = 'claim-lost';
		await document.incrementalModify((currentDocument) => {
			const current = fromDocument(currentDocument);
			if (!sameSchedulerTaskState(current, expectedState)) {
				outcome = 'claim-lost';
				return currentDocument;
			}
			if (current.rerunRequested === true) {
				outcome = 'requeued';
				const next = keepRaise(current, expectedState.priority, requeuedState);
				return toDocument({ ...next, rerunRequested: false });
			}
			outcome = 'completed';
			return toDocument(keepRaise(current, expectedState.priority, completedState));
		});
		return outcome;
	}

	async remove(expectedState: PersistedSchedulerTaskState): Promise<boolean> {
		return this.keyed.removeIfCurrent(expectedState, sameSchedulerTaskState);
	}

	private async replaceIfCurrent(
		expectedState: PersistedSchedulerTaskState,
		nextState: PersistedSchedulerTaskState
	): Promise<boolean> {
		return this.keyed.replaceIfCurrent(
			expectedState,
			nextState,
			sameSchedulerTaskState,
			// The coalescing flag (#318) is sticky across ordinary state transitions.
			(current, next) => {
				const kept = keepRaise(current, expectedState.priority, next);
				return current.rerunRequested ? { ...kept, rerunRequested: true } : kept;
			}
		);
	}
}
