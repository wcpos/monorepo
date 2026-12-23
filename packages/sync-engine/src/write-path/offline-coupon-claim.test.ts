import { describe, expect, it } from 'vitest';
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';

import { createFakeWriteServer } from '@wcpos/sync-core/testing';
import type { StoreScopeIdentity } from '@wcpos/sync-core';

import {
	createEngineHarness,
	memoryEngineStorage,
	remoteId,
	scriptedConnectivity,
} from '../testing';
import { claimOfflineCoupons, REFUSED_COUPON_CLAIM_KEY } from './offline-coupon-claim';
import { compareOrderMoneyAtAck } from './store-calculated-coupons';
import { preserveEquivalentLocalPrecision } from './order-money-divergence';

import type { RxdbSyncEngine } from '../create-rxdb-sync-engine';

setPremiumFlag();

const SITE = 'https://claim.example.test';
const ORDER = '81111111-1111-4111-8111-111111111111';
const LINE = '82222222-2222-4222-8222-222222222222';
const UUID_KEY = '_woocommerce_pos_uuid';
const CLAIM = { key: REFUSED_COUPON_CLAIM_KEY, value: true };
/**
 * The host's ledger read is order-math's `hasOfflineManualLeg`; the engine only sees its answer. The
 * stub keys on the ledger's own meta key, which a whole-order answer replaces with the store's.
 */
const OFFLINE_CASH = '_wcpos_payments';
const cashTakenOffline = (order: Record<string, unknown>) =>
	(order.meta_data as { key?: string }[]).some((entry) => entry.key === OFFLINE_CASH);

const coupon = (over: Record<string, unknown> = {}) => ({
	code: 'save10',
	discount: '1.00',
	discount_tax: '0.10',
	meta_data: [{ key: UUID_KEY, value: LINE }],
	...over,
});
const lineItems = [
	{ product_id: 5, quantity: 1, subtotal: '10.00', total: '9.00', meta_data: [] as object[] },
];

let scopes = 0;
function freshIdentity(): StoreScopeIdentity {
	scopes += 1;
	return { site: SITE, storeId: 7, cashierId: `claim-${scopes}` };
}

async function setup(
	options: {
		fetch?: (
			server: ReturnType<typeof createFakeWriteServer>
		) => (url: string, init?: RequestInit) => Promise<Response>;
		residentCoupons?: object[];
	} = {}
) {
	const server = createFakeWriteServer();
	server.seed(ORDER, { id: 42, revision: 'sha256:claim-r1' });
	const connectivity = scriptedConnectivity('offline');
	const clock = { nowMs: 1_766_448_000_000 };
	const identity = freshIdentity();
	const storage = memoryEngineStorage();
	const open = async () => {
		const opened = createEngineHarness({
			site: SITE,
			identity,
			storage,
			mode: 'manual',
			fetch: options.fetch?.(server) ?? ((url, init) => server.fetch(url, init as never)),
			now: () => clock.nowMs,
			connectivitySignal: connectivity.signal,
			routes: { '/changes/config-fingerprint': { fingerprints: {} } },
			ports: { cashTakenOffline },
			awaitReady: false,
		}).engine;
		await opened.ready;
		return opened;
	};
	const engine = await open();
	await orders(engine).insert({
		posUserId: '',
		posStoreId: '',
		uuid: ORDER,
		remoteId: remoteId(42),
		remoteKey: String(remoteId(42)),
		number: '1042',
		dateCreatedGmt: '2026-12-23T00:00:00',
		status: 'pending',
		total: '9.90',
		customerId: 0,
		// The till writes its resident before it queues: the cart's coupon is on it.
		payload: {
			id: 42,
			status: 'pending',
			coupon_lines: options.residentCoupons ?? [coupon()],
			meta_data: [{ key: UUID_KEY, value: ORDER }],
		},
		sync: { revision: 'sha256:claim-r1', partial: false, source: 'woo-rest' },
		local: { dirty: false, pendingMutationIds: [] },
	});
	const updates = () => server.received.filter((env) => env.operation === 'update');
	const pushedCoupons = (index: number) =>
		(updates()[index]?.payload as { coupon_lines?: Record<string, unknown>[] }).coupon_lines;
	return { server, engine, open, connectivity, clock, updates, pushedCoupons };
}

function orders(engine: RxdbSyncEngine) {
	return engine.active()!.database.collections.orders as unknown as {
		insert(doc: unknown): Promise<unknown>;
		findOne(id: string): {
			exec(): Promise<{
				incrementalModify(
					fn: (d: Record<string, unknown>) => Record<string, unknown>
				): Promise<unknown>;
			} | null>;
		};
	};
}

/** The offline record's mirror: a resident-only ledger write, never a queued row. */
async function recordCashOffline(engine: RxdbSyncEngine) {
	const doc = await orders(engine).findOne(ORDER).exec();
	await doc!.incrementalModify((data) => {
		const payload = data.payload as { meta_data: object[] };
		return {
			...data,
			payload: { ...payload, meta_data: [...payload.meta_data, { key: OFFLINE_CASH, value: 1 }] },
		};
	});
}

/** The Pay press offline: the whole cart queued as the explicit row, before any cash. */
function payOffline(engine: RxdbSyncEngine, coupons: object[], explicit = true) {
	return engine.write({
		collection: 'orders',
		operation: 'update',
		recordId: ORDER,
		payload: { id: 42, line_items: lineItems, coupon_lines: coupons },
		...(explicit ? { explicit: true } : {}),
	});
}

const storeAnswersWithoutCash =
	(server: ReturnType<typeof createFakeWriteServer>) =>
	async (url: string, init?: RequestInit): Promise<Response> => {
		const response = await server.fetch(url, init as never);
		if (!url.includes('/push/') || !response.ok) return response;
		const body = (await response.json()) as { document: Record<string, unknown> };
		// The store has the order, not the deferred payment: its ledger holds no cash yet.
		const whole = { total: '9.90', currency: 'USD', status: 'pending', date_paid: null };
		const document = { ...body.document, ...whole, payment_method: '' };
		return Response.json({ ...body, document }, { status: response.status });
	};

describe('claimOfflineCoupons', () => {
	it('claims a live line without a server id and keeps its uuid, discount and discount_tax', () => {
		expect(claimOfflineCoupons({ coupon_lines: [coupon()] })).toEqual({
			coupon_lines: [{ ...coupon(), meta_data: [{ key: UUID_KEY, value: LINE }, CLAIM] }],
		});
	});

	it('leaves a line the store accepted, a removal and a claimed line as they are', () => {
		const payload = {
			coupon_lines: [
				coupon({ id: 31 }),
				{ id: 32, code: null },
				coupon({ meta_data: [{ key: UUID_KEY, value: LINE }, CLAIM] }),
			],
		};
		expect(claimOfflineCoupons(payload)).toBe(payload);
		const none = { line_items: lineItems };
		expect(claimOfflineCoupons(none)).toBe(none);
		const other = { coupon_lines: [coupon()] };
		expect(claimOfflineCoupons(other, new Set(['another-line']))).toBe(other);
	});
});

describe('the drain claims an offline coupon once cash was taken offline', () => {
	it('Pay queued offline, then cash recorded offline: the push carries the claim', async () => {
		const { engine, connectivity, pushedCoupons } = await setup();
		try {
			await payOffline(engine, [coupon()]);
			await recordCashOffline(engine);
			connectivity.set('online');
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 1, rejected: 0 });
			expect(pushedCoupons(0)).toEqual([
				{
					code: 'save10',
					discount: '1.00',
					discount_tax: '0.10',
					meta_data: [{ key: UUID_KEY, value: LINE }, CLAIM],
				},
			]);
		} finally {
			await engine.dispose();
		}
	});

	it('no cash taken offline: the coupon goes unclaimed and the store judges it as today', async () => {
		const { engine, connectivity, pushedCoupons } = await setup();
		try {
			await payOffline(engine, [coupon()]);
			connectivity.set('online');
			await engine.sync('write-drain');
			expect(pushedCoupons(0)).toEqual([coupon()]);
		} finally {
			await engine.dispose();
		}
	});

	it('a line holding a server id and a removed line are never claimed', async () => {
		const accepted = [coupon({ id: 31 }), { id: 32, code: null }];
		const { engine, connectivity, pushedCoupons } = await setup({ residentCoupons: accepted });
		try {
			await payOffline(engine, [coupon({ id: 31 }), { id: 32, code: null }]);
			await recordCashOffline(engine);
			connectivity.set('online');
			await engine.sync('write-drain');
			expect(pushedCoupons(0)).toEqual([coupon({ id: 31 }), { id: 32, code: null }]);
		} finally {
			await engine.dispose();
		}
	});

	it('a cart recalculated between Pay and the drain is claimed on every row as it was queued', async () => {
		const { engine, connectivity, pushedCoupons } = await setup();
		try {
			await payOffline(engine, [coupon()]);
			await payOffline(engine, [coupon({ discount: '0.90', discount_tax: '0.09' })], false);
			await recordCashOffline(engine);
			connectivity.set('online');
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 2, rejected: 0 });
			expect(pushedCoupons(0)?.[0]).toMatchObject({ discount: '1.00', meta_data: [{}, CLAIM] });
			expect(pushedCoupons(1)?.[0]).toMatchObject({ discount: '0.90', discount_tax: '0.09' });
			expect(pushedCoupons(1)?.[0]?.meta_data).toContainEqual(CLAIM);
		} finally {
			await engine.dispose();
		}
	});

	it("keeps the claim on a later row after a whole-order answer replaced the ledger with the store's", async () => {
		const { engine, connectivity, pushedCoupons } = await setup({ fetch: storeAnswersWithoutCash });
		try {
			await payOffline(engine, [coupon()]);
			await recordCashOffline(engine);
			// The deferred record's pre-flight: pending order work is pushed first, behind Pay.
			await payOffline(engine, [coupon()]);
			connectivity.set('online');
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 2, rejected: 0 });
			expect(pushedCoupons(0)?.[0]?.meta_data).toContainEqual(CLAIM);
			expect(pushedCoupons(1)?.[0]?.meta_data).toContainEqual(CLAIM);
		} finally {
			await engine.dispose();
		}
	});

	it('claims the Pay row when a coupon-free save queued ahead of it was answered first', async () => {
		const { engine, connectivity, pushedCoupons } = await setup({ fetch: storeAnswersWithoutCash });
		try {
			await payOffline(engine, []);
			await payOffline(engine, [coupon()]);
			await recordCashOffline(engine);
			connectivity.set('online');
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 2, rejected: 0 });
			expect(pushedCoupons(1)?.[0]?.meta_data).toContainEqual(CLAIM);
		} finally {
			await engine.dispose();
		}
	});

	it('the proof survives an app restart after the store answered the first row', async () => {
		const setupResult = await setup({ fetch: storeAnswersWithoutCash });
		const { connectivity, pushedCoupons, open } = setupResult;
		let engine = setupResult.engine;
		try {
			await payOffline(engine, [coupon()]);
			await recordCashOffline(engine);
			connectivity.set('online');
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 1 });
			// What any later snapshot of the resident carries, its grafted ids included.
			const resident = (await orders(engine).findOne(ORDER).exec()) as unknown as {
				toJSON(): { payload: { coupon_lines: { meta_data: object[] }[] } };
			};
			expect(resident.toJSON().payload.coupon_lines[0].meta_data).toContainEqual(CLAIM);
			await engine.dispose();
			engine = await open();
			await payOffline(engine, [coupon()]);
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 1, rejected: 0 });
			expect(pushedCoupons(1)?.[0]?.meta_data).toContainEqual(CLAIM);
		} finally {
			await engine.dispose();
		}
	});

	it('POS-2PN: a row sent once before the cash press is re-sent byte-identical, unclaimed', async () => {
		let pushes = 0;
		const { engine, connectivity, clock, updates } = await setup({
			fetch: (server) => async (url, init) => {
				const response = await server.fetch(url, init as never);
				if (url.includes('/push/') && ++pushes === 1) throw new TypeError('answer lost');
				return response;
			},
		});
		try {
			await payOffline(engine, [coupon()]);
			connectivity.set('online');
			expect((await engine.sync('write-drain')).failed).toBe(1);
			await recordCashOffline(engine);
			clock.nowMs += 120_000;
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 1, rejected: 0 });
			expect(updates()[1]).toEqual(updates()[0]);
			expect((updates()[1].payload as { coupon_lines: object[] }).coupon_lines).toEqual([coupon()]);
		} finally {
			await engine.dispose();
		}
	});
});

describe("the store's answer to a claim", () => {
	const pushed = {
		...claimOfflineCoupons({ id: 42, line_items: lineItems, coupon_lines: [coupon()] }),
		total: '9.90',
		discount_total: '1.00',
		discount_tax: '0.10',
	};
	const ack = (row: Record<string, unknown>) => ({
		id: 42,
		total: '9.900000',
		discount_total: '1.000000',
		discount_tax: '0.100000',
		line_items: lineItems.map((line) => ({ ...line, id: 7 })),
		coupon_lines: [row],
	});
	const check = (acked: Record<string, unknown>) =>
		compareOrderMoneyAtAck({
			storeCalculatedCouponTypes: new Set(['smart_coupon']),
			pushed,
			acked,
		});

	it('the recorded pos-discount row, paired by uuid, is clean and adopts the till totals', () => {
		const acked = ack({
			id: 31,
			code: 'pos-discount',
			discount: '1.00',
			discount_tax: '0.10',
			meta_data: [
				{ key: '_wcpos_quick_discount', value: { discount_type: 'fixed_cart', amount: '1.10' } },
				{ key: '_wcpos_refused_coupon', value: { code: 'save10', reason: 'expired' } },
				{ key: UUID_KEY, value: LINE },
			],
		});
		expect(check(acked)).toEqual({ kind: 'clean' });
		const adopted = preserveEquivalentLocalPrecision(pushed, acked);
		expect(adopted).toMatchObject({ total: '9.90', discount_total: '1.00', discount_tax: '0.10' });
		expect(claimOfflineCoupons(adopted)).toBe(adopted);
	});

	it('a coupon the store accepts is clean, echoed claim or not, and is never re-claimed', () => {
		for (const meta of [
			[{ key: UUID_KEY, value: LINE }],
			[{ key: UUID_KEY, value: LINE }, CLAIM],
		]) {
			const acked = ack({
				id: 31,
				code: 'save10',
				discount: '1.00',
				discount_tax: '0.10',
				meta_data: meta,
			});
			expect(check(acked)).toEqual({ kind: 'clean' });
			expect(claimOfflineCoupons(acked)).toBe(acked);
		}
	});
});
