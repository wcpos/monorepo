import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';

import type { StoreDatabase } from '@wcpos/database';
import {
	markStoredValueConfirmed,
	readStoredValueSales,
	recordStoredValueSent,
} from '@wcpos/query/store-local';

import { replayStoredValueConfirm, unconfirmStoredValue } from './confirm';
import { returnStoredValueSale } from './return-sale';

jest.mock('./confirm', () => ({
	replayStoredValueConfirm: jest.fn(),
	unconfirmStoredValue: jest.fn(),
}));

const http = { get: jest.fn(), post: jest.fn() };
const replay = jest.mocked(replayStoredValueConfirm);
const unconfirm = jest.mocked(unconfirmStoredValue);
const orderUuid = 'order';
const saleId = 'order:sv:0';
const key = 'key';
const body = {
	confirm_key: key,
	order_id: 1842,
	draft_rev: 'rev',
	redeem: '30.00',
	instrument: { extension: 'pw', identifier_type: 'code', code: '1234', mode: 'follow' },
} as const;
let db: StoreDatabase;
const sales = () => readStoredValueSales(db, orderUuid);
const markConfirmed = () =>
	markStoredValueConfirmed(db, orderUuid, key, { lineId: '418', amount: '30.00' });
const run = async () => returnStoredValueSale(http, db, (await sales())[0]);

addRxPlugin(RxDBLocalDocumentsPlugin);
beforeEach(async () => {
	replay.mockReset();
	unconfirm.mockReset().mockResolvedValue({ kind: 'unconfirmed' });
	db = (await createRxDatabase({
		name: `svreturn${Math.random().toString(36).slice(2)}`,
		storage: getRxStorageMemory(),
		localDocuments: true,
		multiInstance: false,
	})) as unknown as StoreDatabase;
	await recordStoredValueSent(db, {
		orderUuid,
		saleId,
		body,
		display: 'Gift card',
		balanceAfter: '0.00',
	});
});
afterEach(async () => {
	await db.remove();
});

it('a confirmed entry is unconfirmed and returns its line', async () => {
	await markConfirmed();
	const [sale] = await sales();
	await recordStoredValueSent(db, {
		...sale,
		saleId: 'order:sv:1',
		body: { ...body, confirm_key: 'other' },
	});
	expect(await returnStoredValueSale(http, db, sale)).toEqual({ kind: 'returned', lineId: '418' });
	expect(replay).not.toHaveBeenCalled();
	expect(unconfirm).toHaveBeenCalledWith(http, saleId, key);
	expect((await sales()).map((entry) => entry.body.confirm_key)).toEqual(['other']);
});

it.each(['not_confirmed', 'not_found'])('%s drops with nothing returned', async (code) => {
	await markConfirmed();
	unconfirm.mockResolvedValue({ kind: 'refused', code });
	expect(await run()).toEqual({ kind: 'returned', lineId: null });
	expect(await sales()).toEqual([]);
});

it('a refusal keeps the entry', async () => {
	await markConfirmed();
	const before = await sales();
	unconfirm.mockResolvedValue({ kind: 'refused', code: 'busy' });
	expect(await run()).toEqual({ kind: 'refused', code: 'busy' });
	expect(await sales()).toEqual(before);
});

it('unknown keeps the entry', async () => {
	await markConfirmed();
	const before = await sales();
	unconfirm.mockResolvedValue({ kind: 'unknown' });
	expect(await run()).toEqual({ kind: 'unknown' });
	expect(await sales()).toEqual(before);
});

it.each([
	{ kind: 'not_found' },
	{ kind: 'cancelled' },
	{ kind: 'refused', code: 'busy', reason: null },
] as const)('a sent entry $kind is dropped and never unconfirmed', async (answer) => {
	replay.mockResolvedValue(answer);
	expect(await run()).toEqual({ kind: 'returned', lineId: null });
	expect(replay).toHaveBeenCalledWith(http, saleId, key);
	expect(unconfirm).not.toHaveBeenCalled();
	expect(await sales()).toEqual([]);
});

it('a sent entry confirmed is unconfirmed', async () => {
	replay.mockResolvedValue({
		kind: 'confirmed',
		lineId: '419',
		amount: '30.00',
		remaining: '19.50',
	});
	expect(await run()).toEqual({ kind: 'returned', lineId: '419' });
	expect(replay).toHaveBeenCalledWith(http, saleId, key);
	expect(unconfirm).toHaveBeenCalledWith(http, saleId, key);
	expect(await sales()).toEqual([]);
});

it.each(['pending', 'order_changed', 'unknown'] as const)(
	'a sent entry %s is unknown and kept',
	async (kind) => {
		const before = await sales();
		replay.mockResolvedValue({ kind });
		expect(await run()).toEqual({ kind: 'unknown' });
		expect(await sales()).toEqual(before);
		expect(unconfirm).not.toHaveBeenCalled();
	}
);
