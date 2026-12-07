/**
 * A pull's adoption is dated when its document was READ (`requestedAt`), not when the write lands.
 * A mirrored money answer is a stamp, not an adoption, so a read sent before the answer can still
 * land after the mirror; dated at the landing it would certify the pre-answer copy as holding the
 * answer (`residentHoldsAnswer`, the receipt's barrier) and refuse the refresh sent after it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';

import { withOrderColumns } from '@wcpos/sync-core';

import { createEngineHarness } from '../testing';
import { materializeLocalOnly } from '../materialization/record-materialization';
import { EngineOrderRepository } from './engine-order-repository';
import { createOrderRevisionDoor, residentRevision } from './order-revision';

setPremiumFlag();
let sequence = 0;
afterEach(() => createEngineHarness.disposeTrackedEngines());

const UUID = '00000000-0000-4000-8000-000000115547';
const order = (status: string, revision: string) => {
	const document = materializeLocalOnly({
		id: 115547,
		status,
		total: '25.000000',
		meta_data: [{ key: '_woocommerce_pos_uuid', value: UUID }],
	} as never).storedDocument;
	return { ...document, sync: { ...document.sync, revision } };
};
const created = () => {
	const document = order('pending', 'r1');
	return { ...document, sync: { ...document.sync, adopted: { revision: 'r1', at: 100 } } };
};

async function harness() {
	const h = await createEngineHarness({
		site: 'https://stale-pull.test',
		identity: { site: 'https://stale-pull.test', storeId: 1, cashierId: `c-${++sequence}` },
	});
	const scope = await h.engine.whenActive();
	const repo = new EngineOrderRepository(scope.database.collections as never);
	const orders = h.collection<ReturnType<typeof order>>('orders');
	await orders.insert(withOrderColumns(created()));
	const door = createOrderRevisionDoor({
		resolveDatabase: async () => scope.database as never,
		require: () => {
			throw new Error('unused');
		},
	});
	const read = async () => (await orders.findOne(UUID).exec())!.toJSON();
	return { repo, orders, door, read };
}

describe('a pull is adopted as of its request', () => {
	it('a pull sent before the money answer, landing after the mirror, neither holds the answer nor refuses the refresh', async () => {
		const h = await harness();
		const listRequestedAt = 1_000; // an ordinary list pull goes out
		const answeredAt = 2_000; // the paying answer arrives; the poster mirrors it and stamps r2
		const resident = await h.orders.findOne(UUID).exec();
		await resident!.incrementalModify((current: any) => ({
			...current,
			payload: { ...current.payload, status: 'processing' },
		}));
		await h.door.stamp(UUID, 'r2', answeredAt);
		const refreshRequestedAt = 3_000; // the poster's post-answer refresh goes out

		// The list's pre-answer copy lands first.
		await h.repo.upsertMany([order('pending', 'r1')], {
			source: 'pull',
			requestedAt: listRequestedAt,
		});
		expect(residentRevision(await h.read()).holdsDocument(answeredAt)).toBe(false);

		// The refresh's paid copy lands after it, and is adopted.
		const applied = await h.repo.upsertMany([order('processing', 'r2')], {
			source: 'pull',
			requestedAt: refreshRequestedAt,
		});
		expect(applied).toHaveLength(1);
		expect((await h.read()).payload.status).toBe('processing');
		expect(residentRevision(await h.read()).holdsDocument(answeredAt)).toBe(true);
	});

	it('two pulls sent A then B that land B then A: A is refused', async () => {
		const h = await harness();
		const b = await h.repo.upsertMany([order('processing', 'r2')], {
			source: 'pull',
			requestedAt: 2_000,
		});
		expect(b).toHaveLength(1);
		expect((await h.read()).sync).toMatchObject({ adopted: { revision: 'r2', at: 2_000 } });
		const a = await h.repo.upsertMany([order('on-hold', 'r1b')], {
			source: 'pull',
			requestedAt: 1_000,
		});
		expect(a).toEqual([]);
		expect((await h.read()).payload.status).toBe('processing');
	});

	it.each([
		{ name: 'an ack', context: { source: 'ack', mutationId: 'm', recordId: UUID } as const },
		{ name: 'a write with no ingestion context', context: undefined },
	])('$name is still adopted as of its write', async ({ context }) => {
		const h = await harness();
		const before = Date.now();
		expect(await h.repo.upsertMany([order('processing', 'r2')], context)).toHaveLength(1);
		const { adopted } = residentRevision(await h.read());
		expect(adopted?.revision).toBe('r2');
		expect(adopted!.at).toBeGreaterThanOrEqual(before);
		expect(adopted!.at).toBeLessThanOrEqual(Date.now());
	});
});
