import { expect, it } from 'vitest';
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';

import { seedTargetedOrderSchedulerTask } from './scheduler/rx-order-scheduler-task-seeder';
import { createEngineHarness, type EngineHarnessRequest, remoteId } from './testing';

setPremiumFlag();

// #4052: a payment's readopt (the cashier waits on it) fetches its own order, never the
// orders:ids: tasks an earlier, released targeted walk left queued below priority 1000.

const includeIds = ({ url }: EngineHarnessRequest) =>
	new URL(url).searchParams.get('include')?.split(',') ?? [];

const orderDocs = (ids: string[]) =>
	ids.map((id) => ({
		id: Number(id),
		status: 'processing',
		date_modified_gmt: '2026-07-10T00:00:01',
		meta_data: [
			{
				key: '_woocommerce_pos_uuid',
				value: `77777777-7777-4777-8777-${id.padStart(12, '0')}`,
			},
		],
	}));

const readopt = (
	engine: Awaited<ReturnType<typeof createEngineHarness>>['engine'],
	id: ReturnType<typeof remoteId>
) =>
	engine.require({
		id: `order-revision:readopt:${id}`,
		collection: 'orders',
		kind: 'targeted-records',
		remoteIds: [id],
		forceRefresh: true,
		readopt: true,
	});

it("a readopt fetches only its own order, not a released walk's leftover tasks", async () => {
	const remoteIds = Array.from({ length: 300 }, (_, index) => remoteId(index + 1));
	const firstInclude = Promise.withResolvers<string[]>();
	const gate = Promise.withResolvers<void>();
	const harness = await createEngineHarness({
		routes: {
			'/orders': async (request: EngineHarnessRequest) => {
				const ids = includeIds(request);
				if (!ids.length) return [];
				firstInclude.resolve(ids);
				await gate.promise;
				return orderDocs(ids);
			},
		},
	});
	try {
		const { engine } = harness;
		const walk = engine.require({
			id: 'targeted-orders',
			collection: 'orders',
			kind: 'targeted-records',
			remoteIds,
		});
		const firstIds = await firstInclude.promise;
		walk.release();
		gate.resolve();
		const leftovers = remoteIds.filter((id) => !firstIds.includes(id));
		expect(leftovers.length).toBeGreaterThanOrEqual(200);

		const own = remoteId(500);
		const beforeReadopt = harness.requests.length;
		const handle = readopt(engine, own);
		const outcome = await handle.ready;
		handle.release();
		expect(harness.requests.slice(beforeReadopt).flatMap(includeIds)).toEqual([own]);
		expect(outcome.action).toBe('fetched');
		expect(outcome.appliedRecordIds).toContain(own);

		// The leftovers are still queued: maintenance runs them.
		const beforeMaintenance = harness.requests.length;
		await engine.sync('scheduler-drain');
		const fetched = harness.requests.slice(beforeMaintenance).flatMap(includeIds);
		expect(fetched).toEqual(expect.arrayContaining(leftovers));
	} finally {
		gate.resolve();
		await harness.dispose();
	}
}, 30_000);

it('a readopt runs its own task when that task is already queued below 1000', async () => {
	const harness = await createEngineHarness({
		routes: {
			'/orders': async (request: EngineHarnessRequest) => orderDocs(includeIds(request)),
		},
	});
	try {
		const { engine } = harness;
		const own = remoteId(7);
		const database = engine.active()!.database as never;
		const nowMs = harness.clock.now();
		// The readopt's own task, and another leftover, queued at a priority below readopt's 500.
		await seedTargetedOrderSchedulerTask({ database, remoteIds: [own], priority: 100, nowMs });
		await seedTargetedOrderSchedulerTask({
			database,
			remoteIds: [remoteId(8)],
			priority: 100,
			nowMs,
		});

		const beforeReadopt = harness.requests.length;
		const handle = readopt(engine, own);
		const outcome = await handle.ready;
		handle.release();
		expect(harness.requests.slice(beforeReadopt).flatMap(includeIds)).toEqual([own]);
		expect(outcome.action).toBe('fetched');
		expect(outcome.appliedRecordIds).toContain(own);
	} finally {
		await harness.dispose();
	}
}, 30_000);
