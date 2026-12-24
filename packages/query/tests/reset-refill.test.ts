import { setPremiumFlag } from 'rxdb-premium/plugins/shared';
import { firstValueFrom } from 'rxjs';

import { createEngineHarness, type EngineHarness } from '@wcpos/sync-engine/testing';

import { observeDescribedQueueRows } from '../src/reads/described-queue-rows';
import { REJECTED_QUEUE_STATUSES } from '../src/reads/queue-rows';
import { refreshRecordByWooId } from '../src/record-readers/refresh-records';
import {
	resetCollectionsAndRefill,
	resetRefillRequirements,
	runResetRefill,
} from '../src/requirement-bridge';
import { createEngineDatabase, createFakeEngine, engineOrder } from '../src/testing';

import type { RxDatabase } from 'rxdb';

setPremiumFlag();

/**
 * The refill half of the reset funnel re-arms each collection's normal filling
 * policy: greedy references and the product browse window seed immediately;
 * customers resume on-demand + idle trickle, and orders wait for view demand
 * or their periodic window lane.
 */
describe('runResetRefill seeding', () => {
	let database: RxDatabase;

	beforeEach(async () => {
		database = await createEngineDatabase();
	});

	afterEach(async () => {
		await database.close();
	});

	async function refillSyncCalls(collectionNames: string[]): Promise<(string | undefined)[]> {
		const engine = createFakeEngine(database);
		await runResetRefill(engine as never, collectionNames);
		return engine.syncCalls;
	}

	it('creates no eager demand when orders were reset', async () => {
		const syncCalls = await refillSyncCalls(['orders']);
		expect(syncCalls).toEqual(['scheduler-drain']);
	});

	it('seeds the product browse window when products were reset', async () => {
		const syncCalls = await refillSyncCalls(['variations', 'products']);
		expect(syncCalls).toEqual(['product-browse-window-seed', 'scheduler-drain']);
	});

	it('seeds the product browse window for a standalone variations reset', async () => {
		// The Health page can reset variations alone; without the seed the drain would
		// have no work that re-downloads the cleared collection.
		const syncCalls = await refillSyncCalls(['variations']);
		expect(syncCalls).toEqual(['product-browse-window-seed', 'scheduler-drain']);
	});

	// NOT the `reference-seed` maintenance lane: that lane gates on local residents (#952),
	// and a reset has just emptied the collection, so the lane would skip the very refill it
	// was asked for. The refill declares a forced refresh requirement instead.
	it('refills a reset reference collection through a forced refresh, not the reference-seed lane', async () => {
		const engine = createFakeEngine(database);
		await runResetRefill(engine as never, ['products/categories']);

		expect(engine.syncCalls).toEqual(['scheduler-drain']);
		expect(engine.requireCalls).toEqual([
			{
				id: 'categories:collection-reset',
				collection: 'categories',
				kind: 'refresh',
				forceRefresh: true,
				priority: 1000,
			},
		]);
	});

	it('creates no eager lane demand when customers were reset', async () => {
		const syncCalls = await refillSyncCalls(['customers']);
		expect(syncCalls).toEqual(['scheduler-drain']);
	});

	it('keeps tax refill binding-independent and relies on reset-cleared engine dedupe', () => {
		expect(resetRefillRequirements(['taxes'])).toEqual([
			{
				id: 'taxRates:collection-reset',
				collection: 'taxRates',
				kind: 'refresh',
				priority: 1000,
			},
		]);
	});
});

it('forces the history walk when refunds are reset', () => {
	expect(resetRefillRequirements(['refunds'])).toEqual([
		{
			id: 'refunds:collection-reset',
			collection: 'refunds',
			kind: 'refresh',
			forceRefresh: true,
			priority: 1000,
		},
	]);
});

describe('resetCollectionsAndRefill', () => {
	let database: RxDatabase;

	beforeEach(async () => {
		database = await createEngineDatabase();
	});

	afterEach(async () => {
		await database.close();
	});

	it('awaits variations then products before starting refill', async () => {
		const engine = createFakeEngine(database);
		const events: string[] = [];
		jest.spyOn(engine.scope, 'resetCollection').mockImplementation(async (name) => {
			events.push(`reset:${name}`);
			await Promise.resolve();
			events.push(`done:${name}`);
			return 'reset';
		});
		const sync = engine.sync.bind(engine);
		jest.spyOn(engine, 'sync').mockImplementation(async (reason) => {
			events.push(`sync:${reason}`);
			return sync(reason);
		});

		await expect(
			resetCollectionsAndRefill(engine, 'products', { confirmDestroyQueue: true })
		).resolves.toBe('reset');
		expect(engine.scope.resetCollection).toHaveBeenNthCalledWith(1, 'variations', {
			confirmDestroyQueue: true,
		});
		expect(engine.scope.resetCollection).toHaveBeenNthCalledWith(2, 'products', {
			confirmDestroyQueue: true,
		});
		expect(events).toEqual([
			'reset:variations',
			'done:variations',
			'reset:products',
			'done:products',
			'sync:product-browse-window-seed',
			'sync:scheduler-drain',
		]);
	});

	it.each(['categories', 'tags', 'brands', 'taxRates', 'coupons', 'refunds'] as const)(
		'maps %s to its legacy refill name',
		async (name) => {
			const engine = createFakeEngine(database);
			jest.spyOn(engine.scope, 'resetCollection').mockResolvedValue('reset');
			await expect(resetCollectionsAndRefill(engine, name)).resolves.toBe('reset');
			expect(engine.scope.resetCollection).toHaveBeenCalledTimes(1);
			expect(engine.scope.resetCollection).toHaveBeenCalledWith(name, {});
			expect(engine.requireCalls).toEqual([
				{
					id: `${name}:collection-reset`,
					collection: name,
					kind: 'refresh',
					priority: 1000,
					...(name === 'taxRates' ? {} : { forceRefresh: true }),
				},
			]);
			expect(engine.syncCalls).toEqual(['scheduler-drain']);
		}
	);

	it('refills a standalone variations reset without resetting products', async () => {
		const engine = createFakeEngine(database);
		jest.spyOn(engine.scope, 'resetCollection').mockResolvedValue('reset');
		await resetCollectionsAndRefill(engine, 'variations');
		expect(engine.scope.resetCollection).toHaveBeenCalledTimes(1);
		expect(engine.scope.resetCollection).toHaveBeenCalledWith('variations', {});
		expect(engine.syncCalls).toEqual(['product-browse-window-seed', 'scheduler-drain']);
	});

	it.each([undefined, false])(
		'does not implicitly confirm queue destruction (%s)',
		async (confirmDestroyQueue) => {
			const engine = createFakeEngine(database);
			jest.spyOn(engine.scope, 'resetCollection').mockResolvedValue('needs-confirmation');
			await expect(
				resetCollectionsAndRefill(engine, 'products', { confirmDestroyQueue })
			).resolves.toBe('needs-confirmation');
			expect(engine.scope.resetCollection).toHaveBeenCalledTimes(1);
			expect(engine.scope.resetCollection).toHaveBeenCalledWith('variations', {
				confirmDestroyQueue,
			});
			expect(engine.requireCalls).toEqual([]);
			expect(engine.syncCalls).toEqual([]);
		}
	);

	it('does not refill if the second reset needs confirmation', async () => {
		const engine = createFakeEngine(database);
		jest
			.spyOn(engine.scope, 'resetCollection')
			.mockResolvedValueOnce('reset')
			.mockResolvedValueOnce('needs-confirmation');
		await expect(resetCollectionsAndRefill(engine, 'products')).resolves.toBe('needs-confirmation');
		expect(engine.syncCalls).toEqual([]);
		expect(engine.requireCalls).toEqual([]);
	});

	it('propagates a reset failure without resetting more collections or refilling', async () => {
		const engine = createFakeEngine(database);
		const error = new Error('reset failed');
		jest.spyOn(engine.scope, 'resetCollection').mockRejectedValue(error);
		await expect(resetCollectionsAndRefill(engine, 'products')).rejects.toBe(error);
		expect(engine.scope.resetCollection).toHaveBeenCalledTimes(1);
		expect(engine.syncCalls).toEqual([]);
		expect(engine.requireCalls).toEqual([]);
	});

	it('propagates a refill failure', async () => {
		const engine = createFakeEngine(database);
		const error = new Error('refill failed');
		jest.spyOn(engine.scope, 'resetCollection').mockResolvedValue('reset');
		jest.spyOn(engine, 'sync').mockRejectedValue(error);
		await expect(resetCollectionsAndRefill(engine, 'products')).rejects.toBe(error);
	});
});

describe('clearing orders with the sync engine', () => {
	const site = 'https://clear.example.test';
	const uuid = '11111111-1111-4111-8111-111111111111';
	let harness: EngineHarness;

	beforeEach(async () => {
		harness = createEngineHarness({
			site,
			identity: { site, storeId: 7, cashierId: crypto.randomUUID() },
			fetch: async (url) => {
				const { pathname, searchParams } = new URL(url);
				if (!pathname.endsWith('/orders') || searchParams.get('include') !== '101') {
					throw new TypeError('offline');
				}
				const orders = [
					{
						id: 101,
						status: 'processing',
						total: '24.00',
						date_modified_gmt: '2026-07-10T00:00:00',
						meta_data: [{ key: '_woocommerce_pos_uuid', value: uuid }],
					},
				];
				return {
					ok: true,
					status: 200,
					headers: new Headers(),
					text: async () => JSON.stringify(orders),
					json: async () => orders,
				} as Response;
			},
			awaitReady: false,
		});
		await harness.engine.ready;
	});

	afterEach(async () => {
		await harness.dispose();
	});

	it('R2: keeps an order with unsent work and downloads its unstamped refund again', async () => {
		const order = engineOrder({ uuid, id: 101, total: '12.00', cost_of_goods_sold: '3.00' });
		order.local = { dirty: true, pendingMutationIds: [] };
		const refund = {
			uuid: 'woo-refund:30',
			remoteId: '30',
			sessionId: '',
			payload: {
				id: 30,
				parent_id: 101,
				date_created_gmt: '2026-07-10T00:00:00',
				meta_data: [],
			},
			sync: { revision: '1', partial: false, source: 'woo-rest' },
			local: { dirty: false, pendingMutationIds: [] },
		};
		await harness.dispose();
		let removedBeforeRefresh = false;
		harness = await createEngineHarness({
			site,
			identity: harness.identity,
			fetch: async (url) => {
				if (!new URL(url).pathname.endsWith('/refunds')) throw new TypeError('offline');
				removedBeforeRefresh = !(await harness.collection('refunds').findOne(refund.uuid).exec());
				return {
					ok: true,
					status: 200,
					headers: new Headers(),
					text: async () => JSON.stringify([refund.payload]),
					json: async () => [refund.payload],
				} as Response;
			},
		});
		await harness.collection('orders').insert(order);
		await harness.collection('refunds').insert(refund);

		const requirements = jest.spyOn(harness.engine, 'require');
		await resetCollectionsAndRefill(harness.engine, 'orders', { confirmDestroyQueue: true });
		const refresh = requirements.mock.calls.findIndex(([req]) => req.collection === 'refunds');
		await requirements.mock.results[refresh].value.ready;
		expect(removedBeforeRefresh).toBe(true);
		const kept = await harness.collection('orders').findOne(uuid).exec();
		expect(kept?.toJSON().payload).toEqual(order.payload);
		expect(kept?.toJSON().local).toEqual(order.local);
		const restored = await harness.collection('refunds').findOne(refund.uuid).exec();
		expect(restored?.toJSON()).toMatchObject({ sessionId: '', payload: refund.payload });
	});

	it('R3: clears a synced order and downloads it again', async () => {
		await harness.collection('orders').insert(engineOrder({ uuid, id: 101, total: '12.00' }));
		await resetCollectionsAndRefill(harness.engine, 'orders', { confirmDestroyQueue: true });
		expect(await harness.collection('orders').findOne(uuid).exec()).toBeNull();

		await refreshRecordByWooId(harness.engine, {
			id: 'refresh-order-101',
			collection: 'orders',
			wooId: 101,
		});
		const downloaded = await harness.collection('orders').findOne(uuid).exec();
		expect(downloaded?.toJSON()).toMatchObject({ remoteId: '101', payload: { total: '24.00' } });
	});

	it('R4: keeps a refused sale listed, and it can be discarded', async () => {
		const order = engineOrder({ uuid, total: '12.00' });
		await harness.collection('orders').insert(order);
		const mutationId = 'orders-rejected';
		await harness.collection('recordMutations').insert({
			mutationId,
			collectionName: 'orders',
			recordId: uuid,
			operation: 'create',
			queuedAt: '2026-07-10T00:00:00Z',
			payload: order.payload,
			status: 'rejected',
			rejectedStatus: 400,
			rejectedReason: 'rest_invalid_param',
		});

		await resetCollectionsAndRefill(harness.engine, 'orders', { confirmDestroyQueue: true });
		const rows = await firstValueFrom(
			observeDescribedQueueRows(harness.engine, { statuses: REJECTED_QUEUE_STATUSES })
		);
		expect(rows).toMatchObject([
			{ mutationId, recordId: uuid, residentRead: 'ok', discard: 'destroys-record' },
		]);

		await harness.engine.resolveConflict(mutationId, 'discard');
		expect(await harness.collection('recordMutations').findOne(mutationId).exec()).toBeNull();
		expect(await harness.collection('orders').findOne(uuid).exec()).toBeNull();
	});
});
