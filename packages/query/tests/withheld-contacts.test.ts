import { addRxPlugin, createRxDatabase, type RxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';

import { receiptEmailQueueLiteral } from '@wcpos/database/collections/schemas/receipt-email-queue';
import { recordMutationQueueSchema } from '@wcpos/sync-core';
import type { CoverageOutcome } from '@wcpos/sync-engine';

import { editStarts, openEdits, whileEditing } from '../src/mutations/open-edits';
import { patchAndEnqueueEngineResident, type QueryManager } from '../src/mutations/resident';
import { restoreVoidedOrder } from '../src/mutations/void-order';
import { unmarkWithheldData } from '../src/store-local';
import { dropCustomerLink, recordCustomerLink } from '../src/store-local/new-customer-link';
import { addUnreadCustomers, readUnreadCustomers } from '../src/store-local/withheld-marks';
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
const unread = () => readUnreadCustomers(storeDB, scopeId);
const answer = (
	outcome: Pick<CoverageOutcome, 'action' | 'appliedRecordIds' | 'prunedRecordIds'>
) => ({
	ready: Promise.resolve({ ...outcome, missingRecordIds: [], reason: 'test' }),
	queryKey: null,
	release: jest.fn(),
});

beforeEach(async () => {
	db = await createEngineDatabase(['customers', 'orders']);
	await db.addCollections({ recordMutations: { schema: recordMutationQueueSchema } });
	storeDB = await createRxDatabase({
		name: 'contactstore',
		storage: getRxStorageMemory(),
		localDocuments: true,
		multiInstance: false,
	});
	await storeDB.addCollections({ receipt_email_queue: { schema: receiptEmailQueueLiteral } });
	engine = createFakeEngine(db);
	const status = engine.status();
	jest.spyOn(engine, 'status').mockReturnValue({ ...status, activeScopeId: scopeId });
	logger.warn.mockClear();
	clearer = createContactClearer({ engine, storeDB, scopeId, logger });
});

afterEach(async () => {
	await clearer.stop();
	jest.useRealTimers();
	await db.close();
	await storeDB.remove();
});

const local = { dirty: true, pendingMutationIds: ['edit'] };
const contacts = { billing: { ...billing, phone: '123' }, shipping: { address_1: 'Road' } };
const index = { key: '_billing_address_index', value: 'street' };
const otherMeta = { key: 'other', value: 'keep' };
const edit = {
	mutationId: 'edit',
	collectionName: 'orders',
	recordId: 'first',
	operation: 'update',
	origin: 'minted',
	payload: { billing },
	baseRevision: '1',
	queuedAt: new Date().toISOString(),
	status: 'pending',
};

it('U1 keeps only the unsent order email until the edit ends', async () => {
	const doc = await db.collections.orders.insert({ ...order, payload: contacts, local });
	const row = await db.collections.recordMutations.insert(edit);
	await clearer.start();
	expect((await read()).payload).toEqual({ billing, shipping: {} });
	expect(await read()).toMatchObject({ sync: order.sync, local });
	expect(row.getLatest().toJSON().payload).toEqual({ billing });
	await row.remove();
	await doc.incrementalPatch({ local: order.local });
	await settle();
	expect(await read()).not.toHaveProperty('payload.billing.email');
});

it('U2 keeps only the unsent customer email without a read or unread mark', async () => {
	const request = jest.spyOn(engine, 'require');
	const doc = await db.collections.customers.insert({
		...order,
		payload: { email: billing.email, billing: { phone: '123' } },
		local,
	});
	const row = await db.collections.recordMutations.insert({
		...edit,
		collectionName: 'customers',
		payload: { email: billing.email },
	});
	await clearer.start();
	expect(doc.getLatest().toJSON().payload).toEqual({ email: billing.email, billing: {} });
	expect(doc.getLatest().toJSON()).toMatchObject({ sync: order.sync, local });
	expect(row.getLatest().toJSON().payload).toEqual({ email: billing.email });
	expect(request).not.toHaveBeenCalled();
	expect(await unread()).toEqual([]);
	await row.remove();
	await doc.incrementalPatch({ local: order.local });
	await settle();
	expect(doc.getLatest().toJSON()).not.toHaveProperty('payload.email');
});

it.each([
	{ status: 'conflicted' },
	{ status: 'rejected' },
	{ status: 'needs-revision' },
	{ status: 'claimed' },
	{ status: 'pending', attempts: 1 },
])('U3 clears untouched contacts without changing the $status replay payload', async (state) => {
	await db.collections.orders.insert({ ...order, payload: contacts, local });
	const row = await db.collections.recordMutations.insert({
		...edit,
		...state,
		payload: { billing, meta_data: [index] },
	});
	const before = JSON.stringify(row.toJSON().payload);
	await clearer.start();
	expect((await read()).payload).toEqual({ billing, shipping: {} });
	expect(JSON.stringify(row.getLatest().toJSON().payload)).toBe(before);
});

it.each([
	{ remoteId: '1', payload: contacts },
	{ remoteId: '1', payload: {} },
	{ remoteId: null, payload: contacts },
])('U4 cleans only the store copy of a conflict %#', async (record) => {
	await db.collections.orders.insert({ ...order, ...record, local });
	const conflictDocument = {
		id: 1,
		...contacts,
		meta_data: [index, otherMeta, { key: '_shipping_address_index', value: 'road' }],
	};
	const row = await db.collections.recordMutations.insert({
		...edit,
		status: 'conflicted',
		conflictRevision: '2',
		conflictDocument,
	});
	await clearer.start();
	expect(row.getLatest().toJSON()).toEqual({
		...row.toJSON(),
		conflictDocument:
			record.remoteId === null
				? conflictDocument
				: { id: 1, billing: {}, shipping: {}, meta_data: [otherMeta] },
	});
	if (record.remoteId === null) expect((await read()).payload).toEqual(contacts);
});

const different = { email: 'another@example.test' };
it.each([
	{ record: billing, store: billing, next: null, proven: true },
	{ record: billing, store: billing, next: billing, proven: true },
	{ record: billing, store: billing, next: different, proven: false },
	{ record: billing, store: different, next: billing, proven: false },
	{ record: different, store: billing, next: billing, proven: false },
])('U5 removes only proven store email %#', async ({ record, store, next, proven }) => {
	const queue = db.collections.recordMutations;
	await db.collections.orders.insert({
		...order,
		payload: { billing: record },
		local: next ? { dirty: true, pendingMutationIds: ['edit', 'next'] } : local,
	});
	const conflict = await queue.insert({
		...edit,
		status: 'conflicted',
		conflictDocument: { billing: store },
	});
	const pending =
		next &&
		(await queue.insert({
			...edit,
			mutationId: 'next',
			payload: { billing: next },
		}));
	await clearer.start();
	expect((await read()).payload).toEqual({ billing: proven ? {} : record });
	expect(conflict.getLatest().toJSON().payload).toEqual(edit.payload);
	expect(conflict.getLatest().toJSON().conflictDocument).toEqual({ billing: {} });
	if (pending)
		expect(pending.getLatest().toJSON().payload).toEqual({ billing: proven ? {} : next });
});

it.each(['update', 'create'])('U6 cleans only untried update indices (%s)', async (operation) => {
	await db.collections.orders.insert({ ...order, payload: {}, local });
	const payload = { meta_data: [index, otherMeta] };
	const row = await db.collections.recordMutations.insert({ ...edit, operation, payload });
	await clearer.start();
	expect(row.getLatest().toJSON().payload).toEqual(
		operation === 'update' ? { meta_data: [otherMeta] } : payload
	);
	expect(row.getLatest().toJSON()).not.toHaveProperty('conflictDocument');
});

it('U7 leaves the whole record when only one pending id has a row', async () => {
	const doc = await db.collections.orders.insert({
		...order,
		payload: contacts,
		local: { dirty: true, pendingMutationIds: ['edit', 'missing'] },
	});
	await db.collections.recordMutations.insert(edit);
	await clearer.start();
	expect(doc.getLatest().toJSON()).toEqual(doc.toJSON());
});

it('U8 the queue recheck writes neither the row nor the record again', async () => {
	const write = jest.spyOn(engine, 'write');
	const resolve = jest.spyOn(engine, 'resolveConflict');
	const doc = await db.collections.orders.insert({ ...order, payload: contacts, local });
	const queue = db.collections.recordMutations;
	const row = await queue.insert({ ...edit, payload: { billing, meta_data: [index] } });
	const revisions = () => [doc.getLatest().revision, row.getLatest().revision];
	await clearer.start();
	await settle();
	const after = revisions();
	expect(doc.getLatest().toJSON().payload).toEqual({ billing, shipping: {} });
	expect(row.getLatest().toJSON().payload).toEqual({ billing, meta_data: [] });
	await settle();
	expect(revisions()).toEqual(after);
	expect(write).not.toHaveBeenCalled();
	expect(resolve).not.toHaveBeenCalled();
	expect(await queue.find().exec()).toHaveLength(1);
});

it('U9 removing a row during its clean does not fail the pass', async () => {
	await db.collections.orders.insert({ ...order, payload: contacts, local });
	const queue = db.collections.recordMutations;
	const row = await queue.insert({ ...edit, status: 'conflicted', conflictDocument: contacts });
	queue.preSave(async () => {
		if (!row.getLatest().deleted) await row.remove();
	}, false);
	await expect(clearer.start()).resolves.toBeUndefined();
	expect(await queue.find().exec()).toHaveLength(0);
});

it('U10 a linked order with an unsent edit keeps every contact detail', async () => {
	await recordCustomerLink(storeDB, 'first', {
		customerUuid: 'customer',
		scopeId,
		identity: { first_name: '', last_name: '', email: billing.email },
		at: edit.queuedAt,
	});
	const doc = await db.collections.orders.insert({ ...order, payload: contacts, local });
	const payload = { billing, meta_data: [index] };
	const row = await db.collections.recordMutations.insert({ ...edit, payload });
	await clearer.start();
	expect(await read()).toEqual(doc.toJSON());
	expect(row.getLatest().toJSON().payload).toEqual(payload);
});

it('U11 a superseded edit keeps its payload', async () => {
	await db.collections.orders.insert({ ...order, payload: {}, local });
	const payload = { meta_data: [index, otherMeta] };
	const row = await db.collections.recordMutations.insert({
		...edit,
		supersededBy: 'next',
		payload,
	});
	await clearer.start();
	expect(row.getLatest().toJSON().payload).toEqual(payload);
});

it.each([true, false])('Z1 keeps typed email during enqueue (existing row: %s)', async (exists) => {
	const typed = billing.email;
	const doc = await db.collections.orders.insert({
		...order,
		payload: { ...contacts, billing: { phone: '123' } },
		...(exists && { local }),
	});
	const queue = db.collections.recordMutations;
	const row = exists && (await queue.insert({ ...edit, payload: { status: 'processing' } }));
	jest.spyOn(engine, 'write').mockImplementationOnce(async () => {
		await clearer.start();
		if (row) await row.incrementalPatch({ payload: { ...row.toJSON().payload, billing } });
		else {
			await queue.insert(edit);
			await doc.incrementalPatch({ local });
		}
		return { mutationId: 'edit', recordId: 'first' };
	});
	const manager = { engine } as unknown as QueryManager;
	await patchAndEnqueueEngineResident({
		manager,
		collection: 'orders',
		recordId: 'first',
		changes: { billing: { email: typed, phone: '123' } },
	});
	expect(await read()).toHaveProperty('payload.billing.email', typed);
	await settle();
	expect(await read()).toHaveProperty('payload.billing.email', typed);
	const queued = (await queue.findOne('edit').exec())!;
	expect(queued.toJSON()).toHaveProperty('payload.billing.email', typed);
	expect(await read()).not.toHaveProperty('payload.shipping.address_1');
});

it.each([true, false])('Z2 keeps a same-value edit (already open: %s)', async (open) => {
	const doc = await db.collections.orders.insert({ ...order, payload: contacts, local });
	const queue = db.collections.recordMutations;
	const row = await queue.insert({ ...edit, payload: { status: 'processing' } });
	const gate = Promise.withResolvers<void>();
	const save = async () => {
		await gate.promise;
		await doc.incrementalPatch({ payload: contacts });
		await row.incrementalPatch({ payload: { ...row.toJSON().payload, billing } });
	};
	const started = open ? whileEditing('first', save) : undefined;
	const getLocal = storeDB.getLocal.bind(storeDB);
	const lookup = jest.spyOn(storeDB, 'getLocal');
	// Let getLocal$ subscribe before intercepting the pass's first link lookup.
	lookup.mockImplementationOnce(getLocal).mockImplementation(async (id) => {
		if (id === 'cart-customer-links') {
			lookup.mockRestore();
			gate.resolve();
			await (started ?? whileEditing('first', save));
		}
		return getLocal(id);
	});
	await clearer.start();
	expect(await read()).toHaveProperty('payload.billing.email', billing.email);
	await settle();
	expect(await read()).toHaveProperty('payload.billing.email', billing.email);
	expect(await read()).not.toHaveProperty('payload.billing.phone');
});

it('Z3 retries after an edit opened during the customer read ends without a write', async () => {
	const doc = await db.collections.customers.insert(order);
	const gate = Promise.withResolvers<void>();
	let saving!: Promise<void>;
	const request = engine.require;
	jest.spyOn(engine, 'require').mockImplementationOnce((input) => {
		saving = whileEditing('first', () => gate.promise);
		return request(input);
	});
	await clearer.start();
	expect(editStarts.observed).toBe(false);
	expect(doc.getLatest().toJSON()).toHaveProperty('payload.billing.email', billing.email);
	gate.resolve();
	await saving;
	await settle();
	expect(doc.getLatest().toJSON()).not.toHaveProperty('payload.billing.email');
});

it('Z6 a customer with an open edit is not read from the server', async () => {
	const doc = await db.collections.customers.insert(order);
	const request = jest.spyOn(engine, 'require');
	const gate = Promise.withResolvers<void>();
	const saving = whileEditing('first', () => gate.promise);
	await clearer.start();
	expect(request).not.toHaveBeenCalled();
	expect(await unread()).toEqual([]);
	expect(doc.getLatest().toJSON()).toHaveProperty('payload.billing.email', billing.email);
	gate.resolve();
	await saving;
});

it('Z4 removes failed edits and keeps each overlapping edit marked until it ends', async () => {
	const failed = whileEditing('first', async () => {
		throw new Error('failed');
	});
	await expect(failed).rejects.toThrow('failed');
	expect(openEdits()).toEqual([]);
	const gate = Promise.withResolvers<void>();
	const first = whileEditing('first', async () => undefined);
	const second = whileEditing('first', () => gate.promise);
	await first;
	expect(openEdits()).toEqual(['first']);
	gate.resolve();
	await second;
	expect(openEdits()).toEqual([]);
});

it('Z5 protects a restored order until its update is queued', async () => {
	await db.collections.orders.insert({ ...order, payload: {} });
	jest.spyOn(engine, 'write').mockImplementationOnce(async () => {
		await clearer.start();
		await db.collections.recordMutations.insert({ ...edit, payload: contacts });
		return { mutationId: 'edit', recordId: 'first' };
	});
	await restoreVoidedOrder({ engine } as unknown as QueryManager, 'first', contacts);
	expect(await read()).toHaveProperty('payload.billing.email', billing.email);
});

it.each(['link', 'local', 'missing'])('X1 keeps the store copy during a %s hold', async (hold) => {
	if (hold === 'link')
		await recordCustomerLink(storeDB, 'first', {
			customerUuid: 'customer',
			scopeId,
			identity: { first_name: '', last_name: '', email: billing.email },
			at: edit.queuedAt,
		});
	const ids = ['edit', 'next'];
	const doc = await db.collections.orders.insert({
		...order,
		remoteId: hold === 'local' ? null : '1',
		payload: contacts,
		local: { ...local, pendingMutationIds: hold === 'missing' ? [...ids, 'missing'] : ids },
	});
	const payload = { billing: contacts.billing };
	const queue = db.collections.recordMutations;
	const conflict = await queue.insert({
		...edit,
		payload,
		status: 'conflicted',
		conflictDocument: contacts,
	});
	const next = await queue.insert({ ...edit, mutationId: 'next', payload });
	await clearer.start();
	expect(await read()).toEqual(doc.toJSON());
	expect(conflict.getLatest().toJSON().payload).toEqual(payload);
	expect(conflict.getLatest().toJSON().conflictDocument).toEqual(contacts);
	expect(next.getLatest().toJSON().payload).toEqual(payload);
	if (hold === 'link') await dropCustomerLink(storeDB, 'first', edit.queuedAt);
	if (hold === 'local') await doc.incrementalPatch({ remoteId: '1' });
	if (hold === 'missing')
		await doc.incrementalPatch({ local: { ...local, pendingMutationIds: ids } });
	await settle();
	const clean = { billing: {}, shipping: {} };
	expect((await read()).payload).toEqual(clean);
	expect(conflict.getLatest().toJSON().conflictDocument).toEqual(clean);
	expect(conflict.getLatest().toJSON().payload).toEqual(payload);
	expect(next.getLatest().toJSON().payload).toEqual({ billing: {} });
});

it('X2 a record skipped by the modifier keeps its store copy', async () => {
	const orders = db.collections.orders;
	const queue = db.collections.recordMutations;
	for (const uuid of ['first', 'second']) {
		await orders.insert({
			...order,
			uuid,
			payload: contacts,
			local: { ...local, pendingMutationIds: [uuid] },
		});
		await queue.insert({
			...edit,
			mutationId: uuid,
			recordId: uuid,
			payload: {},
			status: 'conflicted',
			conflictDocument: contacts,
		});
	}
	const changed = { ...contacts, billing: { ...contacts.billing, ...different } };
	let skipped: string | undefined;
	orders.preSave(async (data) => {
		if (skipped) return;
		skipped = data.uuid === 'first' ? 'second' : 'first';
		await (await orders.findOne(skipped).exec())!.patch({ payload: changed });
	}, false);
	await clearer.start();
	expect(skipped).toBeDefined();
	const clean = { billing: {}, shipping: {} };
	for (const uuid of ['first', 'second']) {
		const doc = (await orders.findOne(uuid).exec())!;
		const row = (await queue.findOne(uuid).exec())!;
		expect(doc.toJSON().payload).toEqual(uuid === skipped ? changed : clean);
		expect(row.toJSON().conflictDocument).toEqual(uuid === skipped ? contacts : clean);
	}
});

it('X3 a held record with nothing left to clean loses the store copy', async () => {
	await db.collections.customers.insert({
		...order,
		payload: {},
		local: { dirty: true, pendingMutationIds: ['edit', 'gone'] },
	});
	await addUnreadCustomers(storeDB, scopeId, ['first']);
	const row = await db.collections.recordMutations.insert({
		...edit,
		collectionName: 'customers',
		operation: 'delete',
		status: 'conflicted',
		payload: {},
		conflictDocument: contacts,
	});
	await clearer.start();
	expect(row.getLatest().toJSON().conflictDocument).toEqual({ billing: {}, shipping: {} });
});

it.each(['pending', 'conflicted'])('Y1 keeps an empty email in a %s edit', async (status) => {
	const payload = { billing: { email: '' } };
	await db.collections.orders.insert({
		...order,
		local,
		payload: { billing: { email: '', phone: '123' } },
	});
	const row = await db.collections.recordMutations.insert({
		...edit,
		status,
		payload,
		...(status === 'conflicted' && { conflictDocument: { billing } }),
	});
	await clearer.start();
	expect((await read()).payload).toEqual(payload);
	expect(row.getLatest().toJSON().payload).toEqual(payload);
});

it('Y2 a row claimed during its clean keeps its replay payload', async () => {
	const queue = db.collections.recordMutations;
	const payload = { meta_data: [index, otherMeta] };
	await db.collections.orders.insert({ ...order, local, payload: {} });
	const row = await queue.insert({ ...edit, attempts: 0, payload });
	let claimed = false;
	queue.preSave(async () => {
		if (claimed) return;
		claimed = true;
		await row.patch({ status: 'claimed', attempts: 1 });
	}, false);
	await clearer.start();
	expect(row.getLatest().toJSON()).toMatchObject({ status: 'claimed', attempts: 1 });
	expect(row.getLatest().toJSON().payload).toEqual(payload);
});

const enqueue = (email = billing.email, status = 'pending') =>
	storeDB.collections.receipt_email_queue.insert({
		localID: email === billing.email ? 'stored' : 'typed',
		orderId: 1,
		email,
		saveTo: 'billing',
		status,
		attempts: 0,
		queuedAt: new Date().toISOString(),
	});

const listed = async (scope = scopeId) => {
	const doc = await storeDB.getLocal<{ receipts?: Record<string, string[]> }>('withheld-data');
	return doc?.toJSON(true).data.receipts?.[scope] ?? [];
};

const reopen = async () => {
	await clearer.stop();
	clearer = createContactClearer({ engine, storeDB, scopeId, logger });
};

it('W1 clears only the stored address and deletes the sent order’s email', async () => {
	await db.collections.orders.insert(order);
	const stored = await enqueue();
	const typed = await enqueue('other@example.test');
	await clearer.start();
	expect(stored.getLatest().toJSON()).toMatchObject({ email: '', saveTo: '' });
	expect(typed.getLatest().toJSON()).toEqual(typed.toJSON());
	expect(await read()).not.toHaveProperty('payload.billing.email');
});

it('W2 remembers the match across removal but waits for start to clear it', async () => {
	const doc = await db.collections.orders.insert(order);
	const stored = await enqueue();
	await clearer.remember();
	await doc.remove();
	expect(stored.getLatest().toJSON()).toEqual(stored.toJSON());
	await clearer.start();
	expect(stored.getLatest().toJSON()).toMatchObject({ email: '', saveTo: '' });
});

it.each(['dirty', 'pending', 'local'])('W3 does not remember a %s order', async (kind) => {
	const doc = await db.collections.orders.insert({
		...order,
		...(kind === 'dirty' && { local: { dirty: true } }),
		...(kind === 'local' && { remoteId: null }),
	});
	if (kind === 'pending') {
		await db.collections.recordMutations.insert({
			mutationId: 'edit',
			collectionName: 'orders',
			recordId: order.uuid,
			operation: 'update',
			origin: 'minted',
			payload: { billing },
			baseRevision: '1',
			queuedAt: new Date().toISOString(),
			status: 'pending',
		});
	}
	const stored = await enqueue();
	await clearer.remember();
	await doc.remove();
	await clearer.start();
	expect(stored.getLatest().toJSON()).toEqual(stored.toJSON());
});

it('W4 clears both addresses when local work ends', async () => {
	const doc = await db.collections.orders.insert({ ...order, local: { dirty: true } });
	const stored = await enqueue();
	await clearer.start();
	expect(stored.getLatest().toJSON()).toEqual(stored.toJSON());
	await doc.incrementalPatch({ local: order.local });
	await settle();
	expect(stored.getLatest().toJSON()).toMatchObject({ email: '', saveTo: '' });
	expect(await read()).not.toHaveProperty('payload.billing.email');
});

it('W5 logs only the error name and still deletes contacts if the queue read rejects', async () => {
	await db.collections.orders.insert(order);
	const queue = storeDB.collections.receipt_email_queue;
	const query = queue.find();
	jest.spyOn(query, 'exec').mockRejectedValueOnce(new Error(billing.email));
	jest.spyOn(queue, 'find').mockReturnValueOnce(query);
	await clearer.start();
	expect(await read()).not.toHaveProperty('payload.billing.email');
	expect(logger.warn.mock.calls).toEqual([
		['Receipt email address check failed', { context: { error: 'Error' } }],
	]);
});

it('W6 clears remembered addresses before reading customers', async () => {
	const doc = await db.collections.orders.insert(order);
	const stored = await enqueue();
	await clearer.remember();
	await doc.remove();
	await db.collections.customers.insert(
		engineOrder({ uuid: 'customer', id: 2, email: billing.email })
	);
	let email: string | undefined;
	const request = jest.spyOn(engine, 'require').mockImplementationOnce(() => {
		email = stored.getLatest().toJSON().email;
		return answer({ action: 'fetched', appliedRecordIds: ['2'] });
	});
	await clearer.start();
	expect(request).toHaveBeenCalled();
	expect(email).toBe('');
});

it('W7 retries a remembered address on the next start if both attempts fail', async () => {
	const doc = await db.collections.orders.insert(order);
	const stored = await enqueue();
	await clearer.remember();
	await doc.remove();
	const queue = storeDB.collections.receipt_email_queue;
	const query = queue.find();
	const exec = jest
		.spyOn(query, 'exec')
		.mockRejectedValueOnce(new Error('offline'))
		.mockRejectedValueOnce(new Error('offline'));
	const find = jest.spyOn(queue, 'find').mockReturnValue(query);
	await clearer.start();
	expect(exec).toHaveBeenCalledTimes(2);
	expect(stored.getLatest().toJSON()).toEqual(stored.toJSON());
	find.mockRestore();
	exec.mockRestore();
	await clearer.stop();
	await clearer.start();
	expect(stored.getLatest().toJSON()).toMatchObject({ email: '', saveTo: '' });
});

it('W8 remembers nothing while another scope is active', async () => {
	const doc = await db.collections.orders.insert(order);
	const stored = await enqueue();
	const status = engine.status();
	jest.mocked(engine.status).mockReturnValue({ ...status, activeScopeId: 'other-scope' });
	await clearer.remember();
	jest.mocked(engine.status).mockReturnValue(status);
	await doc.remove();
	await clearer.start();
	expect(stored.getLatest().toJSON()).toEqual(stored.toJSON());
});

it('W9 remembers an order whose only mutation is internal', async () => {
	const doc = await db.collections.orders.insert(order);
	await db.collections.recordMutations.insert({
		mutationId: 'edit',
		collectionName: 'orders',
		recordId: order.uuid,
		operation: 'update',
		origin: 'minted',
		payload: { billing },
		baseRevision: '1',
		queuedAt: new Date().toISOString(),
		status: 'internal',
	});
	const stored = await enqueue();
	await clearer.remember();
	await doc.remove();
	await clearer.start();
	expect(stored.getLatest().toJSON()).toMatchObject({ email: '', saveTo: '' });
});

it('W10 clears the stored address of an order with an unsent edit', async () => {
	await db.collections.orders.insert({ ...order, payload: contacts, local });
	await db.collections.recordMutations.insert({ ...edit, payload: { customer_note: 'x' } });
	const stored = await enqueue();
	const typed = await enqueue('other@example.test');
	await clearer.start();
	expect(stored.getLatest().toJSON()).toMatchObject({ email: '', saveTo: '' });
	expect(typed.getLatest().toJSON()).toEqual(typed.toJSON());
	expect(await read()).not.toHaveProperty('payload.billing.email');
});

it('W11 keeps a receipt to an unsent typed email', async () => {
	await db.collections.orders.insert({ ...order, payload: contacts, local });
	await db.collections.recordMutations.insert(edit);
	const typed = await enqueue();
	await clearer.start();
	expect(typed.getLatest().toJSON()).toEqual(typed.toJSON());
	expect(await read()).toHaveProperty('payload.billing.email', billing.email);
});

it('R1 a restart after the orders are gone still empties a failed receipt', async () => {
	const doc = await db.collections.orders.insert(order);
	const stored = await enqueue(billing.email, 'failed');
	const typed = await enqueue('other@example.test', 'failed');
	await clearer.remember();
	expect(await listed()).toEqual(['stored']);
	expect(JSON.stringify((await storeDB.getLocal('withheld-data'))!.toJSON(true))).not.toContain(
		'@'
	);
	await doc.remove();
	expect(stored.getLatest().toJSON()).toEqual(stored.toJSON());
	await reopen();
	await clearer.start();
	expect(stored.getLatest().toJSON()).toMatchObject({ email: '', saveTo: '' });
	expect(typed.getLatest().toJSON()).toEqual(typed.toJSON());
	expect(await listed()).toEqual([]);
});

it('R2 another scope in between neither empties nor drops the ids', async () => {
	const doc = await db.collections.orders.insert(order);
	const stored = await enqueue(billing.email, 'failed');
	await clearer.remember();
	await doc.remove();
	const status = engine.status();
	jest.mocked(engine.status).mockReturnValue({ ...status, activeScopeId: 'other-scope' });
	const other = createContactClearer({ engine, storeDB, scopeId: 'other-scope', logger });
	await other.start();
	await other.stop();
	expect(stored.getLatest().toJSON()).toEqual(stored.toJSON());
	expect(await listed()).toEqual(['stored']);
	jest.mocked(engine.status).mockReturnValue(status);
	await reopen();
	await clearer.start();
	expect(stored.getLatest().toJSON()).toMatchObject({ email: '', saveTo: '' });
});

it('R3 a returned permission drops only this scope’s ids', async () => {
	const doc = await db.collections.orders.insert(order);
	const stored = await enqueue(billing.email, 'failed');
	await clearer.remember();
	const status = engine.status();
	jest.mocked(engine.status).mockReturnValue({ ...status, activeScopeId: 'other-scope' });
	const other = createContactClearer({ engine, storeDB, scopeId: 'other-scope', logger });
	await other.remember();
	jest.mocked(engine.status).mockReturnValue(status);
	expect(await listed()).toEqual(['stored']);
	expect(await listed('other-scope')).toEqual(['stored']);
	await doc.remove();
	await unmarkWithheldData(storeDB, scopeId, 'contact');
	expect(await listed()).toEqual([]);
	expect(await listed('other-scope')).toEqual(['stored']);
	await reopen();
	await clearer.start();
	expect(stored.getLatest().toJSON()).toEqual(stored.toJSON());
});

it.each(['gone', 'sent'])('R4 drops the id of a %s row', async (kind) => {
	const doc = await db.collections.orders.insert(order);
	const stored = await enqueue(billing.email, 'failed');
	await clearer.remember();
	expect(await listed()).toEqual(['stored']);
	await doc.remove();
	if (kind === 'gone') await stored.remove();
	else await stored.incrementalPatch({ status: 'sent' });
	await reopen();
	await clearer.start();
	expect(await listed()).toEqual([]);
	if (kind === 'sent')
		expect(stored.getLatest().toJSON()).toMatchObject({ email: billing.email, saveTo: 'billing' });
});

it('R5 a failed save of the ids stops nothing and logs no address', async () => {
	const doc = await db.collections.orders.insert(order);
	const stored = await enqueue(billing.email, 'failed');
	jest.spyOn(storeDB, 'insertLocal').mockRejectedValueOnce(new Error(billing.email));
	await expect(clearer.remember()).resolves.toBeUndefined();
	expect(logger.warn.mock.calls).toEqual([
		['Receipt email address check failed', { context: { error: 'Error' } }],
	]);
	await doc.remove();
	await clearer.start();
	expect(stored.getLatest().toJSON()).toMatchObject({ email: '', saveTo: '' });
});

it('R6 a failed drain does not stop the matching', async () => {
	const doc = await db.collections.orders.insert(order);
	const stored = await enqueue(billing.email, 'failed');
	const sync = jest.spyOn(engine, 'sync').mockRejectedValueOnce(new Error(billing.email));
	await expect(clearer.remember()).resolves.toBeUndefined();
	expect(sync).toHaveBeenCalledTimes(1);
	expect(sync).toHaveBeenCalledWith('write-drain');
	expect(logger.warn.mock.calls).toEqual([
		['Receipt email address check failed', { context: { error: 'Error' } }],
	]);
	await doc.remove();
	await clearer.start();
	expect(stored.getLatest().toJSON()).toMatchObject({ email: '', saveTo: '' });
});

it('R10 a switch during the clear keeps the id for the next start', async () => {
	const doc = await db.collections.orders.insert(order);
	const stored = await enqueue(billing.email, 'failed');
	await clearer.remember();
	await doc.remove();
	expect(await listed()).toEqual(['stored']);

	const status = engine.status();
	const queue = storeDB.collections.receipt_email_queue;
	const query = queue.find();
	const find = jest.spyOn(queue, 'find').mockImplementationOnce(() => {
		jest.mocked(engine.status).mockReturnValue({ ...status, activeScopeId: 'other-scope' });
		return query;
	});
	await clearer.start();
	expect(find).toHaveBeenCalledTimes(1);
	expect(stored.getLatest().toJSON()).toEqual(stored.toJSON());
	expect(await listed()).toEqual(['stored']);

	jest.mocked(engine.status).mockReturnValue(status);
	await reopen();
	await clearer.start();
	expect(stored.getLatest().toJSON()).toMatchObject({ email: '', saveTo: '' });
	expect(await listed()).toEqual([]);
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
	expect([...(await unread())].sort()).toEqual(docs.map((doc) => doc.primary).sort());
	await clearer.stop();
	await db.collections.customers.insert(engineOrder({ uuid: 'extra', id: 52, billing }));
	await clearer.start();
	expect(request).toHaveBeenCalledTimes(2);
	expect(logger.warn).toHaveBeenCalledTimes(2);
	expect(await unread()).toHaveLength(52);
	expect((await db.collections.customers.findOne('extra').exec())!.toJSON()).not.toHaveProperty(
		'payload.billing.email'
	);
});

it.each([
	{ action: 'released', appliedRecordIds: ['1'] },
	{ action: 'serve-local', appliedRecordIds: ['1'] },
	{ action: 'fetched', appliedRecordIds: ['2'] },
] as const)('F3 lists a customer left unread by $action', async (outcome) => {
	await db.collections.customers.insert(order);
	jest
		.spyOn(engine, 'require')
		.mockReturnValue(answer({ ...outcome, appliedRecordIds: [...outcome.appliedRecordIds] }));
	await clearer.start();
	expect(await unread()).toEqual(['first']);
});

it('F3 counts applied and pruned remote ids individually', async () => {
	await db.collections.customers.bulkInsert([
		order,
		engineOrder({ uuid: 'second', id: 2, billing }),
		engineOrder({ uuid: 'third', id: 3, billing }),
	]);
	jest
		.spyOn(engine, 'require')
		.mockReturnValue(
			answer({ action: 'fetched', appliedRecordIds: ['1'], prunedRecordIds: ['3'] })
		);
	await clearer.start();
	expect(await unread()).toEqual(['second']);
});

it.each([true, false])(
	'F4 retries at five minutes until empty or stopped (stop %s)',
	async (stop) => {
		await db.collections.customers.insert(order);
		jest.useFakeTimers();
		const passes = jest.spyOn(engine, 'whenActive');
		const request = jest
			.spyOn(engine, 'require')
			.mockImplementationOnce(() => {
				throw new Error('offline');
			})
			.mockReturnValue(answer({ action: 'fetched', appliedRecordIds: ['1'] }));
		await clearer.start();
		expect(await unread()).toEqual(['first']);
		await jest.advanceTimersByTimeAsync(299999);
		expect(request).toHaveBeenCalledTimes(1);
		if (stop) await clearer.stop();
		await jest.advanceTimersByTimeAsync(1);
		expect(request).toHaveBeenCalledTimes(stop ? 1 : 2);
		expect(await unread()).toEqual(stop ? ['first'] : []);
		await jest.advanceTimersByTimeAsync(300000);
		expect(passes).toHaveBeenCalledTimes(stop ? 1 : 2);
	}
);

it('F4 a timed-out retry stays listed and warns only once per start', async () => {
	await db.collections.customers.insert(order);
	jest.useFakeTimers();
	const request = jest
		.spyOn(engine, 'require')
		.mockImplementationOnce(() => {
			throw new Error('offline');
		})
		.mockReturnValue({ ready: new Promise(() => {}), queryKey: null, release: jest.fn() });
	await clearer.start();
	await jest.advanceTimersByTimeAsync(315000);
	expect(request).toHaveBeenCalledTimes(2);
	expect(logger.warn).toHaveBeenCalledTimes(1);
	expect(await unread()).toEqual(['first']);
	await jest.advanceTimersByTimeAsync(285000);
	expect(request).toHaveBeenCalledTimes(3);
});

it('F5 drops a missing resident and waits for local work before reading', async () => {
	const doc = await db.collections.customers.insert({
		...order,
		payload: {},
		local: { dirty: true },
	});
	await addUnreadCustomers(storeDB, scopeId, ['first', 'gone']);
	const request = jest
		.spyOn(engine, 'require')
		.mockReturnValue(answer({ action: 'fetched', appliedRecordIds: ['1'] }));
	await clearer.start();
	expect(request).not.toHaveBeenCalled();
	expect(await unread()).toEqual(['first']);
	await clearer.stop();
	await doc.incrementalPatch({ local: order.local });
	await clearer.start();
	expect(request).toHaveBeenCalledTimes(1);
	expect(await unread()).toEqual([]);
});

it('F7 retries a listed conflict once, even if resolving throws on the first pass', async () => {
	await db.collections.customers.bulkInsert([
		{ ...order, payload: {} },
		engineOrder({ uuid: 'other', id: 2 }),
		engineOrder({ uuid: 'rejected', id: 3 }),
	]);
	await addUnreadCustomers(storeDB, scopeId, ['first', 'rejected']);
	const resolve = jest.spyOn(engine, 'resolveConflict').mockRejectedValueOnce(new Error('busy'));
	const request = jest.spyOn(engine, 'require');
	const queue = db.collections.recordMutations;
	const row = {
		collectionName: 'customers',
		operation: 'update',
		origin: 'minted',
		payload: {},
		baseRevision: '1',
		queuedAt: new Date().toISOString(),
		status: 'conflicted',
	};
	await queue.bulkInsert([
		{ ...row, mutationId: 'edit', recordId: 'first' },
		{ ...row, mutationId: 'other', recordId: 'other' },
		{ ...row, mutationId: 'order', recordId: 'first', collectionName: 'orders' },
		{ ...row, mutationId: 'rejected', recordId: 'rejected', status: 'rejected' },
	]);
	jest.useFakeTimers();
	await clearer.start();
	expect(logger.warn).toHaveBeenCalledTimes(1);
	expect(await unread()).toEqual(['first', 'rejected']);
	expect(request).not.toHaveBeenCalled();
	await (await queue.findOne('other').exec())!.incrementalPatch({ attempts: 1 });
	await jest.advanceTimersByTimeAsync(1200);
	expect(resolve).toHaveBeenCalledTimes(1);
	await jest.advanceTimersByTimeAsync(300000 - 1200);
	expect(resolve.mock.calls).toEqual(Array(2).fill(['edit', 'retry-with-server-base']));
	expect(await unread()).toEqual(['rejected']);
	const edit = (await queue.findOne('edit').exec())!;
	await edit.incrementalPatch({ status: 'pending' });
	await edit.incrementalPatch({ status: 'conflicted', attempts: 2 });
	await jest.advanceTimersByTimeAsync(1200);
	expect(resolve).toHaveBeenCalledTimes(2);
	expect(request).not.toHaveBeenCalled();
	expect((await queue.find().exec()).map((doc) => doc.toJSON().status).sort()).toEqual([
		'conflicted',
		'conflicted',
		'conflicted',
		'rejected',
	]);
});

it('H1 retries a listed update but leaves a listed delete conflicted at start and five minutes', async () => {
	await db.collections.customers.bulkInsert([order, engineOrder({ uuid: 'second', id: 2 })]);
	await addUnreadCustomers(storeDB, scopeId, ['first', 'second']);
	const queue = db.collections.recordMutations;
	const row = {
		collectionName: 'customers',
		origin: 'minted',
		payload: {},
		baseRevision: '1',
		queuedAt: new Date().toISOString(),
		status: 'conflicted',
	};
	await queue.bulkInsert([
		{ ...row, mutationId: 'remove', recordId: 'first', operation: 'delete' },
		{ ...row, mutationId: 'edit', recordId: 'second', operation: 'update' },
	]);
	const resolve = jest.spyOn(engine, 'resolveConflict');
	const passes = jest.spyOn(engine, 'whenActive');
	jest.useFakeTimers();
	await clearer.start();
	expect(resolve.mock.calls).toEqual([['edit', 'retry-with-server-base']]);
	expect(await unread()).toEqual(['first']);
	await jest.advanceTimersByTimeAsync(300000);
	expect(passes).toHaveBeenCalledTimes(2);
	expect(resolve.mock.calls).toEqual([['edit', 'retry-with-server-base']]);
	expect(await unread()).toEqual(['first']);
	expect((await queue.findOne('remove').exec())!.toJSON().status).toBe('conflicted');
});

it('G1 a failed resolution waits five minutes despite claim and release writes', async () => {
	await db.collections.customers.insert({ ...order, payload: {} });
	await addUnreadCustomers(storeDB, scopeId, ['first']);
	const edit = await db.collections.recordMutations.insert({
		mutationId: 'edit',
		collectionName: 'customers',
		recordId: 'first',
		operation: 'update',
		origin: 'minted',
		payload: {},
		baseRevision: '1',
		queuedAt: new Date().toISOString(),
		status: 'pending',
	});
	const resolve = jest.spyOn(engine, 'resolveConflict').mockImplementationOnce(async () => {
		await edit.incrementalPatch({
			resolutionClaimUntil: new Date(Date.now() + 60000).toISOString(),
		});
		await edit.incrementalPatch({ resolutionClaimUntil: new Date(0).toISOString() });
		throw new Error('offline');
	});
	jest.useFakeTimers();
	await clearer.start();
	await edit.incrementalPatch({ status: 'conflicted' });
	await jest.advanceTimersByTimeAsync(1000);
	expect(resolve).toHaveBeenCalledTimes(1);
	await jest.advanceTimersByTimeAsync(5000);
	expect(resolve).toHaveBeenCalledTimes(1);
	expect(logger.warn).toHaveBeenCalledTimes(1);
	expect(await unread()).toEqual(['first']);
	await jest.advanceTimersByTimeAsync(300000 - 6000);
	expect(resolve).toHaveBeenCalledTimes(2);
	expect(logger.warn).toHaveBeenCalledTimes(1);
	expect(await unread()).toEqual([]);
});

it('F9 a list write failure leaves the whole chunk intact', async () => {
	const docs = await db.collections.customers.bulkInsert([
		order,
		engineOrder({ uuid: 'two', id: 2, billing }),
	]);
	jest.spyOn(storeDB, 'insertLocal').mockRejectedValueOnce(new Error('full'));
	await expect(clearer.start()).rejects.toThrow('full');
	for (const doc of docs.success)
		expect(doc.getLatest().toJSON()).toHaveProperty('payload.billing.email');
});

it('H3 a queue row arriving during the customer read protects the unchanged email until discard', async () => {
	const doc = await db.collections.customers.insert(order);
	const queue = db.collections.recordMutations;
	const request = engine.require;
	jest.spyOn(engine, 'require').mockImplementationOnce((input) => {
		const handle = request(input);
		const inserted = queue.insert({
			mutationId: 'edit',
			collectionName: 'customers',
			recordId: 'first',
			operation: 'update',
			origin: 'minted',
			payload: { billing },
			baseRevision: '1',
			queuedAt: new Date().toISOString(),
			status: 'pending',
		});
		return { ...handle, ready: inserted.then(() => handle.ready) };
	});
	await clearer.start();
	expect(doc.getLatest().toJSON()).toHaveProperty('payload.billing.email', billing.email);
	await (await queue.findOne('edit').exec())!.remove();
	await settle();
	expect(doc.getLatest().toJSON()).not.toHaveProperty('payload.billing.email');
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
	expect(await unread()).toEqual([]);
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
