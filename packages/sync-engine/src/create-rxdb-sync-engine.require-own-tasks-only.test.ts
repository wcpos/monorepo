import { expect, it } from 'vitest';
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';

import { createEngineHarness, type EngineHarnessRequest, remoteId } from './testing';

setPremiumFlag();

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

it("N7: a refund parent fetch leaves a released order walk's tasks queued", async () => {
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
			id: 'register-session:session-orders',
			forceRefresh: true,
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
		const beforeParents = harness.requests.length;
		const handle = engine.require({
			id: 'register-session:refund-parents',
			collection: 'orders',
			kind: 'targeted-records',
			remoteIds: [own],
			ownTasksOnly: true,
		});
		const outcome = await handle.ready;
		handle.release();
		expect(harness.requests.slice(beforeParents).flatMap(includeIds)).toEqual([own]);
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
