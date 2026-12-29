import { describe, expect, it, vi } from 'vitest';

import { InMemoryRecordMutationStorage, RecordMutationQueue } from './recordMutationQueue';
import { pushEndpointResolver, pushRecordMutation } from './recordPushAdapter';
import { createFakeWriteServer } from './fakeWriteServer';
import { drainMutationQueue } from './drainMutationQueue';

import type { RecordMutation } from './recordMutation';
import type { PushResult } from './recordPushAdapter';
import type { QueuedMutation } from './recordMutationQueue';
import type { SyncEvent } from './telemetry';

/**
 * ORDER WRITE-CONFLICT AUTO-RECOVERY (#1204, ruled 2026-08-14).
 *
 * The wedge these pin: a refused server delete rewrote the order's stock
 * bookkeeping, which moved its canonical revision, so the NEXT push of that
 * order 409'd `woo_rxdb_sync_conflict` and parked terminally — the order could
 * then neither be voided nor saved, and the cashier's only signal was a bare
 * SYNC999. The plugin half stops manufacturing that drift (wcpos/woocommerce-pos#1593),
 * but a genuine stale-revision 409 wedged the order identically, so the client
 * re-anchors ONCE from the 409's own `currentRevision` and re-pushes the same
 * intent.
 *
 * These drive the REAL push adapter against the fake write server, so the 409
 * body is the contract's own conflict envelope rather than a hand-built result:
 * the recovery is only real if the revision the server actually returned is the
 * one the retry pushes.
 */

const SYNC_BASE = 'https://example.test/wp-json/wcpos/v2';

const mut = (over: Partial<RecordMutation> = {}): RecordMutation => ({
	mutationId: 'm1',
	collectionName: 'orders',
	operation: 'update',
	recordId: 'order-A',
	origin: 'existing',
	payload: { id: 900, status: 'pos-open' },
	baseRevision: 'sha256:stale',
	queuedAt: '2026-08-14T00:00:00.000Z',
	...over,
});

async function harness(mutation: RecordMutation) {
	const queue = new RecordMutationQueue(new InMemoryRecordMutationStorage());
	await queue.enqueue(mutation);
	const server = createFakeWriteServer();
	const events: SyncEvent[] = [];
	const push = (m: RecordMutation) =>
		pushRecordMutation({
			mutation: m,
			resolveEndpoint: pushEndpointResolver(SYNC_BASE),
			fetcher: server.fetch,
		});
	return { queue, server, events, push };
}

describe('drainMutationQueue — order conflict auto-recovery (#1204)', () => {
	it('warns when recovery overwrites clashing server fields', async () => {
		const { queue, server, events, push } = await harness(
			mut({
				payload: { id: 900, status: 'on-hold', line_items: [{ id: 11, quantity: 1 }] },
			})
		);
		server.seed('order-A', { id: 900, revision: 'sha256:server-moved', collection: 'orders' });
		let attempts = 0;
		server.script(() => {
			attempts += 1;
			return attempts === 1
				? {
						kind: 'conflict',
						current: {
							id: 900,
							status: 'processing',
							line_items: [
								{ id: 11, quantity: 1 },
								{ id: 12, quantity: 1 },
							],
						},
						currentRevision: 'sha256:server-moved',
					}
				: undefined;
		});

		await drainMutationQueue({
			queue,
			push,
			autoRecoverConflict: () => true,
			observe: (event) => events.push(event),
		});

		expect(
			events.filter((event) => event.type === 'queue.write.conflict-overwrote-server')
		).toEqual([
			{
				type: 'queue.write.conflict-overwrote-server',
				level: 'warn',
				collection: 'orders',
				fields: {
					recordId: 'order-A',
					mutationId: 'm1',
					baseRevision: 'sha256:server-moved',
					overwrittenFields: ['line_items[12]', 'status'],
					overwrittenCount: 2,
				},
			},
		]);
		expect(events.some((event) => event.type === 'queue.write.conflict-recovered')).toBe(false);
	});

	it('names only what the re-push put on the wire, never a field the push strips', async () => {
		// A paid till row holds `status: 'completed'` and the payment fields, which the push
		// adapter strips (ADR 0040), and the line image the store drops; none reaches the store.
		const { queue, server, events, push } = await harness(
			mut({
				payload: {
					id: 900,
					status: 'completed',
					payment_method: 'pos_cash',
					date_paid: '2026-12-29T08:27:00',
					line_items: [{ id: 11, quantity: 1, image: { id: 0, src: '' } }],
				},
			})
		);
		server.seed('order-A', { id: 900, revision: 'sha256:server-moved', collection: 'orders' });
		let attempts = 0;
		server.script(() => {
			attempts += 1;
			return attempts === 1
				? {
						kind: 'conflict',
						current: {
							id: 900,
							status: 'pos-open',
							payment_method: '',
							date_paid: null,
							customer_note: 'store note',
							line_items: [{ id: 11, quantity: 1, image: { id: '', src: '' } }],
						},
						currentRevision: 'sha256:server-moved',
					}
				: undefined;
		});

		await drainMutationQueue({
			queue,
			push,
			autoRecoverConflict: () => true,
			observe: (event) => events.push(event),
		});

		expect(events.some((event) => event.type === 'queue.write.conflict-overwrote-server')).toBe(
			false
		);
		expect(events.filter((event) => event.type === 'queue.write.conflict-recovered')).toEqual([
			expect.objectContaining({
				fields: expect.objectContaining({ serverDocumentCompared: true }),
			}),
		]);
	});

	it('records a compared recovery when the server differs only by money width', async () => {
		const { queue, server, events, push } = await harness(
			mut({ payload: { id: 900, total: '6.713280' } })
		);
		server.seed('order-A', { id: 900, revision: 'sha256:server-moved', collection: 'orders' });
		let attempts = 0;
		server.script(() => {
			attempts += 1;
			return attempts === 1
				? {
						kind: 'conflict',
						current: { id: 900, total: '6.71' },
						currentRevision: 'sha256:server-moved',
					}
				: undefined;
		});

		await drainMutationQueue({
			queue,
			push,
			autoRecoverConflict: () => true,
			observe: (event) => events.push(event),
		});

		expect(events.filter((event) => event.type === 'queue.write.conflict-recovered')).toEqual([
			expect.objectContaining({
				fields: expect.objectContaining({ serverDocumentCompared: true }),
			}),
		]);
	});

	it('never diffs a recovered DELETE — its payload is the uuid, not fields', async () => {
		const { queue, server, events, push } = await harness(
			mut({ operation: 'delete', payload: { id: 'order-A' } })
		);
		server.seed('order-A', { id: 900, revision: 'sha256:server-moved', collection: 'orders' });
		let attempts = 0;
		server.script(() => {
			attempts += 1;
			return attempts === 1
				? {
						kind: 'conflict',
						current: { id: 900, status: 'processing' },
						currentRevision: 'sha256:server-moved',
					}
				: undefined;
		});

		await drainMutationQueue({
			queue,
			push,
			autoRecoverConflict: () => true,
			observe: (event) => events.push(event),
		});

		expect(events.some((event) => event.type === 'queue.write.conflict-overwrote-server')).toBe(
			false
		);
		expect(events.filter((event) => event.type === 'queue.write.conflict-recovered')).toEqual([
			expect.objectContaining({
				fields: expect.objectContaining({ serverDocumentCompared: false }),
			}),
		]);
	});

	it('records an uncomputed recovery when the conflict has no server document', async () => {
		const { queue, server, events, push } = await harness(mut());
		server.seed('order-A', { id: 900, revision: 'sha256:server-moved', collection: 'orders' });
		let attempts = 0;
		server.script(() => {
			attempts += 1;
			return attempts === 1
				? { kind: 'conflict', current: null, currentRevision: 'sha256:server-moved' }
				: undefined;
		});

		await drainMutationQueue({
			queue,
			push,
			autoRecoverConflict: () => true,
			observe: (event) => events.push(event),
		});

		expect(events.filter((event) => event.type === 'queue.write.conflict-recovered')).toEqual([
			expect.objectContaining({
				fields: expect.objectContaining({ serverDocumentCompared: false }),
			}),
		]);
	});

	it('re-anchors from the 409 and re-pushes once, so the order lands instead of parking', async () => {
		const { queue, server, events, push } = await harness(mut());
		// The server moved on without the client: exactly the state a refused
		// delete's stock rewrite leaves behind.
		server.seed('order-A', { id: 900, revision: 'sha256:server-moved', collection: 'orders' });

		const result = await drainMutationQueue({
			queue,
			push,
			autoRecoverConflict: (mutation) => mutation.collectionName === 'orders',
			observe: (event) => events.push(event),
		});

		expect(result.pushed).toBe(1);
		expect(result.conflicts).toEqual([]);
		// The queue RELEASED it — a parked row would still be here, blocking every
		// later write to the order.
		expect(await queue.all()).toEqual([]);
		// Two envelopes: the stale attempt, then the re-anchored one carrying the
		// revision the 409 itself reported.
		expect(server.received.map((envelope) => envelope.baseRevision)).toEqual([
			'sha256:stale',
			'sha256:server-moved',
		]);
		// Same mutationId both times — the server dedupes on it, and an
		// `awaitWriteOutcome` caller holds it.
		expect(new Set(server.received.map((envelope) => envelope.mutationId))).toEqual(
			new Set(['m1'])
		);
		expect(events.filter((event) => event.type === 'queue.write.conflict-recovered')).toHaveLength(
			1
		);
		expect(events.some((event) => event.type === 'queue.write.conflict-transition')).toBe(false);
	});

	// A pushed-before row whose resident moved on (a payment answer stamped it) would otherwise
	// take the POS-2PN re-stamp instead, and land on the store's current revision all the same.
	it.each([
		{ label: 'the #1204 re-push', row: mut(), autoRecoverConflict: (): boolean => true },
		{
			label: 'the pushed-before re-stamp',
			row: { ...mut(), attempts: 1 },
			autoRecoverConflict: (): boolean => false,
		},
	])(
		'a refused retry is rejected on the first 409, without $label',
		async ({ row, autoRecoverConflict }) => {
			const { queue, server, push } = await harness(row);
			const current = { id: 900, status: 'completed' };
			server.script(() => ({ kind: 'conflict', current, currentRevision: 'sha256:server-moved' }));
			const refuseConflictRetry = vi.fn(() => true);

			const result = await drainMutationQueue({
				queue,
				push,
				autoRecoverConflict,
				refuseConflictRetry,
				currentRevision: async () => 'sha256:resident-moved',
			});

			expect(refuseConflictRetry).toHaveBeenCalledWith(
				expect.objectContaining({ mutationId: 'm1' }),
				current
			);
			expect(server.received).toHaveLength(1);
			// A refusal, not a parked conflict: it leaves pending() and nothing holds the record.
			expect(result.conflicts).toEqual([]);
			expect(result.rejected).toEqual([expect.objectContaining({ status: 409 })]);
			expect(await queue.all()).toEqual([
				expect.objectContaining({
					status: 'rejected',
					rejectedStatus: 409,
					conflictDocument: current,
				}),
			]);
			expect(await queue.pending()).toEqual([]);
		}
	);

	// A refused row frees its record, and on a later drain nothing 409s to ask the policy
	// again: a row the policy refuses that waits behind it is refused in the same drain.
	it("refuses the record's queued rows the policy refuses; a status-free edit meets the store's own verdict", async () => {
		const queue = new RecordMutationQueue(new InMemoryRecordMutationStorage());
		await queue.enqueue(mut());
		await queue.enqueue(mut({ mutationId: 'm2', queuedAt: '2026-08-14T00:01:00.000Z' }));
		await queue.enqueue(
			mut({
				mutationId: 'm3',
				payload: { id: 900, line_items: [{ id: 11, quantity: 2 }] },
				queuedAt: '2026-08-14T00:02:00.000Z',
			})
		);
		const current = { id: 900, status: 'completed' };
		const sent: RecordMutation[] = [];
		const push = async (m: RecordMutation): Promise<PushResult> => {
			sent.push(m);
			if (m.mutationId === 'm1')
				return {
					outcome: 'conflict',
					mutation: m,
					document: null,
					currentRevision: null,
					conflict: { current, currentRevision: 'sha256:server-moved' },
				};
			// The plugin's answer to a line change on a closed order (`Order_Writer::money_gate()`).
			throw Object.assign(new Error('HTTP 422'), { status: 422, reason: 'reopen_required' });
		};
		const policy = {
			queue,
			push,
			autoRecoverConflict: (): boolean => true,
			refuseConflictRetry: (m: RecordMutation) => m.payload.status === 'pos-open',
		};

		// A dead letter holds its record for the rest of that drain, so each drain settles one.
		const drains = [];
		for (let n = 0; n < 4; n += 1) drains.push(await drainMutationQueue(policy));

		// m2 is refused at push time and never reaches the store; m3 meets the store's verdict.
		expect(sent.map((m) => m.mutationId)).toEqual(['m1', 'm3']);
		expect(
			drains.flatMap((d) => d.rejected).map((r) => [r.mutation.mutationId, r.status, r.reason])
		).toEqual([
			['m1', 409, undefined],
			['m2', 409, undefined],
			['m3', 422, 'reopen_required'],
		]);
		expect(await queue.all()).toEqual([
			expect.objectContaining({ mutationId: 'm1', status: 'rejected', conflictDocument: current }),
			expect.objectContaining({ mutationId: 'm2', status: 'rejected', conflictDocument: current }),
			expect.objectContaining({ mutationId: 'm3', status: 'rejected', rejectedStatus: 422 }),
		]);
	});

	it("refuses on the retry's 409 too, when the store closed the order between the two", async () => {
		const { queue, server, push } = await harness(mut());
		const closed = { id: 900, status: 'completed' };
		let attempts = 0;
		server.script(() => ({
			kind: 'conflict',
			current: (attempts += 1) === 1 ? { id: 900, status: 'pos-open' } : closed,
			currentRevision: `sha256:server-${attempts}`,
		}));

		const result = await drainMutationQueue({
			queue,
			push,
			autoRecoverConflict: () => true,
			refuseConflictRetry: (m, doc) => m.payload.status === 'pos-open' && doc.status !== 'pos-open',
		});

		expect(server.received).toHaveLength(2);
		expect(result.conflicts).toEqual([]);
		expect(await queue.all()).toEqual([
			expect.objectContaining({
				status: 'rejected',
				rejectedStatus: 409,
				conflictDocument: closed,
			}),
		]);
	});

	describe('a row queued before a refusal of its record is judged at push time', () => {
		const closed = { id: 900, status: 'completed' };
		const refuseConflictRetry = (m: RecordMutation) => m.payload.status === 'pos-open';
		/** The queue as a refusal at 00:05 left it: m1 refused 409 with the store's copy. */
		async function refusedAt0005(queue: RecordMutationQueue) {
			const refused = await queue.enqueue(mut());
			await queue.replace({
				...refused,
				status: 'rejected',
				rejectedStatus: 409,
				rejectedAt: '2026-08-14T00:05:00.000Z',
				conflictDocument: closed,
			});
		}
		const drain = (queue: RecordMutationQueue, push: (m: RecordMutation) => Promise<PushResult>) =>
			drainMutationQueue({ queue, push, now: () => 1, refuseConflictRetry });

		it('refuses a pos-open row left pending by a crash after the refusal, without a push', async () => {
			const queue = new RecordMutationQueue(new InMemoryRecordMutationStorage());
			await refusedAt0005(queue);
			await queue.enqueue(mut({ mutationId: 'm2', queuedAt: '2026-08-14T00:01:00.000Z' }));
			const push = vi.fn(async (m: RecordMutation): Promise<PushResult> => ({
				outcome: 'updated',
				mutation: m,
				document: { id: 900 },
				currentRevision: 'sha256:r2',
			}));

			const result = await drain(queue, push);

			expect(push).not.toHaveBeenCalled();
			expect(result.rejected.map((r) => [r.mutation.mutationId, r.status])).toEqual([['m2', 409]]);
			expect((await queue.all()).find((r) => r.mutationId === 'm2')).toMatchObject({
				status: 'rejected',
				conflictDocument: closed,
			});
		});

		it('leaves a row its enqueue writer still owns alone until the writer releases it', async () => {
			const queue = new RecordMutationQueue(new InMemoryRecordMutationStorage());
			await refusedAt0005(queue);
			await queue.admitWriter('orders', 'order-A', 'writer', 0);
			const owned: QueuedMutation = {
				...mut({ mutationId: 'm2', queuedAt: '2026-08-14T00:01:00.000Z' }),
				admittedBy: 'writer',
			};
			await queue.enqueue(owned);
			const push = vi.fn(async (m: RecordMutation): Promise<PushResult> => ({
				outcome: 'updated',
				mutation: m,
				document: { id: 900 },
				currentRevision: 'sha256:r2',
			}));

			const held = await drain(queue, push);
			expect(held.rejected).toEqual([]);
			expect((await queue.all()).find((r) => r.mutationId === 'm2')?.status ?? 'pending').toBe(
				'pending'
			);

			await queue.releaseWriter('orders', 'order-A', 'writer', 1);
			const released = await drain(queue, push);
			expect(released.rejected.map((r) => r.mutation.mutationId)).toEqual(['m2']);
			expect(push).not.toHaveBeenCalled();
		});

		it('pushes a Re-open queued after the refusal as any other row', async () => {
			const queue = new RecordMutationQueue(new InMemoryRecordMutationStorage());
			await refusedAt0005(queue);
			const reopen: QueuedMutation = {
				...mut({ mutationId: 'm2', queuedAt: '2026-08-14T00:06:00.000Z' }),
				explicit: true,
			};
			await queue.enqueue(reopen);
			const push = vi.fn(async (m: RecordMutation): Promise<PushResult> => ({
				outcome: 'updated',
				mutation: m,
				document: { id: 900 },
				currentRevision: 'sha256:r2',
			}));

			const result = await drain(queue, push);

			expect(push).toHaveBeenCalledTimes(1);
			expect(result.pushed).toBe(1);
			expect(result.rejected).toEqual([]);
		});

		it('an inherited refusal keeps the original cutoff: a later Re-open still pushes', async () => {
			const queue = new RecordMutationQueue(new InMemoryRecordMutationStorage());
			await refusedAt0005(queue);
			await queue.enqueue(mut({ mutationId: 'm2', queuedAt: '2026-08-14T00:01:00.000Z' }));
			await queue.enqueue({
				...mut({ mutationId: 'm3', queuedAt: '2026-08-14T00:06:00.000Z' }),
				explicit: true,
			} as QueuedMutation);
			const push = vi.fn(async (m: RecordMutation): Promise<PushResult> => ({
				outcome: 'updated',
				mutation: m,
				document: { id: 900 },
				currentRevision: 'sha256:r2',
			}));

			// The drains run at 00:10, after the Re-open was queued; the Re-open waits one
			// drain behind the row refused ahead of it.
			const at0010 = () =>
				drainMutationQueue({
					queue,
					push,
					now: () => Date.parse('2026-08-14T00:10:00.000Z'),
					refuseConflictRetry,
				});
			const result = await at0010();
			const inherited = (await queue.all()).find((r) => r.mutationId === 'm2')?.rejectedAt;
			const next = await at0010();

			expect(result.rejected.map((r) => r.mutation.mutationId)).toEqual(['m2']);
			expect(inherited).toBe('2026-08-14T00:05:00.000Z');
			expect(next.rejected).toEqual([]);
			expect(push.mock.calls.map(([m]) => m.mutationId)).toEqual(['m3']);
		});
	});

	it('parks conflicted on the SECOND consecutive conflict, carrying the fresher server truth', async () => {
		const { queue, server, events, push } = await harness(mut());
		server.seed('order-A', { id: 900, revision: 'sha256:server-moved', collection: 'orders' });
		// Every push conflicts, including the re-anchored one — a genuinely
		// disagreeing server, not bookkeeping drift.
		server.script(() => ({
			kind: 'conflict',
			current: { id: 900 },
			currentRevision: 'sha256:newer',
		}));

		const result = await drainMutationQueue({
			queue,
			push,
			autoRecoverConflict: () => true,
			observe: (event) => events.push(event),
		});

		expect(result.pushed).toBe(0);
		expect(result.conflicts).toHaveLength(1);
		expect(server.received).toHaveLength(2); // one recovery attempt, no more
		const [row] = await queue.all();
		expect(row).toMatchObject({
			mutationId: 'm1',
			status: 'conflicted',
			conflictRevision: 'sha256:newer',
		});
		expect(events.filter((event) => event.type === 'queue.write.conflict-transition')).toHaveLength(
			1
		);
		expect(events.some((event) => event.type === 'queue.write.conflict-recovered')).toBe(false);
	});

	it('parks a NON-order conflict immediately — the engine invariant is untouched off orders', async () => {
		const { queue, server, events, push } = await harness(
			mut({ collectionName: 'products', recordId: 'product-A', payload: { id: 12 } })
		);
		server.seed('product-A', { id: 12, revision: 'sha256:server-moved', collection: 'products' });

		const result = await drainMutationQueue({
			queue,
			push,
			// The production wiring: orders only.
			autoRecoverConflict: (mutation) => mutation.collectionName === 'orders',
			observe: (event) => events.push(event),
		});

		expect(result.conflicts).toHaveLength(1);
		expect(server.received).toHaveLength(1); // no re-anchor, no second push
		expect((await queue.all())[0]).toMatchObject({ status: 'conflicted' });
		expect(events.some((event) => event.type === 'queue.write.conflict-recovered')).toBe(false);
	});

	it('parks immediately when the 409 carries no revision to re-anchor to', async () => {
		const { queue, server, events, push } = await harness(mut());
		server.seed('order-A', { id: 900, revision: 'sha256:server-moved', collection: 'orders' });
		server.script(() => ({ kind: 'conflict', current: null, currentRevision: null }));

		const result = await drainMutationQueue({
			queue,
			push,
			autoRecoverConflict: () => true,
			observe: (event) => events.push(event),
		});

		expect(result.conflicts).toHaveLength(1);
		// Re-pushing the SAME stale base would be a guaranteed second 409 — a
		// pointless request against a POS's own store.
		expect(server.received).toHaveLength(1);
		expect((await queue.all())[0]).toMatchObject({ status: 'conflicted' });
	});

	it('settles a re-anchored push that is REFUSED as the refusal, never as a conflict', async () => {
		const { queue, server, events, push } = await harness(
			mut({ operation: 'delete', payload: { id: 900 } })
		);
		server.seed('order-A', { id: 900, revision: 'sha256:server-moved', collection: 'orders' });
		let attempts = 0;
		server.script(() => {
			attempts += 1;
			// #1204's own sequence: the stale delete 409s, and the re-anchored one
			// reaches the capability gate that refuses it.
			return attempts === 1 ? undefined : { kind: 'cannot_delete' };
		});

		const result = await drainMutationQueue({
			queue,
			push,
			autoRecoverConflict: () => true,
			observe: (event) => events.push(event),
		});

		// The honest verdict is the 403, which is what #866's pending fallback keys
		// on — parking it 'conflicted' would hide the reason the cashier must act on.
		expect(result.conflicts).toEqual([]);
		expect(result.rejected).toHaveLength(1);
		expect(result.rejected[0]).toMatchObject({ reason: 'woocommerce_rest_cannot_delete' });
		expect((await queue.all())[0]).toMatchObject({ status: 'rejected' });
	});

	it('grants a 428 on the re-anchored push the same one-refresh retry as a first push', async () => {
		// The initial-push path spends ONE targeted refreshRevision + re-push on a
		// 428 (see this module's header contract). The auto-recovery re-push is a
		// push like any other, so a FIRST 428 there must buy the same refresh —
		// dead-lettering it spends none of the allowance and permanently rejects an
		// order write that had only hit 409-then-428.
		const { queue, server, events, push } = await harness(mut());
		server.seed('order-A', { id: 900, revision: 'sha256:server-moved', collection: 'orders' });
		let attempts = 0;
		server.script(() => {
			attempts += 1;
			// 1st: stale base, so the contract's own 409 runs. 2nd: the re-anchored
			// push is met with a transient precondition demand. 3rd: unscripted, so
			// the refreshed base is checked against the server for real.
			return attempts === 2 ? { kind: 'precondition_required' } : undefined;
		});

		const result = await drainMutationQueue({
			queue,
			push,
			autoRecoverConflict: () => true,
			refreshRevision: async () => 'sha256:server-moved',
			observe: (event) => events.push(event),
		});

		// Three envelopes: stale → re-anchored (428) → refreshed, which lands.
		expect(server.received.map((envelope) => envelope.baseRevision)).toEqual([
			'sha256:stale',
			'sha256:server-moved',
			'sha256:server-moved',
		]);
		expect(result.rejected).toEqual([]);
		expect(result.conflicts).toEqual([]);
		expect(result.pushed).toBe(1);
		// Released, not parked — a rejected row would block every later write to the order.
		expect(await queue.all()).toEqual([]);
	});

	// A 401 is a session fact (no user is logged in), so whichever push meets it,
	// the next row must not pay a second 401 to learn it. Each case scripts order-A's
	// pushes by call number; a scripted status throws, any other call reaches the
	// fake server (whose seeded revision answers the stale base with a real 409).
	// The last case's 401 comes from the 428's revision refresh, not a push.
	it.each<{ name: string; throws: Record<number, number>; refreshThrows?: number }>([
		{ name: '409 re-anchored push', throws: { 2: 401 } },
		{ name: '428 restamped push', throws: { 1: 428, 2: 401 } },
		{ name: '409 then 428 restamped push', throws: { 2: 428, 3: 401 } },
		{ name: 'revision refresh on a 428', throws: { 1: 428 }, refreshThrows: 401 },
	])('a 401 on a re-push walls the rest of the pass ($name)', async ({ throws, refreshThrows }) => {
		const { queue, server, push } = await harness(mut());
		await queue.enqueue(
			mut({ mutationId: 'm2', recordId: 'order-B', queuedAt: '2026-08-14T00:01:00.000Z' })
		);
		server.seed('order-A', { id: 900, revision: 'sha256:server-moved', collection: 'orders' });
		const pushed: string[] = [];
		const scripted = async (m: RecordMutation) => {
			pushed.push(m.recordId);
			const status = throws[pushed.length];
			if (status !== undefined) throw Object.assign(new Error(`HTTP ${status}`), { status });
			return push(m);
		};

		const result = await drainMutationQueue({
			queue,
			push: scripted,
			autoRecoverConflict: () => true,
			refreshRevision: async () => {
				if (refreshThrows === undefined) return 'sha256:server-moved';
				throw Object.assign(new Error(`HTTP ${refreshThrows}`), { status: refreshThrows });
			},
		});

		expect(pushed).not.toContain('order-B');
		expect(result.sessionExpired).toBe(true);
		expect(result.failed).toBe(1);
		// Both waiters hear the 401 now: the row that met it, and the row it walled.
		expect(result.failures.map((f) => [f.mutation.mutationId, f.status])).toEqual([
			['m1', 401],
			['m2', 401],
		]);
		expect(result.rejected).toEqual([]);
	});

	it('does not recover when the host supplies no policy (every legacy caller unchanged)', async () => {
		const { queue, server, push } = await harness(mut());
		server.seed('order-A', { id: 900, revision: 'sha256:server-moved', collection: 'orders' });

		const result = await drainMutationQueue({ queue, push });

		expect(result.conflicts).toHaveLength(1);
		expect(server.received).toHaveLength(1);
		expect((await queue.all())[0]).toMatchObject({ status: 'conflicted' });
	});

	it('mutation check: without the re-anchor the same drain wedges the order', async () => {
		// The control arm for the first test — same server state, same intent, only
		// the policy withheld. If auto-recovery ever silently stops running, the
		// first test fails and THIS one still passes, which names the regression.
		const { queue, server, push } = await harness(mut());
		server.seed('order-A', { id: 900, revision: 'sha256:server-moved', collection: 'orders' });
		const parked = await drainMutationQueue({ queue, push, autoRecoverConflict: () => false });
		expect(parked.pushed).toBe(0);
		expect((await queue.all())[0]).toMatchObject({ status: 'conflicted' });

		// …and a later write to that order is held behind it, which is the wedge.
		await queue.enqueue(mut({ mutationId: 'm2', queuedAt: '2026-08-14T00:01:00.000Z' }));
		const later = await drainMutationQueue({ queue, push, autoRecoverConflict: () => false });
		expect(later.pushed).toBe(0);
		expect(server.received).toHaveLength(1);
	});

	it('re-pushes at most once per drain even when the conflict repeats every tick', async () => {
		const { queue, server, push } = await harness(mut());
		server.seed('order-A', { id: 900, revision: 'sha256:server-moved', collection: 'orders' });
		server.script(() => ({ kind: 'conflict', currentRevision: 'sha256:newer' }));
		const autoRecoverConflict = vi.fn(() => true);

		await drainMutationQueue({ queue, push, autoRecoverConflict });
		expect(server.received).toHaveLength(2);

		// A parked row is not re-attempted by a later drain, so the recovery cannot
		// become a loop against the merchant's store.
		await drainMutationQueue({ queue, push, autoRecoverConflict });
		expect(server.received).toHaveLength(2);
	});
});
