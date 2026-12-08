/** @jest-environment node */
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';

import { MUTATION_QUEUE_RXDB_COLLECTION } from '@wcpos/sync-engine';
import { createEngineHarness, type EngineHarness } from '@wcpos/sync-engine/testing';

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
