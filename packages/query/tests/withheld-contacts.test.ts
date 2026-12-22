import { addRxPlugin, createRxDatabase, type RxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';

import { recordMutationQueueSchema } from '@wcpos/sync-core';

import { createEngineDatabase, createFakeEngine, engineOrder } from '../src/testing';
import { createContactClearer } from '../src/withheld-contacts';

addRxPlugin(RxDBLocalDocumentsPlugin);

let db: RxDatabase;
let storeDB: RxDatabase;
let engine: ReturnType<typeof createFakeEngine>;
let clearer: ReturnType<typeof createContactClearer>;
const scopeId = 'test-scope';
const logger = { warn: jest.fn() };
const billing = { email: 'typed@example.test' };
const order = engineOrder({ uuid: 'first', id: 1, billing });
const read = async () => (await db.collections.orders.findOne('first').exec())!.toJSON();
const settle = () => new Promise((resolve) => setTimeout(resolve, 1200));

beforeEach(async () => {
	db = await createEngineDatabase(['customers', 'orders']);
	await db.addCollections({ recordMutations: { schema: recordMutationQueueSchema } });
	storeDB = await createRxDatabase({
		name: 'contactstore',
		storage: getRxStorageMemory(),
		localDocuments: true,
		multiInstance: false,
	});
	engine = createFakeEngine(db);
	const status = engine.status();
	jest.spyOn(engine, 'status').mockReturnValue({ ...status, activeScopeId: scopeId });
	logger.warn.mockClear();
	clearer = createContactClearer({ engine, storeDB, scopeId, logger });
});

afterEach(async () => {
	await clearer.stop();
	await db.close();
	await storeDB.remove();
});

it.each([
	['dirty', { dirty: true }],
	['pending mutation id', { pendingMutationIds: ['edit'] }],
])('E6 a waiting %s resident is cleaned when its work ends', async (_, local) => {
	const doc = await db.collections.orders.insert({ ...order, local });
	await clearer.start();
	expect(await read()).toHaveProperty('payload.billing.email', billing.email);
	await doc.incrementalPatch({ local: order.local });
	await settle();
	expect(await read()).not.toHaveProperty('payload.billing.email');
});

it('E3 after stop a waiting record whose work ends is untouched', async () => {
	const doc = await db.collections.orders.insert({ ...order, remoteId: null });
	await clearer.start();
	await clearer.stop();
	await doc.incrementalPatch({ remoteId: '1' });
	await settle();
	expect(await read()).toHaveProperty('payload.billing.email', billing.email);
});

it.each(['pending', 'conflicted', 'rejected', 'internal'])(
	'E6 a %s queue row protects the record until discard unless internal',
	async (status) => {
		await db.collections.orders.insert(order);
		const queued = await db.collections.recordMutations.insert({
			mutationId: 'edit',
			collectionName: 'orders',
			recordId: 'first',
			operation: 'update',
			origin: 'minted',
			payload: { billing },
			baseRevision: '1',
			queuedAt: new Date().toISOString(),
			status,
		});
		await clearer.start();
		if (status !== 'internal') {
			expect(await read()).toHaveProperty('payload.billing.email', billing.email);
			await queued.remove();
			await settle();
		}
		expect(await read()).not.toHaveProperty('payload.billing.email');
	}
);

it('E8 a failed customer read is logged once and all chunks are still cleaned', async () => {
	await db.collections.customers.bulkInsert(
		Array.from({ length: 51 }, (_, n) =>
			engineOrder({ uuid: String(n), id: n + 1, email: billing.email })
		)
	);
	const request = jest.spyOn(engine, 'require').mockImplementation(() => {
		throw new Error('offline');
	});
	await clearer.start();
	expect(request).toHaveBeenCalledTimes(1);
	expect(logger.warn).toHaveBeenCalledTimes(1);
	const docs = await db.collections.customers.find().exec();
	expect(docs).toHaveLength(51);
	for (const doc of docs) expect(doc.toJSON()).not.toHaveProperty('payload.email');
});

it('E10 a contact changed between read and modifier is kept', async () => {
	const doc = await db.collections.customers.insert(order);
	const changed = { billing: { email: 'another@example.test' } };
	const request = engine.require;
	jest.spyOn(engine, 'require').mockImplementationOnce((input) => {
		const handle = request(input);
		return {
			...handle,
			ready: doc.incrementalPatch({ payload: changed }).then(() => handle.ready),
		};
	});
	await clearer.start();
	expect(doc.getLatest().toJSON().payload).toEqual(changed);
});

it('E3 stopping during a customer refresh prevents any subsequent deletion', async () => {
	const doc = await db.collections.customers.insert(order);
	await db.collections.orders.insert(order);
	const request = engine.require;
	let started!: () => void;
	const reading = new Promise<void>((resolve) => {
		started = resolve;
	});
	let resume!: () => void;
	const paused = new Promise<void>((resolve) => {
		resume = resolve;
	});
	jest.spyOn(engine, 'require').mockImplementationOnce((input) => {
		const handle = request(input);
		started();
		return { ...handle, ready: paused.then(() => handle.ready) };
	});
	const pass = clearer.start();
	await reading;
	const stopped = clearer.stop();
	resume();
	await Promise.all([stopped, pass]);
	expect(doc.getLatest().toJSON()).toHaveProperty('payload.billing.email', billing.email);
	expect(await read()).toHaveProperty('payload.billing.email', billing.email);
});

it('E6 a new queue candidate is cleaned on discard while a plain edit stays untouched', async () => {
	const doc = await db.collections.orders.insert(order);
	const other = await db.collections.orders.insert(engineOrder({ uuid: 'other', id: 2 }));
	await clearer.start();
	await doc.incrementalPatch({ payload: { billing } });
	await other.incrementalPatch({ payload: { billing } });
	const queued = await db.collections.recordMutations.insert({
		mutationId: 'edit',
		collectionName: 'orders',
		recordId: 'first',
		operation: 'update',
		origin: 'minted',
		payload: { billing },
		baseRevision: '1',
		queuedAt: new Date().toISOString(),
		status: 'pending',
	});
	await settle();
	expect(await read()).toHaveProperty('payload.billing.email', billing.email);
	await queued.remove();
	await settle();
	expect(await read()).not.toHaveProperty('payload.billing.email');
	expect(other.getLatest().toJSON()).toHaveProperty('payload.billing.email', billing.email);
});

it('E1 removes address indices alone and leaves other metadata and an order email intact', async () => {
	const other = { key: 'other', value: 'keep' };
	await db.collections.orders.insert(
		engineOrder({
			uuid: 'first',
			id: 1,
			email: 'order',
			meta_data: [
				other,
				{ key: '_billing_address_index', value: 'street' },
				{ key: '_shipping_address_index', value: 'road' },
			],
		})
	);
	await clearer.start();
	expect((await read()).payload).toMatchObject({ email: 'order', meta_data: [other] });
});
