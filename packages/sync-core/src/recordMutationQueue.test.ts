import { describe, expect, it } from 'vitest';

import {
	InMemoryRecordMutationStorage,
	pendingRecordIds,
	RecordMutationQueue,
	recordMutationQueueMigrationStrategies,
	RxRecordMutationStorage,
} from './recordMutationQueue';

import type { RecordMutation } from './recordMutation';

/** The revision-checked methods delegated to an inner store, for partial stubs
 * that only need to override append/remove/list. */
function delegateRevisioned(inner: InMemoryRecordMutationStorage) {
	return {
		listStored: () => inner.listStored(),
		appendIfUnchanged: (
			m: Parameters<InMemoryRecordMutationStorage['appendIfUnchanged']>[0],
			rev: Parameters<InMemoryRecordMutationStorage['appendIfUnchanged']>[1]
		) => inner.appendIfUnchanged(m, rev),
		removeIfUnchanged: (id: string, rev: string) => inner.removeIfUnchanged(id, rev),
	};
}

const iso = (ms: number): string => new Date(ms).toISOString();

const mut = (over: Partial<RecordMutation> = {}): RecordMutation => ({
	mutationId: 'm1',
	collectionName: 'products',
	operation: 'update',
	recordId: 'rec-A',
	origin: 'existing',
	payload: { id: 'rec-A' },
	baseRevision: null,
	queuedAt: '2026-06-26T00:00:00.000Z',
	...over,
});

describe('RecordMutationQueue', () => {
	it('admission expiry preserves fenced and real rows for their own settlement', async () => {
		const storage = new InMemoryRecordMutationStorage();
		const q = new RecordMutationQueue(storage);
		await storage.append({ ...mut(), admittedBy: 'writer' });
		await storage.append({
			...mut({ mutationId: 'marked' }),
			admittedBy: 'writer',
			supersededBy: 'void',
			markedAt: 1000,
		});
		await q.clearExpiredAnnihilation(31_001);
		expect((await q.all()).map((row) => row.mutationId)).toEqual(['m1', 'marked']);
		expect((await q.all())[1].supersededBy).toBe('void');
	});

	it('a committed fence alone remains pending reset work even after expiry', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		await q.fenceForVoid('products', 'rec-A', 'void', 0);
		expect(await q.pendingResetCount(1)).toBe(0);
		await q.setVoidPhase('products', 'rec-A', 'void', 'committed');
		expect(await q.pendingResetCount(1)).toBe(1);
		expect(await q.pendingResetCount(120_001)).toBe(1);
	});

	it('live recovery preserves marks while their later-acquired fence is still live', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		await q.enqueue(mut());
		await q.markForAnnihilation('m1', 'void', 0);
		await q.fenceForVoid('products', 'rec-A', 'void', 1000);
		expect(await q.hasVoidFence('products', 'rec-A', 120_001)).toBe(true);
		expect((await q.all())[0].supersededBy).toBe('void');
	});

	it('coalescing recovers an expired pre-commit mark without a scope reopen', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		await q.enqueue(mut());
		await q.markForAnnihilation('m1', 'crashed', 0);
		expect(await q.coalesceInto('m1', mut({ mutationId: 'replacement' }))).toBe(true);
		expect((await q.all()).map((row) => row.mutationId)).toEqual(['replacement']);
	});

	it('only one scope opener finishes an expired committed void', async () => {
		const storage = new InMemoryRecordMutationStorage();
		const q = new RecordMutationQueue(storage);
		const other = new RecordMutationQueue(storage);
		await q.fenceForVoid('products', 'rec-A', 'void', 0);
		await q.setVoidPhase('products', 'rec-A', 'void', 'committed');
		let removals = 0;
		const removeResident = async () => {
			removals += 1;
		};
		await Promise.all([
			q.clearExpiredAnnihilation(120_001, removeResident),
			other.clearExpiredAnnihilation(120_001, removeResident),
		]);
		expect(removals).toBe(1);
	});

	it('internal admission rows cannot affect restored positions or pending counts', async () => {
		const storage = new InMemoryRecordMutationStorage();
		const q = new RecordMutationQueue(storage);
		await q.admitWriter('products', 'rec-A', 'writer', 1000);
		expect(await q.pending()).toHaveLength(0);
		const [restored] = await q.restoreAheadOfRecordNewcomers([mut()]);
		expect(restored.seq).toBe(1);
		expect((await storage.list()).find((row) => row.admittedBy)?.seq).toBeUndefined();
	});

	it('scope cleanup removes expired writer admissions but preserves live ones', async () => {
		const storage = new InMemoryRecordMutationStorage();
		const q = new RecordMutationQueue(storage);
		await q.admitWriter('products', 'stale', 'writer', 1000);
		await q.admitWriter('products', 'fresh', 'writer', 30_000);
		await q.clearExpiredAnnihilation(31_001);
		expect((await storage.list()).map((row) => row.recordId)).toEqual(['fresh']);
	});

	it('a live writer admission blocks a void, but a crashed writer expires after 30 seconds', async () => {
		const storage = new InMemoryRecordMutationStorage();
		const q = new RecordMutationQueue(storage);
		await storage.append({
			...mut({ mutationId: 'products/rec-A' }),
			status: 'rejected',
			expiresAt: 0,
			admittedBy: 'crashed-writer',
			admittedAt: 1000,
		});
		expect(await q.fenceForVoid('products', 'rec-A', 'void', 30_999)).toBe(false);
		expect(await q.fenceForVoid('products', 'rec-A', 'void', 31_001)).toBe(true);
		expect(await q.hasVoidFence('products', 'rec-A', 31_001)).toBe(true);
		await q.releaseVoidFence('products', 'rec-A', 'void');
		expect(await storage.list()).toEqual([]);
	});

	it('writerHoldLapsed names only an own unreleased expired hold, and writes nothing', async () => {
		const storage = new InMemoryRecordMutationStorage();
		const q = new RecordMutationQueue(storage);
		await q.admitWriter('products', 'rec-A', 'writer', 1000);
		await storage.append({
			...mut({ mutationId: 'products/rec-R', recordId: 'rec-R', payload: { phase: 'released' } }),
			status: 'internal',
			expiresAt: 0,
			admittedBy: 'writer',
			admittedAt: 1000,
		});
		const before = await storage.listStored();
		expect(await q.writerHoldLapsed('products', 'rec-A', 'writer', 31_000)).toBe(true);
		expect(await q.writerHoldLapsed('products', 'rec-A', 'writer', 30_999)).toBe(false);
		expect(await q.writerHoldLapsed('products', 'rec-A', 'other', 31_000)).toBe(false);
		expect(await q.writerHoldLapsed('products', 'rec-B', 'writer', 31_000)).toBe(false);
		expect(await q.writerHoldLapsed('products', 'rec-R', 'writer', 31_000)).toBe(false);
		expect(await storage.listStored()).toEqual(before);
		expect((await storage.list()).map((row) => row.mutationId)).toContain('products/rec-A');
	});

	it('a marked row cannot be coalesced or claimed by another queue instance', async () => {
		const storage = new InMemoryRecordMutationStorage();
		const q = new RecordMutationQueue(storage);
		const other = new RecordMutationQueue(storage);
		const row = { ...mut(), supersededBy: 'void', markedAt: Date.now() };
		await q.enqueue(row);
		expect(await other.coalesceInto('m1', mut({ mutationId: 'replacement' }))).toBe(false);
		expect(await other.claim({ ...row, status: 'claimed' })).toBe(false);
		expect((await q.all()).map((item) => item.mutationId)).toEqual(['m1']);
	});

	it('marks and unmarks without removing or reviving a row changed by another instance', async () => {
		const storage = new InMemoryRecordMutationStorage();
		const q = new RecordMutationQueue(storage);
		const other = new RecordMutationQueue(storage);
		const row = await q.enqueue(mut());
		expect(await q.markForAnnihilation('m1', 'void')).toBe(true);
		expect(await other.markForAnnihilation('m1', 'other')).toBe(false);
		expect(await other.removeMarked('m1', 'other')).toBe(false);
		expect(await q.unmarkForAnnihilation('m1', 'void')).toBe(true);
		expect(await q.all()).toEqual([row]);
		await q.markForAnnihilation('m1', 'void');
		await other.remove(['m1']);
		expect(await q.unmarkForAnnihilation('m1', 'void')).toBe(false);
		expect(await q.all()).toEqual([]);
	});

	it('migrates durable v1 rows with a deterministic synthesized seq', () => {
		const legacy = mut({ mutationId: 'durable-v1' });
		const migrated = recordMutationQueueMigrationStrategies[2](legacy);
		expect(migrated).toMatchObject({ mutationId: 'durable-v1', status: 'pending' });
		expect(migrated.seq).toBeGreaterThan(0);
		expect(recordMutationQueueMigrationStrategies[2](legacy).seq).toBe(migrated.seq);
	});

	it('v1 → v2 migration preserves cross-row queuedAt order (per-doc, no other rows consulted)', () => {
		// Adversarial ids: the earlier row's id sorts LAST lexicographically, so
		// only the timestamp component can be keeping the order right.
		const early = recordMutationQueueMigrationStrategies[2](
			mut({ mutationId: 'zzz-early', queuedAt: '2026-06-26T00:00:00.000Z' })
		);
		const late = recordMutationQueueMigrationStrategies[2](
			mut({ mutationId: 'aaa-late', queuedAt: '2026-06-26T00:00:01.000Z' })
		);
		expect(early.seq!).toBeLessThan(late.seq!);
	});

	it('appends each mutation as a distinct immutable entry (no in-place coalescing)', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		await q.enqueue(
			mut({
				mutationId: 'm-create',
				operation: 'create',
				recordId: 'rec-A',
				queuedAt: '2026-06-26T00:00:00.000Z',
			})
		);
		await q.enqueue(
			mut({
				mutationId: 'm-edit',
				operation: 'update',
				recordId: 'rec-A',
				queuedAt: '2026-06-26T00:00:01.000Z',
			})
		);
		const pending = await q.pending();
		expect(pending.map((m) => m.mutationId)).toEqual(['m-create', 'm-edit']); // both kept, FIFO
		expect(pending[0].operation).toBe('create');
	});

	it('orders pending by queue-minted seq alone, honoring limit', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		await q.enqueue(mut({ mutationId: 'm-b', queuedAt: '2026-06-26T00:00:02.000Z' }));
		await q.enqueue(mut({ mutationId: 'm-a', queuedAt: '2026-06-26T00:00:01.000Z' }));
		await q.enqueue(mut({ mutationId: 'm-c', queuedAt: '2026-06-26T00:00:01.000Z' }));
		expect((await q.pending()).map((m) => m.mutationId)).toEqual(['m-b', 'm-a', 'm-c']);
		expect((await q.pending(1)).map((m) => m.mutationId)).toEqual(['m-b']);
	});

	it('acknowledge removes ONLY the exact pushed mutationId — an edit that lands mid-push survives', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		// a create is queued and a push picks it up...
		await q.enqueue(mut({ mutationId: 'm-create', operation: 'create', recordId: 'rec-A' }));
		const [pushed] = await q.pending();
		// ...then the user edits the same record before the push completes (separate entry)
		await q.enqueue(
			mut({
				mutationId: 'm-edit',
				operation: 'update',
				recordId: 'rec-A',
				queuedAt: '2026-06-26T00:00:02.000Z',
			})
		);
		// the push acks ONLY what it sent
		await q.acknowledge([pushed.mutationId]);
		const remaining = await q.pending();
		expect(remaining.map((m) => m.mutationId)).toEqual(['m-edit']); // the newer edit is NOT lost
	});

	it('keeps both a create and a later delete (no premature cancel of a maybe-in-flight create)', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		await q.enqueue(
			mut({
				mutationId: 'm-create',
				operation: 'create',
				recordId: 'rec-A',
				queuedAt: '2026-06-26T00:00:00.000Z',
			})
		);
		await q.enqueue(
			mut({
				mutationId: 'm-delete',
				operation: 'delete',
				recordId: 'rec-A',
				queuedAt: '2026-06-26T00:00:01.000Z',
			})
		);
		expect((await q.pending()).map((m) => m.operation)).toEqual(['create', 'delete']);
	});

	it('append is keyed by mutationId, so re-enqueuing the same mutation is idempotent', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		await q.enqueue(mut({ mutationId: 'm1' }));
		await q.enqueue(mut({ mutationId: 'm1' }));
		expect(await q.pending()).toHaveLength(1);
	});

	it('mints strictly increasing unique seqs across CONCURRENT enqueues (#507 E)', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		const queued = await Promise.all(
			['m-1', 'm-2', 'm-3', 'm-4', 'm-5'].map((mutationId, index) =>
				q.enqueue(mut({ mutationId, recordId: `rec-${index}` }))
			)
		);
		expect(queued.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]); // call order, no duplicates
		expect((await q.pending()).map((m) => m.mutationId)).toEqual([
			'm-1',
			'm-2',
			'm-3',
			'm-4',
			'm-5',
		]);
	});

	it('retries the read-max+insert seq CAS on an insert conflict (409) from storage (#507 E)', async () => {
		const inner = new InMemoryRecordMutationStorage();
		let raced = false;
		const storage = {
			...delegateRevisioned(inner),
			list: () => inner.list(),
			remove: (ids: readonly string[]) => inner.remove(ids),
			append: async (m: Parameters<InMemoryRecordMutationStorage['append']>[0]) => {
				if (!raced && m.mutationId === 'm-race') {
					raced = true;
					// A rival writer lands at the seq we computed, and our insert conflicts.
					await inner.append({
						...mut({ mutationId: 'm-rival', recordId: 'rec-R' }),
						seq: 1,
						status: 'pending',
					});
					throw Object.assign(new Error('insert conflict'), { status: 409 });
				}
				return inner.append(m);
			},
		};
		const queued = await new RecordMutationQueue(storage).enqueue(mut({ mutationId: 'm-race' }));
		expect(queued.seq).toBe(2); // re-read max after the conflict, minted above the rival
	});

	it('same-queuedAt create+update drains create-first regardless of adversarial mutationIds (#507 regression 5)', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		const sameMs = '2026-07-10T00:00:00.000Z';
		// The update's id sorts FIRST lexicographically — the old (queuedAt, mutationId)
		// order would push it before its create. seq must not care.
		await q.enqueue(mut({ mutationId: 'zz-create', operation: 'create', queuedAt: sameMs }));
		await q.enqueue(mut({ mutationId: 'aa-update', operation: 'update', queuedAt: sameMs }));
		expect((await q.pending()).map((m) => m.operation)).toEqual(['create', 'update']);
	});

	it('a stranded same-seq pair drains superseded-first: the coalesce generation breaks the tie, not the mutationId', async () => {
		// A crash between the coalesce's insert and its remove leaves BOTH rows at
		// one seq. The replacement carries the latest snapshot and must drain LAST
		// so the server converges on it — even with adversarial id ordering.
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		await q.replace({ ...mut({ mutationId: 'zz-superseded' }), seq: 1, status: 'pending' });
		await q.replace({
			...mut({ mutationId: 'aa-replacement' }),
			seq: 1,
			coalesced: 1,
			status: 'pending',
		});
		expect((await q.pending()).map((m) => m.mutationId)).toEqual([
			'zz-superseded',
			'aa-replacement',
		]);
	});

	it('restores the original queue when inserting a removed chain fails after suffix rows were shifted', async () => {
		const inner = new InMemoryRecordMutationStorage();
		const original = [
			{
				...mut({ mutationId: 'm-earlier', recordId: 'rec-B' }),
				seq: 1,
				status: 'pending' as const,
			},
			{ ...mut({ mutationId: 'm-newcomer' }), seq: 2, status: 'pending' as const },
			{ ...mut({ mutationId: 'm-suffix', recordId: 'rec-C' }), seq: 3, status: 'pending' as const },
		];
		for (const row of original) await inner.append(row);
		let appendCount = 0;
		const failure = new Error('restored append failed');
		const storage = {
			...delegateRevisioned(inner),
			list: () => inner.list(),
			remove: (ids: readonly string[]) => inner.remove(ids),
			append: async (mutation: Parameters<InMemoryRecordMutationStorage['append']>[0]) => {
				appendCount += 1;
				if (appendCount === 4) throw failure;
				await inner.append(mutation);
			},
		};
		const q = new RecordMutationQueue(storage);
		const removed = [
			{
				...mut({ mutationId: 'm-create', operation: 'create' }),
				seq: 1,
				status: 'pending' as const,
			},
			{ ...mut({ mutationId: 'm-update' }), seq: 2, status: 'pending' as const },
		];

		await expect(q.restoreAheadOfRecordNewcomers(removed)).rejects.toBe(failure);
		expect((await q.pending()).map(({ mutationId, seq }) => ({ mutationId, seq }))).toEqual(
			original.map(({ mutationId, seq }) => ({ mutationId, seq }))
		);
	});

	it('pending() excludes rejected dead letters but keeps claimed, conflicted, and needs-revision rows', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		const claimed = await q.enqueue(mut({ mutationId: 'm-claimed', recordId: 'rec-A' }));
		const conflicted = await q.enqueue(mut({ mutationId: 'm-conflicted', recordId: 'rec-B' }));
		const parked = await q.enqueue(mut({ mutationId: 'm-needs-revision', recordId: 'rec-D' }));
		const dead = await q.enqueue(mut({ mutationId: 'm-rejected', recordId: 'rec-C' }));
		await q.replace({ ...claimed, status: 'claimed' });
		await q.replace({ ...conflicted, status: 'conflicted', conflictRevision: 'sha256:theirs' });
		await q.replace({ ...parked, status: 'needs-revision' });
		await q.replace({ ...dead, status: 'rejected' });
		expect((await q.pending()).map((m) => m.mutationId)).toEqual([
			'm-claimed',
			'm-conflicted',
			'm-needs-revision',
		]);
		expect((await q.all()).map((m) => m.mutationId).sort()).toEqual([
			'm-claimed',
			'm-conflicted',
			'm-needs-revision',
			'm-rejected',
		]); // terminal rows persist for conflicts()
	});

	it('gate2 item 4: the v2 → v3 migration passes rows through (status enum widening only)', () => {
		const row = { ...mut({ mutationId: 'durable-v2' }), seq: 7, status: 'conflicted' as const };
		expect(recordMutationQueueMigrationStrategies[3](row)).toEqual(row);
	});

	it('#832: the v3 → v4 migration passes a dead letter through untouched (additive fields only)', () => {
		// A pre-#832 dead letter has no recorded reason and no requeue provenance —
		// it must still arrive intact and requeue-able, because these are exactly the
		// stranded sales the recovery path exists to rescue.
		const row = { ...mut({ mutationId: 'stranded-v3' }), seq: 7, status: 'rejected' as const };
		expect(recordMutationQueueMigrationStrategies[4](row)).toEqual(row);
	});
});

describe('RecordMutationQueue — conditional (CAS) transitions (#507 P1-2)', () => {
	it('#832: removeIfStatus settles a dead letter exactly once, so concurrent recoveries cannot both win', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		const row = await q.enqueue(mut({ mutationId: 'm-dead' }));
		await q.replace({ ...row, status: 'rejected' });

		// Both recoveries raced to here; only one may retire the row.
		const [first, second] = await Promise.all([
			q.removeIfStatus('m-dead', 'rejected'),
			q.removeIfStatus('m-dead', 'rejected'),
		]);
		expect([first, second].filter(Boolean)).toHaveLength(1);
		expect(await q.all()).toEqual([]);
	});

	it('#832: removeIfStatus refuses a row that is no longer in the expected status', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		await q.enqueue(mut({ mutationId: 'm-pending' }));

		expect(await q.removeIfStatus('m-pending', 'rejected')).toBe(false);
		expect(await q.removeIfStatus('m-absent', 'rejected')).toBe(false);
		expect((await q.all()).map((m) => m.mutationId)).toEqual(['m-pending']);
	});

	it('narrowRejected drops fields from a dead letter only while it is still rejected — never resurrects it', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		const row = await q.enqueue(mut({ mutationId: 'm-dead', payload: { a: 1, b: 2 } }));
		await q.replace({ ...row, status: 'rejected' });
		expect(await q.narrowRejected('m-dead', ['a'])).toBe(true);
		expect((await q.all()).map((m) => m.payload)).toEqual([{ b: 2 }]);

		await q.enqueue(mut({ mutationId: 'm-pending', recordId: 'rec-B', payload: { a: 1 } }));
		expect(await q.narrowRejected('m-pending', ['a'])).toBe(false);
		await q.removeIfStatus('m-dead', 'rejected'); // a Store health resolution got there first
		expect(await q.narrowRejected('m-dead', ['b'])).toBe(false);
		expect((await q.all()).map((m) => [m.mutationId, m.payload])).toEqual([
			['m-pending', { a: 1 }],
		]);
	});

	it('narrowRejected keeps retrying while other windows keep moving the still-rejected row', async () => {
		// Five windows in a row take a resolution claim between the read and the write:
		// each lost race is another writer's progress, so no attempt bound applies.
		class Contended extends InMemoryRecordMutationStorage {
			competing = 5;
			async appendIfUnchanged(
				m: Parameters<InMemoryRecordMutationStorage['appendIfUnchanged']>[0],
				rev: string | null
			) {
				if (this.competing > 0) {
					await this.append({
						...m,
						payload: { a: 1, b: 2 },
						resolutionClaimBy: `w${this.competing}`,
					});
					this.competing -= 1;
				}
				return super.appendIfUnchanged(m, rev);
			}
		}
		const storage = new Contended();
		const q = new RecordMutationQueue(storage);
		const row = await q.enqueue(mut({ mutationId: 'm-dead', payload: { a: 1, b: 2 } }));
		await q.replace({ ...row, status: 'rejected' });
		expect(await q.narrowRejected('m-dead', ['a'])).toBe(true);
		expect(storage.competing).toBe(0);
		expect((await q.all()).map((m) => [m.payload, m.resolutionClaimBy])).toEqual([
			[{ b: 2 }, 'w1'],
		]);
	});

	it('claim refuses a row that was removed after the scan — never resurrects it', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		const row = await q.enqueue(mut({ mutationId: 'm-annihilated' }));
		await q.remove(['m-annihilated']); // an annihilating delete got there first
		expect(await q.claim({ ...row, status: 'claimed' })).toBe(false);
		expect(await q.all()).toEqual([]); // NOT re-inserted by the refused claim
	});

	it('claim accepts pending and stale-claimed rows, refuses terminal ones', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		const pendingRow = await q.enqueue(mut({ mutationId: 'm-pending', recordId: 'rec-A' }));
		const staleClaim = await q.enqueue(mut({ mutationId: 'm-stale', recordId: 'rec-B' }));
		const terminal = await q.enqueue(mut({ mutationId: 'm-conflicted', recordId: 'rec-C' }));
		await q.replace({ ...staleClaim, status: 'claimed' }); // a crashed drain left this
		await q.replace({ ...terminal, status: 'conflicted', conflictRevision: 'sha256:theirs' });
		expect(await q.claim({ ...pendingRow, status: 'claimed' })).toBe(true);
		expect(await q.claim({ ...staleClaim, status: 'claimed' })).toBe(true); // crash recovery stays possible
		expect(await q.claim({ ...terminal, status: 'claimed' })).toBe(false); // resolution owns terminal rows
		// needs-revision (gate2 item 4) is terminal-until-resolved too: the drain
		// must never claim past the explicit resolution seam.
		const parked = await q.enqueue(mut({ mutationId: 'm-parked', recordId: 'rec-D' }));
		await q.replace({ ...parked, status: 'needs-revision' });
		expect(await q.claim({ ...parked, status: 'claimed' })).toBe(false);
	});

	it('coalesceInto swaps only a still-pending prior; a claimed or consumed prior refuses untouched', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		const prior = await q.enqueue(mut({ mutationId: 'm-prior' }));
		const replacement = {
			...mut({ mutationId: 'm-replacement', payload: { id: 'rec-A', v: 2 } }),
			seq: prior.seq,
			coalesced: 1,
			status: 'pending' as const,
		};
		// Drain claims the prior first → the coalesce must refuse and change nothing.
		await q.claim({ ...prior, status: 'claimed' });
		expect(await q.coalesceInto('m-prior', replacement)).toBe(false);
		expect((await q.all()).map((m) => m.mutationId)).toEqual(['m-prior']);
		// A missing prior (already consumed by a concurrent coalesce) refuses too.
		expect(await q.coalesceInto('m-gone', replacement)).toBe(false);
		expect((await q.all()).map((m) => m.mutationId)).toEqual(['m-prior']);
		// Back to pending → the swap applies atomically: replacement in, prior out.
		await q.replace({ ...prior, status: 'pending' });
		expect(await q.coalesceInto('m-prior', replacement)).toBe(true);
		expect((await q.all()).map((m) => m.mutationId)).toEqual(['m-replacement']);
	});

	it.each([{ attempts: 1 }, { claimedBy: 'other-window' }, { nextAttemptAt: iso(1000) }])(
		'removePending removes a pending row that carries push evidence %j',
		async (evidence) => {
			const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
			await q.enqueue({ ...mut(), ...evidence });
			expect(await q.removePending('m1')).toBe(true);
		}
	);

	it('removePending refuses a claimed row — an in-flight push is never removed', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		const row = await q.enqueue(mut({ mutationId: 'm-create', operation: 'create' }));
		await q.claim({ ...row, status: 'claimed' });
		expect(await q.removePending('m-create')).toBe(false);
		expect((await q.all()).map((m) => ({ id: m.mutationId, status: m.status }))).toEqual([
			{ id: 'm-create', status: 'claimed' },
		]);
		// Reverted to pending (push failed / aborted) → the remove applies.
		await q.replace({ ...row, status: 'pending' });
		expect(await q.removePending('m-create')).toBe(true);
		expect(await q.all()).toEqual([]);
	});

	it('#516 review P1: enqueueWhen appends only while the precondition holds against the in-turn re-read', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		await q.enqueue(mut({ mutationId: 'm-a' }));
		// Precondition still true inside the turn → seq minted and inserted.
		const appended = await q.enqueueWhen(
			mut({ mutationId: 'm-b', recordId: 'rec-B' }),
			(rows) => rows.length === 1
		);
		expect(appended).toMatchObject({ mutationId: 'm-b', seq: 2, status: 'pending' });
		// The queue moved since the (simulated) stale read → refused, nothing inserted.
		expect(
			await q.enqueueWhen(
				mut({ mutationId: 'm-c', recordId: 'rec-C' }),
				(rows) => rows.length === 1
			)
		).toBeNull();
		expect((await q.all()).map((m) => m.mutationId).sort()).toEqual(['m-a', 'm-b']);
	});
});

describe('pendingRecordIds', () => {
	it('collects the record ids of all pending mutations (for the pull-apply guard)', () => {
		const ids = pendingRecordIds([
			mut({ recordId: 'rec-A' }),
			mut({ recordId: 'rec-B' }),
			mut({ recordId: 'rec-A' }),
		]);
		expect([...ids].sort()).toEqual(['rec-A', 'rec-B']);
	});

	it('drops rejected dead letters — their record is syncable again (#507 regression 4)', () => {
		const ids = pendingRecordIds([
			{ ...mut({ recordId: 'rec-dead' }), status: 'rejected' },
			{ ...mut({ mutationId: 'm2', recordId: 'rec-live' }), status: 'pending' },
			mut({ mutationId: 'm3', recordId: 'rec-v1' }), // a pre-status row still guards
		]);
		expect([...ids].sort()).toEqual(['rec-live', 'rec-v1']);
	});
});

describe('RxRecordMutationStorage', () => {
	// A faithful RxDB-like fake keyed by mutationId, with a monotonic `_rev` per
	// row and NON-incremental modify/remove that fail closed (409) on a stale rev —
	// the exact optimistic-concurrency contract the conditional writes rely on.
	function fakeCollection() {
		const store = new Map<string, { mutation: RecordMutation; rev: string }>();
		let revCounter = 0;
		const nextRev = () => `1-fake-${(revCounter += 1)}`;
		const docFor = (mutationId: string) => {
			const entry = store.get(mutationId);
			if (!entry) return undefined;
			return {
				toJSON: () => entry.mutation,
				get revision() {
					return store.get(mutationId)?.rev ?? '';
				},
				modify: async (change: (row: RecordMutation) => RecordMutation) => {
					const current = store.get(mutationId);
					if (!current || current.rev !== entry.rev) {
						throw Object.assign(new Error('CONFLICT'), { status: 409, code: 'CONFLICT' });
					}
					store.set(mutationId, {
						mutation: change(current.mutation),
						rev: nextRev(),
					});
				},
				remove: async () => {
					const current = store.get(mutationId);
					if (!current || current.rev !== entry.rev) {
						throw Object.assign(new Error('CONFLICT'), { status: 409, code: 'CONFLICT' });
					}
					store.delete(mutationId);
				},
			};
		};
		const col = {
			store,
			bulkUpsert: async (items: RecordMutation[]) => {
				for (const m of items) store.set(m.mutationId, { mutation: m, rev: nextRev() });
			},
			bulkInsert: async (items: RecordMutation[]) => {
				const error: { documentId: string; status: number }[] = [];
				for (const m of items) {
					if (store.has(m.mutationId)) error.push({ documentId: m.mutationId, status: 409 });
					else store.set(m.mutationId, { mutation: m, rev: nextRev() });
				}
				return { success: [], error };
			},
			find: () => ({ exec: async () => [...store.keys()].map((id) => docFor(id)!) }),
			bulkRemove: async (ids: string[]) => {
				for (const id of ids) store.delete(id);
			},
		};
		return col;
	}

	it('void back-off clears optional keys before persisting the pending row', async () => {
		const storage = new RxRecordMutationStorage(fakeCollection());
		const q = new RecordMutationQueue(storage);
		await q.replace({ ...mut(), admittedBy: 'lost-writer' });
		expect(await q.markForAnnihilation('m1', 'void', 0, 'lost')).toBe(true);
		expect(await q.unmarkForAnnihilation('m1', 'void')).toBe(true);
		const [row] = await storage.list();
		expect(row.status).toBe('pending');
		expect(Object.keys(row).filter((key) => row[key as keyof typeof row] === undefined)).toEqual(
			[]
		);
		expect(row).not.toHaveProperty('rejectedReason');
	});

	it('append persists a mutation and list returns it via toJSON', async () => {
		const storage = new RxRecordMutationStorage(fakeCollection());
		await storage.append(mut({ mutationId: 'm1' }));
		expect((await storage.list()).map((m) => m.mutationId)).toEqual(['m1']);
	});

	it('append is a keyed upsert on the immutable mutationId (no duplicate rows)', async () => {
		const storage = new RxRecordMutationStorage(fakeCollection());
		await storage.append(mut({ mutationId: 'm1', payload: { id: 'rec-A', v: 1 } }));
		await storage.append(mut({ mutationId: 'm1', payload: { id: 'rec-A', v: 2 } }));
		expect(await storage.list()).toHaveLength(1);
	});

	it('remove deletes exactly the given mutationIds — an edit landing mid-push survives', async () => {
		const storage = new RxRecordMutationStorage(fakeCollection());
		await storage.append(mut({ mutationId: 'm-create', operation: 'create', recordId: 'rec-A' }));
		await storage.append(mut({ mutationId: 'm-edit', operation: 'update', recordId: 'rec-A' }));
		await storage.remove(['m-create']);
		expect((await storage.list()).map((m) => m.mutationId)).toEqual(['m-edit']);
	});

	it('remove of an empty list is a no-op (skips bulkRemove)', async () => {
		const col = fakeCollection();
		let called = false;
		col.bulkRemove = async () => {
			called = true;
		};
		await new RxRecordMutationStorage(col).remove([]);
		expect(called).toBe(false);
	});

	it('remove rejects when RxDB resolves with a per-row failure', async () => {
		const col = fakeCollection();
		col.bulkRemove = async () => ({ error: [{ documentId: 'm-create', status: 409 }] }) as never;
		await expect(new RxRecordMutationStorage(col).remove(['m-create'])).rejects.toThrow(
			'mutation queue remove'
		);
	});

	it('drives the queue end-to-end with FIFO pending ordering', async () => {
		const q = new RecordMutationQueue(new RxRecordMutationStorage(fakeCollection()));
		await q.enqueue(mut({ mutationId: 'm-b', queuedAt: '2026-06-26T00:00:02.000Z' }));
		await q.enqueue(mut({ mutationId: 'm-a', queuedAt: '2026-06-26T00:00:01.000Z' }));
		await q.acknowledge(['m-a']);
		expect((await q.pending()).map((m) => m.mutationId)).toEqual(['m-b']);
	});

	it('appendIfUnchanged writes on a matching rev and refuses a stale one (409 → false)', async () => {
		const storage = new RxRecordMutationStorage(fakeCollection());
		await storage.append(mut({ mutationId: 'm1', status: 'rejected' } as never));
		const [{ rev }] = await storage.listStored();

		// A concurrent write moves the row (bumps its rev)…
		expect(
			await storage.appendIfUnchanged({ ...mut({ mutationId: 'm1' }), seq: 9 } as never, rev)
		).toBe(true);
		// …so the original captured rev is now stale and the second write is refused.
		expect(
			await storage.appendIfUnchanged({ ...mut({ mutationId: 'm1' }), seq: 5 } as never, rev)
		).toBe(false);
		expect((await storage.list())[0]).toMatchObject({ seq: 9 });
	});

	it('appendIfUnchanged(null) inserts only when absent (a second insert 409s → false)', async () => {
		const storage = new RxRecordMutationStorage(fakeCollection());
		expect(await storage.appendIfUnchanged(mut({ mutationId: 'm1' }), null)).toBe(true);
		expect(await storage.appendIfUnchanged(mut({ mutationId: 'm1' }), null)).toBe(false);
	});

	it('removeIfUnchanged removes on a matching rev and refuses a stale one', async () => {
		const storage = new RxRecordMutationStorage(fakeCollection());
		await storage.append(mut({ mutationId: 'm1' }));
		const [{ rev }] = await storage.listStored();
		await storage.appendIfUnchanged({ ...mut({ mutationId: 'm1' }), seq: 2 } as never, rev); // moves it
		expect(await storage.removeIfUnchanged('m1', rev)).toBe(false); // stale rev
		const [{ rev: fresh }] = await storage.listStored();
		expect(await storage.removeIfUnchanged('m1', fresh)).toBe(true);
		expect(await storage.list()).toEqual([]);
	});
});

/**
 * TWO PROCESSES, ONE STORAGE (#1016/#1046 → task 43). Each `RecordMutationQueue`
 * has its own in-memory transition chain, so two instances over one storage is
 * exactly the two-Electron-windows condition: neither chain can see the other,
 * and only the durable row + its revision are shared. Before the revision-checked
 * writes landed, the mutual-exclusion case below was `it.fails` — it now passes.
 */
describe('durable resolution claim across two instances (cross-process)', () => {
	const shared = () => {
		const storage = new InMemoryRecordMutationStorage();
		return { storage, a: new RecordMutationQueue(storage), b: new RecordMutationQueue(storage) };
	};
	const seedRejected = async (q: RecordMutationQueue) => {
		const row = await q.enqueue(mut({ mutationId: 'dead-1' }));
		await q.replace({ ...row, status: 'rejected' });
	};
	const claim = (q: RecordMutationQueue, holder: string, untilIso: string, nowMs = 0) =>
		q.claimForResolution({
			mutationId: 'dead-1',
			expectedStatus: 'rejected',
			holder,
			untilIso,
			nowMs,
		});

	it('lets exactly ONE instance claim a dead letter; the other is told it is held', async () => {
		const { a, b } = shared();
		await seedRejected(a);

		const [first, second] = await Promise.all([
			claim(a, 'window-A', '2026-01-01T00:00:30.000Z'),
			claim(b, 'window-B', '2026-01-01T00:00:30.000Z'),
		]);

		expect([first, second].filter((o) => o === 'claimed')).toHaveLength(1);
		expect([first, second].filter((o) => o === 'held')).toHaveLength(1);
	});

	it('lets a crashed window claim be STOLEN once its deadline passes', async () => {
		const { a, b } = shared();
		await seedRejected(a);
		await claim(a, 'window-A', '2026-01-01T00:00:30.000Z');

		// Window A died without releasing. Before the deadline the row is locked…
		expect(
			await claim(b, 'window-B', '2026-01-01T00:01:00.000Z', Date.parse('2026-01-01T00:00:29Z'))
		).toBe('held');
		// …and after it, recovery is possible again.
		expect(
			await claim(b, 'window-B', '2026-01-01T00:01:00.000Z', Date.parse('2026-01-01T00:00:31Z'))
		).toBe('claimed');
	});

	it('hands the row back on release, and reports a settled row as gone', async () => {
		const { a, b } = shared();
		await seedRejected(a);
		await claim(a, 'window-A', '2026-01-01T00:00:30.000Z');
		await a.releaseResolutionClaim('dead-1', 'window-A');

		expect(await claim(b, 'window-B', '2026-01-01T00:00:30.000Z')).toBe('claimed');

		await b.remove(['dead-1']); // the winner resolved it
		expect(await claim(a, 'window-A', '2026-01-01T00:00:30.000Z')).toBe('gone');
	});

	it('release never RESURRECTS a row the winner already retired', async () => {
		const { a, storage } = shared();
		await seedRejected(a);
		await claim(a, 'window-A', '2026-01-01T00:00:30.000Z');
		await a.remove(['dead-1']); // resolution succeeded and removed the row
		await a.releaseResolutionClaim('dead-1', 'window-A');
		expect(await storage.list()).toEqual([]);
	});

	it('release does not clear a claim that has since been stolen by someone else', async () => {
		const { a, b } = shared();
		await seedRejected(a);
		await claim(a, 'window-A', '2026-01-01T00:00:30.000Z');
		await claim(b, 'window-B', '2026-01-01T00:02:00.000Z', Date.parse('2026-01-01T00:00:31Z'));

		await a.releaseResolutionClaim('dead-1', 'window-A'); // A wakes late; must not unlock B
		expect((await b.all())[0]).toMatchObject({ resolutionClaimBy: 'window-B' });
	});

	it('two draining processes cannot both claim one pending row (no double-push)', async () => {
		const { a, b } = shared();
		const row = await a.enqueue(mut({ mutationId: 'm-push' }));
		const claimed = { ...row, status: 'claimed' as const, attempts: 1 };

		const [ra, rb] = await Promise.all([a.claim(claimed), b.claim(claimed)]);
		expect([ra, rb].filter(Boolean)).toHaveLength(1);
	});

	it('a drain LEASE blocks a second window from re-claiming a live claimed row', async () => {
		const { a, b } = shared();
		const row = await a.enqueue(mut({ mutationId: 'm-push' }));
		const t0 = Date.parse('2026-01-01T00:00:00.000Z');

		// Window A claims with a 60s lease.
		expect(
			await a.claim(
				{ ...row, status: 'claimed', claimedBy: 'window-A', claimedUntil: iso(t0 + 60_000) },
				t0
			)
		).toBe(true);
		// Window B, draining, sees the row 'claimed' and tries to re-claim it — but the
		// lease is live, so it is refused (before the lease it would have double-pushed).
		expect(
			await b.claim(
				{ ...row, status: 'claimed', claimedBy: 'window-B', claimedUntil: iso(t0 + 90_000) },
				t0 + 30_000
			)
		).toBe(false);
	});

	it('a crashed drain lease is STOLEN once it expires — recovery still works', async () => {
		const { a, b } = shared();
		const row = await a.enqueue(mut({ mutationId: 'm-push' }));
		const t0 = Date.parse('2026-01-01T00:00:00.000Z');
		await a.claim(
			{ ...row, status: 'claimed', claimedBy: 'window-A', claimedUntil: iso(t0 + 60_000) },
			t0
		);

		// A crashed without acking or rescheduling. Past the lease, B reclaims and pushes.
		expect(
			await b.claim(
				{ ...row, status: 'claimed', claimedBy: 'window-B', claimedUntil: iso(t0 + 120_000) },
				t0 + 61_000
			)
		).toBe(true);
		expect((await b.all())[0]).toMatchObject({ claimedBy: 'window-B' });
	});

	it('coalesceInto REFUSES an ever-pushed (attempts > 0) prior — never consumes a pushed mutation', async () => {
		// The write-intent layer checks attempts===0 on ITS read; across processes
		// that read can be stale (another window pushed + rescheduled the prior back
		// to pending). coalesceInto re-asserts the invariant on its own read.
		const { a } = shared();
		const prior = await a.enqueue(mut({ mutationId: 'prior' }));
		await a.replace({ ...prior, status: 'pending', attempts: 1 }); // pushed once, back to pending

		const ok = await a.coalesceInto('prior', {
			...mut({ mutationId: 'replacement' }),
			seq: prior.seq,
			status: 'pending',
		});
		expect(ok).toBe(false);
		expect((await a.all()).map((m) => m.mutationId)).toEqual(['prior']); // untouched, no replacement
	});
});
