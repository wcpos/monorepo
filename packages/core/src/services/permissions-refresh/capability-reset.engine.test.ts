/** @jest-environment node */
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';

import { resetCashierCollections, scopeHoldsField } from '@wcpos/query';
import { refreshRecordByWooId } from '@wcpos/query/record-readers';
import type { QueuedMutation } from '@wcpos/sync-core';
import { createFakeWriteServer } from '@wcpos/sync-core/testing';
import { MUTATION_QUEUE_RXDB_COLLECTION } from '@wcpos/sync-engine';
import {
	createEngineHarness,
	type EngineHarness,
	memoryEngineStorage,
} from '@wcpos/sync-engine/testing';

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

describe('the shipped contact row through the engine', () => {
	const collections = ['customers', 'orders'] as const;
	const customer = '55555555-5555-4555-8555-555555555555';
	const sale = '66666666-6666-4666-8666-666666666666';
	const address = { first_name: 'Pat', city: 'Leeds', postcode: 'LS1', country: 'GB' };
	const details = {
		email: 'pat@example.test',
		phone: '5550100',
		company: 'Coffee',
		address_1: '12 High Street',
		address_2: 'Unit 3',
	};
	const revision = 'sha256:original';
	const date = '2026-12-08T00:00:00';
	let harness: EngineHarness;
	let storage: ReturnType<typeof memoryEngineStorage>;
	let server: ReturnType<typeof createFakeWriteServer>;
	let allowed: boolean;
	let scopeId: string;

	const reset = () =>
		resetCashierCollections(
			harness.engine,
			CAPABILITY_RESETS.view_woocommerce_pos_customer_details.targets,
			{ scopeId, withheld: new Set() }
		);
	const demandCustomer = async () => {
		expect(
			await refreshRecordByWooId(harness.engine, {
				id: 'contact:customer',
				collection: 'customers',
				wooId: 7,
			})
		).toBe(true);
	};

	beforeEach(async () => {
		allowed = true;
		storage = memoryEngineStorage();
		server = createFakeWriteServer();
		harness = await createEngineHarness({
			storage,
			startAtMs: Date.parse('2026-12-09T00:00:00Z'),
			fetch: async (url, init) => {
				const { pathname } = new URL(url);
				if (pathname.includes('/push/')) return server.fetch(url, init);
				const fields = {
					billing: { ...address, ...(allowed ? details : {}) },
					date_modified_gmt: date,
					_rxdb_revision: revision,
				};
				if (pathname.endsWith('/customers'))
					return Response.json([
						{ ...fields, id: 7, meta_data: [{ key: '_woocommerce_pos_uuid', value: customer }] },
					]);
				if (pathname.endsWith('/orders'))
					return Response.json([
						{
							...fields,
							id: 42,
							status: 'processing',
							total: '6.42',
							date_created_gmt: date,
							meta_data: [{ key: '_woocommerce_pos_uuid', value: sale }],
						},
					]);
				return Response.json([]);
			},
		});
		scopeId = (await harness.engine.whenActive()).scopeId;
		await harness.engine.sync('order-window-seed');
		await harness.engine.sync('scheduler-drain');
		await demandCustomer();
	});

	afterEach(async () => {
		await createEngineHarness.disposeTrackedEngines();
	});

	async function expectContacts(present: boolean) {
		for (const collection of collections) {
			const rows = await harness.collection(collection).find().exec();
			expect(rows).toHaveLength(1);
			expect(rows[0].toJSON()).toMatchObject({
				payload: { billing: present ? { ...address, ...details } : address },
			});
			if (!present)
				for (const field of Object.keys(details))
					expect(rows[0].toJSON()).not.toHaveProperty(`payload.billing.${field}`);
			expect(
				await scopeHoldsField(harness.engine, collection, 'billing.email', scopeId, {
					syncedOnly: true,
				})
			).toBe(present);
		}
	}

	it('D5: a loss clears the contact details of a sent customer and order, reload included', async () => {
		await expectContacts(true);
		allowed = false;
		await reset();
		for (const collection of collections)
			for (const row of await harness.collection(collection).find().exec())
				for (const field of Object.keys(details))
					expect(row.toJSON()).not.toHaveProperty(`payload.billing.${field}`);
		await demandCustomer();
		await expectContacts(false);
		const { identity } = harness;
		await harness.dispose();
		harness = await createEngineHarness({ storage, identity, connectivity: 'offline' });
		await expectContacts(false);
		expect(
			harness.requests.filter(({ path }) => path.endsWith('/customers') || path.endsWith('/orders'))
		).toHaveLength(0);
	});

	it('D6: a gain brings them back', async () => {
		allowed = false;
		await reset();
		await demandCustomer();
		await expectContacts(false);
		allowed = true;
		await reset();
		await demandCustomer();
		await expectContacts(true);
	});

	it('D7: an email and phone typed and not sent survive the loss and reach the server', async () => {
		const { engine } = harness;
		harness.connectivity.set('offline');
		await harness.seed('orders', [
			{
				...order,
				status: 'pending',
				payload: {
					status: 'pending',
					meta_data: order.payload.meta_data,
				},
			},
		]);
		const writes = [
			{ collection: 'orders', recordId: ORDER, operation: 'create', id: null },
			{ collection: 'orders', recordId: sale, operation: 'update', id: 42 },
			{ collection: 'customers', recordId: customer, operation: 'update', id: 7 },
		] as const;
		const queue = harness.collection<QueuedMutation>(MUTATION_QUEUE_RXDB_COLLECTION);
		const queued = [];
		for (const { collection, recordId, operation, id } of writes) {
			const row = (await harness
				.collection<{ payload: Record<string, unknown> }>(collection)
				.findOne(recordId)
				.exec())!;
			const original = row.toJSON().payload;
			if (id !== null) server.seed(recordId, { id, revision, collection, payload: original });
			else expect(row.toJSON()).toMatchObject({ remoteId: null });
			const billing = { email: `typed-${id}@example.test`, phone: `5550${id ?? 99}` };
			const payload = { ...original, billing: { ...address, ...details, ...billing } };
			await row.incrementalPatch({ payload });
			const { mutationId } = await engine.write({ collection, recordId, operation, payload });
			const before = (await queue.findOne(mutationId).exec())!.toJSON();
			expect(before.attempts ?? 0).toBe(0);
			expect(before.payload).toMatchObject({ billing });
			queued.push({ collection, recordId, billing, mutationId, payload: before.payload });
		}
		allowed = false;
		await reset();
		for (const { collection, recordId, billing, mutationId, payload } of queued) {
			const row = await harness.collection(collection).findOne(recordId).exec();
			expect(row?.toJSON()).toMatchObject({ payload: { billing } });
			const after = (await queue.findOne(mutationId).exec())!.toJSON();
			expect(after.payload).toEqual(payload);
			expect(after.attempts ?? 0).toBe(0);
		}
		for (const collection of collections) {
			expect(
				await scopeHoldsField(engine, collection, 'billing.email', scopeId, { syncedOnly: true })
			).toBe(false);
			expect(await scopeHoldsField(engine, collection, 'billing.email', scopeId)).toBe(true);
		}
		harness.connectivity.set('online');
		await expect(engine.sync('write-drain')).resolves.toMatchObject({ pushed: 3 });
		expect(server.received).toHaveLength(3);
		for (const { recordId, billing } of queued)
			expect(server.received.find((body) => body.recordId === recordId)?.payload).toMatchObject({
				billing,
			});
	});
});
