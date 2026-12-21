/** @jest-environment node */
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';

import { resetCashierCollections } from '@wcpos/query';
import { MUTATION_QUEUE_RXDB_COLLECTION } from '@wcpos/sync-engine';
import { createEngineHarness, type EngineHarness } from '@wcpos/sync-engine/testing';

import { CAPABILITY_RESETS } from '../../contexts/permissions/capability-resets';
import { COST_FIELD } from '../../screens/main/contexts/withheld-fields';

setPremiumFlag();

const ORDER = '11111111-1111-4111-8111-111111111111';
const PRODUCT = '22222222-2222-4222-8222-222222222222';
const VARIATION = '33333333-3333-4333-8333-333333333333';
// The set the reset passes for a cashier without cost; the real key, not a literal.
const withheld = new Set([COST_FIELD]);

const order = {
	uuid: ORDER,
	remoteId: null,
	remoteKey: '',
	posUserId: '42',
	posStoreId: '7',
	number: '',
	dateCreatedGmt: '2026-12-08T00:00:00',
	status: 'pos-open',
	total: '6.42',
	customerId: 0,
	payload: {
		status: 'pos-open',
		[COST_FIELD]: { total_value: 6.42 },
		line_items: [{ name: 'Coffee', quantity: 2, [COST_FIELD]: { value: 3.21, total_value: 6.42 } }],
		meta_data: [{ key: '_woocommerce_pos_uuid', value: ORDER }],
	},
	sync: { revision: '', partial: false, source: 'skeleton' },
	local: { dirty: true, pendingMutationIds: [] },
};

const product = {
	uuid: PRODUCT,
	remoteId: '1',
	remoteKey: '1',
	sortName: 'coffee',
	price: 3,
	stockStatus: 'instock',
	type: 'variable',
	categoryIds: [],
	tagIds: [],
	brandIds: [],
	onSale: false,
	featured: false,
	stockQuantity: null,
	payload: { id: 1, name: 'Coffee', [COST_FIELD]: { value: 3.21 } },
	sync: { revision: '', partial: false, source: 'woo-rest' },
	local: { dirty: true, pendingMutationIds: [] },
};

const variation = {
	uuid: VARIATION,
	remoteId: '2',
	remoteKey: '2',
	sortName: 'coffee large',
	parentRemoteId: '1',
	parentRemoteKey: '1',
	price: 3,
	stockStatus: 'instock',
	attributes: [],
	stockQuantity: null,
	payload: { id: 2, parent_id: 1, name: 'Coffee large', [COST_FIELD]: { value: 3.21 } },
	sync: { revision: '', partial: false, source: 'woo-rest' },
	local: { dirty: true, pendingMutationIds: [] },
};

function carries(value: unknown, key: string): boolean {
	if (value === null || typeof value !== 'object') return false;
	if (Array.isArray(value)) return value.some((item) => carries(item, key));
	return Object.entries(value).some(([name, item]) => name === key || carries(item, key));
}

describe('capability reset through the engine', () => {
	let harness: EngineHarness;
	beforeEach(async () => {
		harness = await createEngineHarness({ connectivity: 'offline' });
	});
	afterEach(async () => {
		await createEngineHarness.disposeTrackedEngines();
	});
	async function row(name: string, id: string) {
		const { database } = await harness.engine.whenActive();
		return (await database.collections[name].findOne(id).exec())?.toJSON();
	}

	it('restore keeps local work through real schemas with the cost key withheld', async () => {
		await harness.seed('orders', [order]);
		await harness.seed('products', [product]);
		await harness.seed('variations', [variation]);
		const { mutationId } = await harness.engine.write({
			collection: 'orders',
			operation: 'create',
			recordId: ORDER,
			payload: order.payload,
		});
		expect(
			carries((await row(MUTATION_QUEUE_RXDB_COLLECTION, mutationId)).payload, COST_FIELD)
		).toBe(true);

		const active = await harness.engine.whenActive();
		for (const name of ['variations', 'products', 'orders'] as const)
			await expect(
				harness.engine.scope.resetCollection(name, {
					expectScopeId: active.scopeId,
					keepLocalWork: { withheld },
				})
			).resolves.toBe('reset');

		const kept = {
			order: await row('orders', ORDER),
			product: await row('products', PRODUCT),
			variation: await row('variations', VARIATION),
		};
		expect(kept.order).toMatchObject({ remoteId: null, posUserId: '42', status: 'pos-open' });
		expect(kept.order.payload.line_items).toEqual([{ name: 'Coffee', quantity: 2 }]);
		expect(kept.product.payload).toEqual({ id: 1, name: 'Coffee' });
		expect(kept.variation.payload).toEqual({ id: 2, parent_id: 1, name: 'Coffee large' });
		for (const doc of Object.values(kept)) expect(carries(doc, COST_FIELD)).toBe(false);
		const queued = await row(MUTATION_QUEUE_RXDB_COLLECTION, mutationId);
		expect(queued).toBeDefined();
		expect(carries(queued.payload, COST_FIELD)).toBe(false);
	});

	it('the harness rejects a document missing a required column', async () => {
		const { posUserId: _missing, ...incomplete } = order;
		await expect(harness.seed('orders', [incomplete])).rejects.toThrow();
		expect(await row('orders', ORDER)).toBeUndefined();
	});
});

describe('the shipped cost row through the engine', () => {
	const cost = CAPABILITY_RESETS.view_woocommerce_pos_costs;
	const syncedOrder = '44444444-4444-4444-8444-444444444444';
	let harness: EngineHarness;
	let allowed: boolean;

	beforeEach(async () => {
		allowed = true;
		harness = await createEngineHarness({
			startAtMs: Date.parse('2026-12-09T00:00:00Z'),
			fetch: async (url) => {
				const { pathname } = new URL(url);
				const fields = allowed ? { [COST_FIELD]: { total_value: 3.21 } } : {};
				const date = '2026-12-08T00:00:00';
				if (pathname.endsWith('/products'))
					return Response.json([
						{
							id: 1,
							name: 'Coffee',
							date_modified_gmt: date,
							meta_data: [{ key: '_woocommerce_pos_uuid', value: PRODUCT }],
							...fields,
						},
					]);
				if (pathname.endsWith('/orders'))
					return Response.json([
						{
							id: 42,
							status: 'processing',
							total: '6.42',
							date_created_gmt: date,
							date_modified_gmt: date,
							refunds: [{ id: 43 }],
							meta_data: [{ key: '_woocommerce_pos_uuid', value: syncedOrder }],
							...fields,
						},
					]);
				if (pathname.endsWith('/refunds'))
					return Response.json([
						{
							id: 43,
							parent_id: 42,
							amount: '3.21',
							date_created_gmt: date,
							meta_data: [{ key: '_wcpos_session', value: 'B' }],
							...fields,
						},
					]);
				return Response.json([]);
			},
		});
	});

	afterEach(async () => {
		await createEngineHarness.disposeTrackedEngines();
	});

	it('C6: a loss drops the cost of synced rows and a gain pulls it back', async () => {
		const { scopeId } = await harness.engine.whenActive();
		for (const granted of [true, false, true]) {
			allowed = granted;
			await resetCashierCollections(harness.engine, cost.targets, {
				scopeId,
				withheld: new Set(allowed ? [] : cost.withheld),
			});
			for (const [collection, id] of Object.entries({ products: 1, orders: 42, refunds: 43 })) {
				const doc = await harness.collection(collection).findOne().exec();
				expect(doc?.toJSON()).toMatchObject({ payload: { id } });
				expect(carries(doc?.toJSON(), COST_FIELD)).toBe(allowed);
			}
		}
	});

	it('C7: unsent work survives the reset', async () => {
		await harness.seed('orders', [order]);
		const { mutationId } = await harness.engine.write({
			collection: 'orders',
			operation: 'create',
			recordId: ORDER,
			payload: order.payload,
		});
		allowed = false;
		const { scopeId } = await harness.engine.whenActive();
		await resetCashierCollections(harness.engine, cost.targets, {
			scopeId,
			withheld: new Set(cost.withheld),
		});
		const sale = await harness.collection('orders').findOne(ORDER).exec();
		expect(sale?.toJSON()).toMatchObject({ remoteId: null, status: 'pos-open' });
		expect(carries(sale?.toJSON(), COST_FIELD)).toBe(false);
		const queued = await harness
			.collection(MUTATION_QUEUE_RXDB_COLLECTION)
			.findOne(mutationId)
			.exec();
		expect(queued?.toJSON()).toMatchObject({ operation: 'create', recordId: ORDER });
		expect(carries(queued?.toJSON(), COST_FIELD)).toBe(false);
	});
});
