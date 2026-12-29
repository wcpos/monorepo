import { describe, expect, it, vi } from 'vitest';

import { type SyncEvent } from './telemetry';
import { InMemoryRecordMutationStorage, RecordMutationQueue } from './recordMutationQueue';
import {
	pushEndpointResolver,
	pushRecordMutation,
	type PushResult,
	RecordPushError,
} from './recordPushAdapter';
import { drainMutationQueue } from './drainMutationQueue';
import { createFakeWriteServer } from './fakeWriteServer';
import { POS_META_KEYS } from './pos-carrier/carrier';

import type { RecordMutation } from './recordMutation';
import type { QueuedMutation } from './recordMutationQueue';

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

const ok = (mutation: RecordMutation): PushResult => ({
	outcome: 'updated',
	mutation,
	document: { id: 1 },
	currentRevision: 'sha256:r1',
});
const conflict = (mutation: RecordMutation): PushResult => ({
	outcome: 'conflict',
	mutation,
	document: null,
	currentRevision: null,
	conflict: { current: { id: 1 }, currentRevision: 'r1' },
});
const jsonResponse = (status: number, body: unknown): Response =>
	({ status, ok: status >= 200 && status < 300, json: async () => body }) as unknown as Response;

async function queueWith(...mutations: RecordMutation[]) {
	const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
	for (const m of mutations) await q.enqueue(m);
	return q;
}

describe('drainMutationQueue', () => {
	it('refuses a late writer receipt after durable admission-lost rejection', async () => {
		const q = await queueWith(mut());
		await q.replace({ ...(await q.all())[0], admittedBy: 'swept' });
		expect(await drainMutationQueue({ queue: q, push: async (m) => ok(m) })).toMatchObject({
			pushed: 0,
			rejected: [{ reason: 'admission-lost' }],
		});
		await expect(q.recordWriterReceipt('m1')).rejects.toThrow();
		expect((await q.all())[0]).toMatchObject({
			status: 'rejected',
			rejectedReason: 'admission-lost',
		});
		expect((await q.all())[0].admissionReleased).toBeUndefined();
		expect(await q.pending()).toEqual([]);
	});

	it('does not count a delete-ack abort as failure and drains it on reactivation', async () => {
		const q = await queueWith(mut({ operation: 'delete' }));
		const controller = new AbortController();
		const result = await drainMutationQueue({
			queue: q,
			push: async (m) => ok(m),
			signal: controller.signal,
			applyAck: async () => {
				controller.abort();
				throw Object.assign(new Error('lookup aborted'), { name: 'AbortError' });
			},
		});
		expect(result).toMatchObject({ pushed: 0, failed: 0 });
		expect((await q.all())[0]).toMatchObject({ status: 'claimed' });
		expect((await q.all())[0].attempts ?? 0).toBe(0);
		expect((await q.all())[0].nextAttemptAt).toBeUndefined();
		expect(await drainMutationQueue({ queue: q, push: async (m) => ok(m) })).toMatchObject({
			pushed: 1,
			failed: 0,
		});
		expect(await q.all()).toEqual([]);
	});

	it('keeps the receipted replacement when receipt wins the recovery removal CAS', async () => {
		const storage = new InMemoryRecordMutationStorage();
		let ids = ['next'];
		const q = new RecordMutationQueue(storage, {
			restoreCoalesced: async () => {
				ids = ['prior'];
			},
		});
		const prior = await q.enqueue(mut({ mutationId: 'prior' }));
		await q.admitWriter('products', 'rec-A', 'next', 0);
		await q.coalesceInto('prior', { ...prior, mutationId: 'next', admittedBy: 'next' }, 1);
		const remove = storage.removeIfUnchanged.bind(storage);
		vi.spyOn(storage, 'removeIfUnchanged').mockImplementation(async (id, rev) => {
			if (id === 'next') await q.recordWriterReceipt(id);
			return remove(id, rev);
		});
		await q.clearExpiredAnnihilation(30_001);
		expect(ids).toEqual(['next']);
		const pushed: string[] = [];
		await drainMutationQueue({
			queue: q,
			now: () => 30_001,
			push: async (m) => {
				pushed.push(m.mutationId);
				ids = ids.filter((id) => id !== m.mutationId);
				return ok(m);
			},
		});
		expect(pushed).toEqual(['next']);
		expect(ids).toEqual([]);
		expect(await q.all()).toEqual([]);
	});

	it.each(['marked', 'appended', 'released'])('coalesce crash: %s', async (phase) => {
		const storage = new InMemoryRecordMutationStorage();
		const q = new RecordMutationQueue(storage);
		const prior = await q.enqueue(mut({ mutationId: 'prior', payload: { name: 'receipted' } }));
		await q.admitWriter('products', 'rec-A', 'writer', 0);
		if (phase === 'marked') {
			const append = storage.appendIfUnchanged.bind(storage);
			vi.spyOn(storage, 'appendIfUnchanged').mockImplementation(async (row, rev) => {
				if (row.mutationId === 'replacement') throw new Error('crash');
				return append(row, rev);
			});
		}
		const coalescing = q.coalesceInto(
			'prior',
			{
				...prior,
				mutationId: 'replacement',
				admittedBy: 'writer',
				payload: { name: 'unreceipted' },
			},
			1
		);
		if (phase === 'marked') await expect(coalescing).rejects.toThrow('crash');
		else await coalescing;
		if (phase === 'released') await q.releaseWriter('products', 'rec-A', 'writer', 2);
		const restarted = new RecordMutationQueue(storage);
		const push = vi.fn(async (m: RecordMutation) => ok(m));
		const result = await drainMutationQueue({ queue: restarted, push, now: () => 30_001 });
		expect(result.rejected).toEqual([]);
		expect(result.pushed).toBe(1);
		expect(push.mock.calls[0][0]).toMatchObject({
			mutationId: phase === 'released' ? 'replacement' : 'prior',
			payload: { name: phase === 'released' ? 'unreceipted' : 'receipted' },
		});
		expect(await restarted.all()).toEqual([]);
	});

	it.each(['live', 'released', 'release interrupted', 'release during scan', 'expired', 'fenced'])(
		'delivers only completed admissions: %s',
		async (state) => {
			const storage = new InMemoryRecordMutationStorage();
			const q = new RecordMutationQueue(storage);
			await q.admitWriter('products', 'rec-A', 'writer', 0);
			const row = { ...mut(), admittedBy: 'writer' };
			if (state === 'fenced') await q.fenceForVoid('products', 'rec-A', 'void', 30_001);
			await q.enqueue(row);
			if (state === 'released') await q.releaseWriter('products', 'rec-A', 'writer', 1);
			if (state === 'release interrupted') {
				const append = storage.appendIfUnchanged.bind(storage);
				vi.spyOn(storage, 'appendIfUnchanged').mockImplementation(async (m, rev) => {
					if (m.admissionReleased) throw new Error('disk');
					return append(m, rev);
				});
				await expect(q.releaseWriter('products', 'rec-A', 'writer', 1)).rejects.toThrow('disk');
				vi.restoreAllMocks();
				expect(await q.fenceForVoid('products', 'rec-A', 'void', 60_000)).toBe(false);
				await q.clearExpiredAnnihilation(60_000);
			}

			if (state === 'release during scan') {
				const classify = q.admissionState.bind(q);
				let reads = 0;
				vi.spyOn(q, 'admissionState').mockImplementation(async (...args) => {
					if (++reads === 2) await q.releaseWriter('products', 'rec-A', 'writer', 1);
					return classify(...args);
				});
			}
			const push = vi.fn(async (m: RecordMutation) => {
				expect((await q.all())[0].admissionReleased).toBe('writer');
				return ok(m);
			});
			const now = state === 'expired' || state === 'fenced' ? 30_001 : 1;
			const result = await drainMutationQueue({ queue: q, push, now: () => now });
			expect(result.pushed).toBe(state.startsWith('release') ? 1 : 0);
			if (state === 'expired' || state === 'fenced') {
				expect(await q.all()).toMatchObject([
					{ status: 'rejected', rejectedReason: 'admission-lost' },
				]);
				expect(await q.pendingResetCount(now)).toBe(1);
			}
		}
	);

	it.each([
		'admission',
		'expired fence',
		'revision',
		'remote identity',
		'identity after marking',
		'resolution claim',
		'pushed after snapshot',
	])('does not annihilate across %s', async (race) => {
		const storage = new InMemoryRecordMutationStorage();
		const q = new RecordMutationQueue(storage);
		const other = new RecordMutationQueue(storage);
		let now = Date.now();
		let pulled = false;
		await q.enqueue(mut({ operation: 'create', origin: 'minted' }));
		await q.enqueue(mut({ mutationId: 'delete', operation: 'delete' }));
		if (race === 'admission') await other.admitWriter('products', 'rec-A', 'writer', now);
		if (race === 'resolution claim')
			await other.replace({
				...mut({ mutationId: 'dead' }),
				status: 'rejected',
				resolutionClaimBy: 'resolver',
				resolutionClaimUntil: new Date(now + 60_000).toISOString(),
			});
		const mark = q.markForAnnihilation.bind(q);
		vi.spyOn(q, 'markForAnnihilation').mockImplementation(async (id, ...args) => {
			if (race === 'pushed after snapshot' && id === 'm1') {
				await other.replace({
					...(await other.all()).find((row) => row.mutationId === id)!,
					attempts: 1,
				});
			}
			const marked = await mark(id, ...args);
			if (race === 'identity after marking') pulled = true;
			if (race === 'expired fence' && id === 'm1') {
				now += 120_001;
				expect(await other.admitWriter('products', 'rec-A', 'writer', now)).toBe(true);
				await other.enqueue(mut({ mutationId: 'newcomer' }));
			}
			return marked;
		});
		const removeResident = vi.fn(async () => {});
		const result = await drainMutationQueue({
			queue: q,
			push: async (m) => ok(m),
			removeResident,
			limit: 0,
			now: () => now,
			currentRevision: async () => (race === 'revision' ? 'server-revision' : null),
			hasServerIdentity: async () => pulled || race === 'remote identity',
		});
		expect(result.annihilated).toBe(0);
		expect(removeResident).not.toHaveBeenCalled();
		expect((await q.pending()).map((row) => row.mutationId)).toEqual(
			race === 'expired fence' ? ['m1', 'delete', 'newcomer'] : ['m1', 'delete']
		);
	});

	it('skips a marked row and its successors, then resumes after unmark', async () => {
		const q = await queueWith(mut(), mut({ mutationId: 'later' }));
		const [row] = await q.pending();
		await q.replace({ ...row, supersededBy: 'void', markedAt: Date.now() });
		const push = vi.fn(async (mutation: RecordMutation) => ok(mutation));
		expect((await drainMutationQueue({ queue: q, push })).pushed).toBe(0);
		expect(await q.pending()).toHaveLength(2);
		await q.unmarkForAnnihilation('m1', 'void');
		expect((await drainMutationQueue({ queue: q, push })).pushed).toBe(2);
		expect(await q.pending()).toEqual([]);
	});

	it('holds a mutation without claiming it or applying backoff', async () => {
		const q = await queueWith(
			mut({ mutationId: 'held' }),
			mut({ mutationId: 'ready', recordId: 'rec-B' })
		);
		const push = vi.fn(async (mutation: RecordMutation) => ok(mutation));

		const result = await drainMutationQueue({
			queue: q,
			push,
			shouldHold: async (mutation) => mutation.mutationId === 'held',
		});

		expect(result).toMatchObject({ held: 1, pushed: 1, failed: 0, deferred: 0 });
		expect(push).toHaveBeenCalledOnce();
		expect(push.mock.calls[0]?.[0].mutationId).toBe('ready');
		expect((await q.pending())[0]).toMatchObject({ mutationId: 'held' });
		expect((await q.pending())[0]).not.toHaveProperty('attempts');
		expect((await q.pending())[0]).not.toHaveProperty('nextAttemptAt');
	});

	it('pushes each pending mutation, applies the ack, and acknowledges on success', async () => {
		const q = await queueWith(
			mut({ mutationId: 'm1', queuedAt: '..1' }),
			mut({ mutationId: 'm2', recordId: 'rec-B', queuedAt: '..2' })
		);
		const applyAck = vi.fn(async () => {});
		const result = await drainMutationQueue({ queue: q, push: async (m) => ok(m), applyAck });
		expect(result).toEqual({
			pushed: 2,
			annihilated: 0,
			annihilatedMutations: [],
			held: 0,
			conflicts: [],
			failed: 0,
			sessionExpired: false,
			updateRequired: false,
			failures: [],
			deferred: 0,
			rejected: [],
		});
		expect(applyAck).toHaveBeenCalledTimes(2);
		expect(await q.pending()).toEqual([]); // fully drained
	});

	it('surfaces a conflict without acknowledging it (stays queued for resolution)', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		const result = await drainMutationQueue({ queue: q, push: async (m) => conflict(m) });
		expect(result.pushed).toBe(0);
		expect(result.conflicts).toHaveLength(1);
		expect(result.conflicts[0].conflict?.currentRevision).toBe('r1');
		expect((await q.pending()).map((m) => m.mutationId)).toEqual(['m1']); // not dropped
	});

	it('leaves a mutation queued when the push throws a retryable error (retry next drain)', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		const result = await drainMutationQueue({
			queue: q,
			push: async () => {
				throw new Error('network');
			},
		});
		expect(result).toMatchObject({ pushed: 0, failed: 1, rejected: [] });
		expect((await q.pending()).map((m) => m.mutationId)).toEqual(['m1']);
	});

	it('keeps a 401 pending with backoff, reports it the moment it happens, and walls every later row of the pass', async () => {
		const q = await queueWith(
			mut({ mutationId: 'm1', recordId: 'rec-A' }),
			mut({ mutationId: 'm2', recordId: 'rec-A' }),
			mut({ mutationId: 'm3', recordId: 'rec-B' })
		);
		const now = Date.parse('2026-06-26T00:00:00.000Z');
		// One ordered trace of pushes and failure reports: a waiter on m1 must be
		// told BEFORE the drain moves on to rec-B, not after the whole queue ran.
		const trace: string[] = [];
		const result = await drainMutationQueue({
			queue: q,
			now: () => now,
			push: async (mutation) => {
				trace.push(`push:${mutation.mutationId}`);
				if (mutation.recordId === 'rec-A') {
					throw new RecordPushError(mutation, 401, 'woocommerce_pos_rest_unauthorized');
				}
				return ok(mutation);
			},
			onRetryableFailure: ({ mutation }) => trace.push(`deferred:${mutation.mutationId}`),
		});

		expect(trace).toEqual(['push:m1', 'deferred:m1', 'deferred:m2', 'deferred:m3']);
		expect(result).toMatchObject({ pushed: 0, failed: 1, rejected: [], sessionExpired: true });
		expect(result.failures).toEqual([
			{
				mutation: expect.objectContaining({ mutationId: 'm1' }),
				status: 401,
				reason: 'woocommerce_pos_rest_unauthorized',
			},
			// m2 was never pushed (FIFO behind m1) but a waiter on it needs the same verdict.
			{
				mutation: expect.objectContaining({ mutationId: 'm2' }),
				status: 401,
				reason: 'woocommerce_pos_rest_unauthorized',
			},
			// m3 is walled because the 401 means the session is refused.
			{
				mutation: expect.objectContaining({ mutationId: 'm3' }),
				status: 401,
				reason: 'woocommerce_pos_rest_unauthorized',
			},
		]);
		const pending = await q.pending();
		expect(pending.map((m) => m.mutationId)).toEqual(['m1', 'm2', 'm3']);
		expect(pending[0]).toMatchObject({ status: 'pending', attempts: 1 });
		expect(Date.parse(pending[0]!.nextAttemptAt!)).toBeGreaterThan(now);
		// The blocked successor was never attempted, so it carries no backoff of its own.
		expect(pending[1]!.attempts ?? 0).toBe(0);
		expect(pending[2]!.attempts ?? 0).toBe(0);
	});

	it('sessionExpired defers records without a fresh explicit row and still pushes the cashier’s new action', async () => {
		const q = await queueWith(
			mut({ mutationId: 'old', recordId: 'rec-A' }),
			mut({ mutationId: 'press', recordId: 'rec-B' })
		);
		const press = (await q.pending())[1]!;
		await q.replace({ ...press, explicit: true });
		const pushed: string[] = [];
		const result = await drainMutationQueue({
			queue: q,
			sessionExpired: true,
			push: async (mutation) => {
				pushed.push(mutation.mutationId);
				return ok(mutation);
			},
		});

		expect(pushed).toEqual(['press']);
		expect(result).toMatchObject({ pushed: 1, deferred: 1, sessionExpired: false });
		const pending = await q.pending();
		expect(pending.map((m) => m.mutationId)).toEqual(['old']);
		expect(pending[0]!.attempts ?? 0).toBe(0);
	});

	it('reports sessionExpired false when no push was refused', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		const result = await drainMutationQueue({
			queue: q,
			push: async () => {
				throw new Error('network');
			},
		});

		expect(result.sessionExpired).toBe(false);
		expect(result.failed).toBe(1);
	});

	it('blocks and reports per COLLECTION+record, so a retryable failure on one collection does not stop the same id in another', async () => {
		// A recordId is unique within its collection, not across them. Keying the
		// drain's per-record sets on the id alone let an order's refusal block — and
		// report its retryable failure against — an unrelated product carrying the same id.
		const q = await queueWith(
			mut({ mutationId: 'm1', collectionName: 'orders', recordId: 'shared-id' }),
			mut({ mutationId: 'm2', collectionName: 'products', recordId: 'shared-id' })
		);
		const pushed: string[] = [];
		const result = await drainMutationQueue({
			queue: q,
			push: async (mutation) => {
				pushed.push(`${mutation.collectionName}:${mutation.mutationId}`);
				if (mutation.collectionName === 'orders') {
					throw new RecordPushError(mutation, 503, 'server_unavailable');
				}
				return ok(mutation);
			},
		});

		// The product was pushed, not swept up by the order's wall.
		expect(pushed).toEqual(['orders:m1', 'products:m2']);
		expect(result).toMatchObject({ pushed: 1, failed: 1 });
		expect(result.failures.map(({ mutation }) => mutation.mutationId)).toEqual(['m1']);
		expect((await q.pending()).map((m) => m.mutationId)).toEqual(['m1']);
	});

	it('dead-letters a non-retryable 4xx (e.g. unsupported collection) instead of retrying forever', async () => {
		const q = await queueWith(mut({ mutationId: 'm1', recordId: 'rec-A' }));
		const err = Object.assign(new Error('unknown collection'), { status: 400 });
		const events: SyncEvent[] = [];
		const result = await drainMutationQueue({
			queue: q,
			push: async () => {
				throw err;
			},
			observe: (e) => events.push(e),
		});
		expect(result.rejected.map(({ mutation }) => mutation.mutationId)).toEqual(['m1']);
		expect(result.failed).toBe(0);
		expect((await q.all())[0]).toMatchObject({ status: 'rejected' });
		expect(await q.pending()).toEqual([]); // dead-lettered (removed), NOT left to retry forever
		expect(events.some((e) => e.type === 'push.rejected' && e.fields?.status === 400)).toBe(true);
		// `op` lets the engine tell a catalogue edit (auto-reverted next) from a create.
		expect(events.find((e) => e.type === 'push.rejected')?.fields).toMatchObject({
			op: 'update',
		});
	});

	it('dead-letters a cannot-delete refusal with its detail and never pushes it again', async () => {
		const q = await queueWith(
			mut({ mutationId: 'm-delete', operation: 'delete', recordId: 'rec-A' })
		);
		const push = vi.fn(async (mutation: RecordMutation) => {
			throw new RecordPushError(mutation, 403, 'woocommerce_rest_cannot_delete', true);
		});

		const result = await drainMutationQueue({ queue: q, push });

		expect(result.rejected).toEqual([
			{
				mutation: expect.objectContaining({ mutationId: 'm-delete' }),
				status: 403,
				reason: 'woocommerce_rest_cannot_delete',
			},
		]);
		expect((await q.all())[0]).toMatchObject({ mutationId: 'm-delete', status: 'rejected' });

		await drainMutationQueue({ queue: q, push });
		expect(push).toHaveBeenCalledTimes(1);
	});

	it('dead-letters a 409 identity_ambiguous (F4a fail-closed) through the real adapter + write fake — not retried, not dropped silently', async () => {
		// The server refuses to resolve a duplicated uuid (backfill collision repair needed) — a
		// retry can NEVER succeed, so despite the 409 status (normally retryable) the mutation must
		// land in `rejected` with the failure surfaced, not loop as a transient retry or a
		// null-current "conflict" the host can't resolve.
		const q = await queueWith(
			mut({ mutationId: 'm-amb', recordId: 'rec-dup', baseRevision: 'sha256:mine' })
		);
		const server = createFakeWriteServer();
		server.seed('rec-dup', { id: 7, revision: 'sha256:mine' });
		server.script(() => ({ kind: 'identity_ambiguous' }));
		const events: SyncEvent[] = [];
		const result = await drainMutationQueue({
			queue: q,
			push: (mutation) =>
				pushRecordMutation({
					mutation,
					resolveEndpoint: pushEndpointResolver('https://shop.example/wp-json/wcpos/v2'),
					fetcher: server.fetch,
				}),
			observe: (e) => events.push(e),
		});

		expect(result.rejected.map(({ mutation }) => mutation.mutationId)).toEqual(['m-amb']); // dead-lettered + surfaced
		expect(result).toMatchObject({ pushed: 0, failed: 0, conflicts: [] }); // NOT a conflict, NOT a retryable failure
		expect(await q.pending()).toEqual([]); // removed from the queue — can't poison it
		expect(events.some((e) => e.type === 'push.rejected' && e.fields?.status === 409)).toBe(true);
	});

	it('gate2 item 4: a delete-428 with no refresh port parks as durable needs-revision — not dead-lettered, not a fake conflict', async () => {
		const q = await queueWith(
			mut({ mutationId: 'm-delete', operation: 'delete', baseRevision: null })
		);
		const events: SyncEvent[] = [];
		const fetcher = vi.fn(async () =>
			jsonResponse(428, { code: 'woo_rxdb_sync_precondition_required' })
		);
		const result = await drainMutationQueue({
			queue: q,
			push: (mutation) =>
				pushRecordMutation({
					mutation,
					resolveEndpoint: () => ({ url: 'https://x/push/products', method: 'POST' }),
					fetcher,
				}),
			observe: (e) => events.push(e),
		});

		expect(result).toMatchObject({ pushed: 0, failed: 0, rejected: [] });
		expect(result.conflicts).toHaveLength(1);
		// The HONEST distinct state: no null-truth 'conflicted' row that a
		// retry-with-server-base would loop on the same base.
		expect((await q.all())[0]).toMatchObject({ mutationId: 'm-delete', status: 'needs-revision' });
		expect((await q.pending()).map((m) => m.mutationId)).toEqual(['m-delete']); // still local work
		expect(events.some((e) => e.type === 'queue.write.needs-revision')).toBe(true);
	});

	it('gate2 item 4: a delete-428 routes through refreshRevision and the restamped retry lands (the real adapter + write fake)', async () => {
		const q = await queueWith(
			mut({
				mutationId: 'm-del-428',
				operation: 'delete',
				recordId: 'rec-del',
				collectionName: 'products',
				baseRevision: null,
			})
		);
		const server = createFakeWriteServer();
		server.seed('rec-del', { id: 9, revision: 'sha256:server-r5' });
		let fault = true;
		server.script(() => {
			if (!fault) return undefined;
			fault = false;
			return { kind: 'precondition_required' };
		});
		const refreshRevision = vi.fn(async () => 'sha256:server-r5');
		const result = await drainMutationQueue({
			queue: q,
			push: (mutation) =>
				pushRecordMutation({
					mutation,
					resolveEndpoint: pushEndpointResolver('https://shop.example/wp-json/wcpos/v2'),
					fetcher: server.fetch,
				}),
			refreshRevision,
		});

		// Previously the delete-428 was mapped to a conflict RESULT, so this exact
		// recovery (refresh → restamp → retry) never ran for deletes.
		expect(refreshRevision).toHaveBeenCalledOnce();
		expect(result).toMatchObject({ pushed: 1, failed: 0, rejected: [] });
		expect(server.applied.has('rec-del')).toBe(false); // the delete landed
		expect(await q.all()).toEqual([]);
	});

	it('gate2 item 4: a needs-revision row blocks later same-record mutations until resolved', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		const first = await q.enqueue(mut({ mutationId: 'm-parked', queuedAt: '..1' }));
		await q.replace({ ...first, status: 'needs-revision' });
		await q.enqueue(mut({ mutationId: 'm-behind', queuedAt: '..2' }));
		const push = vi.fn(async (m: RecordMutation) => ok(m));
		const result = await drainMutationQueue({ queue: q, push });
		expect(push).not.toHaveBeenCalled(); // the successor would hit the same unknown base
		expect(result).toMatchObject({ pushed: 0, failed: 0 });
	});

	it('re-pulls and re-stamps a null-base update after 428, then retries it once', async () => {
		const q = await queueWith(
			mut({ mutationId: 'm-428', operation: 'update', baseRevision: null })
		);
		const push = vi.fn(async (mutation: RecordMutation) => {
			if (push.mock.calls.length === 1)
				throw Object.assign(new Error('revision required'), { status: 428 });
			return ok(mutation);
		});
		const refreshRevision = vi.fn(async () => 'sha256:repulled');

		const result = await drainMutationQueue({ queue: q, push, refreshRevision });

		expect(result.pushed).toBe(1);
		expect(push).toHaveBeenCalledTimes(2);
		expect(push.mock.calls[1]?.[0].baseRevision).toBe('sha256:repulled');
		expect(refreshRevision).toHaveBeenCalledOnce();
		expect(await q.pending()).toEqual([]);
	});

	it('gate2 item 4: parks a 428 as needs-revision when a targeted re-pull still finds no revision', async () => {
		const q = await queueWith(
			mut({ mutationId: 'm-428-none', operation: 'update', baseRevision: null })
		);
		const result = await drainMutationQueue({
			queue: q,
			push: async () => {
				throw Object.assign(new Error('revision required'), { status: 428 });
			},
			refreshRevision: async () => null,
		});

		expect(result.conflicts).toHaveLength(1);
		expect((await q.all())[0]).toMatchObject({ status: 'needs-revision' });
	});

	it('dead-letters an unrefreshable born-local 428 with the server message (#832)', async () => {
		const q = await queueWith(
			mut({ mutationId: 'm-create-428', operation: 'create', origin: 'minted', baseRevision: null })
		);
		const result = await drainMutationQueue({
			queue: q,
			push: (mutation) =>
				pushRecordMutation({
					mutation,
					resolveEndpoint: () => ({ url: 'https://x/push/products', method: 'POST' }),
					fetcher: async () =>
						jsonResponse(428, {
							code: 'woo_rxdb_sync_precondition_required',
							message: 'A server revision is required.',
						}),
				}),
			refreshRevision: async () => null,
		});

		expect(result.rejected.map(({ mutation }) => mutation.mutationId)).toEqual(['m-create-428']);
		expect((await q.all())[0]).toMatchObject({
			status: 'rejected',
			rejectedStatus: 428,
			rejectedReason: 'woo_rxdb_sync_precondition_required',
			rejectedMessage: 'A server revision is required.',
		});
	});

	it('dead-letters when the one post-refresh retry still returns 428', async () => {
		const q = await queueWith(
			mut({ mutationId: 'm-428-again', operation: 'update', baseRevision: null })
		);
		const push = vi.fn(async () => {
			throw Object.assign(new Error('revision required'), { status: 428 });
		});
		const result = await drainMutationQueue({
			queue: q,
			push,
			refreshRevision: async () => 'sha256:repulled',
		});

		expect(push).toHaveBeenCalledTimes(2); // one refresh-restamped retry, then dead-letter — never a loop
		expect(result.rejected.map(({ mutation }) => mutation.mutationId)).toEqual(['m-428-again']);
		expect(result.conflicts).toEqual([]);
		expect((await q.all())[0]).toMatchObject({
			status: 'rejected',
			baseRevision: 'sha256:repulled',
		});
	});

	it('backs off a mutation when its 428 refresh throws, continues draining, and defers it on the next tick', async () => {
		const q = await queueWith(
			mut({ mutationId: 'm-refresh-fails', recordId: 'rec-A', queuedAt: '..1' }),
			mut({ mutationId: 'm-next', recordId: 'rec-B', queuedAt: '..2' })
		);
		const push = vi.fn(async (mutation: RecordMutation) => {
			if (mutation.mutationId === 'm-refresh-fails') {
				throw Object.assign(new Error('revision required'), { status: 428 });
			}
			return ok(mutation);
		});

		const first = await drainMutationQueue({
			queue: q,
			push,
			refreshRevision: async () => {
				throw new Error('refresh network failure');
			},
			now: () => 1_000,
			backoff: NO_JITTER_BACKOFF,
		});

		expect(first).toMatchObject({ pushed: 1, failed: 1, deferred: 0 });
		expect((await q.pending())[0]).toMatchObject({
			mutationId: 'm-refresh-fails',
			status: 'pending',
			attempts: 1,
			nextAttemptAt: at(2_000),
		});

		push.mockClear();
		const second = await drainMutationQueue({
			queue: q,
			push,
			now: () => 1_000,
			backoff: NO_JITTER_BACKOFF,
		});
		expect(second).toMatchObject({ pushed: 0, failed: 0, deferred: 1 });
		expect(push).not.toHaveBeenCalled();
	});

	it('dead-letters a non-retryable 422 returned by the post-refresh retry', async () => {
		const q = await queueWith(mut({ mutationId: 'm-refresh-422', baseRevision: null }));
		const push = vi.fn(async (_mutation: RecordMutation) => {
			if (push.mock.calls.length === 1) {
				throw Object.assign(new Error('revision required'), { status: 428 });
			}
			throw Object.assign(new Error('invalid mutation'), { status: 422 });
		});

		const result = await drainMutationQueue({
			queue: q,
			push,
			refreshRevision: async () => 'sha256:repulled',
		});

		expect(result.rejected.map(({ mutation }) => mutation.mutationId)).toEqual(['m-refresh-422']);
		expect(result).toMatchObject({ pushed: 0, failed: 0, conflicts: [] });
		expect(await q.pending()).toEqual([]);
		expect((await q.all())[0]).toMatchObject({
			mutationId: 'm-refresh-422',
			status: 'rejected',
			baseRevision: 'sha256:repulled',
		});
	});

	it('does NOT dead-letter a retryable 4xx (409/429) — those stay queued', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		const result = await drainMutationQueue({
			queue: q,
			push: async () => {
				throw Object.assign(new Error('rate limited'), { status: 429 });
			},
		});
		expect(result).toMatchObject({ failed: 1, rejected: [] });
		expect((await q.pending()).map((m) => m.mutationId)).toEqual(['m1']); // left to retry
	});

	it('does NOT acknowledge when applyAck throws (the write is incomplete)', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		const result = await drainMutationQueue({
			queue: q,
			push: async (m) => ok(m),
			applyAck: async () => {
				throw new Error('write failed');
			},
		});
		expect(result).toMatchObject({ pushed: 0, failed: 1 });
		expect((await q.pending()).map((m) => m.mutationId)).toEqual(['m1']);
	});

	it('acknowledges ONLY the pushed mutation — an edit that lands mid-drain survives', async () => {
		const q = await queueWith(
			mut({ mutationId: 'm-create', operation: 'create', recordId: 'rec-A', queuedAt: '..1' })
		);
		// the push for m-create also enqueues a later edit to the same record before returning
		const push = async (m: RecordMutation): Promise<PushResult> => {
			if (m.mutationId === 'm-create') {
				await q.enqueue(mut({ mutationId: 'm-edit', recordId: 'rec-A', queuedAt: '..9' }));
			}
			return ok(m);
		};
		const result = await drainMutationQueue({ queue: q, push });
		expect(result.pushed).toBe(1);
		expect((await q.pending()).map((m) => m.mutationId)).toEqual(['m-edit']); // the edit is NOT dropped
	});

	it('does not start the loop when the signal is already aborted', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		const controller = new AbortController();
		controller.abort();
		const push = vi.fn(async (m: RecordMutation) => ok(m));
		const result = await drainMutationQueue({ queue: q, push, signal: controller.signal });
		expect(push).not.toHaveBeenCalled();
		expect(result.pushed).toBe(0);
	});

	it('discards an in-flight push that resolves after an abort (does not ack into a switched scope)', async () => {
		const q = await queueWith(
			mut({ mutationId: 'm1', queuedAt: '..1' }),
			mut({ mutationId: 'm2', recordId: 'rec-B', queuedAt: '..2' })
		);
		const controller = new AbortController();
		const applyAck = vi.fn(async () => {});
		const push = vi.fn(async (m: RecordMutation) => {
			controller.abort();
			return ok(m);
		}); // aborts mid-flight
		const result = await drainMutationQueue({
			queue: q,
			push,
			applyAck,
			signal: controller.signal,
		});
		expect(push).toHaveBeenCalledTimes(1);
		expect(applyAck).not.toHaveBeenCalled(); // the resolved-after-abort push is NOT applied
		expect(result.pushed).toBe(0);
		expect((await q.pending()).map((m) => m.mutationId)).toEqual(['m1', 'm2']); // both still queued
	});

	it('does not dead-letter a permanent push error when the signal aborts mid-push', async () => {
		const q = await queueWith(
			mut({ mutationId: 'm1', queuedAt: '..1' }),
			mut({ mutationId: 'm2', recordId: 'rec-B', queuedAt: '..2' })
		);
		const controller = new AbortController();
		const events: SyncEvent[] = [];
		const ackSpy = vi.spyOn(q, 'acknowledge');
		const push = vi.fn(async () => {
			controller.abort();
			throw Object.assign(new Error('identity ambiguous'), { status: 409, permanent: true });
		});
		const result = await drainMutationQueue({
			queue: q,
			push,
			signal: controller.signal,
			observe: (e) => events.push(e),
		});

		expect(push).toHaveBeenCalledTimes(1);
		expect(ackSpy).not.toHaveBeenCalled();
		expect(result).toMatchObject({ pushed: 0, failed: 0, rejected: [] });
		expect((await q.pending()).map((m) => m.mutationId)).toEqual(['m1', 'm2']); // aborted drain leaves work queued
		expect(events.some((e) => e.type === 'push.rejected')).toBe(false);
	});

	it('does not acknowledge when the signal aborts DURING applyAck (no drop-after-cancel)', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		const controller = new AbortController();
		const ackSpy = vi.spyOn(q, 'acknowledge');
		const applyAck = vi.fn(async (_m: RecordMutation, _r: PushResult, signal?: AbortSignal) => {
			controller.abort(); // the scope switches while the ack is applying
			expect(signal).toBe(controller.signal); // the signal is threaded in
		});
		const result = await drainMutationQueue({
			queue: q,
			push: async (m) => ok(m),
			applyAck,
			signal: controller.signal,
		});
		expect(ackSpy).not.toHaveBeenCalled(); // never acknowledged after cancellation
		expect(result.pushed).toBe(0);
		expect((await q.pending()).map((m) => m.mutationId)).toEqual(['m1']); // still queued to retry
	});

	it('preserves per-record FIFO: a failed create blocks a later edit to the same record this drain', async () => {
		const q = await queueWith(
			mut({ mutationId: 'm-create', operation: 'create', recordId: 'rec-A', queuedAt: '..1' }),
			mut({ mutationId: 'm-edit', operation: 'update', recordId: 'rec-A', queuedAt: '..2' })
		);
		const push = vi.fn(async (m: RecordMutation) => {
			if (m.mutationId === 'm-create') throw new Error('network');
			return ok(m);
		});
		const result = await drainMutationQueue({ queue: q, push });
		expect(push).toHaveBeenCalledTimes(1); // m-edit NOT attempted — its create didn't land
		expect(result).toMatchObject({ pushed: 0, failed: 1 });
		expect((await q.pending()).map((m) => m.mutationId)).toEqual(['m-create', 'm-edit']);
	});

	it('treats an acknowledge (durable removal) failure as retryable, not a drain rejection', async () => {
		const storage = new InMemoryRecordMutationStorage();
		const q = new RecordMutationQueue(storage);
		await q.enqueue(mut({ mutationId: 'm1' }));
		vi.spyOn(q, 'acknowledge').mockRejectedValueOnce(new Error('storage down'));
		const result = await drainMutationQueue({ queue: q, push: async (m) => ok(m) });
		expect(result).toMatchObject({ pushed: 0, failed: 1 }); // resolved, not thrown
	});

	it('emits a queue.write.drain event', async () => {
		const events: SyncEvent[] = [];
		const q = await queueWith(mut({ mutationId: 'm1' }));
		await drainMutationQueue({
			queue: q,
			push: async (m) => ok(m),
			observe: (e) => events.push(e),
		});
		expect(events.at(-1)).toMatchObject({
			type: 'queue.write.drain',
			fields: { scanned: 1, pushed: 1, conflicts: 0, failed: 0 },
		});
	});

	it('respects limit', async () => {
		const q = await queueWith(
			mut({ mutationId: 'm1', queuedAt: '..1' }),
			mut({ mutationId: 'm2', recordId: 'rec-B', queuedAt: '..2' })
		);
		const push = vi.fn(async (m: RecordMutation) => ok(m));
		const result = await drainMutationQueue({ queue: q, push, limit: 1 });
		expect(push).toHaveBeenCalledTimes(1);
		expect(result.pushed).toBe(1);
	});
});

const NO_JITTER_BACKOFF = { baseMs: 1_000, multiplier: 2, maxMs: 60_000, jitterRatio: 0 };
const at = (ms: number): string => new Date(ms).toISOString();

describe('drainMutationQueue — retry backoff (ADR 0012)', () => {
	it('a fresh explicit row releases only its own backoff chain once, in FIFO order', async () => {
		const q = await queueWith(
			mut({ mutationId: 'head' }),
			mut({ mutationId: 'checkout', queuedAt: at(95_000) }),
			// Same record id, different collection: this chain must stay in backoff.
			mut({ mutationId: 'unrelated', collectionName: 'customers' })
		);
		const [head, checkout, unrelated] = await q.pending();
		await q.replace({ ...checkout, explicit: true });
		// The head last failed at 90 s (7th attempt, 60 s cap), before checkout was pressed at 95 s.
		await q.reschedule({ ...head, attempts: 7, nextAttemptAt: at(150_000) });
		await q.reschedule({ ...unrelated, attempts: 1, nextAttemptAt: at(160_000) });
		const pushed: string[] = [];
		const input = {
			queue: q,
			now: () => 100_000,
			backoff: NO_JITTER_BACKOFF,
			push: async (mutation: RecordMutation) => {
				pushed.push(mutation.mutationId);
				if (mutation.mutationId === 'checkout') throw new Error('network');
				return ok(mutation);
			},
		};
		expect(await drainMutationQueue(input)).toMatchObject({ pushed: 1, failed: 1, deferred: 1 });
		expect(pushed).toEqual(['head', 'checkout']);
		expect(await q.pending()).toEqual([
			expect.objectContaining({ mutationId: 'checkout', attempts: 1, nextAttemptAt: at(101_000) }),
			expect.objectContaining({ mutationId: 'unrelated', attempts: 1, nextAttemptAt: at(160_000) }),
		]);

		pushed.length = 0;
		expect(await drainMutationQueue(input)).toMatchObject({ pushed: 0, failed: 0, deferred: 2 });
		expect(pushed).toEqual([]);
	});

	it('releases nothing for an explicit row queued ahead of the drain clock', async () => {
		const q = await queueWith(
			mut({ mutationId: 'head' }),
			// The device clock stepped back after the press: queuedAt is in the drain's future.
			mut({ mutationId: 'checkout', queuedAt: at(200_000) })
		);
		const [head, checkout] = await q.pending();
		await q.replace({ ...checkout, explicit: true });
		await q.reschedule({ ...head, attempts: 7, nextAttemptAt: at(150_000) });
		const pushed: string[] = [];
		const result = await drainMutationQueue({
			queue: q,
			now: () => 100_000,
			backoff: NO_JITTER_BACKOFF,
			push: async (mutation: RecordMutation) => {
				pushed.push(mutation.mutationId);
				return ok(mutation);
			},
		});
		expect(result).toMatchObject({ pushed: 0, deferred: 1 });
		expect(pushed).toEqual([]);
	});

	it('spends the release once the chain has been tried since the cashier acted', async () => {
		const q = await queueWith(
			mut({ mutationId: 'head' }),
			mut({ mutationId: 'checkout', queuedAt: at(95_000) })
		);
		const [head, checkout] = await q.pending();
		await q.replace({ ...checkout, explicit: true });
		// The head last failed at 90 s (7th attempt, 60 s cap), before checkout was pressed at 95 s.
		await q.reschedule({ ...head, attempts: 7, nextAttemptAt: at(150_000) });
		const pushed: string[] = [];
		const input = {
			queue: q,
			now: () => 100_000,
			backoff: NO_JITTER_BACKOFF,
			push: async (mutation: RecordMutation): Promise<PushResult> => {
				pushed.push(mutation.mutationId);
				throw new Error('network');
			},
		};
		expect(await drainMutationQueue(input)).toMatchObject({ pushed: 0, failed: 1 });
		expect(pushed).toEqual(['head']);

		// The head failed again at 100 s, after the press: the chain waits out its backoff.
		pushed.length = 0;
		expect(await drainMutationQueue(input)).toMatchObject({ pushed: 0, failed: 0, deferred: 1 });
		expect(pushed).toEqual([]);
	});

	it('releases the chain for an explicit row queued while the failing push was in flight', async () => {
		const q = await queueWith(mut({ mutationId: 'head' }));
		const [head] = await q.pending();
		await q.reschedule({ ...head, attempts: 6, nextAttemptAt: at(50_000) });
		let clock = 100_000;
		const now = () => clock;
		const backoff = NO_JITTER_BACKOFF;
		await drainMutationQueue({
			queue: q,
			now,
			backoff,
			push: async () => {
				const checkout = await q.enqueue(mut({ mutationId: 'checkout', queuedAt: at(110_000) }));
				await q.replace({ ...checkout, explicit: true });
				clock = 130_000;
				throw new Error('network');
			},
		});
		expect((await q.pending())[0]).toMatchObject({
			mutationId: 'head',
			attempts: 7,
			nextAttemptAt: at(160_000),
		});

		clock = 131_000;
		const pushed: string[] = [];
		await drainMutationQueue({
			queue: q,
			now,
			backoff,
			push: async (mutation: RecordMutation) => {
				pushed.push(mutation.mutationId);
				return ok(mutation);
			},
		});
		expect(pushed).toEqual(['head', 'checkout']);
		expect(await q.pending()).toEqual([]);
	});

	it('sets the backoff gate from the attempt start, not the failure time', async () => {
		const q = await queueWith(mut());
		let clock = 1_000;
		await drainMutationQueue({
			queue: q,
			now: () => clock,
			backoff: NO_JITTER_BACKOFF,
			push: async () => {
				clock = 9_000;
				throw new Error('network');
			},
		});
		const [queued] = await q.pending();
		expect(queued.attempts).toBe(1);
		expect(queued.nextAttemptAt).toBe(at(2_000));
	});

	it('bumps attempts and sets the backoff gate on a retryable failure', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		const result = await drainMutationQueue({
			queue: q,
			push: async () => {
				throw new Error('network');
			},
			now: () => 1_000,
			backoff: NO_JITTER_BACKOFF,
		});
		expect(result).toMatchObject({ pushed: 0, failed: 1, deferred: 0 });
		const [queued] = await q.pending();
		expect(queued.attempts).toBe(1);
		expect(queued.nextAttemptAt).toBe(at(1_000 + 1_000)); // now + baseMs
	});

	it('defers a mutation whose backoff window has not elapsed (does not push it)', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		await q.reschedule({ ...mut({ mutationId: 'm1' }), attempts: 1, nextAttemptAt: at(5_000) });
		const push = vi.fn(async (m: RecordMutation) => ok(m));
		const result = await drainMutationQueue({
			queue: q,
			push,
			now: () => 1_000,
			backoff: NO_JITTER_BACKOFF,
		});
		expect(push).not.toHaveBeenCalled();
		expect(result).toMatchObject({ pushed: 0, deferred: 1, failed: 0 });
		expect((await q.pending()).length).toBe(1); // still queued, untouched
	});

	it('pushes a mutation whose backoff window has elapsed', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		await q.reschedule({ ...mut({ mutationId: 'm1' }), attempts: 1, nextAttemptAt: at(500) });
		const push = vi.fn(async (m: RecordMutation) => ok(m));
		const result = await drainMutationQueue({
			queue: q,
			push,
			now: () => 1_000,
			backoff: NO_JITTER_BACKOFF,
		});
		expect(push).toHaveBeenCalledTimes(1);
		expect(result).toMatchObject({ pushed: 1, deferred: 0 });
		expect(await q.pending()).toEqual([]); // acknowledged
	});

	it('escalates the backoff on each successive failure', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		await q.reschedule({ ...mut({ mutationId: 'm1' }), attempts: 2, nextAttemptAt: at(0) }); // ready, two prior failures
		await drainMutationQueue({
			queue: q,
			push: async () => {
				throw new Error('network');
			},
			now: () => 1_000,
			backoff: NO_JITTER_BACKOFF,
		});
		const [queued] = await q.pending();
		expect(queued.attempts).toBe(3);
		expect(queued.nextAttemptAt).toBe(at(1_000 + 4_000)); // now + base*multiplier^2
	});

	it('emits a warn event when persisting the backoff fails (rare double-fault)', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		vi.spyOn(q, 'reschedule').mockRejectedValueOnce(new Error('storage down'));
		const events: SyncEvent[] = [];
		const result = await drainMutationQueue({
			queue: q,
			push: async () => {
				throw new Error('network');
			},
			now: () => 1_000,
			backoff: NO_JITTER_BACKOFF,
			observe: (e) => events.push(e),
		});
		expect(result).toMatchObject({ failed: 1 });
		expect(
			events.some((e) => e.type === 'queue.write.reschedule-failed' && e.level === 'warn')
		).toBe(true);
	});

	it('counts a reschedule that keeps failing across drains, outside the unpersisted row', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		const reschedule = vi.spyOn(q, 'reschedule').mockRejectedValue(new Error('storage down'));
		const settleFailures = new Map<string, number>();
		const events: SyncEvent[] = [];
		let clock = 1_000;
		const drain = () => {
			// Past any backoff the landed reschedule set.
			clock += 10 * 60_000;
			return drainMutationQueue({
				queue: q,
				push: async () => {
					throw new Error('network');
				},
				now: () => clock,
				backoff: NO_JITTER_BACKOFF,
				settleFailures,
				observe: (e) => events.push(e),
			});
		};
		await drain();
		await drain();
		reschedule.mockRestore();
		await drain();
		vi.spyOn(q, 'reschedule').mockRejectedValue(new Error('storage down'));
		await drain();

		// Every failed reschedule leaves attempts unpersisted, so the row cannot count;
		// the host-owned streak does, and a reschedule that landed resets it.
		expect(
			events
				.filter((e) => e.type === 'queue.write.reschedule-failed')
				.map((e) => e.fields?.consecutiveFailures)
		).toEqual([1, 2, 1]);
	});

	it('reports an ack that keeps failing after its push landed, with a streak', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		vi.spyOn(q, 'acknowledge').mockRejectedValue(new Error('storage down'));
		const settleFailures = new Map<string, number>();
		const events: SyncEvent[] = [];
		for (let tick = 0; tick < 2; tick += 1) {
			await drainMutationQueue({
				queue: q,
				push: async (m) => ({
					outcome: 'updated',
					mutation: m,
					httpStatus: 200,
					document: { id: 1 },
					currentRevision: null,
				}),
				now: () => 1_000_000 * (tick + 1),
				backoff: NO_JITTER_BACKOFF,
				settleFailures,
				observe: (e) => events.push(e),
			});
		}

		expect(
			events
				.filter((e) => e.type === 'queue.write.ack-failed')
				.map((e) => [e.level, e.fields?.consecutiveFailures])
		).toEqual([
			['warn', 1],
			['warn', 2],
		]);
	});

	it('a deferred head row does not consume the limit — a ready row behind it still pushes', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		await q.reschedule({
			...mut({ mutationId: 'm1', recordId: 'rec-A', queuedAt: '..1' }),
			attempts: 1,
			nextAttemptAt: at(9_000),
		}); // deferred
		await q.enqueue(mut({ mutationId: 'm2', recordId: 'rec-B', queuedAt: '..2' })); // ready, different record
		const push = vi.fn(async (m: RecordMutation) => ok(m));
		const result = await drainMutationQueue({
			queue: q,
			push,
			now: () => 1_000,
			backoff: NO_JITTER_BACKOFF,
			limit: 1,
		});
		expect(push).toHaveBeenCalledTimes(1); // m2 pushed despite the deferred m1 and limit:1
		expect(result).toMatchObject({ pushed: 1, deferred: 1 });
	});

	it('backs off after an ack failure too, not only a push failure', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		vi.spyOn(q, 'acknowledge').mockRejectedValueOnce(new Error('storage down'));
		const result = await drainMutationQueue({
			queue: q,
			push: async (m) => ok(m),
			now: () => 1_000,
			backoff: NO_JITTER_BACKOFF,
		});
		expect(result).toMatchObject({ pushed: 0, failed: 1 });
		const [queued] = await q.pending();
		expect(queued.attempts).toBe(1);
		expect(queued.nextAttemptAt).toBe(at(2_000)); // backed off (the push landed; don't hammer the re-push)
	});

	it('does NOT back off a push aborted by a scope switch (abort is not a failure) — and the row STAYS claimed (gate2 item 1)', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		const controller = new AbortController();
		const push = vi.fn(async () => {
			controller.abort();
			throw new Error('aborted');
		});
		await drainMutationQueue({
			queue: q,
			push,
			signal: controller.signal,
			now: () => 1_000,
			backoff: NO_JITTER_BACKOFF,
		});
		const [queued] = await q.pending();
		expect(queued.attempts).toBeUndefined();
		expect(queued.nextAttemptAt).toBeUndefined();
		// The aborted push may have REACHED the server: the intent is
		// pushed-with-unknown-outcome, so the durable claim must survive — a
		// claimed row can never coalesce-with-fresh-id (the R2 replay hole), and
		// the next drain re-pushes it under the SAME mutationId (server dedupe).
		expect(queued.status).toBe('claimed');
	});

	it('a deferred mutation holds later edits to the same record (FIFO)', async () => {
		const q = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		await q.reschedule({
			...mut({ mutationId: 'm1', recordId: 'rec-A', queuedAt: '..1' }),
			attempts: 1,
			nextAttemptAt: at(9_000),
		});
		await q.enqueue(mut({ mutationId: 'm2', recordId: 'rec-A', queuedAt: '..2' })); // fresh + ready, same record
		const push = vi.fn(async (m: RecordMutation) => ok(m));
		const result = await drainMutationQueue({
			queue: q,
			push,
			now: () => 1_000,
			backoff: NO_JITTER_BACKOFF,
		});
		expect(push).not.toHaveBeenCalled(); // m1 deferred → rec-A blocked → m2 held
		expect(result).toMatchObject({ pushed: 0, deferred: 1 });
	});
});

describe('drainMutationQueue — #507 claim + conflict lifecycle', () => {
	it("re-stamps an update's baseRevision from the record's CURRENT revision at drain time (creates keep null)", async () => {
		const q = await queueWith(
			mut({ mutationId: 'm-create', operation: 'create', recordId: 'rec-A', queuedAt: '..1' }),
			mut({
				mutationId: 'm-edit',
				operation: 'update',
				recordId: 'rec-B',
				baseRevision: 'sha256:enqueue-time',
				queuedAt: '..2',
			})
		);
		const bases: (string | null)[] = [];
		const currentRevision = vi.fn(async () => 'sha256:re-anchored');
		const result = await drainMutationQueue({
			queue: q,
			push: async (m) => {
				bases.push(m.baseRevision);
				return ok(m);
			},
			currentRevision,
		});
		expect(result.pushed).toBe(2);
		expect(bases).toEqual([null, 'sha256:re-anchored']);
		expect(currentRevision).toHaveBeenCalledTimes(1); // never consulted for the create
	});

	it('falls back to the enqueue-time base when the record has no current revision', async () => {
		const q = await queueWith(mut({ mutationId: 'm-edit', baseRevision: 'sha256:enqueue-time' }));
		const bases: (string | null)[] = [];
		await drainMutationQueue({
			queue: q,
			push: async (m) => {
				bases.push(m.baseRevision);
				return ok(m);
			},
			currentRevision: async () => undefined,
		});
		expect(bases).toEqual(['sha256:enqueue-time']);
	});

	it('transitions a 409 conflict to a durable conflicted row storing server truth, and it LEAVES the drain', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		const events: SyncEvent[] = [];
		const push = vi.fn(async (m: RecordMutation) => conflict(m));
		const first = await drainMutationQueue({ queue: q, push, observe: (e) => events.push(e) });
		expect(first.conflicts).toHaveLength(1);
		const [row] = await q.all();
		expect(row).toMatchObject({
			status: 'conflicted',
			conflictRevision: 'r1',
			conflictDocument: { id: 1 },
		});
		// No re-push, no backoff churn on later drains — resolution is the caller's.
		const second = await drainMutationQueue({ queue: q, push, observe: (e) => events.push(e) });
		expect(push).toHaveBeenCalledTimes(1);
		expect(second).toMatchObject({ conflicts: [], failed: 0, deferred: 0 });
		expect(events.filter((e) => e.type === 'queue.write.conflict-transition')).toHaveLength(1); // ONE event, at transition
	});

	it('the conflict-transition event names the paths the server says moved, and omits the field when it sent none', async () => {
		const q = await queueWith(
			mut({ mutationId: 'm-named' }),
			mut({ mutationId: 'm-bare', recordId: 'other' })
		);
		const events: SyncEvent[] = [];
		await drainMutationQueue({
			queue: q,
			push: async (m) =>
				m.mutationId === 'm-named'
					? {
							...conflict(m),
							conflict: {
								current: { id: 1 },
								currentRevision: 'r1',
								differs: ['customer_note', 'meta_data.x'],
							},
						}
					: conflict(m),
			observe: (e) => events.push(e),
		});
		const transitions = events.filter((e) => e.type === 'queue.write.conflict-transition');
		expect(transitions.map((e) => e.fields)).toEqual([
			{ recordId: expect.any(String), mutationId: 'm-named', differs: 'customer_note,meta_data.x' },
			{ recordId: 'other', mutationId: 'm-bare' },
		]);
	});

	it('holds later pending mutations for a record while one of its mutations is conflicted', async () => {
		const q = await queueWith(mut({ mutationId: 'm-first', queuedAt: '..1' }));
		const push = vi.fn(async (m: RecordMutation) =>
			m.mutationId === 'm-first' ? conflict(m) : ok(m)
		);
		await drainMutationQueue({ queue: q, push });
		await q.enqueue(mut({ mutationId: 'm-second', queuedAt: '..2' })); // same rec-A, queued after the conflict
		await drainMutationQueue({ queue: q, push });
		expect(push).toHaveBeenCalledTimes(1); // m-second held — pushing it would replay the same stale base
		expect((await q.pending()).map((m) => m.mutationId)).toEqual(['m-first', 'm-second']);
	});

	it('re-pushes a stale claimed row left by a crashed drain (the server dedupes on mutationId)', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		const [row] = await q.all();
		await q.replace({ ...row, status: 'claimed' }); // a prior drain died mid-push
		const result = await drainMutationQueue({ queue: q, push: async (m) => ok(m) });
		expect(result.pushed).toBe(1);
		expect(await q.all()).toEqual([]);
	});

	it('persists a dead-lettered row as durable status rejected — out of pending(), kept for the conflicts surface', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		await drainMutationQueue({
			queue: q,
			push: async () => {
				throw Object.assign(new Error('validation'), { status: 400 });
			},
		});
		expect(await q.pending()).toEqual([]); // the record is syncable again
		expect((await q.all()).map((m) => ({ id: m.mutationId, status: m.status }))).toEqual([
			{ id: 'm1', status: 'rejected' },
		]);
	});

	describe('a later acknowledged write of the same record supersedes its dead letter', () => {
		// The cashier's own retry: a decimal quantity the store refused (400), then the
		// line set back to a whole number and the order synced again. The accepted write
		// carries every field the dead letter carried, so there is nothing left for a
		// requeue to recover (`fieldsOwnedByLiveRows` would subtract it to nothing) and
		// the hold it keeps on the checkout is stale.
		const refused = async () => {
			throw Object.assign(new Error('Invalid parameter(s): line_items'), {
				status: 400,
				code: 'rest_invalid_param',
			});
		};
		const order = (mutationId: string, payload: Record<string, unknown>) =>
			mut({
				mutationId,
				collectionName: 'orders',
				recordId: 'order-A',
				payload: { id: 'order-A', ...payload },
			});

		it('settles the rejected row once a write carrying every field it carried is acknowledged', async () => {
			const q = await queueWith(order('dead', { line_items: [{ quantity: 1.5 }], total: '15' }));
			await drainMutationQueue({ queue: q, push: refused });
			expect((await q.all()).map((row) => row.status)).toEqual(['rejected']);

			await q.enqueue(order('again', { line_items: [{ quantity: 2 }], total: '20' }));
			const events: SyncEvent[] = [];
			const result = await drainMutationQueue({
				queue: q,
				push: async (m) => ok(m),
				observe: (e) => events.push(e),
			});
			expect(result.pushed).toBe(1);
			expect(await q.all()).toEqual([]);
			expect(events.find((e) => e.type === 'queue.write.resolve')?.fields).toMatchObject({
				recordId: 'order-A',
				mutationId: 'dead',
				resolution: 'superseded-by-ack',
				supersededBy: 'again',
			});
		});

		it('keeps a dead letter that still carries a field the acknowledged write did not', async () => {
			// A refused cancellation names a PUSHABLE `status`; a plain re-sync of the lines
			// does not carry one (ADR 0040 strips it), so that intent is still only in the
			// dead letter and a requeue would still send it.
			const q = await queueWith(order('dead', { status: 'cancelled', line_items: [] }));
			await drainMutationQueue({ queue: q, push: refused });
			await q.enqueue(order('again', { line_items: [] }));
			await drainMutationQueue({ queue: q, push: async (m) => ok(m) });
			const rows = await q.all();
			expect(rows.map((row) => ({ id: row.mutationId, status: row.status }))).toEqual([
				{ id: 'dead', status: 'rejected' },
			]);
			// …narrowed to that status: the lines the accepted write carried are the store's now.
			expect(rows[0]?.payload).toEqual({ id: 'order-A', status: 'cancelled' });
		});

		it('narrows a partly covered dead letter to the fields the acknowledged write did not carry (dev-pro #390806)', async () => {
			// A refused whole-order save carries every field; the cashier's later note edit is
			// accepted, so the note is the store's now. Send again must not send the old note
			// back over it: the dead letter keeps only what is still unsaved (the quantity),
			// its identity, and `meta_data`, which coverage never counts.
			const q = await queueWith(
				order('dead', {
					customer_note: 'BEFORE',
					line_items: [{ quantity: 2 }],
					meta_data: [{ key: 'x' }],
				})
			);
			await drainMutationQueue({ queue: q, push: refused });
			await q.enqueue(order('again', { customer_note: 'BEFOREAFTER', meta_data: [] }));
			const result = await drainMutationQueue({ queue: q, push: async (m) => ok(m) });
			expect(result.pushed).toBe(1);
			const [row, ...rest] = await q.all();
			expect(rest).toEqual([]);
			expect(row).toMatchObject({ mutationId: 'dead', status: 'rejected' });
			expect(row?.payload).toEqual({
				id: 'order-A',
				line_items: [{ quantity: 2 }],
				meta_data: [{ key: 'x' }],
			});
		});

		it('judges coverage by the fields ON THE WIRE, not the queue row (Codex, #2939)', async () => {
			// A refused cancellation queued again WITHOUT its status: the row that is
			// accepted carries `status` on neither its row nor the wire, so the dead
			// letter's `status: 'cancelled'` — which a requeue would still send — is not
			// covered and it stays. (A NON-pushable status such as `completed` is stripped
			// from the refused push too, so it keeps nothing alive: see the snapshot case.)
			const q = await queueWith(order('dead', { status: 'cancelled', line_items: [] }));
			const server = createFakeWriteServer();
			server.seed('order-A', { id: 7, revision: 'sha256:r0', collection: 'orders' });
			server.script((env) =>
				env.mutationId === 'dead'
					? { kind: 'invalid_param', code: 'rest_invalid_param', message: 'refused' }
					: undefined
			);
			const push = (mutation: RecordMutation) =>
				pushRecordMutation({
					mutation,
					resolveEndpoint: pushEndpointResolver('https://shop.example/wp-json/wcpos/v2'),
					fetcher: server.fetch,
				});
			await drainMutationQueue({ queue: q, push });
			expect((await q.all()).map((row) => row.status)).toEqual(['rejected']);

			await q.enqueue({ ...order('again', { line_items: [] }), baseRevision: 'sha256:r0' });
			const result = await drainMutationQueue({ queue: q, push });
			expect(result.pushed).toBe(1);
			expect(Object.keys(server.received[1]?.payload ?? {})).not.toContain('status');
			expect((await q.all()).map((row) => ({ id: row.mutationId, status: row.status }))).toEqual([
				{ id: 'dead', status: 'rejected' },
			]);
		});

		it("settles a REAL order snapshot: the dead letter's own server-authored fields never reached the wire either", async () => {
			// What the till actually queues is the whole resident payload — `total`,
			// `payment_method`, `date_paid` and friends included. The adapter strips those
			// from every push, the refused one as much as the accepted one, so coverage must
			// be judged wire against wire: a dead letter is not kept alive by fields it never
			// sent itself (2026-10-25: the first cut compared the raw row and never settled).
			const snapshot = (quantity: number) => ({
				line_items: [{ product_id: 3, quantity }],
				billing: { first_name: 'A' },
				customer_id: 0,
				payment_method: 'pos_cash',
				payment_method_title: 'Cash',
				date_paid: null,
				total: '15.00',
				total_tax: '0.00',
				discount_total: '0.00',
				tax_lines: [],
				meta_data: [{ key: '_woocommerce_pos_uuid', value: 'order-A' }],
			});
			const q = await queueWith(order('dead', snapshot(1.5)));
			const server = createFakeWriteServer();
			server.seed('order-A', { id: 7, revision: 'sha256:r0', collection: 'orders' });
			server.script((env) =>
				env.mutationId === 'dead'
					? { kind: 'invalid_param', code: 'rest_invalid_param', message: 'not integer' }
					: undefined
			);
			const push = (mutation: RecordMutation) =>
				pushRecordMutation({
					mutation,
					resolveEndpoint: pushEndpointResolver('https://shop.example/wp-json/wcpos/v2'),
					fetcher: server.fetch,
				});
			await drainMutationQueue({ queue: q, push });
			expect((await q.all()).map((row) => row.status)).toEqual(['rejected']);

			await q.enqueue({ ...order('again', snapshot(2)), baseRevision: 'sha256:r0' });
			const result = await drainMutationQueue({ queue: q, push });
			expect(result.pushed).toBe(1);
			expect(Object.keys(server.received[1]?.payload ?? {})).not.toContain('total');
			expect(await q.all()).toEqual([]);
		});

		it('does not count a born-twice create (200: payload ignored) as acceptance (Codex, #2939)', async () => {
			const q = await queueWith(order('dead', { line_items: [] }));
			await drainMutationQueue({ queue: q, push: refused });
			await q.enqueue({ ...order('again', { line_items: [] }), operation: 'create' });
			await drainMutationQueue({
				queue: q,
				push: async (m) => ({ ...ok(m), outcome: 'created', httpStatus: 200 }),
			});
			expect((await q.all()).map((row) => ({ id: row.mutationId, status: row.status }))).toEqual([
				{ id: 'dead', status: 'rejected' },
			]);
		});

		it('ignores `meta_data`, which no recovery ever takes from a dead letter', async () => {
			const q = await queueWith(order('dead', { line_items: [], meta_data: [{ key: 'x' }] }));
			await drainMutationQueue({ queue: q, push: refused });
			await q.enqueue(order('again', { line_items: [] }));
			await drainMutationQueue({ queue: q, push: async (m) => ok(m) });
			expect(await q.all()).toEqual([]);
		});

		it("leaves another record's dead letter and a refused delete alone", async () => {
			const q = await queueWith(
				mut({ mutationId: 'other', recordId: 'rec-B', payload: { id: 'rec-B', name: 'x' } }),
				order('dead-delete', {})
			);
			await q.replace({ ...(await q.all())[1], operation: 'delete' });
			await drainMutationQueue({ queue: q, push: refused });
			await q.enqueue(order('again', { line_items: [] }));
			await drainMutationQueue({ queue: q, push: async (m) => ok(m) });
			expect((await q.all()).map((row) => row.mutationId).sort()).toEqual(['dead-delete', 'other']);
		});
	});

	it("a rejected push keeps the server's error data", async () => {
		// ADR 0040: a refused reopen names the leg in `data`; the cashier's toast needs it.
		const q = await queueWith(mut({ mutationId: 'm-reopen', collectionName: 'orders' }));
		const data = { status: 422, payment_id: 'pay-1', attempt_id: 'att-1' };
		const result = await drainMutationQueue({
			queue: q,
			push: (mutation) =>
				pushRecordMutation({
					mutation,
					resolveEndpoint: pushEndpointResolver('https://shop.example/wp-json/wcpos/v2'),
					fetcher: async () =>
						jsonResponse(422, {
							code: 'wcpos_money_in_motion',
							message: 'Payment pay-1 is still in motion.',
							data,
						}),
				}),
		});
		expect(result.rejected).toEqual([
			expect.objectContaining({
				status: 422,
				reason: 'wcpos_money_in_motion',
				serverMessage: 'Payment pay-1 is still in motion.',
				data,
			}),
		]);
	});

	describe('a closed order’s reopen_required refusal (Sentry POS-338)', () => {
		const roundingFee = {
			name: 'Cash rounding',
			total: '0.02',
			meta_data: [{ key: POS_META_KEYS.posData, value: JSON.stringify({ rounding: true }) }],
		};
		const refuseReopen = (orderStatus: string) => (mutation: RecordMutation) =>
			pushRecordMutation({
				mutation,
				resolveEndpoint: pushEndpointResolver('https://shop.example/wp-json/wcpos/v2'),
				fetcher: async () =>
					jsonResponse(422, {
						code: 'reopen_required',
						message: 'Reopen the order before changing its lines.',
						data: { status: 422, order_status: orderStatus },
					}),
			});
		const storedKeys = [
			'baseRevision',
			'collectionName',
			'mutationId',
			'operation',
			'origin',
			'payload',
			'queuedAt',
			'recordId',
			'rejectedAt',
			'rejectedMessage',
			'rejectedReason',
			'rejectedStatus',
			'seq',
			'status',
		];

		it('flags the push.rejected emit as closed with the rounding fee amount; the stored row is unchanged', async () => {
			const q = await queueWith(
				mut({
					mutationId: 'm-closed',
					collectionName: 'orders',
					payload: { id: 'rec-A', fee_lines: [roundingFee] },
				})
			);
			const events: SyncEvent[] = [];
			await drainMutationQueue({
				queue: q,
				push: refuseReopen('completed'),
				observe: (e) => events.push(e),
			});
			expect(events.find((e) => e.type === 'push.rejected')?.fields).toMatchObject({
				status: 422,
				reason: 'reopen_required',
				orderClosed: true,
				roundingFeeAmount: '0.02',
			});
			const [row] = await q.all();
			expect(row).toMatchObject({ status: 'rejected', rejectedReason: 'reopen_required' });
			expect(Object.keys(row).sort()).toEqual(storedKeys);
		});

		it('leaves an open order’s refusal unflagged, with no rounding fee amount', async () => {
			const q = await queueWith(mut({ mutationId: 'm-open', collectionName: 'orders' }));
			const events: SyncEvent[] = [];
			await drainMutationQueue({
				queue: q,
				push: refuseReopen('pending'),
				observe: (e) => events.push(e),
			});
			const fields = events.find((e) => e.type === 'push.rejected')?.fields;
			expect(fields).toMatchObject({ status: 422, reason: 'reopen_required' });
			expect(fields).not.toHaveProperty('orderClosed');
			expect(fields).not.toHaveProperty('roundingFeeAmount');
			const [row] = await q.all();
			expect(row).toMatchObject({ status: 'rejected' });
			expect(Object.keys(row).sort()).toEqual(storedKeys);
		});
	});

	it('writes the server verdict ONTO the dead-lettered row so the recovery surface can say why (#832)', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		const push = vi.fn(async (mutation: RecordMutation) => {
			throw new RecordPushError(
				mutation,
				400,
				'rest_invalid_param',
				false,
				'Invalid parameter(s): billing'
			);
		});

		await drainMutationQueue({ queue: q, push, now: () => 1_767_225_600_000 });

		expect((await q.all())[0]).toMatchObject({
			status: 'rejected',
			rejectedStatus: 400,
			rejectedReason: 'rest_invalid_param',
			rejectedMessage: 'Invalid parameter(s): billing',
			rejectedAt: '2026-01-01T00:00:00.000Z',
		});
	});

	/**
	 * The dead-letter verdict write used to fail into a bare `catch {}` while the
	 * drain had ALREADY counted the row as rejected and emitted `push.rejected`.
	 * Live (dev-next smoke, 2026-08-06) that produced the worst possible shape: the
	 * log said `rejected: 1`, so everyone believed the engine had dead-lettered —
	 * while the durable row was still `pending`, `rejected` counted 0 in the Store
	 * health gate, and the recovery panel never mounted. The failure was invisible
	 * from every surface a person can actually look at.
	 *
	 * A dead letter that is not durable is not a dead letter. It must not be
	 * counted as one, and the write failure has to be loud.
	 */
	it('does NOT report a dead letter whose verdict could not be persisted — and says so loudly (#832 follow-up)', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		const events: { type: string; level?: string; fields?: Record<string, unknown> }[] = [];
		// The storage refuses the status write — a worker/schema/conflict failure,
		// exactly the class the live incident looked like.
		const realReplace = q.replace.bind(q);
		q.replace = async (mutation) => {
			if (mutation.status === 'rejected') throw new Error('mutation queue append failed');
			return realReplace(mutation);
		};

		const result = await drainMutationQueue({
			queue: q,
			push: async (mutation) => {
				throw new RecordPushError(mutation, 400, 'rest_invalid_param', false, 'Invalid billing');
			},
			observe: (event) => events.push(event as never),
			now: () => 1_767_225_600_000,
		});

		// The row is NOT durably rejected…
		expect((await q.all())[0]).toMatchObject({ status: 'claimed' });
		// …so the drain must not claim it was, on any surface: not the result…
		expect(result.rejected).toEqual([]);
		// …and not the event the log pipeline classifies as a terminal rejection.
		expect(events.some((event) => event.type === 'push.rejected')).toBe(false);
		// It counts as a FAILURE and takes the backoff gate, or the lane reports a
		// clean tick and re-claims the row every cycle — an unbounded retry+log loop.
		expect(result.failed).toBe(1);
		expect((await q.all())[0]).toMatchObject({ attempts: 1 });
		expect(typeof (await q.all())[0]?.nextAttemptAt).toBe('string');
		// …and the failure is reported at error level, naming the row, instead of
		// being swallowed into a silence nobody can see.
		const unpersisted = events.find((event) => event.type === 'push.dead-letter-unpersisted');
		expect(unpersisted).toBeDefined();
		expect(unpersisted?.level).toBe('error');
		expect(unpersisted?.fields).toMatchObject({ mutationId: 'm1' });
	});

	it('a throwing onRejected callback never unsettles a durable dead letter', async () => {
		const q = await queueWith(mut({ mutationId: 'm1' }));
		const events: { type: string; level?: string; fields?: Record<string, unknown> }[] = [];

		const result = await drainMutationQueue({
			queue: q,
			push: async (mutation) => {
				throw new RecordPushError(mutation, 400, 'rest_invalid_param', false, 'Invalid billing');
			},
			onRejected: () => {
				throw new Error('host callback failed');
			},
			observe: (event) => events.push(event as never),
			now: () => 1_767_225_600_000,
		});

		// Still the durable dead letter it was, announced as one…
		const row = (await q.all())[0];
		expect(row).toMatchObject({ status: 'rejected', rejectedStatus: 400 });
		expect(result.rejected).toHaveLength(1);
		expect(events.some((event) => event.type === 'push.rejected')).toBe(true);
		// …never reported as an unpersisted verdict, and never put behind backoff.
		expect(events.some((event) => event.type === 'push.dead-letter-unpersisted')).toBe(false);
		expect(result.failed).toBe(0);
		expect(row?.nextAttemptAt).toBeUndefined();
		expect(events.find((event) => event.type === 'engine.listener-error')?.level).toBe('debug');
	});

	it('preserves requeue provenance when a REQUEUED row dead-letters again — the count is the UI story (#832)', async () => {
		const q = await queueWith(mut({ mutationId: 'm-requeued', recordId: 'rec-A' }));
		const row = (await q.all())[0];
		if (!row) throw new Error('missing row');
		await q.replace({ ...row, requeuedFrom: 'm-original', requeueCount: 2 });

		await drainMutationQueue({
			queue: q,
			push: async () => {
				throw Object.assign(new Error('still refused'), { status: 400 });
			},
		});

		expect((await q.all())[0]).toMatchObject({
			status: 'rejected',
			requeuedFrom: 'm-original',
			requeueCount: 2,
		});
	});

	it('skips a row that left the queue between the scan and the claim — never resurrects or pushes it (#507 P1-2)', async () => {
		const q = await queueWith(mut({ mutationId: 'm-cancelled' }));
		const push = vi.fn(async (m: RecordMutation) => ok(m));
		const result = await drainMutationQueue({
			queue: q,
			push,
			// The scan already happened; an annihilating write intent removes the row
			// just before the drain claims it (currentRevision runs pre-claim).
			currentRevision: async () => {
				await q.remove(['m-cancelled']);
				return undefined;
			},
		});
		expect(push).not.toHaveBeenCalled(); // the refused claim skips the row
		expect(await q.all()).toEqual([]); // and does NOT re-insert it
		expect(result).toMatchObject({ pushed: 0, failed: 0, deferred: 0, rejected: [] });
	});

	describe('drain lease across two windows (task 43)', () => {
		it('two windows draining one row push it EXACTLY once', async () => {
			// Two RecordMutationQueue over one storage = two Electron windows. Both
			// drain at the same time; the lease + revision-checked claim mean only one
			// wins the row, so it is pushed once, not twice.
			const storage = new InMemoryRecordMutationStorage();
			const a = new RecordMutationQueue(storage);
			const b = new RecordMutationQueue(storage);
			await a.enqueue(mut({ mutationId: 'm-shared' }));
			const t0 = Date.parse('2026-01-01T00:00:00.000Z');

			const pushA = vi.fn(async (m: RecordMutation) => ok(m));
			const pushB = vi.fn(async (m: RecordMutation) => ok(m));
			await Promise.all([
				drainMutationQueue({ queue: a, push: pushA, drainInstanceId: 'window-A', now: () => t0 }),
				drainMutationQueue({ queue: b, push: pushB, drainInstanceId: 'window-B', now: () => t0 }),
			]);

			expect(pushA.mock.calls.length + pushB.mock.calls.length).toBe(1);
			expect(await a.all()).toEqual([]); // acked once, gone
		});

		it('a crashed window (claim never released) frees the row after the lease — the other window pushes it', async () => {
			const storage = new InMemoryRecordMutationStorage();
			const a = new RecordMutationQueue(storage);
			const b = new RecordMutationQueue(storage);
			const row = await a.enqueue(mut({ mutationId: 'm-stuck' }));
			const t0 = Date.parse('2026-01-01T00:00:00.000Z');

			// Window A claimed the row and then crashed — the row is durably 'claimed'
			// under A's lease, never acked or rescheduled.
			await a.claim(
				{ ...row, status: 'claimed', claimedBy: 'window-A', claimedUntil: iso(t0 + 60_000) },
				t0
			);

			// Within the lease, window B's drain leaves it alone…
			const early = vi.fn(async (m: RecordMutation) => ok(m));
			await drainMutationQueue({
				queue: b,
				push: early,
				drainInstanceId: 'window-B',
				now: () => t0 + 30_000,
			});
			expect(early).not.toHaveBeenCalled();

			// …past the lease, B reclaims and pushes it — crashed-drain recovery.
			const late = vi.fn(async (m: RecordMutation) => ok(m));
			await drainMutationQueue({
				queue: b,
				push: late,
				drainInstanceId: 'window-B',
				now: () => t0 + 61_000,
			});
			expect(late).toHaveBeenCalledTimes(1);
			expect(await b.all()).toEqual([]);
		});

		it('holds a records later mutations when its predecessor is claimed by another live window (FIFO)', async () => {
			// A record with a create + a following update. Window A holds a live lease
			// on the create; window B, draining, must NOT push the update out of order
			// (an update reaching the server before its create 404s).
			const storage = new InMemoryRecordMutationStorage();
			const a = new RecordMutationQueue(storage);
			const b = new RecordMutationQueue(storage);
			const t0 = Date.parse('2026-01-01T00:00:00.000Z');
			const create = await a.enqueue(
				mut({ mutationId: 'm-create', operation: 'create', recordId: 'rec-X' })
			);
			await a.enqueue(mut({ mutationId: 'm-update', operation: 'update', recordId: 'rec-X' }));
			// Window A claims the create with a live lease and is (notionally) pushing it.
			await a.claim(
				{ ...create, status: 'claimed', claimedBy: 'window-A', claimedUntil: iso(t0 + 60_000) },
				t0
			);

			const push = vi.fn(async (m: RecordMutation) => ok(m));
			await drainMutationQueue({
				queue: b,
				push,
				drainInstanceId: 'window-B',
				now: () => t0 + 10_000,
			});
			// B pushed NOTHING for rec-X: the leased create blocks its successor.
			expect(push).not.toHaveBeenCalled();
		});

		it('a stolen lease FENCES the original window: its late ack cannot resurrect or delete the thief row', async () => {
			// Window A's push outlived its lease; window B stole the row and is pushing
			// it. A's push now completes — its settlement (ack/reschedule) must be a
			// no-op, or it would delete B's claim or resurrect an already-acked row.
			const storage = new InMemoryRecordMutationStorage();
			const a = new RecordMutationQueue(storage);
			const b = new RecordMutationQueue(storage);
			const t0 = Date.parse('2026-01-01T00:00:00.000Z');
			const row = await a.enqueue(mut({ mutationId: 'm-slow' }));

			// A claims (t0, lease 60s) and starts a push that will outlive the lease.
			// B steals past the deadline and re-stamps its own claim.
			await a.claim(
				{ ...row, status: 'claimed', claimedBy: 'window-A', claimedUntil: iso(t0 + 60_000) },
				t0
			);
			await b.claim(
				{ ...row, status: 'claimed', claimedBy: 'window-B', claimedUntil: iso(t0 + 120_000) },
				t0 + 61_000
			);

			// A's slow drain finally settles — but A no longer owns the lease, so its
			// success acknowledge is fenced and does NOT remove B's claimed row.
			await drainMutationQueue({
				queue: a,
				push: async (m) => ok(m),
				drainInstanceId: 'window-A',
				now: () => t0 + 62_000,
				// The row is already 'claimed' by B; A's scan still sees it (pending()
				// includes claimed), tries to re-claim → refused (B's live lease) → A
				// never even pushes. Prove the row stays B's.
			});
			const survivor = (await a.all()).find((m) => m.mutationId === 'm-slow');
			expect(survivor?.claimedBy).toBe('window-B');
		});
	});
});

describe('POS-2PN: a pushed-before row is re-sent byte-identical', () => {
	it('U1: a lost-ack retry is neither re-stamped nor re-prepared', async () => {
		const q = await queueWith(mut({ baseRevision: 'r0', payload: { id: 'rec-A', note: 'a' } }));
		let clock = 100_000;
		let revision = 'r1';
		let marker = 0;
		const sent: RecordMutation[] = [];
		const prepareOutbound = vi.fn(async (m: QueuedMutation) => ({
			...m,
			payload: { ...m.payload, marker: (marker += 1) },
		}));
		const input = {
			queue: q,
			now: () => clock,
			backoff: NO_JITTER_BACKOFF,
			currentRevision: async () => revision,
			prepareOutbound,
			push: async (m: RecordMutation) => {
				sent.push(m);
				if (sent.length === 1) throw new TypeError('network dropped after server applied');
				return ok(m);
			},
		};
		expect(await drainMutationQueue(input)).toMatchObject({ failed: 1 });
		revision = 'r2';
		clock += 120_000;
		expect(await drainMutationQueue(input)).toMatchObject({ pushed: 1 });
		expect(sent).toHaveLength(2);
		expect(sent[0].baseRevision).toBe('r1');
		expect(sent[1].baseRevision).toEqual(sent[0].baseRevision);
		expect(sent[1].payload).toEqual(sent[0].payload);
		expect(prepareOutbound).toHaveBeenCalledTimes(1);
	});

	it('U2: a failed ack after a 409 auto-recover backs off the re-push it acknowledged', async () => {
		const q = await queueWith(mut({ baseRevision: 'r1' }));
		let clock = 100_000;
		let ackFailures = 1;
		const sent: RecordMutation[] = [];
		const input = {
			queue: q,
			now: () => clock,
			backoff: NO_JITTER_BACKOFF,
			currentRevision: async () => 'r1',
			autoRecoverConflict: () => true,
			push: async (m: RecordMutation): Promise<PushResult> => {
				sent.push(m);
				if (sent.length > 1) return ok(m);
				return {
					...conflict(m),
					currentRevision: 'r2',
					conflict: { current: { id: 1 }, currentRevision: 'r2' },
				};
			},
			applyAck: async () => {
				if (ackFailures > 0) {
					ackFailures -= 1;
					throw new Error('ack write failed');
				}
			},
		};
		expect(await drainMutationQueue(input)).toMatchObject({ pushed: 0, failed: 1 });
		clock += 120_000;
		expect(await drainMutationQueue(input)).toMatchObject({ pushed: 1, failed: 0 });
		expect(sent).toHaveLength(3);
		expect(sent[2].baseRevision).toBe('r2');
		expect({ base: sent[2].baseRevision, payload: sent[2].payload }).toEqual({
			base: sent[1].baseRevision,
			payload: sent[1].payload,
		});
		expect(await q.all()).toEqual([]);
	});

	it('U4: a failed graft skips its record this drain, leaves it never-pushed, and other records drain', async () => {
		const q = await queueWith(
			mut({ mutationId: 'mA', recordId: 'rec-A', payload: { id: 'rec-A' } }),
			mut({ mutationId: 'mB', recordId: 'rec-B', payload: { id: 'rec-B' } })
		);
		let calls = 0;
		const sent: RecordMutation[] = [];
		const input = {
			queue: q,
			now: () => 100_000,
			prepareOutbound: async (m: QueuedMutation) => {
				calls += 1;
				if (calls === 1) throw new Error('resident read failed');
				return { ...m, payload: { ...m.payload, grafted: true } };
			},
			push: async (m: RecordMutation) => {
				sent.push(m);
				return ok(m);
			},
		};
		expect(await drainMutationQueue(input)).toMatchObject({ pushed: 1, failed: 1 });
		expect(sent.map((m) => m.mutationId)).toEqual(['mB']);
		const [rowA] = await q.all();
		expect(rowA).toMatchObject({ mutationId: 'mA', status: 'pending' });
		expect(rowA.attempts ?? 0).toBe(0);
		expect(await drainMutationQueue(input)).toMatchObject({ pushed: 1, failed: 0 });
		expect(sent.map((m) => m.mutationId)).toEqual(['mB', 'mA']);
		expect(sent[1].payload).toEqual({ id: 'rec-A', grafted: true });
	});

	const lostAnswerDrains = async (firstPush: (m: RecordMutation) => PushResult) => {
		const q = await queueWith(mut({ baseRevision: 'r1' }));
		let clock = 100_000;
		let controller = new AbortController();
		const sent: RecordMutation[] = [];
		const input = () => ({
			queue: q,
			now: () => clock,
			backoff: NO_JITTER_BACKOFF,
			signal: controller.signal,
			currentRevision: async () => 'r1',
			refreshRevision: async () => 'r2',
			autoRecoverConflict: () => true,
			push: async (m: RecordMutation): Promise<PushResult> => {
				sent.push(m);
				if (sent.length === 1) return firstPush(m);
				if (sent.length === 2) {
					controller.abort();
					throw new TypeError('applied, answer lost');
				}
				return ok(m);
			},
		});
		await drainMutationQueue(input());
		controller = new AbortController();
		clock += 600_000;
		expect(await drainMutationQueue(input())).toMatchObject({ pushed: 1 });
		expect(sent.map((m) => m.baseRevision)).toEqual(['r1', 'r2', 'r2']);
		expect({ base: sent[2].baseRevision, payload: sent[2].payload }).toEqual({
			base: sent[1].baseRevision,
			payload: sent[1].payload,
		});
		expect(await q.all()).toEqual([]);
	};

	it('U5: a 428 re-push is persisted before it is sent', async () => {
		await lostAnswerDrains(() => {
			throw Object.assign(new Error('precondition required'), { status: 428 });
		});
	});

	it('U6: a 409 auto-recover re-push is persisted before it is sent', async () => {
		await lostAnswerDrains((m) => ({
			...conflict(m),
			currentRevision: 'r2',
			conflict: { current: { id: 1 }, currentRevision: 'r2' },
		}));
	});

	// A product (no auto-recover) whose first push failed retryably, then the record moved.
	const frozenProductDrains = async (opts: {
		residentAfter: string;
		serverAfter: string;
		serverAfterRestamp?: string;
		reported409Revision?: string;
	}) => {
		const q = await queueWith(mut({ baseRevision: 'r1' }));
		let clock = 100_000;
		let serverRevision = 'r1';
		let residentRevision = 'r1';
		const sent: RecordMutation[] = [];
		const storedAtPush: (string | null | undefined)[] = [];
		const input = {
			queue: q,
			now: () => clock,
			backoff: NO_JITTER_BACKOFF,
			currentRevision: async () => residentRevision,
			push: async (m: RecordMutation): Promise<PushResult> => {
				sent.push(m);
				storedAtPush.push((await q.all())[0]?.baseRevision);
				if (sent.length === 1) throw Object.assign(new Error('bad gateway'), { status: 503 });
				const reported = sent.length === 2 ? opts.reported409Revision : undefined;
				if (m.baseRevision !== serverRevision || reported) {
					const current = reported ?? serverRevision;
					if (opts.serverAfterRestamp) serverRevision = opts.serverAfterRestamp;
					return {
						...conflict(m),
						currentRevision: current,
						conflict: { current: { id: 1 }, currentRevision: current },
					};
				}
				return ok(m);
			},
		};
		expect(await drainMutationQueue(input)).toMatchObject({ failed: 1 });
		serverRevision = opts.serverAfter;
		residentRevision = opts.residentAfter;
		clock += 120_000;
		const second = await drainMutationQueue(input);
		return { q, sent, storedAtPush, second };
	};

	it('F1a: a frozen product row whose record moved re-stamps once from the resident on 409 and acks', async () => {
		const { q, sent, storedAtPush, second } = await frozenProductDrains({
			residentAfter: 'r2',
			serverAfter: 'r2',
		});
		expect(second).toMatchObject({ pushed: 1, conflicts: [] });
		expect(sent.map((m) => m.baseRevision)).toEqual(['r1', 'r1', 'r2']);
		expect(storedAtPush[2]).toBe('r2'); // saved before it was sent
		expect(await q.all()).toEqual([]);
	});

	it('F1b: a second 409 on the re-stamped push parks conflicted, no further re-stamp', async () => {
		const { q, sent, second } = await frozenProductDrains({
			residentAfter: 'r2',
			serverAfter: 'r2',
			serverAfterRestamp: 'r3',
		});
		expect(second.conflicts).toHaveLength(1);
		expect(second.pushed).toBe(0);
		expect(sent.map((m) => m.baseRevision)).toEqual(['r1', 'r1', 'r2']);
		expect((await q.all())[0]).toMatchObject({ status: 'conflicted', conflictRevision: 'r3' });
	});

	it('F1c: a 409 whose currentRevision equals the base sent parks as today', async () => {
		const { q, sent, second } = await frozenProductDrains({
			residentAfter: 'r2',
			serverAfter: 'r2',
			reported409Revision: 'r1',
		});
		expect(second.conflicts).toHaveLength(1);
		expect(sent).toHaveLength(2);
		expect((await q.all())[0]).toMatchObject({ status: 'conflicted' });
	});

	it('F1d: a 409 before the pull landed (resident unmoved) parks as today, no overwrite', async () => {
		const { q, sent, second } = await frozenProductDrains({
			residentAfter: 'r1',
			serverAfter: 'r2',
		});
		expect(second.conflicts).toHaveLength(1);
		expect(sent).toHaveLength(2);
		expect((await q.all())[0]).toMatchObject({ status: 'conflicted', conflictRevision: 'r2' });
	});

	it('F2: a throw re-preparing the 409 re-push keeps the stored envelope; the next drain recovers', async () => {
		const q = await queueWith(
			mut({ collectionName: 'orders', baseRevision: 'r1', payload: { id: 'rec-A', lines: 'v0' } })
		);
		let clock = 100_000;
		let residentLines = 'graft-1';
		let prepareCalls = 0;
		const reconcile = vi.fn(async () => {
			residentLines = 'graft-2'; // the resident learned the server's line identity
		});
		const sent: RecordMutation[] = [];
		const input = {
			queue: q,
			now: () => clock,
			backoff: NO_JITTER_BACKOFF,
			currentRevision: async () => 'r1',
			autoRecoverConflict: () => true,
			reconcileConflict: reconcile,
			prepareOutbound: async (m: QueuedMutation) => {
				prepareCalls += 1;
				if (prepareCalls === 2) throw new Error('resident read failed');
				return { ...m, payload: { ...m.payload, lines: residentLines } };
			},
			push: async (m: RecordMutation): Promise<PushResult> => {
				sent.push(m);
				if (m.baseRevision !== 'r2') {
					return {
						...conflict(m),
						currentRevision: 'r2',
						conflict: { current: { id: 1 }, currentRevision: 'r2' },
					};
				}
				return ok(m);
			},
		};
		expect(await drainMutationQueue(input)).toMatchObject({ pushed: 0, failed: 1 });
		const [stored] = await q.all();
		expect(stored).toMatchObject({
			status: 'pending',
			attempts: 1,
			baseRevision: 'r1',
			payload: { id: 'rec-A', lines: 'graft-1' },
		});
		clock += 120_000;
		expect(await drainMutationQueue(input)).toMatchObject({ pushed: 1, conflicts: [] });
		expect(sent.map((m) => [m.baseRevision, m.payload.lines])).toEqual([
			['r1', 'graft-1'],
			['r1', 'graft-1'],
			['r2', 'graft-2'],
		]);
		expect(reconcile).toHaveBeenCalledTimes(2);
		expect(await q.all()).toEqual([]);
	});
});

const iso = (ms: number): string => new Date(ms).toISOString();
