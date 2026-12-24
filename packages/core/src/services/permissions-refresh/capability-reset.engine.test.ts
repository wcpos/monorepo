/** @jest-environment node */
import { createRxDatabase, type RxDatabase } from 'rxdb';
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';

import { createContactClearer, resetCashierCollections, scopeHoldsField } from '@wcpos/query';
import { refreshRecordByWooId } from '@wcpos/query/record-readers';
import {
	dropCustomerLink,
	hasWithheldData,
	markWithheldData,
	recordCustomerLink,
	unmarkWithheldData,
} from '@wcpos/query/store-local';
import { readUnreadCustomers } from '@wcpos/query/testing';
import type { OrderDocument, QueuedMutation } from '@wcpos/sync-core';
import { createFakeWriteServer } from '@wcpos/sync-core/testing';
import { MUTATION_QUEUE_RXDB_COLLECTION } from '@wcpos/sync-engine';
import {
	createEngineHarness,
	type EngineHarness,
	memoryEngineStorage,
} from '@wcpos/sync-engine/testing';

import { receiptEmailQueueLiteral } from '../../../../database/src/collections/schemas/receipt-email-queue';
import { type CapabilityResetPlan, createCapabilityResetTrigger } from './capability-reset-trigger';
import {
	CAPABILITY_RESETS,
	heldResetCapabilities,
} from '../../contexts/permissions/capability-resets';
import { COST_FIELD } from '../../screens/main/contexts/withheld-fields';
import { customerLinkIdentity } from '../../screens/main/pos/cart/new-customer-link';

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
	const restricted = 'sha256:restricted';
	const contact = 'view_woocommerce_pos_customer_details';
	let storeDB: RxDatabase;
	let trigger: ReturnType<typeof createCapabilityResetTrigger> | undefined;
	const settle = () => new Promise((resolve) => setTimeout(resolve, 1200));
	const queue = () =>
		harness.collection<QueuedMutation>(MUTATION_QUEUE_RXDB_COLLECTION).find().exec();
	const marked = () => hasWithheldData(storeDB, scopeId, contact);
	const snapshot = () => heldResetCapabilities(allowed ? [contact] : [], { registry: true });
	const link = (id: string) =>
		recordCustomerLink(storeDB, id, {
			customerUuid: customer,
			scopeId,
			identity: customerLinkIdentity(details),
			at: date,
		});
	const date = '2026-12-08T00:00:00';
	let harness: EngineHarness;
	let storage: ReturnType<typeof memoryEngineStorage>;
	let server: ReturnType<typeof createFakeWriteServer>;
	let allowed: boolean;
	let scopeId: string;
	let updateDuringPush: boolean;
	let failCustomerRead: boolean;

	function strip(payload: Record<string, unknown>) {
		const result = { ...payload };
		delete result.email;
		for (const key of ['billing', 'shipping']) {
			if (!result[key]) continue;
			const value = { ...(result[key] as Record<string, unknown>) };
			for (const field of Object.keys(details)) delete value[field];
			result[key] = value;
		}
		return result;
	}

	async function reconcile(confirmed = true, fail = false) {
		trigger?.dispose();
		const logger = { warn: jest.fn() };
		const { engine } = harness;
		const run = jest.fn(async ({ targets, withheld }: CapabilityResetPlan) => {
			if (fail) throw new Error('reset failed');
			await resetCashierCollections(engine, targets, { scopeId, withheld });
		});
		trigger = createCapabilityResetTrigger({
			resets: CAPABILITY_RESETS,
			holds: (collection, field) => scopeHoldsField(engine, collection, field, scopeId),
			reset: run,
			contacts: createContactClearer({ engine, storeDB, scopeId, logger }),
			marks: {
				mark: (key) => markWithheldData(storeDB, scopeId, key),
				unmark: (key) => unmarkWithheldData(storeDB, scopeId, key),
				has: (key) => hasWithheldData(storeDB, scopeId, key),
			},
			logger,
		});
		trigger.observe(snapshot(), confirmed);
		await trigger.idle();
		if (failCustomerRead)
			expect(logger.warn).toHaveBeenCalledWith('Customer refresh failed', expect.anything());
		else if (fail) expect(logger.warn).toHaveBeenCalledTimes(1);
		else expect(logger.warn.mock.calls).toEqual([]);
		return run;
	}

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
		storeDB = await createRxDatabase({
			name: 'contactmarks',
			storage,
			localDocuments: true,
			multiInstance: false,
		});
		await storeDB.addCollections({ receipt_email_queue: { schema: receiptEmailQueueLiteral } });
		updateDuringPush = false;
		failCustomerRead = false;
		server = createFakeWriteServer({
			serialize: (payload) => (allowed ? payload : strip(payload)),
		});
		harness = await createEngineHarness({
			storage,
			startAtMs: Date.parse('2026-12-09T00:00:00Z'),
			fetch: async (url, init) => {
				const { pathname } = new URL(url);
				if (pathname.includes('/push/')) {
					if (updateDuringPush) {
						updateDuringPush = false;
						await harness.engine.write({
							collection: 'orders',
							recordId: ORDER,
							operation: 'update',
							payload: { customer_id: 7 },
						});
					}
					return server.fetch(url, init);
				}
				const fields = {
					billing: { ...address, ...(allowed ? details : {}) },
					date_modified_gmt: date,
					_rxdb_revision: allowed ? revision : restricted,
					shipping: { ...address, ...(allowed ? details : {}) },
				};
				if (pathname.endsWith('/customers') && failCustomerRead)
					return new Response(null, { status: 503 });
				if (pathname.endsWith('/customers'))
					return Response.json([
						{
							...fields,
							...(allowed && { email: details.email }),
							id: 7,
							meta_data: [{ key: '_woocommerce_pos_uuid', value: customer }],
						},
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
		trigger?.dispose();
		trigger = undefined;
		await storeDB.remove();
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
			expect(await scopeHoldsField(harness.engine, collection, 'billing.email', scopeId)).toBe(
				present
			);
		}
	}

	const resident = async (name: string, id: string) =>
		(await harness.collection(name).findOne(id).exec())!.toJSON();

	const customerReads = () => harness.requests.filter(({ path }) => path.endsWith('/customers'));

	it.each([
		['L1', true],
		['L2', false],
	] as const)(
		'%s clears a stored queued address only after confirmed live loss',
		async (_, confirmed) => {
			const emails = storeDB.collections.receipt_email_queue;
			const row = {
				orderId: 42,
				queuedAt: date,
				status: 'pending',
				attempts: 0,
				saveTo: 'billing',
			};
			const stored = await emails.insert({ ...row, localID: 'stored', email: details.email });
			const typed = await emails.insert({ ...row, localID: 'typed', email: 'typed@example.test' });
			const run = await reconcile();
			allowed = false;
			trigger!.observe(snapshot(), confirmed);
			await trigger!.idle();
			expect(run).toHaveBeenCalledTimes(1);
			if (!confirmed) {
				expect(stored.getLatest().toJSON()).toEqual(stored.toJSON());
				trigger!.observe(snapshot(), true);
				await trigger!.idle();
			}
			expect(stored.getLatest().toJSON()).toMatchObject({ email: '', saveTo: '' });
			expect(typed.getLatest().toJSON()).toEqual(typed.toJSON());
		}
	);

	const failedReceipts = async () => {
		const emails = storeDB.collections.receipt_email_queue;
		const row = {
			orderId: 42,
			queuedAt: date,
			status: 'failed',
			attempts: 0,
			saveTo: 'billing',
		};
		const stored = await emails.insert({ ...row, localID: 'stored', email: details.email });
		const typed = await emails.insert({ ...row, localID: 'typed', email: 'typed@example.test' });
		return { stored, typed };
	};

	const listed = async () => {
		const doc = await storeDB.getLocal<{ receipts?: Record<string, string[]> }>('withheld-data');
		return doc?.toJSON(true).data.receipts?.[scopeId] ?? [];
	};

	it('R7 a restart between an unconfirmed reset and the confirmation still empties the address', async () => {
		await reconcile();
		const { stored, typed } = await failedReceipts();
		allowed = false;
		trigger!.observe(snapshot(), false);
		await trigger!.idle();
		expect(await resident('orders', sale)).not.toHaveProperty('payload.billing.email');
		expect(stored.getLatest().toJSON()).toEqual(stored.toJSON());
		await reconcile();
		expect(stored.getLatest().toJSON()).toMatchObject({ email: '', saveTo: '' });
		expect(typed.getLatest().toJSON()).toEqual(typed.toJSON());
	});

	it('R9 a permission that returns before the confirmation keeps the address, also after a restart', async () => {
		await reconcile();
		const { stored } = await failedReceipts();
		allowed = false;
		trigger!.observe(snapshot(), false);
		await trigger!.idle();
		expect(await listed()).toEqual(['stored']);
		allowed = true;
		trigger!.observe(snapshot(), true);
		await trigger!.idle();
		expect(await listed()).toEqual([]);
		expect(stored.getLatest().toJSON()).toEqual(stored.toJSON());
		await reconcile();
		expect(stored.getLatest().toJSON()).toEqual(stored.toJSON());
	});

	it('F1 a clean customer needs only the first start’s read', async () => {
		allowed = false;
		const before = customerReads().length;
		await reconcile();
		await expectContacts(false);
		expect(customerReads()).toHaveLength(before + 1);
		await reconcile();
		expect(customerReads()).toHaveLength(before + 1);
	});

	it('F2 the next start recovers the restricted revision once after a failed read', async () => {
		allowed = false;
		failCustomerRead = true;
		await reconcile();
		await expectContacts(false);
		expect(await resident('customers', customer)).not.toHaveProperty('payload.email');
		expect(await readUnreadCustomers(storeDB, scopeId)).toEqual([customer]);
		failCustomerRead = false;
		const before = customerReads().length;
		await reconcile();
		expect(customerReads()).toHaveLength(before + 1);
		expect(await readUnreadCustomers(storeDB, scopeId)).toEqual([]);
		expect(await resident('customers', customer)).toHaveProperty('sync.revision', restricted);
		await reconcile();
		expect(customerReads()).toHaveLength(before + 1);
	});

	it('F8 a gain clears the unread list with the mark after a full reset', async () => {
		allowed = false;
		failCustomerRead = true;
		await reconcile();
		expect(await readUnreadCustomers(storeDB, scopeId)).toEqual([customer]);
		failCustomerRead = false;
		allowed = true;
		expect(await reconcile()).toHaveBeenCalledTimes(1);
		expect(await marked()).toBe(false);
		expect(await readUnreadCustomers(storeDB, scopeId)).toEqual([]);
	});

	it('E1 clears sent contacts in place without touching order stamps, local state or the queue', async () => {
		const before = [await resident('customers', customer), await resident('orders', sale)];
		const requests = harness.requests.length;
		allowed = false;
		expect(await reconcile()).not.toHaveBeenCalled();
		expect(await marked()).toBe(true);
		await expectContacts(false);
		const after = [await resident('customers', customer), await resident('orders', sale)];
		expect(after[0]).not.toHaveProperty('payload.email');
		expect(after[1].sync).toEqual(before[1].sync);
		for (const [i, doc] of after.entries()) {
			expect(doc.local).toEqual(before[i].local);
			expect(doc).toHaveProperty('payload.shipping', address);
		}
		expect(await queue()).toHaveLength(0);
		expect(harness.requests.slice(requests).some(({ path }) => path.endsWith('/orders'))).toBe(
			false
		);
	});

	it('E2 clearing makes no store write even after draining', async () => {
		allowed = false;
		await reconcile();
		await harness.engine.sync('write-drain');
		expect(server.received).toHaveLength(0);
	});

	it('E3 offline start with an unconfirmed stored list leaves contacts alone', async () => {
		allowed = false;
		harness.connectivity.set('offline');
		expect(await reconcile(false)).not.toHaveBeenCalled();
		await expectContacts(true);
		expect(await marked()).toBe(true);
	});

	it.each([
		['E4', false],
		['E5', true],
	] as const)(
		'%s a gain between starts restores unchanged records (failed reset %s)',
		async (_, fail) => {
			allowed = false;
			await reconcile();
			await expectContacts(false);
			allowed = true;
			expect(await reconcile(false)).not.toHaveBeenCalled();
			expect(await marked()).toBe(true);
			expect(await reconcile(true, fail)).toHaveBeenCalledTimes(1);
			if (fail) {
				expect(await marked()).toBe(true);
				expect(await reconcile()).toHaveBeenCalledTimes(1);
			}
			expect(await marked()).toBe(false);
			// The engine's idle lane repopulates customers automatically after a reset.
			await harness.engine.sync('customer-trickle');
			await expectContacts(true);
			expect(await reconcile()).not.toHaveBeenCalled();
		}
	);

	it('E6 a linked order waits for its own link to drop', async () => {
		await link(sale);
		allowed = false;
		await reconcile();
		expect(await resident('orders', sale)).toHaveProperty('payload.billing.email', details.email);
		await dropCustomerLink(storeDB, sale, date);
		await settle();
		await expectContacts(false);
	});

	const edit = (collection: 'customers' | 'orders', recordId: string) =>
		harness.engine.write({
			collection,
			recordId,
			operation: 'update',
			payload: { first_name: 'Lee' },
		});

	it('R8 an unsent edit that the reset sends still lets the address go', async () => {
		await reconcile();
		const { stored, typed } = await failedReceipts();
		harness.connectivity.set('offline');
		server.seed(sale, {
			id: 42,
			revision,
			collection: 'orders',
			payload: (await resident('orders', sale)).payload as Record<string, unknown>,
		});
		await edit('orders', sale);
		expect(await queue()).toHaveLength(1);
		allowed = false;
		harness.connectivity.set('online');
		trigger!.observe(snapshot(), true);
		await trigger!.idle();
		expect(await queue()).toHaveLength(0);
		expect(server.received).toHaveLength(1);
		expect(stored.getLatest().toJSON()).toMatchObject({ email: '', saveTo: '' });
		expect(typed.getLatest().toJSON()).toEqual(typed.toJSON());
	});

	it('H4 discarding a rejected edit after a gain restores the same-revision order email', async () => {
		const { engine } = harness;
		expect(await resident('orders', sale)).toHaveProperty('payload.billing.email', details.email);
		allowed = false;
		expect(await reconcile()).not.toHaveBeenCalled();
		expect(await resident('orders', sale)).not.toHaveProperty('payload.billing.email');
		server.script(() => ({ kind: 'invalid_param' }));
		const { mutationId } = await edit('orders', sale);
		await engine.sync('write-drain');
		expect((await queue()).map((row) => row.toJSON())).toMatchObject([
			{ mutationId, recordId: sale, status: 'rejected' },
		]);

		allowed = true;
		expect(await reconcile()).toHaveBeenCalledTimes(1);
		expect((await queue()).map((row) => row.toJSON())).toMatchObject([
			{ mutationId, status: 'rejected' },
		]);
		expect(await resident('orders', sale)).toHaveProperty('sync.revision', revision);
		expect(await resident('orders', sale)).not.toHaveProperty('payload.billing.email');
		const before = harness.requests.length;
		await engine.resolveConflict(mutationId, 'discard');
		expect(await queue()).toHaveLength(0);
		expect(harness.requests.slice(before).some(({ path }) => path.endsWith('/orders'))).toBe(true);
		expect(await resident('orders', sale)).toHaveProperty('sync.revision', revision);
		expect(await resident('orders', sale)).toHaveProperty('payload.billing.email', details.email);
	});

	it('E6 an unsent name edit lets the order email go immediately', async () => {
		harness.connectivity.set('offline');
		await edit('orders', sale);
		allowed = false;
		server.seed(sale, { id: 42, revision: restricted, collection: 'orders' });
		await reconcile();
		expect(await resident('orders', sale)).not.toHaveProperty('payload.billing.email');
		harness.connectivity.set('online');
		await expect(harness.engine.sync('write-drain')).resolves.toMatchObject({ pushed: 1 });
		await settle();
		expect(await queue()).toHaveLength(0);
		expect(await resident('orders', sale)).not.toHaveProperty('payload.billing.email');
	});

	it('V1 keeps only the typed order email until its single push', async () => {
		harness.connectivity.set('offline');
		const doc = (await harness.collection<OrderDocument>('orders').findOne(sale).exec())!;
		const original = doc.toJSON().payload;
		server.seed(sale, { id: 42, revision, collection: 'orders', payload: original });
		const billing = { email: 'typed@example.test' };
		await doc.incrementalPatch({
			payload: { ...original, billing: { ...address, ...details, ...billing } },
		});
		await harness.engine.write({
			collection: 'orders',
			recordId: sale,
			operation: 'update',
			payload: { billing },
		});
		allowed = false;
		await reconcile();
		expect(await resident('orders', sale)).toHaveProperty('payload.billing', {
			...address,
			...billing,
		});
		harness.connectivity.set('online');
		await harness.engine.sync('write-drain');
		await settle();
		expect(server.received).toMatchObject([{ recordId: sale, payload: { billing } }]);
		expect(await queue()).toHaveLength(0);
		const after = await resident('orders', sale);
		expect(after.payload).toEqual(strip(after.payload as Record<string, unknown>));
	});

	const conflict = {
		kind: 'conflict',
		current: { id: 42, billing: { ...address, ...details } },
		currentRevision: restricted,
	} as const;

	it.each([
		['V2', 'conflicted', conflict],
		['V3', 'rejected', { kind: 'invalid_param' }],
	] as const)(
		'%s keeps a %s order edit while clearing store contacts',
		async (_, status, fault) => {
			server.script(() => fault);
			const { mutationId } = await edit('orders', sale);
			await harness.engine.sync('write-drain');
			const before = (await queue())[0].toJSON();
			expect(before).toMatchObject({ mutationId, status });
			if (status === 'conflicted') expect(before.conflictDocument).toEqual(conflict.current);
			const pushes = server.received.length;
			allowed = false;
			await reconcile();
			const after = (await queue())[0].toJSON();
			expect(after).toMatchObject({ mutationId, status });
			expect(JSON.stringify(after.payload)).toBe(JSON.stringify(before.payload));
			if (status === 'conflicted') {
				expect(after.conflictDocument).toEqual({ id: 42, billing: address });
			}
			await expectContacts(false);
			expect(server.received).toHaveLength(pushes);
		}
	);

	it('V4 unknown permission leaves unsent edits and the store copy intact', async () => {
		server.script(() => conflict);
		await edit('orders', sale);
		await harness.engine.sync('write-drain');
		harness.connectivity.set('offline');
		await edit('customers', customer);
		const before = await queue();
		expect(before).toHaveLength(2);
		expect(before.map((row) => row.toJSON())).toContainEqual(
			expect.objectContaining({ status: 'conflicted', conflictDocument: conflict.current })
		);
		const orderBefore = await resident('orders', sale);
		const customerBefore = await resident('customers', customer);
		allowed = false;
		await reconcile(false);
		expect(await resident('orders', sale)).toEqual(orderBefore);
		expect(await resident('customers', customer)).toEqual(customerBefore);
		expect((await queue()).map((row) => row.toJSON())).toEqual(before.map((row) => row.toJSON()));
	});

	it('V5 the automatic revert of a refused customer edit gives the next edit the restricted base', async () => {
		server.seed(customer, { id: 7, revision: restricted, collection: 'customers' });
		server.script(() => ({ kind: 'invalid_param' }));
		const { mutationId } = await edit('customers', customer);
		allowed = false;
		await reconcile();
		await expectContacts(false);
		expect(await resident('customers', customer)).not.toHaveProperty('payload.email');
		expect(await readUnreadCustomers(storeDB, scopeId)).toEqual([]);
		await harness.engine.sync('write-drain');
		expect(server.received).toMatchObject([{ mutationId }]);
		await settle();
		expect(await queue()).toHaveLength(0);
		const reverted = await resident('customers', customer);
		expect(reverted).not.toHaveProperty('payload.email');
		expect(reverted).toHaveProperty('sync.revision', restricted);
		expect(await readUnreadCustomers(storeDB, scopeId)).toEqual([]);
		server.script(() => undefined);
		await edit('customers', customer);
		await harness.engine.sync('write-drain');
		expect(server.received[1]).toMatchObject({ recordId: customer, baseRevision: restricted });
	});

	it('F6 a 409 after a failed read sends the same edit again on the store revision', async () => {
		allowed = false;
		failCustomerRead = true;
		server.seed(customer, { id: 7, revision: restricted, collection: 'customers' });
		await reconcile();
		failCustomerRead = false;
		await edit('customers', customer);
		await harness.engine.sync('write-drain');
		expect((await queue())[0].toJSON().status).toBe('conflicted');
		await settle();
		await harness.engine.sync('write-drain');
		expect(server.received.map((row) => row.baseRevision)).toEqual([revision, restricted]);
		expect(server.received[1].payload).toMatchObject({ first_name: 'Lee' });
		expect(server.applied.get(customer)?.revision).not.toBe(restricted);
		expect(await queue()).toHaveLength(0);
		expect(await readUnreadCustomers(storeDB, scopeId)).toEqual([]);
	});

	it('E8 an edit after clearing uses the customer revision for this reader', async () => {
		allowed = false;
		server.seed(customer, { id: 7, revision: restricted, collection: 'customers' });
		await reconcile();
		await expectContacts(false);
		await edit('customers', customer);
		await expect(harness.engine.sync('write-drain')).resolves.toMatchObject({ pushed: 1 });
		expect(server.received).toMatchObject([{ operation: 'update', baseRevision: restricted }]);
		expect(await queue()).toHaveLength(0);
	});

	it('E9 an edit and a void recover stale order revisions without creating another order', async () => {
		await expect(
			harness.engine.adoptOrderSnapshot({
				id: 43,
				status: 'pending',
				date_created_gmt: date,
				date_modified_gmt: date,
				billing: details,
				meta_data: [{ key: '_woocommerce_pos_uuid', value: ORDER }],
				_rxdb_revision: revision,
			})
		).resolves.toBe('applied');
		allowed = false;
		server.seed(sale, { id: 42, revision: restricted, collection: 'orders' });
		server.seed(ORDER, { id: 43, revision: restricted, collection: 'orders' });
		await reconcile();
		for (const id of [sale, ORDER]) {
			expect(await resident('orders', id)).not.toHaveProperty('payload.billing.email');
			expect(await resident('orders', id)).toHaveProperty('sync.revision', revision);
		}
		await edit('orders', sale);
		await harness.engine.write({ collection: 'orders', recordId: ORDER, operation: 'delete' });
		await expect(harness.engine.sync('write-drain')).resolves.toMatchObject({ pushed: 2 });
		expect(await queue()).toHaveLength(0);
		expect(server.received.some((row) => row.operation === 'create')).toBe(false);
		for (const id of [sale, ORDER]) {
			expect(
				server.received.filter((row) => row.recordId === id).map((row) => row.baseRevision)
			).toEqual([revision, restricted]);
		}
		expect(server.applied.has(ORDER)).toBe(false);
		expect(server.applied.get(sale)?.revision).not.toBe(restricted);
	});

	it('E11 cleans an old row without changing its sync or promoted columns', async () => {
		const doc = (await harness.collection('orders').findOne(sale).exec())!;
		const before = doc.toJSON();
		const sync = { ...(before.sync as object), keptFields: ['billing.email'] };
		await doc.incrementalPatch({ sync });
		allowed = false;
		await reconcile();
		expect(await resident('orders', sale)).toEqual({
			...before,
			sync,
			payload: { ...(before.payload as object), billing: address, shipping: address },
		});
	});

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
			expect(await scopeHoldsField(engine, collection, 'billing.email', scopeId)).toBe(true);
		}
		harness.connectivity.set('online');
		await expect(engine.sync('write-drain')).resolves.toMatchObject({ pushed: 3 });
		expect(server.received).toHaveLength(3);
		for (const { recordId, billing } of queued)
			expect(server.received.find((body) => body.recordId === recordId)?.payload).toMatchObject({
				billing,
			});
		for (const { collection, recordId } of queued) {
			const row = (await harness.collection(collection).findOne(recordId).exec())!;
			for (const field of Object.keys(details))
				expect(row.toJSON()).not.toHaveProperty(`payload.billing.${field}`);
			expect(await queue.find({ selector: { recordId } }).exec()).toHaveLength(0);
		}
		const { identity } = harness;
		await harness.dispose();
		harness = await createEngineHarness({ storage, identity, connectivity: 'offline' });
		expect(await reconcile()).toHaveBeenCalledTimes(0);
	});

	describe('a cashier without contact details', () => {
		const billing = { ...address, email: 'typed@example.test' };
		const payload = {
			status: 'pos-open',
			date_created_gmt: date,
			date_modified_gmt: date,
			meta_data: order.payload.meta_data,
			billing,
		};

		beforeEach(async () => {
			allowed = false;
			await reset();
			await demandCustomer();
			await expectContacts(false);
			await harness.seed('orders', [{ ...order, payload }]);
			await harness.engine.write({
				collection: 'orders',
				recordId: ORDER,
				operation: 'create',
				explicit: true,
				payload,
			});
		});

		it('D8a: an email typed and sent by a cashier without the permission is gone after the push', async () => {
			await expect(harness.engine.sync('write-drain')).resolves.toMatchObject({ pushed: 1 });
			const sent = (await harness.collection('orders').findOne(ORDER).exec())!.toJSON();
			expect(sent.remoteId).toBe(String(server.applied.get(ORDER)!.id));
			expect(sent).not.toHaveProperty('payload.billing.email');
			const { identity } = harness;
			await harness.dispose();
			harness = await createEngineHarness({ storage, identity, connectivity: 'offline' });
			expect(await reconcile()).toHaveBeenCalledTimes(0);
		});

		describe('a payment with another edit queued during the push', () => {
			const paid = {
				...strip(payload),
				id: 500,
				status: 'completed',
				date_paid_gmt: '2026-12-08T00:01:00',
				date_modified_gmt: '2026-12-08T00:01:01',
				_rxdb_revision: 'sha256:paid',
			};

			beforeEach(async () => {
				updateDuringPush = true;
				await expect(harness.engine.sync('write-drain')).resolves.toMatchObject({ pushed: 1 });
				expect(server.applied.get(ORDER)?.id).toBe(paid.id);
				const orders = harness.collection<OrderDocument>('orders');
				const queue = harness.collection(MUTATION_QUEUE_RXDB_COLLECTION);
				const query = { selector: { recordId: ORDER } };
				expect((await orders.findOne(ORDER).exec())!.toJSON().payload.billing).toEqual(billing);
				expect(await queue.find(query).exec()).toHaveLength(1);
				await expect(harness.engine.adoptOrderSnapshot(paid)).resolves.toBe('applied');
				const stored = (await orders.findOne(ORDER).exec())!.toJSON();
				expect(stored.payload.billing).toEqual(billing);
				expect(customerLinkIdentity(stored.payload.billing)).toEqual(customerLinkIdentity(billing));
				expect(await queue.find(query).exec()).toHaveLength(0);
			});

			it('E6 a paid snapshot keeps the typed email until its link is dropped', async () => {
				await link(ORDER);
				const run = await reconcile();
				const orders = harness.collection<OrderDocument>('orders');
				expect((await orders.findOne(ORDER).exec())!.toJSON().payload.billing).toEqual(billing);
				await dropCustomerLink(storeDB, ORDER, date);
				await settle();
				expect((await orders.findOne(ORDER).exec())!.toJSON()).not.toHaveProperty(
					'payload.billing.email'
				);
				expect(run).not.toHaveBeenCalled();
			});

			it('E7 a real loss resets once and leaves no contacts for the next start', async () => {
				allowed = true;
				await expect(
					harness.engine.adoptOrderSnapshot({
						...paid,
						id: 42,
						meta_data: [{ key: '_woocommerce_pos_uuid', value: sale }],
						billing: { ...address, ...details },
					})
				).resolves.toBe('applied');
				const other = (await harness.collection('orders').findOne(sale).exec())!.toJSON();
				expect(other).toHaveProperty('payload.billing.email', details.email);
				const run = await reconcile();
				allowed = false;
				trigger!.observe(snapshot(), true);
				await trigger!.idle();
				expect(run).toHaveBeenCalledTimes(1);
				expect(run).toHaveBeenCalledWith(expect.objectContaining({ targets: collections }));
				await harness.engine.sync('customer-trickle');
				await expectContacts(false);
				expect(await reconcile()).not.toHaveBeenCalled();
				await expectContacts(false);
			});
		});
	});
});
