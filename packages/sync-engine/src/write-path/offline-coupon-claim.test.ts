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
 * The host's ledger read is order-math's `readOfflineManualLeg`; the engine only sees its answer.
 * The stub keys on the ledger's own meta key, which a whole-order answer replaces with the store's.
 */
const LEDGER = '_wcpos_payments';
const offlineManualLeg = (order: Record<string, unknown>) =>
	((order.meta_data as { key?: string; value?: unknown }[]).find((entry) => entry.key === LEDGER)
		?.value as 'taken' | 'revoked' | undefined) ?? null;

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
		leg?: typeof offlineManualLeg;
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
			ports: { offlineManualLeg: options.leg ?? offlineManualLeg },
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
				toJSON(): { payload: { coupon_lines: Record<string, unknown>[] } };
			} | null>;
		};
	};
}

/** The offline record's mirror (or its void): a resident-only ledger write, never a queued row. */
async function recordCashOffline(engine: RxdbSyncEngine, leg: 'taken' | 'revoked' = 'taken') {
	const doc = await orders(engine).findOne(ORDER).exec();
	await doc!.incrementalModify((data) => {
		const payload = data.payload as { meta_data: { key?: string }[] };
		const meta = payload.meta_data.filter((entry) => entry.key !== LEDGER);
		return { ...data, payload: { ...payload, meta_data: [...meta, { key: LEDGER, value: leg }] } };
	});
}

/**
 * Once armed, the void lands inside the next resident write, after that write's lookup and before
 * its modifier reads the document: the gap between any check the drain makes and that write.
 */
function voidAtNextResidentWrite(engine: RxdbSyncEngine) {
	let armed = false;
	const collection = engine.active()!.database.collections.orders as unknown as {
		findOne: (...args: unknown[]) => object;
	};
	const findOne = collection.findOne.bind(collection);
	const forward = <T extends object>(target: T, name: string, hooked: unknown) =>
		new Proxy(target, {
			get: (t, prop) => {
				if (prop === name && armed) return hooked;
				const value = Reflect.get(t, prop, t);
				return typeof value === 'function' ? value.bind(t) : value;
			},
		});
	collection.findOne = (...args) => {
		const query = findOne(...args) as { exec(): Promise<object | null> };
		return forward(query, 'exec', async () => {
			const doc = (await query.exec()) as { incrementalModify(fn: unknown): Promise<unknown> };
			return (
				doc &&
				forward(doc, 'incrementalModify', async (fn: unknown) => {
					armed = false;
					await recordCashOffline(engine, 'revoked');
					return doc.incrementalModify(fn);
				})
			);
		});
	};
	return () => {
		armed = true;
	};
}

async function residentCoupons(engine: RxdbSyncEngine) {
	return (await orders(engine).findOne(ORDER).exec())!.toJSON().payload.coupon_lines;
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

/** The store's answer to a revision refresh: the order at the revision it holds. */
function revisionRoute(url: string, revision = 'sha256:claim-r1'): Response {
	if (!new URL(url).pathname.endsWith('/orders')) throw new Error(`unexpected ${url}`);
	return Response.json([
		{
			id: 42,
			_rxdb_revision: revision,
			number: '1042',
			status: 'pending',
			total: '9.90',
			currency: 'USD',
			date_created_gmt: '2026-12-23T00:00:00',
			date_modified_gmt: '2026-12-23T00:00:01',
			customer_id: 0,
			meta_data: [{ id: 1, key: UUID_KEY, value: ORDER }],
		},
	]);
}

describe('claimOfflineCoupons', () => {
	it('claims a live line without a server id and keeps its uuid, discount and discount_tax', () => {
		expect(claimOfflineCoupons({ coupon_lines: [coupon()] }, 'all')).toEqual({
			coupon_lines: [{ ...coupon(), meta_data: [{ key: UUID_KEY, value: LINE }, CLAIM] }],
		});
	});

	it('leaves a line the store accepted and a claimed line as they are', () => {
		const payload = {
			coupon_lines: [
				coupon({ id: 31, meta_data: [{ key: UUID_KEY, value: LINE }, CLAIM] }),
				{ id: 32, code: null },
				coupon({ meta_data: [{ key: UUID_KEY, value: LINE }, CLAIM] }),
			],
		};
		expect(claimOfflineCoupons(payload, 'all')).toBe(payload);
		const none = { line_items: lineItems };
		expect(claimOfflineCoupons(none, 'all')).toBe(none);
		const other = { coupon_lines: [coupon()] };
		expect(claimOfflineCoupons(other, new Set(['another-line']))).toBe(other);
	});

	it('takes the claim off a removed line always, and off an id-less line on none', () => {
		const claimed = { meta_data: [{ key: UUID_KEY, value: LINE }, CLAIM] };
		const payload = { coupon_lines: [{ id: 32, code: null, ...claimed }, coupon(claimed)] };
		expect(claimOfflineCoupons(payload, 'all').coupon_lines).toEqual([
			{ id: 32, code: null, meta_data: [{ key: UUID_KEY, value: LINE }] },
			coupon(claimed),
		]);
		expect(claimOfflineCoupons(payload, 'none').coupon_lines).toEqual([
			{ id: 32, code: null, meta_data: [{ key: UUID_KEY, value: LINE }] },
			coupon(),
		]);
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

	it('a line holding a server id is never claimed, and a removed line loses the claim', async () => {
		const removed = { id: 32, code: null, meta_data: [{ key: UUID_KEY, value: LINE }, CLAIM] };
		const accepted = [coupon({ id: 31 }), removed];
		const { engine, connectivity, pushedCoupons } = await setup({ residentCoupons: accepted });
		try {
			await payOffline(engine, accepted);
			await recordCashOffline(engine);
			connectivity.set('online');
			await engine.sync('write-drain');
			const tombstone = { id: 32, code: null, meta_data: [{ key: UUID_KEY, value: LINE }] };
			expect(pushedCoupons(0)).toEqual([coupon({ id: 31 }), tombstone]);
			expect(await residentCoupons(engine)).toEqual([coupon({ id: 31 }), tombstone]);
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

	it('an offline leg voided or reversed before any push makes no claim and leaves no stamp', async () => {
		const { engine, connectivity, pushedCoupons } = await setup();
		try {
			await payOffline(engine, [coupon()]);
			await recordCashOffline(engine);
			await recordCashOffline(engine, 'revoked');
			connectivity.set('online');
			await engine.sync('write-drain');
			expect(pushedCoupons(0)).toEqual([coupon()]);
			expect(await residentCoupons(engine)).toEqual([coupon()]);
		} finally {
			await engine.dispose();
		}
	});

	it('a leg revoked after the stamp takes it off the resident and off the next row', async () => {
		let pushes = 0;
		const { engine, connectivity, clock, pushedCoupons } = await setup({
			fetch: (server) => async (url, init) => {
				if (url.includes('/push/') && ++pushes === 1) throw new TypeError('store unreachable');
				return server.fetch(url, init as never);
			},
		});
		try {
			await payOffline(engine, [coupon()]);
			await recordCashOffline(engine);
			connectivity.set('online');
			expect((await engine.sync('write-drain')).failed).toBe(1);
			expect((await residentCoupons(engine))[0].meta_data).toContainEqual(CLAIM);
			await recordCashOffline(engine, 'revoked');
			await payOffline(engine, [coupon()]);
			clock.nowMs += 120_000;
			await engine.sync('write-drain');
			expect(pushedCoupons(1)).toEqual([coupon()]);
			expect(await residentCoupons(engine)).toEqual([coupon()]);
		} finally {
			await engine.dispose();
		}
	});

	it("a void recorded while the stamped row is in flight survives the store's whole-order answer", async () => {
		let voidInFlight: (() => Promise<void>) | undefined;
		const { engine, connectivity, pushedCoupons } = await setup({
			fetch: (server) => async (url, init) => {
				const recordVoid = url.includes('/push/') ? voidInFlight : undefined;
				voidInFlight = recordVoid ? undefined : voidInFlight;
				await recordVoid?.();
				return storeAnswersWithoutCash(server)(url, init);
			},
		});
		try {
			await payOffline(engine, [coupon()]);
			await recordCashOffline(engine);
			await payOffline(engine, [coupon()]);
			voidInFlight = () => recordCashOffline(engine, 'revoked');
			connectivity.set('online');
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 2, rejected: 0 });
			expect(pushedCoupons(0)?.[0]?.meta_data).toContainEqual(CLAIM);
			expect(pushedCoupons(1)?.[0]?.meta_data).not.toContainEqual(CLAIM);
		} finally {
			await engine.dispose();
		}
	});

	it("a void recorded while the stamped row is in flight survives a 409's re-anchor", async () => {
		let pushes = 0;
		const { engine, server, connectivity, pushedCoupons } = await setup({
			fetch: (server) => async (url, init) => {
				if (url.includes('/push/') && ++pushes === 1) await recordCashOffline(engine, 'revoked');
				return server.fetch(url, init as never);
			},
		});
		const current = {
			id: 42,
			...{ total: '9.90', currency: 'USD', status: 'pending', date_paid: null, payment_method: '' },
			coupon_lines: [coupon()],
			meta_data: [{ key: UUID_KEY, value: ORDER }],
		};
		server.script(() =>
			pushes === 1 ? { kind: 'conflict', current, currentRevision: 'sha256:claim-r1' } : undefined
		);
		try {
			await payOffline(engine, [coupon()]);
			await recordCashOffline(engine);
			connectivity.set('online');
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 1, rejected: 0 });
			expect(pushedCoupons(0)?.[0]?.meta_data).toContainEqual(CLAIM);
			expect(pushedCoupons(1)?.[0]?.meta_data).not.toContainEqual(CLAIM);
		} finally {
			await engine.dispose();
		}
	});

	it("a void landing inside the whole-order answer's own write is honoured on the next row", async () => {
		let pushes = 0;
		let arm = () => {};
		const { engine, connectivity, pushedCoupons } = await setup({
			fetch: (server) => async (url, init) => {
				const response = await storeAnswersWithoutCash(server)(url, init);
				if (url.includes('/push/') && ++pushes === 1) arm();
				return response;
			},
		});
		arm = voidAtNextResidentWrite(engine);
		try {
			await payOffline(engine, [coupon()]);
			await recordCashOffline(engine);
			await payOffline(engine, [coupon()]);
			connectivity.set('online');
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 2, rejected: 0 });
			expect(pushedCoupons(0)?.[0]?.meta_data).toContainEqual(CLAIM);
			expect(pushedCoupons(1)?.[0]?.meta_data).not.toContainEqual(CLAIM);
		} finally {
			await engine.dispose();
		}
	});

	it("a void landing inside a 409's re-anchor write is honoured on the re-push", async () => {
		let pushes = 0;
		let arm = () => {};
		const { engine, server, connectivity, pushedCoupons } = await setup({
			fetch: (server) => async (url, init) => {
				const response = await server.fetch(url, init as never);
				if (url.includes('/push/') && ++pushes === 1) arm();
				return response;
			},
		});
		arm = voidAtNextResidentWrite(engine);
		const current = {
			id: 42,
			...{ total: '9.90', currency: 'USD', status: 'pending', date_paid: null, payment_method: '' },
			coupon_lines: [coupon()],
			meta_data: [{ key: UUID_KEY, value: ORDER }],
		};
		server.script(() =>
			pushes === 0 ? { kind: 'conflict', current, currentRevision: 'sha256:claim-r1' } : undefined
		);
		try {
			await payOffline(engine, [coupon()]);
			await recordCashOffline(engine);
			connectivity.set('online');
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 1, rejected: 0 });
			expect(pushedCoupons(0)?.[0]?.meta_data).toContainEqual(CLAIM);
			expect(pushedCoupons(1)?.[0]?.meta_data).not.toContainEqual(CLAIM);
		} finally {
			await engine.dispose();
		}
	});

	it("a void recorded before a 428's recovery is honoured on the re-send", async () => {
		let pushes = 0;
		const { engine, server, connectivity, pushedCoupons } = await setup({
			fetch: (server) => async (url, init) => {
				if (!url.includes('/push/')) return revisionRoute(url);
				if (++pushes === 1) await recordCashOffline(engine, 'revoked');
				return server.fetch(url, init as never);
			},
		});
		server.script(() => (pushes === 1 ? { kind: 'precondition_required' } : undefined));
		try {
			await payOffline(engine, [coupon()]);
			await recordCashOffline(engine);
			connectivity.set('online');
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 1, rejected: 0 });
			expect(pushedCoupons(0)?.[0]?.meta_data).toContainEqual(CLAIM);
			expect(pushedCoupons(1)?.[0]?.meta_data).not.toContainEqual(CLAIM);
		} finally {
			await engine.dispose();
		}
	});

	it("a preparation that fails in a 428's recovery never sends the old claim on the fresh base", async () => {
		let pushes = 0;
		let failPreparation = false;
		const leg = (order: Record<string, unknown>) => {
			if (!failPreparation) return offlineManualLeg(order);
			failPreparation = false;
			throw new Error('storage unavailable');
		};
		const { engine, server, connectivity, clock, updates } = await setup({
			leg,
			fetch: (server) => async (url, init) => {
				if (!url.includes('/push/')) return revisionRoute(url, 'sha256:claim-r2');
				if (++pushes === 1) {
					await recordCashOffline(engine, 'revoked');
					failPreparation = true;
				}
				return server.fetch(url, init as never);
			},
		});
		// The store is at r2: the till's r1 base is refused with 428, only r2 is accepted.
		server.seed(ORDER, { id: 42, revision: 'sha256:claim-r2' });
		server.script((env) =>
			env.baseRevision === 'sha256:claim-r1' ? { kind: 'precondition_required' } : undefined
		);
		try {
			await payOffline(engine, [coupon()]);
			await recordCashOffline(engine);
			connectivity.set('online');
			await engine.sync('write-drain');
			clock.nowMs += 600_000;
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 1, rejected: 0 });
			const freshBase = updates().filter((env) => env.baseRevision === 'sha256:claim-r2');
			expect(freshBase.length).toBeGreaterThan(0);
			for (const env of freshBase)
				expect(
					(env.payload as { coupon_lines: { meta_data: object[] }[] }).coupon_lines[0].meta_data
				).not.toContainEqual(CLAIM);
		} finally {
			await engine.dispose();
		}
	});

	it('a revoked leg takes the stamp off a line with a server id before a 409 retires that id', async () => {
		let conflicts = 1;
		const stampedAccepted = coupon({ id: 31, meta_data: [{ key: UUID_KEY, value: LINE }, CLAIM] });
		const { engine, server, connectivity, pushedCoupons } = await setup({
			fetch: storeAnswersWithoutCash,
			residentCoupons: [stampedAccepted],
		});
		// The store's whole order without that coupon line and without the offline money.
		const current = {
			id: 42,
			...{ total: '9.90', currency: 'USD', status: 'pending', date_paid: null, payment_method: '' },
			coupon_lines: [],
			meta_data: [{ key: UUID_KEY, value: ORDER }],
		};
		server.script(() =>
			conflicts-- > 0
				? { kind: 'conflict', current, currentRevision: 'sha256:claim-r1' }
				: undefined
		);
		try {
			await recordCashOffline(engine, 'revoked');
			await payOffline(engine, [coupon({ id: 31 })]);
			await payOffline(engine, [coupon()], false);
			connectivity.set('online');
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 2, rejected: 0 });
			for (const index of [0, 1, 2])
				expect(pushedCoupons(index)?.[0]?.meta_data ?? []).not.toContainEqual(CLAIM);
		} finally {
			await engine.dispose();
		}
	});

	it('a queued row holding a stamped line with a server id sends no claim once the id is retired', async () => {
		const stampedAccepted = coupon({ id: 31, meta_data: [{ key: UUID_KEY, value: LINE }, CLAIM] });
		const { engine, connectivity, pushedCoupons } = await setup({
			residentCoupons: [stampedAccepted],
			fetch: (server) => async (url, init) => {
				const response = await storeAnswersWithoutCash(server)(url, init);
				if (!url.includes('/push/') || !response.ok) return response;
				// The store's whole order no longer holds that coupon line: its id is retired.
				const body = (await response.json()) as { document: Record<string, unknown> };
				const document = { ...body.document, coupon_lines: [] };
				return Response.json({ ...body, document }, { status: response.status });
			},
		});
		try {
			await recordCashOffline(engine, 'revoked');
			await payOffline(engine, [coupon({ id: 31 })]);
			await payOffline(engine, [stampedAccepted], false);
			connectivity.set('online');
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 2, rejected: 0 });
			expect(pushedCoupons(1)?.[0]?.meta_data).not.toContainEqual(CLAIM);
		} finally {
			await engine.dispose();
		}
	});

	it('a void recorded before a parked conflict is retried on the server base is honoured', async () => {
		let conflicts = 2; // past the one automatic recovery, so the row parks
		const { engine, server, connectivity, pushedCoupons } = await setup({
			fetch: (server) => async (url, init) =>
				url.includes('/push/') ? server.fetch(url, init as never) : revisionRoute(url),
		});
		const current = {
			id: 42,
			...{ total: '9.90', currency: 'USD', status: 'pending', date_paid: null, payment_method: '' },
			coupon_lines: [coupon()],
			meta_data: [{ key: UUID_KEY, value: ORDER }],
		};
		server.script(() =>
			conflicts-- > 0
				? { kind: 'conflict', current, currentRevision: 'sha256:claim-r1' }
				: undefined
		);
		try {
			await payOffline(engine, [coupon()]);
			await recordCashOffline(engine);
			connectivity.set('online');
			await engine.sync('write-drain');
			const [parked] = await engine.conflicts();
			expect(pushedCoupons(1)?.[0]?.meta_data).toContainEqual(CLAIM);
			await recordCashOffline(engine, 'revoked');
			await engine.resolveConflict(parked.mutationId, 'retry-with-server-base');
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 1, rejected: 0 });
			expect(pushedCoupons(2)?.[0]?.meta_data).not.toContainEqual(CLAIM);
		} finally {
			await engine.dispose();
		}
	});

	it('a queued row that copied the stamped line sends no claim once a void took the stamp off', async () => {
		const stamped = coupon({ meta_data: [{ key: UUID_KEY, value: LINE }, CLAIM] });
		const { engine, connectivity, pushedCoupons } = await setup({
			fetch: storeAnswersWithoutCash,
			residentCoupons: [stamped],
		});
		try {
			await payOffline(engine, [coupon()]);
			await payOffline(engine, [stamped], false);
			await recordCashOffline(engine, 'revoked');
			connectivity.set('online');
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 2, rejected: 0 });
			expect(pushedCoupons(0)).toEqual([coupon()]);
			expect(pushedCoupons(1)?.[0]?.meta_data).not.toContainEqual(CLAIM);
		} finally {
			await engine.dispose();
		}
	});

	it('a void landing between the read and the stamp write is honoured on both', async () => {
		let reads = 0;
		const leg = (order: Record<string, unknown>) =>
			offlineManualLeg(order) && (++reads === 1 ? 'taken' : 'revoked');
		const { engine, connectivity, pushedCoupons } = await setup({ leg });
		try {
			await payOffline(engine, [coupon()]);
			await recordCashOffline(engine);
			connectivity.set('online');
			await engine.sync('write-drain');
			expect(pushedCoupons(0)).toEqual([coupon()]);
			expect(await residentCoupons(engine)).toEqual([coupon()]);
		} finally {
			await engine.dispose();
		}
	});

	it("adopting the store's document drops the stamp with the refused line", async () => {
		const recorded = {
			id: 31,
			code: 'pos-discount',
			discount: '1.00',
			discount_tax: '0.10',
			meta_data: [
				{ key: '_wcpos_quick_discount', value: { discount_type: 'fixed_cart', amount: '1.10' } },
				{ key: '_wcpos_refused_coupon', value: { code: 'save10', reason: 'expired' } },
				{ key: UUID_KEY, value: LINE },
			],
		};
		const { engine, connectivity } = await setup({
			fetch: (server) => async (url, init) => {
				const response = await storeAnswersWithoutCash(server)(url, init);
				if (!url.includes('/push/') || !response.ok) return response;
				const body = (await response.json()) as { document: Record<string, unknown> };
				const document = { ...body.document, coupon_lines: [recorded] };
				return Response.json({ ...body, document }, { status: response.status });
			},
		});
		try {
			await payOffline(engine, [coupon()]);
			await recordCashOffline(engine);
			connectivity.set('online');
			expect(await engine.sync('write-drain')).toMatchObject({ pushed: 1, rejected: 0 });
			expect(await residentCoupons(engine)).toEqual([recorded]);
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
		...claimOfflineCoupons({ id: 42, line_items: lineItems, coupon_lines: [coupon()] }, 'all'),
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
		expect(claimOfflineCoupons(adopted, 'all')).toBe(adopted);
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
			expect(claimOfflineCoupons(acked, 'all')).toBe(acked);
		}
	});
});
