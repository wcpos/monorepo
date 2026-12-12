/** @jest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';

import type { StoreDatabase } from '@wcpos/database';
import type { PaymentRow } from '@wcpos/order-math';
import { storedValueRevision } from '@wcpos/query';
import { refreshOrderRecord } from '@wcpos/query/record-readers';
import {
	markStoredValueConfirmed,
	readReturnedStoredValueLines,
	readStoredValueSales,
	recordStoredValueSent,
} from '@wcpos/query/store-local';
import { getLogger } from '@wcpos/utils/logger';

import { postStoredValueConfirm, replayStoredValueConfirm, unconfirmStoredValue } from './confirm';
import { useStoredValuePay } from './use-stored-value-pay';
import { storedValuePaying } from './order-stored-value';

jest.mock('./confirm', () => ({
	postStoredValueConfirm: jest.fn(),
	replayStoredValueConfirm: jest.fn(),
	unconfirmStoredValue: jest.fn(),
}));
jest.mock('@wcpos/query', () => ({ storedValueRevision: jest.fn() }));
jest.mock('@wcpos/query/record-readers', () => ({ refreshOrderRecord: jest.fn() }));
jest.mock('../../../../../../contexts/translations', () => ({ useT: () => (key: string) => key }));
jest.mock('uuid', () => ({ v4: jest.requireActual('node:crypto').randomUUID }));

type Input = Parameters<typeof useStoredValuePay>[0];
const pw = 'pimwick/pw-gift-cards';
const sc = 'storeapps/smart-coupons';
const quote: NonNullable<Input['quote']> = {
	kind: 'quoted',
	saleId: 'order:sv:0',
	extension: pw,
	code: '1234',
	display: 'Gift card ••••1234',
	applied: '30.00',
	balanceAfter: '0.00',
	remaining: '19.50',
	amountDue: '49.50',
	orderRev: 'r1',
};
const credit = { ...quote, extension: sc, code: 'CREDIT', display: 'Store credit CREDIT' };
const frozen = {
	orderUuid: 'order',
	saleId: quote.saleId,
	display: quote.display,
	balanceAfter: quote.balanceAfter,
	body: {
		confirm_key: 'original-key',
		order_id: 1842,
		draft_rev: 'sha256:original',
		redeem: quote.applied,
		instrument: {
			extension: pw,
			identifier_type: 'code',
			code: quote.code,
			mode: 'follow',
		} as const,
	},
};
const confirmed = {
	kind: 'confirmed',
	lineId: '418',
	amount: '30.00',
	remaining: '19.50',
} as const;
const checking = 'pos_checkout.stored_value_still_checking';
const orderChanged = 'pos_checkout.stored_value_order_changed';
const post = jest.mocked(postStoredValueConfirm);
const replay = jest.mocked(replayStoredValueConfirm);
const refresh = jest.mocked(refreshOrderRecord);
const revision = jest.mocked(storedValueRevision);
const onConfirmed = jest.fn<ReturnType<Input['onConfirmed']>, Parameters<Input['onConfirmed']>>();
const onRefusal = jest.fn();
const requote = jest.fn<ReturnType<Input['requote']>, []>();
const runtime = { engine: {} } as Input['runtime'];
const http = { get: jest.fn(), post: jest.fn() };
let db: StoreDatabase;
const sales = () => readStoredValueSales(db, 'order');

addRxPlugin(RxDBLocalDocumentsPlugin);
beforeEach(async () => {
	jest.clearAllMocks();
	post.mockReset().mockResolvedValue(confirmed);
	replay.mockReset().mockResolvedValue({ kind: 'pending' });
	revision.mockReset().mockResolvedValue({ revision: 'sha256:r1', total: quote.amountDue });
	refresh.mockReset().mockResolvedValue('refreshed');
	requote.mockReset().mockResolvedValue(null);
	onConfirmed.mockResolvedValue(undefined);
	db = (await createRxDatabase({
		name: `svpay${Math.random().toString(36).slice(2)}`,
		storage: getRxStorageMemory(),
		localDocuments: true,
		multiInstance: false,
	})) as unknown as StoreDatabase;
});
afterEach(async () => {
	cleanup();
	jest.restoreAllMocks();
	await db.remove();
});

function mount(overrides: Partial<Input> = {}) {
	const input: Input = {
		contract: {
			rev: 'r1',
			extensions: [
				{ id: pw, order_shape: 'reduces_total', tax: null, types: [] },
				{ id: sc, order_shape: 'coupon_line', tax: 'after', types: ['smart_coupon'] },
			],
		},
		runtime,
		storeDB: db,
		http,
		order: { uuid: 'order' },
		latestPayload: () => ({}),
		orderId: 1842,
		online: true,
		zeroBalance: false,
		rows: [],
		hasLiveLeg: false,
		quote,
		requote,
		onRefusal,
		onConfirmed,
		...overrides,
	};
	const { result } = renderHook(() => useStoredValuePay(input));
	return {
		result,
		pay: () =>
			act(async () => {
				await result.current!.pay();
			}),
	};
}

it.each([
	['PW partial card leaves the rest due', quote, confirmed],
	[
		'SC partial credit leaves the rest due',
		{ ...credit, applied: '20.00', remaining: '29.50' },
		{ ...confirmed, lineId: '419', amount: '20.00', remaining: '29.50' },
	],
] as const)('%s', async (_name, quoted, answer) => {
	post.mockResolvedValue(answer);
	const { pay, result } = mount({ quote: quoted });
	expect(result.current?.canPay).toBe(true);
	await pay();
	expect(post).toHaveBeenCalledTimes(1);
	expect(post).toHaveBeenCalledWith(http, quoted.saleId, {
		confirm_key: expect.any(String),
		order_id: 1842,
		draft_rev: 'sha256:r1',
		redeem: quoted.applied,
		instrument: {
			extension: quoted.extension,
			code: quoted.code,
			mode: 'follow',
			identifier_type: 'code',
		},
	});
	expect(refresh).toHaveBeenCalledWith(runtime.engine, 1842);
	expect(onConfirmed).toHaveBeenCalledWith(answer.remaining, 'refreshed');
	expect(await sales()).toEqual([
		expect.objectContaining({
			state: 'confirmed',
			lineId: answer.lineId,
			amount: answer.amount,
			display: quoted.display,
			balanceAfter: quoted.balanceAfter,
		}),
	]);
});

it.each(['refreshed', 'timed-out', 'failed'] as const)(
	'covering credit passes zero and %s to onConfirmed',
	async (outcome) => {
		post.mockResolvedValue({ ...confirmed, amount: '49.50', remaining: '0.00' });
		refresh.mockResolvedValue(outcome);
		await mount({ quote: { ...credit, applied: '49.50', remaining: '0.00' } }).pay();
		expect(refresh).toHaveBeenCalledWith(runtime.engine, 1842);
		expect(onConfirmed).toHaveBeenCalledWith('0.00', outcome);
		expect(onRefusal).not.toHaveBeenCalled();
	}
);

it('the paying marker covers the revision read and the confirm POST and is released before finish', async () => {
	revision.mockImplementationOnce(async () => {
		expect(storedValuePaying('order')).toBe(true);
		return { revision: 'r1', total: quote.amountDue };
	});
	post.mockImplementationOnce(async () => {
		expect(await sales()).toHaveLength(1);
		expect(storedValuePaying('order')).toBe(true);
		return confirmed;
	});
	onConfirmed.mockImplementationOnce(async () => {
		expect(storedValuePaying('order')).toBe(false);
	});
	await mount().pay();
	expect(onConfirmed).toHaveBeenCalledWith(confirmed.remaining, 'refreshed');
});

it('the paying marker is released when the revision read fails or throws', async () => {
	const error = new Error('revision failed');
	revision.mockResolvedValueOnce(null).mockRejectedValueOnce(error);
	onRefusal.mockImplementationOnce(() => expect(storedValuePaying('order')).toBe(false));
	const { pay, result } = mount();
	await pay();
	expect(onRefusal).toHaveBeenCalledWith(checking);
	await act(async () => {
		await expect(result.current!.pay()).rejects.toBe(error);
	});
	expect(storedValuePaying('order')).toBe(false);
	expect(post).not.toHaveBeenCalled();
});

it('the key is written before the POST', async () => {
	post.mockImplementationOnce(async (_http, saleId, body) => {
		expect(body.confirm_key).toBeTruthy();
		expect(await sales()).toEqual([expect.objectContaining({ saleId, body, state: 'sent' })]);
		return confirmed;
	});
	await mount().pay();
	expect(post).toHaveBeenCalledTimes(1);
});

it('a lost answer is replayed, never re-sent', async () => {
	post.mockResolvedValueOnce({ kind: 'unknown' });
	replay.mockResolvedValueOnce(confirmed);
	const { pay } = mount();
	await pay();
	expect(replay).not.toHaveBeenCalled();
	expect(onRefusal).toHaveBeenCalledWith(checking);
	expect(onConfirmed).not.toHaveBeenCalled();
	const [entry] = await sales();
	expect(entry.state).toBe('sent');
	await pay();
	expect(replay).toHaveBeenCalledTimes(1);
	expect(replay).toHaveBeenCalledWith(http, entry.saleId, entry.body.confirm_key);
	expect(post).toHaveBeenCalledTimes(1);
	expect((await sales())[0]).toMatchObject({ state: 'confirmed', lineId: confirmed.lineId });
	expect(onConfirmed).toHaveBeenCalledWith(confirmed.remaining, 'refreshed');
});

it('not_found replays the same frozen body once', async () => {
	await recordStoredValueSent(db, frozen);
	const { pay } = mount({ quote: credit });
	await waitFor(() => expect(replay).toHaveBeenCalledTimes(1));
	replay.mockClear().mockResolvedValueOnce({ kind: 'not_found' });
	await pay();
	expect(replay).toHaveBeenCalledWith(http, frozen.saleId, frozen.body.confirm_key);
	expect(post).toHaveBeenCalledTimes(1);
	expect(post).toHaveBeenCalledWith(http, frozen.saleId, frozen.body);
	expect(replay.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[0]);
	expect(onConfirmed).toHaveBeenCalledWith(confirmed.remaining, 'refreshed');
});

it('a refused frozen re-send drops the entry and never re-quotes', async () => {
	await recordStoredValueSent(db, frozen);
	const { pay } = mount({ quote: credit });
	await waitFor(() => expect(replay).toHaveBeenCalledTimes(1));
	replay.mockResolvedValueOnce({ kind: 'not_found' });
	post.mockResolvedValueOnce({ kind: 'order_changed' });
	await pay();
	expect(post).toHaveBeenCalledTimes(1);
	expect(post).toHaveBeenCalledWith(http, frozen.saleId, frozen.body);
	expect(requote).not.toHaveBeenCalled();
	expect(await sales()).toEqual([]);
	expect(onRefusal).toHaveBeenCalledWith(orderChanged);
});

it('the paying marker is not held while the quote is redone', async () => {
	post.mockResolvedValueOnce({ kind: 'order_changed' });
	requote.mockImplementationOnce(async () => {
		expect(storedValuePaying('order')).toBe(false);
		return null;
	});
	await mount().pay();
	expect(requote).toHaveBeenCalledTimes(1);
});

it('order changed re-quotes once', async () => {
	post.mockResolvedValueOnce({ kind: 'order_changed' });
	requote.mockResolvedValueOnce({ ...quote, applied: '25.00', amountDue: '25.00' });
	revision
		.mockResolvedValueOnce({ revision: 'sha256:r1', total: quote.amountDue })
		.mockResolvedValueOnce({ revision: 'sha256:r2', total: '25.00' });
	post.mockImplementationOnce(async (_http, saleId, body) => {
		expect(await sales()).toEqual([expect.objectContaining({ saleId, state: 'sent', body })]);
		return { ...confirmed, amount: '25.00', remaining: '0.00' };
	});
	await mount().pay();
	expect(requote).toHaveBeenCalledTimes(1);
	expect(post).toHaveBeenCalledTimes(2);
	const [, saleId, original] = post.mock.calls[0];
	expect(original).toMatchObject({
		draft_rev: 'sha256:r1',
		redeem: '30.00',
		confirm_key: expect.any(String),
	});
	expect(post.mock.calls[1]).toEqual([
		http,
		saleId,
		{ ...original, draft_rev: 'sha256:r2', redeem: '25.00' },
	]);
	expect(onConfirmed).toHaveBeenCalledWith('0.00', 'refreshed');
});

it('a revision whose total moved since the quote re-quotes and never posts the old amount', async () => {
	revision
		.mockResolvedValueOnce({ revision: 'sha256:r1', total: '25.00' })
		.mockResolvedValueOnce({ revision: 'sha256:r2', total: '25.00' });
	requote.mockResolvedValueOnce({ ...quote, amountDue: '25.00', applied: '25.00' });
	await mount().pay();
	expect(requote).toHaveBeenCalledTimes(1);
	expect(post.mock.calls.map(([, , body]) => body.redeem)).toEqual(['25.00']);
});

it('order changed twice shows the sentence', async () => {
	post.mockResolvedValue({ kind: 'order_changed' });
	requote.mockResolvedValue(quote);
	await mount().pay();
	expect(requote).toHaveBeenCalledTimes(1);
	expect(post).toHaveBeenCalledTimes(2);
	expect(onRefusal).toHaveBeenCalledWith(orderChanged);
	expect(await sales()).toEqual([]);
});

it('a taken tender refuses the confirm', async () => {
	const cash = { method_id: 'cash', amount: '5.00', id: 'leg', status: 'captured' } as PaymentRow;
	await mount({ rows: [cash] }).pay();
	expect(onRefusal).toHaveBeenCalledWith('pos_checkout.stored_value_tender_taken');
	expect(post).not.toHaveBeenCalled();
	expect(await sales()).toEqual([]);
});

it('a held_elsewhere refusal drops the entry', async () => {
	post.mockResolvedValueOnce({ kind: 'refused', code: 'held_elsewhere', reason: null });
	await mount().pay();
	expect(onRefusal).toHaveBeenCalledWith('pos_checkout.stored_value_held_elsewhere');
	expect(await sales()).toEqual([]);
	expect(onConfirmed).not.toHaveBeenCalled();
});

it('no quote, no confirm', async () => {
	const { result, pay } = mount({ quote: null });
	expect(result.current?.canPay).toBe(false);
	await pay();
	expect(post).not.toHaveBeenCalled();
	expect(await db.getLocal('stored-value-sales')).toBeNull();
});

it('offline writes nothing', async () => {
	await mount({ online: false }).pay();
	expect(onRefusal).toHaveBeenCalledWith('pos_checkout.stored_value_offline');
	expect(post).not.toHaveBeenCalled();
	expect(replay).not.toHaveBeenCalled();
	expect(await db.getLocal('stored-value-sales')).toBeNull();
});

it.each(['not_found', 'order_changed'] as const)('mount replay never posts: %s', async (kind) => {
	await recordStoredValueSent(db, frozen);
	replay.mockResolvedValue({ kind });
	const { result } = mount({ zeroBalance: false, quote: null });
	await waitFor(() =>
		expect(replay).toHaveBeenCalledWith(http, frozen.saleId, frozen.body.confirm_key)
	);
	expect(await sales()).toEqual([expect.objectContaining({ ...frozen, state: 'sent' })]);
	expect(result.current?.canPay).toBe(true);
	expect(post).not.toHaveBeenCalled();
	expect(onConfirmed).not.toHaveBeenCalled();
});

it.each([
	['settle at zero balance drops not_found and never posts', 'not_found', true],
	['settle keeps pending', 'pending', false],
] as const)('%s', async (_name, kind, settled) => {
	await recordStoredValueSent(db, frozen);
	const { result } = mount({ zeroBalance: true });
	await waitFor(() => expect(replay).toHaveBeenCalledTimes(1));
	replay.mockResolvedValueOnce({ kind });
	await act(async () => {
		expect(await result.current!.settle({ dropNotFound: true })).toBe(settled);
	});
	expect(replay).toHaveBeenCalledTimes(2);
	expect(await sales()).toEqual(
		settled ? [] : [expect.objectContaining({ ...frozen, state: 'sent' })]
	);
	expect(post).not.toHaveBeenCalled();
	expect(onConfirmed).not.toHaveBeenCalled();
});

it('a refresh throw still calls onConfirmed with failed', async () => {
	const error = new Error('refresh failed');
	refresh.mockImplementationOnce(async () => {
		expect((await sales())[0]).toMatchObject({ state: 'confirmed', lineId: confirmed.lineId });
		throw error;
	});
	await mount().pay();
	expect(getLogger(['wcpos', 'pos', 'stored-value']).warn).toHaveBeenCalledWith(
		expect.any(String),
		{ context: { error } }
	);
	expect(onConfirmed).toHaveBeenCalledWith(confirmed.remaining, 'failed');
	expect(onRefusal).not.toHaveBeenCalled();
});

it('contract null never touches the stored-value doc', () => {
	const read = jest.spyOn(db, 'getLocal');
	const observe = jest.spyOn(db, 'getLocal$');
	expect(mount({ contract: null }).result.current).toBeNull();
	expect(read).not.toHaveBeenCalled();
	expect(observe).not.toHaveBeenCalled();
	expect(replay).not.toHaveBeenCalled();
	expect(post).not.toHaveBeenCalled();
});

it('ready is true with no request when the order has no stored-value sale', async () => {
	const { result } = mount();
	expect(await result.current!.ready()).toBe(true);
	expect(replay).not.toHaveBeenCalled();
	expect(refresh).not.toHaveBeenCalled();
	expect(post).not.toHaveBeenCalled();
	expect(http.get).not.toHaveBeenCalled();
	expect(http.post).not.toHaveBeenCalled();
});

it('ready replays a sent sale and is true once the order shows it', async () => {
	await recordStoredValueSent(db, frozen);
	let payload: Record<string, unknown> = {};
	const { result } = mount({ latestPayload: () => payload });
	await waitFor(() => expect(replay).toHaveBeenCalledTimes(1));
	replay.mockClear().mockResolvedValueOnce(confirmed);
	refresh.mockImplementationOnce(async () => {
		payload = {
			stored_value: [
				{
					extension: pw,
					order_shape: 'reduces_total',
					kind: 'pw_gift_card',
					line_id: confirmed.lineId,
					code: quote.code,
					display: quote.display,
					amount: confirmed.amount,
				},
			],
		};
		return 'refreshed';
	});
	await act(async () => expect(await result.current!.ready()).toBe(true));
	expect(replay).toHaveBeenCalledWith(http, frozen.saleId, frozen.body.confirm_key);
	expect((await sales())[0]).toMatchObject({ state: 'confirmed', lineId: confirmed.lineId });
	expect(refresh).toHaveBeenCalledTimes(1);
	expect(post).not.toHaveBeenCalled();
});

it('ready refreshes once and is false while a confirmed line is missing from the order', async () => {
	await recordStoredValueSent(db, frozen);
	await markStoredValueConfirmed(db, frozen.orderUuid, frozen.body.confirm_key, confirmed);
	const { result } = mount();
	expect(await result.current!.ready()).toBe(false);
	expect(refresh).toHaveBeenCalledTimes(1);
	expect(refresh).toHaveBeenCalledWith(runtime.engine, frozen.body.order_id);
});

it('ready is false offline with a sent sale', async () => {
	await recordStoredValueSent(db, frozen);
	const { result } = mount({ online: false });
	expect(await result.current!.ready()).toBe(false);
	expect(replay).not.toHaveBeenCalled();
	expect(refresh).not.toHaveBeenCalled();
	expect(post).not.toHaveBeenCalled();
});

describe('remove', () => {
	const key = frozen.body.confirm_key;
	const line = {
		extension: pw,
		order_shape: 'reduces_total',
		kind: 'pw_gift_card',
		line_id: confirmed.lineId,
		code: quote.code,
		display: quote.display,
		amount: confirmed.amount,
	};
	const unconfirm = jest.mocked(unconfirmStoredValue);
	beforeEach(async () => {
		await recordStoredValueSent(db, frozen);
		await markStoredValueConfirmed(db, frozen.orderUuid, key, confirmed);
		unconfirm.mockReset().mockResolvedValue({ kind: 'unconfirmed' });
	});
	function remove(overrides: Partial<Input> = {}, confirmKey = key) {
		const { result } = mount(overrides);
		return act(async () => {
			await result.current!.returnSale(confirmKey);
		});
	}
	function expectNoRequest() {
		expect(unconfirm).not.toHaveBeenCalled();
		expect(post).not.toHaveBeenCalled();
		expect(replay).not.toHaveBeenCalled();
		expect(revision).not.toHaveBeenCalled();
		expect(refresh).not.toHaveBeenCalled();
	}
	it.each(['failed', 'timed-out', 'throws'] as const)(
		'after a Remove whose refresh fails, ready is false while the order still carries the returned entry (%s)',
		async (outcome) => {
			if (outcome === 'throws') refresh.mockRejectedValue(new Error('refresh failed'));
			else refresh.mockResolvedValue(outcome);
			const { result } = mount({ latestPayload: () => ({ stored_value: [line] }) });
			await act(async () => result.current!.returnSale(key));
			expect(await sales()).toEqual([]);
			expect(await result.current!.ready()).toBe(false);
			expect(refresh).toHaveBeenCalledTimes(2);
			expect(await readReturnedStoredValueLines(db, frozen.orderUuid)).toEqual([line.line_id]);
		}
	);
	it('a card redeemed again after a Remove with the same line id is not refused', async () => {
		refresh.mockResolvedValueOnce('failed');
		const { result } = mount({ latestPayload: () => ({ stored_value: [line] }) });
		await act(async () => result.current!.returnSale(key));
		expect(await readReturnedStoredValueLines(db, frozen.orderUuid)).toEqual([line.line_id]);
		await recordStoredValueSent(db, frozen);
		await markStoredValueConfirmed(db, frozen.orderUuid, key, confirmed);
		await expect(result.current!.ready()).resolves.toBe(true);
	});
	it.each(['Remove', 'ready'])(
		'ready refreshes once, then forgets a returned entry the order no longer carries (%s refresh)',
		async (clearedBy) => {
			let lines = [line];
			const { result } = mount({ latestPayload: () => ({ stored_value: lines }) });
			if (clearedBy === 'ready') refresh.mockResolvedValueOnce('timed-out');
			refresh.mockImplementationOnce(async () => {
				lines = [];
				return 'refreshed';
			});
			await act(async () => result.current!.returnSale(key));
			expect(await readReturnedStoredValueLines(db, frozen.orderUuid)).toEqual([line.line_id]);
			expect(await result.current!.ready()).toBe(true);
			expect(await readReturnedStoredValueLines(db, frozen.orderUuid)).toEqual([]);
			expect(refresh).toHaveBeenCalledTimes(clearedBy === 'ready' ? 2 : 1);
		}
	);
	it('ready is false offline while the order carries a returned entry', async () => {
		refresh.mockResolvedValueOnce('failed');
		await remove();
		refresh.mockClear();
		const { result } = mount({ online: false, latestPayload: () => ({ stored_value: [line] }) });
		expect(await result.current!.ready()).toBe(false);
		expect(refresh).not.toHaveBeenCalled();
	});
	it('remove returns the credit before any tender', async () => {
		let entriesAtRefresh: Awaited<ReturnType<typeof sales>> | undefined;
		refresh.mockImplementationOnce(async () => {
			entriesAtRefresh = await sales();
			return 'refreshed';
		});
		await remove();
		expect(unconfirm).toHaveBeenCalledWith(http, frozen.saleId, key);
		expect(await sales()).toEqual([]);
		expect(refresh).toHaveBeenCalledWith(runtime.engine, 1842);
		expect(entriesAtRefresh).toEqual([]);
		expect(onRefusal).not.toHaveBeenCalled();
		expect(post).not.toHaveBeenCalled();
	});
	it.each([
		{ rows: [{ method_id: 'cash', amount: '5.00', id: 'leg', status: 'captured' } as PaymentRow] },
		{ hasLiveLeg: true },
	])('a taken tender blocks remove', async (overrides) => {
		const before = await sales();
		await remove(overrides);
		expectNoRequest();
		expect(onRefusal).toHaveBeenCalledWith('pos_checkout.stored_value_tender_taken');
		expect(await sales()).toEqual(before);
	});
	it('remove offline sends nothing', async () => {
		const before = await sales();
		await remove({ online: false, hasLiveLeg: true });
		expectNoRequest();
		expect(onRefusal).toHaveBeenCalledWith('pos_checkout.stored_value_offline');
		expect(await sales()).toEqual(before);
	});
	it('a missing key sends nothing', async () => {
		const before = await sales();
		await remove({}, 'other');
		expectNoRequest();
		expect(onRefusal).not.toHaveBeenCalled();
		expect(await sales()).toEqual(before);
	});
	it.each([
		['tender_taken', 'tender_taken'],
		['sale_completed', 'refused'],
		['key_reused', 'key_reused'],
		['busy', 'busy'],
	])('a refused remove keeps the entry: %s', async (code, sentence) => {
		const before = await sales();
		unconfirm.mockResolvedValue({ kind: 'refused', code });
		await remove();
		expect(await sales()).toEqual(before);
		expect(onRefusal).toHaveBeenCalledWith(`pos_checkout.stored_value_${sentence}`);
		expect(refresh).not.toHaveBeenCalled();
	});
	it.each([true, false])(
		'an unanswered remove keeps the entry, and ready is false while it is marked (online %s)',
		async (online) => {
			const [before] = await sales();
			unconfirm.mockResolvedValue({ kind: 'unknown' });
			await remove();
			expect(await sales()).toEqual([{ ...before, unconfirming: true }]);
			expect(onRefusal).toHaveBeenCalledWith('pos_checkout.stored_value_host_error');
			expect(refresh).not.toHaveBeenCalled();
			const { result } = mount({ online, latestPayload: () => ({ stored_value: [line] }) });
			expect(await result.current!.ready()).toBe(false);
		}
	);
	it('a second remove while one runs sends nothing', async () => {
		const { result } = mount();
		await act(async () => {
			const first = result.current!.returnSale(key);
			await result.current!.returnSale(key);
			await first;
		});
		expect(unconfirm).toHaveBeenCalledTimes(1);
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(onRefusal).not.toHaveBeenCalled();
	});
});
