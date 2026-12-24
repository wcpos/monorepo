/** @jest-environment jsdom */
import { addRxPlugin, createRxDatabase, type RxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';

import type { StoreDatabase } from '@wcpos/database';

import { storedValueRevision } from '../src/commands/money-command';
import { pushRecord } from '../src/mutations/push-record';
import { settleCommand } from '../src/store-local/money-commands';
import { createEngineDatabase, createFakeEngine, engineOrder } from '../src/testing';

import type { QueryRuntime } from '../src/provider';

jest.mock('../src/mutations/push-record', () => ({ pushRecord: jest.fn() }));
addRxPlugin(RxDBLocalDocumentsPlugin);
let database: RxDatabase;
let db: StoreDatabase;
let runtime: QueryRuntime;
const revision = () => storedValueRevision(runtime, db, 'order', 1842);
const seed = engineOrder({ uuid: 'order', id: 1842, total: '49.50' });
const adopted = (revision: string, at: number) => ({ revision, adopted: { revision, at } });
beforeEach(async () => {
	database = await createEngineDatabase(['orders']);
	runtime = { engine: createFakeEngine(database) } as unknown as QueryRuntime;
	db = (await createRxDatabase({
		name: `revision${Math.random().toString(36).slice(2)}`,
		storage: getRxStorageMemory(),
		localDocuments: true,
		multiInstance: false,
	})) as unknown as StoreDatabase;
});
afterEach(async () => {
	jest.restoreAllMocks();
	await database.close();
	await db.remove();
});

it('pushes pending edits before naming the revision', async () => {
	const order = await database.orders.insert({
		...seed,
		sync: adopted('sha256:r1', 1),
		local: { dirty: false, pendingMutationIds: ['edit'] },
	});
	jest.mocked(pushRecord).mockImplementationOnce(async () => {
		await order.incrementalPatch({ sync: adopted('sha256:r2', 2) });
		return order as never;
	});
	expect(await revision()).toEqual({ revision: 'sha256:r2', total: '49.50' });
	expect(pushRecord).toHaveBeenCalledWith(runtime, order);
});

it('re-adopts when the resident does not hold the last answer', async () => {
	const order = await database.orders.insert({ ...seed, sync: adopted('sha256:r1', 1) });
	const answeredAt = Date.now();
	await settleCommand(db, 'order', null, { answerRevision: 'sha256:r2', answeredAt });
	const readopt = jest
		.spyOn(runtime.engine.orderRevision, 'readopt')
		.mockImplementation(async () => {
			await order.incrementalPatch({
				sync: adopted('sha256:r3', answeredAt + 1),
				payload: { ...order.toJSON().payload, total: '19.50' },
			});
			return true;
		});
	expect(await revision()).toEqual({ revision: 'sha256:r3', total: '19.50' });
	expect(readopt).toHaveBeenCalledWith(1842);
});

it('null without a revision', async () => {
	await database.orders.insert({ ...seed, sync: {} });
	jest.spyOn(runtime.engine.orderRevision, 'readopt').mockResolvedValue(false);
	expect(await revision()).toBeNull();
});
