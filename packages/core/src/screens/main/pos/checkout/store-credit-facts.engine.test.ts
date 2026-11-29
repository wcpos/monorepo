/** @jest-environment node */
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';

import type { EngineRecord } from '@wcpos/query';
import { pushRecord } from '@wcpos/query/mutations';
import { createFakeWriteServer } from '@wcpos/sync-core/testing';
import type { RxdbSyncEngine } from '@wcpos/sync-engine';
import { createEngineHarness } from '@wcpos/sync-engine/testing';

import { findEngineResident, writeOrderChanges } from '../commands/write-order-changes';
import { getOrderSaveState } from './checkout-mode';
import { readStoreCreditFacts } from './store-credit-facts';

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
const revision = 'sha256:77777777-r1';
const line = { code: 'SC50', discount: '50.000000', discount_tax: '0.000000' };
let engine: RxdbSyncEngine;
let server: ReturnType<typeof createFakeWriteServer>;
let ctx: Parameters<typeof readStoreCreditFacts>[0];

beforeEach(async () => {
	jest
		.mocked(getOrderSaveState)
		.mockReset()
		.mockImplementation(() => null);
	jest.mocked(pushRecord).mockClear();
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
	server.seed(UUID, { id: 4242, revision });
	engine = createEngineHarness({
		site: SITE,
		identity: { site: SITE, storeId: 7, cashierId: `store-credit-${Date.now()}` },
		mode: 'manual',
		fetch: server.fetch,
		intervals: { writeDrainPollMs: 600_000 },
		awaitReady: false,
	}).engine;
	await engine.ready;
	await engine.active()!.database.collections.orders.insert({
		uuid: UUID,
		remoteId: '4242',
		remoteKey: '4242',
		number: '4242',
		posUserId: '',
		posStoreId: '',
		dateCreatedGmt: '2026-11-29T00:00:00',
		customerId: 0,
		status: 'pos-open',
		total: '50.00',
		payload: {
			id: 4242,
			status: 'pos-open',
			total: '50.00',
			currency: 'USD',
			coupon_lines: [line],
		},
		sync: { revision, adopted: { revision, at: 1 }, partial: false, source: 'woo-rest' },
		local: { dirty: false, pendingMutationIds: [] },
	});
	ctx = {
		runtime: { engine } as Parameters<typeof readStoreCreditFacts>[0]['runtime'],
		storeCalculatedTypes: new Set(['smart_coupon']),
	};
});

afterEach(async () => {
	await engine.dispose();
});

const readRecord = async () =>
	(await engine
		.active()!
		.database.collections.orders.findOne(UUID)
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
		changes: (payload) => ({
			meta_data: [
				...((payload.meta_data ?? []) as { key: string; value: unknown }[]),
				{ key: '_wcpos_money_owner_hint', value: 'server' },
			],
		}),
	});
	await engine.sync('write-drain');
	expect(server.received).toHaveLength(0);
	await engine.write({
		collection: 'orders',
		operation: 'update',
		recordId: UUID,
		payload: { customer_note: 'pay' },
		explicit: true,
	});
	jest.mocked(getOrderSaveState).mockReturnValue({ kind: 'saving' });
	let unsubscribe: (() => void) | undefined;
	const count = await new Promise<number | undefined>((resolve, reject) => {
		unsubscribe = engine.queueRows$(
			(rows) => resolve(rows?.filter((row) => row.recordId === UUID).length),
			reject
		);
	}).finally(() => unsubscribe?.());
	process.stdout.write(`SC-E4 pre-read record rows: ${count}\n`);
	const record = await readRecord();
	const facts = await readStoreCreditFacts(ctx, record, true);
	expect(pushRecord).toHaveBeenCalledTimes(0);
	expect(facts).toEqual({ needsConnection: false, emptyCodes: [] });
	expect(server.received.length).toBeGreaterThan(0);
	for (const entry of server.received) expect(entry.recordId).toBe(UUID);
}, 10_000);

it("SC-E5 only the held hint row while save is 'saving': the read pushes it, never waits on it", async () => {
	const manager = { engine } as unknown as Parameters<typeof writeOrderChanges>[0];
	const document = await findEngineResident(manager, 'orders', UUID);
	await writeOrderChanges(manager, {
		document: document as never,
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
