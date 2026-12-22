import { addRxPlugin, createRxDatabase, type RxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';

import { receiptEmailQueueLiteral } from '@wcpos/database/collections/schemas/receipt-email-queue';
import { recordMutationQueueSchema } from '@wcpos/sync-core';
import type { CoverageOutcome } from '@wcpos/sync-engine';

import { unmarkWithheldData } from '../src/store-local';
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
