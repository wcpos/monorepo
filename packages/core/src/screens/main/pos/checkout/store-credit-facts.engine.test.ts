/** @jest-environment node */
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';
import { filter, firstValueFrom, Observable } from 'rxjs';

import { awaitWriteOutcome, type EngineRecord } from '@wcpos/query';
import { enqueueRecordWrite, pushRecord } from '@wcpos/query/mutations';
import { createFakeWriteServer } from '@wcpos/sync-core/testing';
import type { QueueRow, RxdbSyncEngine } from '@wcpos/sync-engine';
import { createEngineHarness } from '@wcpos/sync-engine/testing';

import { findEngineResident, writeOrderChanges } from '../commands/write-order-changes';
import { getOrderSaveState } from './checkout-mode';
import { readStoreCreditFacts, STORE_CREDIT_ACK_BUDGET_MS } from './store-credit-facts';

jest.mock('../hooks/use-coupon-context', () => ({
	readCouponContext: async () => ({ storeCalculated: new Map([['sc50', 'smart_coupon']]) }),
}));
jest.mock('./checkout-mode', () => ({ getOrderSaveState: jest.fn(() => null) }));
jest.mock('@wcpos/query/mutations', () => {
	const actual = jest.requireActual('@wcpos/query/mutations');
	return { ...actual, pushRecord: jest.fn(actual.pushRecord) };
});

setPremiumFlag();

const SITE = 'https://store-credit.example.test';
const UUID = '77777777-7777-4777-8777-777777777777';
const UUID2 = '88888888-8888-4888-8888-888888888888';
const line = { code: 'SC50', discount: '50.000000', discount_tax: '0.000000' };
let engine: RxdbSyncEngine;
let server: ReturnType<typeof createFakeWriteServer>;
let gate: Promise<void>;
let ctx: Parameters<typeof readStoreCreditFacts>[0];

beforeEach(async () => {
	jest
		.mocked(getOrderSaveState)
		.mockReset()
		.mockImplementation(() => null);
	jest.mocked(pushRecord).mockClear();
	gate = Promise.resolve();
	server = createFakeWriteServer({
		serialize: (payload) => ({
			total: '50.00',
			currency: 'USD',
			status: 'pos-open',
			date_paid: null,
			payment_method: '',
			...payload,
			coupon_lines: [line],
		}),
	});
	engine = createEngineHarness({
		site: SITE,
		identity: { site: SITE, storeId: 7, cashierId: `store-credit-${Date.now()}` },
		mode: 'manual',
		fetch: (url, init) => gate.then(() => server.fetch(url, init)),
		intervals: { writeDrainPollMs: 600_000 },
		awaitReady: false,
	}).engine;
	await engine.ready;
	await insertOrder(UUID, 4242);
	ctx = {
		runtime: { engine } as Parameters<typeof readStoreCreditFacts>[0]['runtime'],
		storeCalculatedTypes: new Set(['smart_coupon']),
	};
});

async function insertOrder(uuid: string, remoteId: number) {
	const revision = `sha256:${uuid.slice(0, 8)}-r1`;
	server.seed(uuid, { id: remoteId, revision });
	await engine.active()!.database.collections.orders.insert({
		uuid,
		remoteId: String(remoteId),
		remoteKey: String(remoteId),
		number: String(remoteId),
		posUserId: '',
		posStoreId: '',
		dateCreatedGmt: '2026-11-29T00:00:00',
		customerId: 0,
		status: 'pos-open',
		total: '50.00',
		payload: {
			id: remoteId,
			status: 'pos-open',
			total: '50.00',
			currency: 'USD',
			coupon_lines: [line],
		},
		sync: { revision, adopted: { revision, at: 1 }, partial: false, source: 'woo-rest' },
		local: { dirty: false, pendingMutationIds: [] },
	});
}

afterEach(async () => {
	await engine.dispose();
});

const readRecord = async (uuid = UUID) =>
	(await engine
		.active()!
		.database.collections.orders.findOne(uuid)
		.exec()) as EngineRecord<'orders'>;

it('SC-E1 the tender read sends the held open-cart edit to the store within the budget', async () => {
	await engine.write({
		collection: 'orders',
		operation: 'update',
		recordId: UUID,
		payload: { customer_note: 'edited after Pay' },
	});
	await engine.sync('write-drain');
	expect(server.received).toHaveLength(0);
	const record = await readRecord();
	expect(record.local?.pendingMutationIds).toHaveLength(1);
	const facts = await readStoreCreditFacts(ctx, record, true);
	expect(pushRecord).toHaveBeenCalledTimes(1);
	expect({ writes: server.received, facts }).toEqual({
		writes: [expect.objectContaining({ operation: 'update', recordId: UUID })],
		facts: { needsConnection: false, emptyCodes: [] },
	});
}, 10_000);

it('SC-E2 an unheld order with nothing pending sends nothing', async () => {
	const record = await readRecord();
	await expect(readStoreCreditFacts(ctx, record, true)).resolves.toEqual({
		needsConnection: false,
		emptyCodes: [],
	});
	expect(pushRecord).toHaveBeenCalledTimes(0);
	expect(server.received).toHaveLength(0);
});

it('SC-E3 the tender read sends the held money-owner hint row', async () => {
	const manager = { engine } as unknown as Parameters<typeof writeOrderChanges>[0];
	const document = await findEngineResident(manager, 'orders', UUID);
	// money-owner-hint-writer.ts adds this hint when the server's money diverges.
	await writeOrderChanges(manager, {
		document: document as never,
		registerId: null,
		changes: (payload) => ({
			meta_data: [
				...((payload.meta_data ?? []) as { key: string; value: unknown }[]),
				{ key: '_wcpos_money_owner_hint', value: 'server' },
			],
		}),
	});
	await engine.sync('write-drain');
	expect(server.received).toHaveLength(0);
	const record = await readRecord();
	expect(record.local?.pendingMutationIds).toHaveLength(1);
	const facts = await readStoreCreditFacts(ctx, record, true);
	expect(pushRecord).toHaveBeenCalledTimes(1);
	expect({ writes: server.received, facts }).toEqual({
		writes: [expect.objectContaining({ operation: 'update', recordId: UUID })],
		facts: { needsConnection: false, emptyCodes: [] },
	});
	expect(server.received[0].payload).toMatchObject({
		meta_data: expect.arrayContaining([
			expect.objectContaining({ key: '_wcpos_money_owner_hint', value: 'server' }),
		]),
	});
}, 10_000);

it("SC-E4 a held hint row with Pay's explicit row in flight: the read waits on Pay's row and pushes nothing", async () => {
	const manager = { engine } as unknown as Parameters<typeof writeOrderChanges>[0];
	const document = await findEngineResident(manager, 'orders', UUID);
	await writeOrderChanges(manager, {
		document: document as never,
		registerId: null,
		changes: (payload) => ({
			meta_data: [
				...((payload.meta_data ?? []) as { key: string; value: unknown }[]),
				{ key: '_wcpos_money_owner_hint', value: 'server' },
			],
		}),
	});
	await engine.sync('write-drain');
	expect(server.received).toHaveLength(0);
	await enqueueRecordWrite(manager as never, (await readRecord()) as never);
	jest.mocked(getOrderSaveState).mockReturnValue({ kind: 'saving' });
	// The engine coalesces Pay's update into the held hint row, so Pay's push sends the hint to the store in one explicit queue row.
	const record = await readRecord();
	const facts = await readStoreCreditFacts(ctx, record, true);
	expect(pushRecord).toHaveBeenCalledTimes(0);
	expect(facts).toEqual({ needsConnection: false, emptyCodes: [] });
	expect(server.received.length).toBeGreaterThan(0);
	for (const entry of server.received) expect(entry.recordId).toBe(UUID);
	expect(server.received.at(-1)?.payload).toMatchObject({
		meta_data: expect.arrayContaining([
			expect.objectContaining({ key: '_wcpos_money_owner_hint', value: 'server' }),
		]),
	});
}, 10_000);

it("SC-E5 only the held hint row while save is 'saving': the read pushes it, never waits on it", async () => {
	const manager = { engine } as unknown as Parameters<typeof writeOrderChanges>[0];
	const document = await findEngineResident(manager, 'orders', UUID);
	await writeOrderChanges(manager, {
		document: document as never,
		registerId: null,
		changes: (payload) => ({
			meta_data: [
				...((payload.meta_data ?? []) as { key: string; value: unknown }[]),
				{ key: '_wcpos_money_owner_hint', value: 'server' },
			],
		}),
	});
	await engine.sync('write-drain');
	expect(server.received).toHaveLength(0);
	jest.mocked(getOrderSaveState).mockReturnValue({ kind: 'saving' });
	const record = await readRecord();
	const facts = await readStoreCreditFacts(ctx, record, true);
	expect(pushRecord).toHaveBeenCalledTimes(1);
	expect(facts).toEqual({ needsConnection: false, emptyCodes: [] });
	expect(server.received).toEqual([expect.objectContaining({ recordId: UUID })]);
}, 10_000);

it("SC-E6 another order's explicit push in the queue does not make this read wait on its own held row", async () => {
	await insertOrder(UUID2, 4343);
	const manager = { engine } as unknown as Parameters<typeof writeOrderChanges>[0];
	const document = await findEngineResident(manager, 'orders', UUID);
	await writeOrderChanges(manager, {
		document: document as never,
		registerId: null,
		changes: (payload) => ({
			meta_data: [
				...((payload.meta_data ?? []) as { key: string; value: unknown }[]),
				{ key: '_wcpos_money_owner_hint', value: 'server' },
			],
		}),
	});
	await engine.sync('write-drain');
	expect(server.received).toHaveLength(0);
	await enqueueRecordWrite(manager as never, (await readRecord(UUID2)) as never);
	const facts = await readStoreCreditFacts(ctx, await readRecord(), true);
	expect(pushRecord).toHaveBeenCalledTimes(1);
	expect(facts).toEqual({ needsConnection: false, emptyCodes: [] });
	expect(server.received).toContainEqual(expect.objectContaining({ recordId: UUID }));
}, 10_000);

it('SC-E7 a dead-lettered explicit row of this order does not make the read wait on its held row', async () => {
	server.script(() => (server.received.length === 1 ? { kind: 'invalid_param' } : undefined));
	const manager = { engine } as unknown as Parameters<typeof writeOrderChanges>[0];
	await enqueueRecordWrite(manager as never, (await readRecord()) as never);
	await engine.sync('write-drain');
	const document = await findEngineResident(manager, 'orders', UUID);
	await writeOrderChanges(manager, {
		document: document as never,
		registerId: null,
		changes: (payload) => ({
			meta_data: [
				...((payload.meta_data ?? []) as { key: string; value: unknown }[]),
				{ key: '_wcpos_money_owner_hint', value: 'server' },
			],
		}),
	});
	await engine.sync('write-drain');
	const rows = await firstValueFrom(
		new Observable<readonly QueueRow[] | null>((subscriber) =>
			engine.queueRows$(
				(value) => subscriber.next(value),
				(error) => subscriber.error(error)
			)
		)
	);
	expect(rows).toContainEqual(
		expect.objectContaining({ recordId: UUID, status: 'rejected', explicit: true })
	);
	expect(rows?.filter((row) => !row.explicit)).toContainEqual(
		expect.objectContaining({ recordId: UUID, status: 'pending' })
	);
	const facts = await readStoreCreditFacts(ctx, await readRecord(), true);
	expect(pushRecord).toHaveBeenCalledTimes(1);
	expect(facts?.needsConnection).toBe(false);
}, 10_000);

it("SC-E8 Pay's explicit row in flight with the hint row behind it: the read waits on Pay, then pushes the hint once", async () => {
	let release!: () => void;
	gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const manager = { engine } as unknown as Parameters<typeof writeOrderChanges>[0];
	await enqueueRecordWrite(manager as never, (await readRecord()) as never);
	const drain = engine.sync('write-drain');
	const orderRows$ = new Observable<readonly QueueRow[]>((subscriber) =>
		engine.queueRows$(
			(rows) => subscriber.next(rows?.filter((row) => row.recordId === UUID) ?? []),
			(error) => subscriber.error(error)
		)
	);
	await firstValueFrom(
		orderRows$.pipe(filter((rows) => rows.some((row) => row.status === 'claimed')))
	);
	const document = await findEngineResident(manager, 'orders', UUID);
	await writeOrderChanges(manager, {
		document: document as never,
		registerId: null,
		changes: (payload) => ({
			meta_data: [
				...((payload.meta_data ?? []) as { key: string; value: unknown }[]),
				{ key: '_wcpos_money_owner_hint', value: 'server' },
			],
		}),
	});
	const rows = [...(await firstValueFrom(orderRows$))].sort(
		(left, right) => left.seq! - right.seq!
	);
	expect(rows.map((row) => [row.status, row.explicit ?? false])).toEqual([
		['claimed', true],
		['pending', false],
	]);
	jest.mocked(getOrderSaveState).mockReturnValue({ kind: 'saving' });
	let payAcked = false;
	const ack = awaitWriteOutcome(engine, rows[0].mutationId).then(() => {
		payAcked = true;
	});
	const push = jest.mocked(pushRecord).getMockImplementation()!;
	const ackAtPush: boolean[] = [];
	const record = await readRecord();
	await jest.mocked(pushRecord).withImplementation(
		(...args) => {
			ackAtPush.push(payAcked);
			return push(...args);
		},
		async () => {
			setTimeout(release, 200);
			const started = Date.now();
			const facts = await readStoreCreditFacts(ctx, record, true);
			const elapsed = Date.now() - started;
			await Promise.all([ack, drain]);
			expect(facts).toEqual({ needsConnection: false, emptyCodes: [] });
			expect(elapsed).toBeLessThan(STORE_CREDIT_ACK_BUDGET_MS);
		}
	);
	expect(pushRecord).toHaveBeenCalledTimes(1);
	expect(ackAtPush).toEqual([true]);
	expect(server.received.filter((entry) => entry.recordId === UUID).at(-1)?.payload).toMatchObject({
		meta_data: expect.arrayContaining([
			expect.objectContaining({ key: '_wcpos_money_owner_hint', value: 'server' }),
		]),
	});
}, 10_000);

it('SC-E10 the read waits only once on an explicit row that stays listed after acknowledgement', async () => {
	const row: QueueRow = {
		collectionName: 'orders',
		recordId: UUID,
		explicit: true,
		status: 'pending',
		mutationId: 'm-stuck',
		operation: 'update',
		origin: 'existing',
		payload: { coupon_lines: [line] },
		baseRevision: 'r1',
		queuedAt: '2026-11-29T00:00:00Z',
	};
	let stuckSubscriptions = 0;
	const stubEngine = {
		queueRows$(listener: Parameters<RxdbSyncEngine['queueRows$']>[0]) {
			listener(stuckSubscriptions < 2 ? [row] : []);
			return () => {};
		},
		events(listener: Parameters<RxdbSyncEngine['events']>[0]) {
			stuckSubscriptions++;
			listener({
				type: 'write-acknowledged',
				mutationId: row.mutationId,
				collection: row.collectionName,
				recordId: UUID,
				currentRevision: 'r2',
			});
			return () => {};
		},
		status: () => ({ authRequired: false }),
		sync: async () => {},
	};
	const record = {
		uuid: UUID,
		getLatest: () => ({
			payload: row.payload,
			local: { dirty: true, pendingMutationIds: [row.mutationId] },
		}),
	} as unknown as EngineRecord<'orders'>;
	const runtime = { engine: stubEngine } as unknown as typeof ctx.runtime;
	jest.mocked(pushRecord).mockResolvedValueOnce(record);
	await expect(readStoreCreditFacts({ ...ctx, runtime }, record, true)).resolves.toMatchObject({
		needsConnection: true,
	});
	expect(stuckSubscriptions).toBe(1);
	expect(pushRecord).toHaveBeenCalledTimes(1);
});
