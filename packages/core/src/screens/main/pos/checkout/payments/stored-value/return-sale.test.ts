/** @jest-environment jsdom */
import { renderHook } from '@testing-library/react';
import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';

import type { StoreDatabase } from '@wcpos/database';
import { refreshOrderRecord } from '@wcpos/query/record-readers';
import {
	markStoredValueConfirmed,
	readReturnedStoredValueLines,
	readStoredValueSales,
	recordStoredValueSent,
} from '@wcpos/query/store-local';

import { replayStoredValueConfirm, unconfirmStoredValue } from './confirm';
import { storedValueOfflineText, storedValueRefusalText } from './refusal';
import { returnStoredValueSale, returnStoredValueSales } from './return-sale';
import { useStoredValuePay } from './use-stored-value-pay';

jest.mock('@wcpos/query/record-readers', () => ({ refreshOrderRecord: jest.fn() }));
jest.mock('@wcpos/query', () => ({ storedValueRevision: jest.fn() }));
jest.mock('uuid', () => ({ v4: jest.requireActual('node:crypto').randomUUID }));
jest.mock('../../../../../../contexts/translations', () => ({ useT: () => (key: string) => key }));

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

it.each(['not_confirmed', 'not_found'])(
	'an unconfirm that finds the sale already returned still marks its line returned (%s)',
	async (code) => {
		await markConfirmed();
		unconfirm.mockResolvedValue({ kind: 'refused', code });
		expect(await run()).toEqual({ kind: 'returned', lineId: null });
		expect(await sales()).toEqual([]);
		expect(await readReturnedStoredValueLines(db, orderUuid)).toEqual(['418']);
	}
);

it('a refusal keeps the entry', async () => {
	await markConfirmed();
	const before = await sales();
	unconfirm.mockResolvedValue({ kind: 'refused', code: 'busy' });
	expect(await run()).toEqual({ kind: 'refused', code: 'busy' });
	expect(await sales()).toEqual(before);
});

it('unknown keeps the entry, marked unconfirming from before the request', async () => {
	await markConfirmed();
	const [before] = await sales();
	unconfirm.mockImplementation(async () => {
		expect((await sales())[0].unconfirming).toBe(true);
		return { kind: 'unknown' };
	});
	expect(await run()).toEqual({ kind: 'unknown' });
	expect(unconfirm).toHaveBeenCalledTimes(1);
	expect(await sales()).toEqual([{ ...before, unconfirming: true }]);
});

it('a marked entry is unconfirmed again, and a refusal clears the mark', async () => {
	await markConfirmed();
	const [before] = await sales();
	unconfirm.mockResolvedValueOnce({ kind: 'unknown' });
	await run();
	unconfirm.mockResolvedValueOnce({ kind: 'refused', code: 'busy' });
	expect(await run()).toEqual({ kind: 'refused', code: 'busy' });
	expect(await sales()).toEqual([before]);
	expect(unconfirm).toHaveBeenCalledTimes(2);
});

it.each([
	{ kind: 'not_found' },
	{ kind: 'cancelled' },
	{ kind: 'refused', code: 'busy', reason: null },
] as const)(
	'a sent sale the store never confirmed is dropped without a returned mark ($kind)',
	async (answer) => {
		replay.mockResolvedValue(answer);
		expect(await run()).toEqual({ kind: 'returned', lineId: null });
		expect(replay).toHaveBeenCalledWith(http, saleId, key);
		expect(unconfirm).not.toHaveBeenCalled();
		expect(await sales()).toEqual([]);
		expect(await readReturnedStoredValueLines(db, orderUuid)).toEqual([]);
	}
);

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
	expect(await readReturnedStoredValueLines(db, orderUuid)).toEqual(['419']);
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

describe('returnStoredValueSales', () => {
	const engine = {} as Parameters<typeof refreshOrderRecord>[0];
	const t = (message: string) => message;
	const input = () => ({
		enabled: true,
		storeDB: db,
		http,
		runtime: { engine },
		online: true,
		t,
		orderUuid,
		orderId: 1842,
	});
	const addConfirmed = async (id: string) => {
		await recordStoredValueSent(db, {
			orderUuid,
			saleId: `sale-${id}`,
			body: { ...body, confirm_key: id },
			display: 'Store credit',
			balanceAfter: '0.00',
		});
		await markStoredValueConfirmed(db, orderUuid, id, { lineId: id, amount: '30.00' });
	};

	beforeEach(() => {
		jest.mocked(refreshOrderRecord).mockClear();
	});

	it('no contract reads nothing and is clear', async () => {
		const read = jest.spyOn(db, 'getLocal');
		expect(await returnStoredValueSales({ ...input(), enabled: false })).toEqual({
			kind: 'clear',
			lineIds: [],
		});
		expect(read).not.toHaveBeenCalled();
		expect(replay).not.toHaveBeenCalled();
		expect(unconfirm).not.toHaveBeenCalled();
	});

	it('no sales is clear, even offline', async () => {
		expect(await returnStoredValueSales({ ...input(), online: false, orderUuid: 'empty' })).toEqual(
			{ kind: 'clear', lineIds: [] }
		);
		expect(replay).not.toHaveBeenCalled();
		expect(unconfirm).not.toHaveBeenCalled();
	});

	it('offline with a sale refuses and sends nothing', async () => {
		expect(await returnStoredValueSales({ ...input(), online: false })).toEqual({
			kind: 'refused',
			sentence: storedValueOfflineText(t),
		});
		expect(replay).not.toHaveBeenCalled();
		expect(unconfirm).not.toHaveBeenCalled();
	});

	it('every sale is returned and its lines listed', async () => {
		await markConfirmed();
		await addConfirmed('419');
		const doc = await db.getLocal<{ orders: Record<string, Awaited<ReturnType<typeof sales>>> }>(
			'stored-value-sales'
		);
		await doc!.incrementalModify((data) => {
			const [first, second] = data.orders[orderUuid];
			data.orders[orderUuid] = [
				{ ...second, sentAt: '2026-12-06T00:01:00Z' },
				{ ...first, sentAt: '2026-12-06T00:00:00Z' },
			];
			return data;
		});
		expect(await returnStoredValueSales(input())).toEqual({
			kind: 'clear',
			lineIds: ['418', '419'],
		});
		expect(unconfirm.mock.calls).toEqual([
			[http, saleId, key],
			[http, 'sale-419', '419'],
		]);
		expect(await sales()).toEqual([]);
	});

	it('a partial return marks the returned sale so the tender stays refused', async () => {
		jest.mocked(refreshOrderRecord).mockResolvedValueOnce('failed');
		await markConfirmed();
		await addConfirmed('419');
		await addConfirmed('420');
		unconfirm
			.mockResolvedValueOnce({ kind: 'unconfirmed' })
			.mockResolvedValueOnce({ kind: 'refused', code: 'tender_taken' });
		expect(await returnStoredValueSales(input())).toEqual({
			kind: 'refused',
			sentence: storedValueRefusalText({ code: 'tender_taken' }, t),
		});
		expect(unconfirm.mock.calls).toEqual([
			[http, saleId, key],
			[http, 'sale-419', '419'],
		]);
		expect((await sales()).map((entry) => entry.lineId)).toEqual(['419', '420']);
		expect(refreshOrderRecord).toHaveBeenCalledTimes(1);
		expect(refreshOrderRecord).toHaveBeenCalledWith(engine, 1842);
		expect(await readReturnedStoredValueLines(db, orderUuid)).toEqual(['418']);
		const { result, unmount } = renderHook(() =>
			useStoredValuePay({
				...input(),
				contract: { rev: '1', extensions: [] },
				runtime: { engine } as Parameters<typeof useStoredValuePay>[0]['runtime'],
				order: { uuid: orderUuid },
				online: false,
				latestPayload: () => ({
					stored_value: ['418', '419', '420'].map((line_id) => ({
						extension: 'pw',
						order_shape: 'reduces_total',
						kind: 'pw_gift_card',
						line_id,
						code: '1234',
						display: 'Card',
						amount: '30.00',
					})),
				}),
				zeroBalance: false,
				rows: [],
				hasLiveLeg: false,
				quote: null,
				requote: async () => null,
				onConfirmed: jest.fn(),
				onRefusal: jest.fn(),
			})
		);
		expect(await result.current!.ready()).toBe(false);
		unmount();
	});

	it('a later run retries a marked sale and returns it', async () => {
		await markConfirmed();
		unconfirm.mockResolvedValueOnce({ kind: 'unknown' });
		expect(await returnStoredValueSales(input())).toMatchObject({ kind: 'refused' });
		expect((await sales()).map((sale) => sale.unconfirming)).toEqual([true]);
		expect(await returnStoredValueSales(input())).toEqual({ kind: 'clear', lineIds: ['418'] });
		expect(unconfirm.mock.calls).toEqual([
			[http, saleId, key],
			[http, saleId, key],
		]);
		expect(await sales()).toEqual([]);
	});

	it('an unknown answer refuses without a refresh', async () => {
		await markConfirmed();
		unconfirm.mockResolvedValueOnce({ kind: 'unknown' });
		expect(await returnStoredValueSales(input())).toEqual({
			kind: 'refused',
			sentence: storedValueRefusalText({ code: 'host_error' }, t),
		});
		expect(refreshOrderRecord).not.toHaveBeenCalled();
	});
});
