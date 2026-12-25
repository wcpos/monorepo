/**
 * The order-money ROUND-TRIP contract (R1) — what a push ack is allowed to do
 * to a resident order's money, driven through the PUBLIC engine handle.
 *
 * Four properties, each of which was an open question before this suite:
 *  (a) precision preservation — a 2dp ack of the SAME number must not clobber
 *      the resident's six-decimal money (#946);
 *  (b) server-authoritative identity still grafts — ids / number / order_key
 *      remain the server's (no #1008 / #815 regression);
 *  (c) sparse-ack tolerance — an ack that OMITS an array must not destroy the
 *      resident's copy of it;
 *  (d) no re-push oscillation — adoption plus any divergence alert must enqueue
 *      exactly zero new mutations.
 *
 * Plus the divergence detector itself: silent on the oracle's 2dp ack, loud on
 * a real server-side recalculation, and scoped to the record that diverged.
 */

import { describe, expect, it } from 'vitest';
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';

import {
	createFakeWriteServer,
	ORDER_MONEY_ORACLE,
	ORDER_MONEY_ORACLE_LINE_UUID,
} from '@wcpos/sync-core/testing';
import type { StoreScopeIdentity, SyncEvent, SyncObserver } from '@wcpos/sync-core';

import { createEngineHarness, remoteId } from './testing';
import {
	type EngineEvent,
	type RxdbSyncEngine,
	type RxdbSyncEnginePorts,
} from './create-rxdb-sync-engine';

setPremiumFlag();

const SITE = 'https://money.example.test';
const ORDER_UUID = '9a9a9a9a-1111-4111-8111-aaaaaaaaaaaa';

let scopeSequence = 0;
function freshIdentity(): StoreScopeIdentity {
	scopeSequence += 1;
	return { site: SITE, storeId: 7, cashierId: `money-${scopeSequence}` };
}

function clone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

/** The oracle order as the POS holds it: exact six-decimal money, uuid-stamped. */
function posPayload(): Record<string, unknown> {
	return {
		...clone(ORDER_MONEY_ORACLE.pos),
		meta_data: [{ key: '_woocommerce_pos_uuid', value: ORDER_UUID }],
	};
}

/**
 * The same order as the server serializes it since woocommerce-pos#1466: six
 * decimals on every WCPOS order surface — genuine for `cart_tax` and the line
 * values, 2dp-PADDED for order-level `total` / `total_tax`, which WooCommerce
 * stores at display decimals whatever `dp` a route asks for.
 */
function serverPayload(): Record<string, unknown> {
	return clone(ORDER_MONEY_ORACLE.server6dp);
}

/** The legacy pre-#1466 shape, for the version-skew case. */
function legacyServerPayload(): Record<string, unknown> {
	return clone(ORDER_MONEY_ORACLE.server2dp);
}

/**
 * The server's response projection. The real controller re-serializes the saved
 * order rather than echoing the push, so every test states explicitly what came
 * back — that is the whole subject of this suite.
 */
type Serialize = (payload: Record<string, unknown>) => Record<string, unknown>;

/** Render the stored payload the way the live server does (six-decimal strings). */
const toSixDecimals: Serialize = () => serverPayload();

function engineWith(input: {
	serialize?: Serialize;
	diagnostics?: SyncObserver;
	ports?: Partial<RxdbSyncEnginePorts>;
}): {
	engine: RxdbSyncEngine;
	server: ReturnType<typeof createFakeWriteServer>;
} {
	const server = createFakeWriteServer(
		input.serialize ? { serialize: (payload) => input.serialize!(payload) } : {}
	);
	const engine = createEngineHarness({
		site: SITE,
		identity: freshIdentity(),
		mode: 'manual',
		fetch: (url, init) => server.fetch(url, init as never),
		diagnostics: input.diagnostics,
		ports: input.ports,
		awaitReady: false,
	}).engine;
	return { engine, server };
}

async function insertResident(
	engine: RxdbSyncEngine,
	payload: Record<string, unknown>,
	over: { wooOrderId?: number | null; revision?: string } = {}
): Promise<void> {
	const scope = engine.active();
	if (!scope) throw new Error('no active scope');
	await (
		scope.database.collections.orders as {
			insert(doc: unknown): Promise<unknown>;
		}
	).insert({
		posUserId: '',
		posStoreId: '',
		uuid: ORDER_UUID,
		remoteId: over.wooOrderId == null ? null : remoteId(over.wooOrderId),
		remoteKey: String(over.wooOrderId == null ? null : (remoteId(over.wooOrderId) ?? '')),
		number: '',
		dateCreatedGmt: '2026-08-06T00:00:00',
		status: String(payload.status ?? 'processing'),
		total: String(payload.total ?? '0.00'),
		customerId: 0,
		payload,
		sync: { revision: over.revision ?? '', partial: false, source: 'skeleton' },
		local: { dirty: false, pendingMutationIds: [] },
	});
}

async function residentJson(engine: RxdbSyncEngine): Promise<Record<string, unknown>> {
	const scope = engine.active();
	if (!scope) throw new Error('no active scope');
	const doc = await (
		scope.database.collections.orders as {
			findOne(id: string): {
				exec(): Promise<{ toJSON(): Record<string, unknown> } | null>;
			};
		}
	)
		.findOne(ORDER_UUID)
		.exec();
	if (!doc) throw new Error('resident order vanished');
	return doc.toJSON();
}

function residentPayload(row: Record<string, unknown>): Record<string, unknown> {
	return row.payload as Record<string, unknown>;
}

function lineOf(payload: Record<string, unknown>): Record<string, unknown> {
	return (payload.line_items as Record<string, unknown>[])[0]!;
}

async function pendingMutationCount(engine: RxdbSyncEngine): Promise<number> {
	const scope = engine.active();
	if (!scope) throw new Error('no active scope');
	const docs = await (
		scope.database.collections.recordMutations as {
			find(): { exec(): Promise<{ toJSON(): Record<string, unknown> }[]> };
		}
	)
		.find()
		.exec();
	return docs.filter((doc) => doc.toJSON().status === 'pending').length;
}

/** Create + drain the oracle order, capturing every engine event and diagnostic. */
async function saveOracleOrder(input: {
	serialize?: Serialize;
	payload?: Record<string, unknown>;
	ports?: Partial<RxdbSyncEnginePorts>;
}): Promise<{
	engine: RxdbSyncEngine;
	server: ReturnType<typeof createFakeWriteServer>;
	events: EngineEvent[];
	diagnostics: SyncEvent[];
	dispose: () => Promise<void>;
}> {
	const diagnostics: SyncEvent[] = [];
	const { engine, server } = engineWith({
		...(input.serialize ? { serialize: input.serialize } : {}),
		ports: input.ports,
		diagnostics: (event) => diagnostics.push(event),
	});
	await engine.ready;
	const events: EngineEvent[] = [];
	engine.events((event) => events.push(event));
	const payload = input.payload ?? posPayload();
	await insertResident(engine, payload);
	await engine.write({
		collection: 'orders',
		operation: 'create',
		recordId: ORDER_UUID,
		payload,
		explicit: true,
	});
	await engine.sync('write-drain');
	return {
		engine,
		server,
		events,
		diagnostics,
		dispose: () => engine.dispose(),
	};
}

function divergenceEvents(events: EngineEvent[]) {
	return events.filter((event) => event.type === 'order-money-divergence');
}

describe('store-calculated coupon at the durable order ack', () => {
	function saveCreditOrder(types: ReadonlySet<string> | null, storeTotal = '50.000000') {
		const coupon = {
			code: 'rr3m1',
			discount: '0',
			discount_tax: '0',
			meta_data: [{ key: '_woocommerce_pos_uuid', value: '7725aa76-1111-4111-8111-aaaaaaaaaaaa' }],
		};
		return saveOracleOrder({
			ports: { storeCalculatedCouponTypes: () => types },
			payload: {
				meta_data: [{ key: '_woocommerce_pos_uuid', value: ORDER_UUID }],
				line_items: [
					{
						product_id: 1,
						quantity: 1,
						subtotal: '100.000000',
						total: '100.000000',
						meta_data: [{ key: '_woocommerce_pos_uuid', value: ORDER_MONEY_ORACLE_LINE_UUID }],
					},
				],
				coupon_lines: [coupon],
				total: '100.00',
				total_tax: '0.00',
				discount_total: '0.00',
				discount_tax: '0.00',
			},
			serialize: (payload) => ({
				...payload,
				total: storeTotal,
				total_tax: '0.000000',
				discount_total: '50.000000',
				discount_tax: '0.000000',
				coupon_lines: [
					{
						id: 18,
						code: 'rr3m1',
						discount: '50.000000',
						discount_tax: '0.000000',
						meta_data: [
							{ key: 'coupon_info', value: [27, 'rr3m1', 'smart_coupon', 50] },
							{ key: '_woocommerce_pos_uuid', value: '720fcf39-1111-4111-8111-aaaaaaaaaaaa' },
						],
					},
				],
			}),
		});
	}

	it('E1 logs the declared store credit once at info instead of emitting a divergence', async () => {
		const run = await saveCreditOrder(new Set(['smart_coupon']));
		try {
			expect(divergenceEvents(run.events)).toEqual([]);
			expect(run.diagnostics.filter(({ type }) => type === 'push.money-divergence')).toEqual([]);
			expect(
				run.diagnostics.filter(({ type }) => type === 'push.store-calculated-coupon')
			).toMatchObject([
				{
					level: 'info',
					fields: {
						couponCodes: 'rr3m1',
						detail: expect.stringContaining('discount 0 -> 50.000000'),
					},
				},
			]);
		} finally {
			await run.dispose();
		}
	});

	it('E2 keeps the error and divergence event when the catalogue is unknown', async () => {
		const run = await saveCreditOrder(null);
		try {
			expect(divergenceEvents(run.events)).toHaveLength(1);
			expect(run.diagnostics.filter(({ type }) => type === 'push.money-divergence')).toMatchObject([
				{ level: 'error' },
			]);
			expect(run.diagnostics.filter(({ type }) => type === 'push.store-calculated-coupon')).toEqual(
				[]
			);
		} finally {
			await run.dispose();
		}
	});

	it('E3 emits and logs only the unexplained order total', async () => {
		const run = await saveCreditOrder(new Set(['smart_coupon']), '49.000000');
		try {
			expect(divergenceEvents(run.events)).toMatchObject([{ fields: [{ field: 'total' }] }]);
			expect(run.diagnostics.filter(({ type }) => type === 'push.money-divergence')).toMatchObject([
				{ level: 'error', fields: { divergentFields: 'total' } },
			]);
		} finally {
			await run.dispose();
		}
	});
});

describe('(a) precision preservation — an ack that only RE-SPELLS money must not touch the resident', () => {
	it('keeps the POS spelling against the live six-decimal ack', async () => {
		const run = await saveOracleOrder({ serialize: toSixDecimals });
		try {
			const payload = residentPayload(await residentJson(run.engine));
			// Padded wider by the server, unchanged on the record.
			expect(payload.total).toBe('36.68');
			expect(payload.total_tax).toBe('6.71');
			// Genuinely six-decimal money, preserved exactly (this is #946's point).
			expect(payload.cart_tax).toBe('6.71328');
			expect(lineOf(payload).total_tax).toBe('6.71328');
			expect((lineOf(payload).taxes as Record<string, unknown>[])[0]!.total).toBe('5.994');
			expect((payload.tax_lines as Record<string, unknown>[])[1]!.tax_total).toBe('0.719280');
		} finally {
			await run.dispose();
		}
	});

	it('keeps the sub-cent money against a store still on the OLD plugin', async () => {
		// Version skew: the till is upgraded, the store is not, so the ack still
		// arrives at display decimals and would round 6.71328 away.
		const run = await saveOracleOrder({ serialize: () => legacyServerPayload() });
		try {
			const payload = residentPayload(await residentJson(run.engine));
			expect(payload.cart_tax).toBe('6.71328');
			expect(lineOf(payload).total_tax).toBe('6.71328');
			expect(payload.total).toBe('36.68');
		} finally {
			await run.dispose();
		}
	});

	it('adopts the server value outright when the number actually changed', async () => {
		const run = await saveOracleOrder({
			serialize: () => ({ ...serverPayload(), total: '50.070000' }),
		});
		try {
			const payload = residentPayload(await residentJson(run.engine));
			// Server is the source of truth — the changed value is adopted verbatim…
			expect(payload.total).toBe('50.070000');
			// …while everything it merely re-spelled keeps the POS's spelling.
			expect(payload.cart_tax).toBe('6.71328');
		} finally {
			await run.dispose();
		}
	});

	it('promotes the adopted total onto the indexed column', async () => {
		const run = await saveOracleOrder({ serialize: toSixDecimals });
		try {
			expect((await residentJson(run.engine)).total).toBe('36.68');
		} finally {
			await run.dispose();
		}
	});
});

describe('(b) server-authoritative fields still graft (no #1008 / #815 regression)', () => {
	it('takes the server’s id, number and order_key while keeping local precision', async () => {
		const run = await saveOracleOrder({
			serialize: (stored) => ({
				...serverPayload(),
				id: 4242,
				number: '4242',
				order_key: 'wc_order_abc123',
				line_items: (serverPayload().line_items as Record<string, unknown>[]).map((line) => ({
					...line,
					id: 77,
				})),
				meta_data: (stored.meta_data ?? []) as unknown[],
			}),
		});
		try {
			const row = await residentJson(run.engine);
			const payload = residentPayload(row);
			// `wooOrderId` comes from the ack document's own `id` (reconcileCreateAck),
			// which the write contract stamps — not from anything the projection says.
			expect(row.remoteId).toBe(remoteId(500));
			expect(payload.number).toBe('4242');
			expect(payload.order_key).toBe('wc_order_abc123');
			expect(lineOf(payload).id).toBe(77);
			// The uuid identity meta survives adoption (POS_ORDER_IDENTITY_META_KEYS).
			expect(payload.meta_data).toContainEqual({
				key: '_woocommerce_pos_uuid',
				value: ORDER_UUID,
			});
			// …and the money is still the POS's.
			expect(payload.cart_tax).toBe('6.71328');
		} finally {
			await run.dispose();
		}
	});
});

describe('(c) sparse-ack tolerance — an omitted array must not destroy the resident’s copy', () => {
	it('keeps resident line_items when the ack omits them entirely', async () => {
		const run = await saveOracleOrder({
			serialize: () => {
				const trimmed = serverPayload();
				delete trimmed.line_items;
				delete trimmed.tax_lines;
				return trimmed;
			},
		});
		try {
			const payload = residentPayload(await residentJson(run.engine));
			expect(Array.isArray(payload.line_items)).toBe(true);
			expect((payload.line_items as unknown[]).length).toBe(1);
			expect(lineOf(payload).total).toBe('29.97');
			expect((payload.tax_lines as unknown[]).length).toBe(2);
		} finally {
			await run.dispose();
		}
	});

	it('still adopts an array the ack DID send, even when it is shorter', async () => {
		// Omission means "no opinion"; a present-but-shorter array is the server
		// telling us a line is gone, and that must land.
		const run = await saveOracleOrder({
			serialize: () => ({ ...serverPayload(), line_items: [] }),
		});
		try {
			const payload = residentPayload(await residentJson(run.engine));
			expect(payload.line_items).toEqual([]);
		} finally {
			await run.dispose();
		}
	});

	it('survives the minimal `{ id }` ack the push contract permits', async () => {
		const run = await saveOracleOrder({
			serialize: (stored) => ({
				meta_data: (stored.meta_data ?? []) as unknown[],
			}),
		});
		try {
			const row = await residentJson(run.engine);
			const payload = residentPayload(row);
			expect(row.remoteId).toBe(remoteId(500));
			expect(payload.total).toBe('36.68');
			expect((payload.line_items as unknown[]).length).toBe(1);
		} finally {
			await run.dispose();
		}
	});
});

describe('(d) no re-push oscillation', () => {
	it('enqueues nothing new after adoption — with or without a divergence', async () => {
		for (const serialize of [
			toSixDecimals,
			() => ({ ...serverPayload(), total: '50.070000' }),
		] as Serialize[]) {
			const run = await saveOracleOrder({ serialize });
			try {
				expect(await pendingMutationCount(run.engine)).toBe(0);
				// A second drain must find nothing to push — the ack did not create work.
				expect(await run.engine.sync('write-drain')).toMatchObject({
					pushed: 0,
				});
				expect(run.server.received).toHaveLength(1);
			} finally {
				await run.dispose();
			}
		}
	});

	it('leaves the record clean: no pending ids, not dirty', async () => {
		const run = await saveOracleOrder({ serialize: toSixDecimals });
		try {
			const row = await residentJson(run.engine);
			expect(row.local).toEqual({ dirty: false, pendingMutationIds: [] });
		} finally {
			await run.dispose();
		}
	});
});

describe('divergence detection at the ack boundary', () => {
	it('emits one rename-only event for #52214 and drains the write', async () => {
		const pushed = posPayload();
		const acked = serverPayload();
		for (const [payload, server] of [
			[pushed, false],
			[acked, true],
		] as const) {
			const taxes = [9, 10, 11, 12].map((id) => ({
				id,
				total: id === 12 ? '0.600000' : id === (server ? 10 : 11) ? '0.050000' : '0.000000',
			}));
			Object.assign(lineOf(payload), { total: '10.000000', total_tax: '0.650000', taxes });
			payload.tax_lines = taxes
				.filter(({ total }) => server || total !== '0.000000')
				.map(({ id, total }) => ({
					rate_id: id,
					label:
						id === 12
							? 'State Tax'
							: id === (server ? 10 : 11)
								? 'County Tax'
								: id === 9
									? 'City Tax'
									: 'Special Tax',
					rate_percent: id === 12 ? 6 : id === (server ? 10 : 11) ? 0.5 : 0,
					compound: false,
					tax_total: total,
					shipping_tax_total: '0.000000',
				}));
		}
		const run = await saveOracleOrder({ payload: pushed, serialize: () => acked });
		try {
			const events = divergenceEvents(run.events);
			expect(events).toHaveLength(1);
			expect(events[0]).toMatchObject({ recordId: ORDER_UUID, renameOnly: true });
			expect(events[0]!.fields.length).toBeGreaterThan(0);
			expect(await pendingMutationCount(run.engine)).toBe(0);
		} finally {
			await run.dispose();
		}
	});

	it('is SILENT for the live six-decimal ack — an alert that fires on every sale is never read', async () => {
		const run = await saveOracleOrder({ serialize: toSixDecimals });
		try {
			expect(divergenceEvents(run.events)).toEqual([]);
			expect(run.diagnostics.filter((event) => event.type === 'push.money-divergence')).toEqual([]);
		} finally {
			await run.dispose();
		}
	});

	it('is silent when the server echoes the push verbatim', async () => {
		const run = await saveOracleOrder({});
		try {
			expect(divergenceEvents(run.events)).toEqual([]);
		} finally {
			await run.dispose();
		}
	});

	/**
	 * #1507: the recalculation has to be provoked on money the POS actually
	 * ASSERTS. `line_items[].subtotal`/`.total` are writable and the server keeps
	 * them; the order aggregate is readonly and no longer leaves the client, so
	 * the case above it — a server-recomputed `total` — is silent by design.
	 */
	it('emits a typed event naming the fields, expected and got, for a real recalculation', async () => {
		const run = await saveOracleOrder({
			serialize: () => {
				const payload = serverPayload();
				const line = (payload.line_items as Record<string, unknown>[])[0]!;
				line.subtotal = '25.000000';
				line.total = '25.000000';
				return payload;
			},
		});
		try {
			expect(divergenceEvents(run.events)).toEqual([
				{
					type: 'order-money-divergence',
					collection: 'orders',
					recordId: ORDER_UUID,
					mutationId: expect.any(String),
					mode: 'exact-6dp',
					fields: [
						{
							field: `line_items[${ORDER_MONEY_ORACLE_LINE_UUID}].subtotal`,
							expected: '29.97',
							got: '25.00',
							decimals: 2,
						},
						{
							field: `line_items[${ORDER_MONEY_ORACLE_LINE_UUID}].total`,
							expected: '29.97',
							got: '25.00',
							decimals: 2,
						},
					],
				},
			]);
		} finally {
			await run.dispose();
		}
	});

	/**
	 * THE CASHIER'S QUESTION (owner ruling, 2026-08-23).
	 *
	 * #1507 took the aggregate off the wire — it is readonly and WooCommerce
	 * recomputes it — and an earlier revision of this suite therefore expected
	 * an aggregate-only difference to be SILENT. That was wrong, and it is the
	 * single most important case here: `total` is the number the cashier said
	 * out loud, took payment for and printed. If the store recorded a different
	 * one, they have to be told before the customer leaves.
	 *
	 * So the till's expectation travels beside the payload rather than in it
	 * (`tillAggregateFor`), and the alarm covers `total` exactly as it did
	 * before the field left the wire.
	 */
	it('is LOUD when the store total is not the total the cashier charged', async () => {
		const run = await saveOracleOrder({
			serialize: () => ({
				...serverPayload(),
				total: '50.070000',
				total_tax: '11.100000',
			}),
		});
		try {
			expect(divergenceEvents(run.events)).toEqual([
				{
					type: 'order-money-divergence',
					collection: 'orders',
					recordId: ORDER_UUID,
					mutationId: expect.any(String),
					mode: 'exact-6dp',
					fields: [
						{ field: 'total', expected: '36.68', got: '50.07', decimals: 2 },
						{ field: 'total_tax', expected: '6.71', got: '11.10', decimals: 2 },
					],
				},
			]);
		} finally {
			await run.dispose();
		}
	});

	it('logs it durably at ERROR — a broken mirror is a terminal anomaly (#899)', async () => {
		const run = await saveOracleOrder({
			serialize: () => {
				const payload = serverPayload();
				(payload.line_items as Record<string, unknown>[])[0]!.total = '19.980000';
				return payload;
			},
		});
		try {
			const logged = run.diagnostics.filter((event) => event.type === 'push.money-divergence');
			expect(logged).toHaveLength(1);
			expect(logged[0]).toMatchObject({
				type: 'push.money-divergence',
				level: 'error',
				collection: 'orders',
				fields: expect.objectContaining({
					recordId: ORDER_UUID,
					outcome: 'failed',
					roundingClass: 'material',
					mode: 'exact-6dp',
					divergentFields: `line_items[${ORDER_MONEY_ORACLE_LINE_UUID}].total`,
				}),
			});
		} finally {
			await run.dispose();
		}
	});

	it('reports a line-level divergence by line uuid', async () => {
		const run = await saveOracleOrder({
			serialize: () => {
				const payload = serverPayload();
				(payload.line_items as Record<string, unknown>[])[0]!.total = '19.980000';
				return payload;
			},
		});
		try {
			const [event] = divergenceEvents(run.events) as {
				fields: { field: string }[];
			}[];
			expect(event?.fields.map((f) => f.field)).toContain(
				`line_items[${ORDER_MONEY_ORACLE_LINE_UUID}].total`
			);
		} finally {
			await run.dispose();
		}
	});

	it('fires BEFORE the acknowledgement so a listener sees the anomaly with the outcome', async () => {
		const run = await saveOracleOrder({
			serialize: () => {
				const payload = serverPayload();
				(payload.line_items as Record<string, unknown>[])[0]!.total = '19.980000';
				return payload;
			},
		});
		try {
			const types = run.events.map((event) => event.type);
			expect(types.indexOf('order-money-divergence')).toBeGreaterThanOrEqual(0);
			expect(types.indexOf('order-money-divergence')).toBeLessThan(
				types.indexOf('write-acknowledged')
			);
		} finally {
			await run.dispose();
		}
	});

	it('does NOT fire for a born-twice create, whose ack document is not an answer to this payload', async () => {
		// The server already knows this uuid, so it answers 200 with the EXISTING
		// record and discards the pushed payload. Comparing them would report a
		// divergence for a write that never happened.
		const diagnostics: SyncEvent[] = [];
		const { engine, server } = engineWith({
			serialize: () => ({ ...serverPayload(), total: '999.99' }),
			diagnostics: (event) => diagnostics.push(event),
		});
		try {
			await engine.ready;
			const events: EngineEvent[] = [];
			engine.events((event) => events.push(event));
			server.seed(ORDER_UUID, { id: 4242, revision: 'sha256:seeded-r1' });
			await insertResident(engine, posPayload());
			await engine.write({
				collection: 'orders',
				operation: 'create',
				recordId: ORDER_UUID,
				payload: posPayload(),
				explicit: true,
			});
			await engine.sync('write-drain');
			expect(divergenceEvents(events)).toEqual([]);
		} finally {
			await engine.dispose();
		}
	});

	it('does not fire for a non-order collection', async () => {
		const events: EngineEvent[] = [];
		const { engine } = engineWith({});
		try {
			await engine.ready;
			engine.events((event) => events.push(event));
			await (
				engine.active()!.database.collections.customers as {
					insert(doc: unknown): Promise<unknown>;
				}
			).insert({
				uuid: ORDER_UUID,
				remoteId: null,
				remoteKey: '',
				payload: {
					first_name: 'Ada',
					meta_data: [{ key: '_woocommerce_pos_uuid', value: ORDER_UUID }],
				},
				sync: { revision: '', partial: false, source: 'skeleton' },
				local: { dirty: false, pendingMutationIds: [] },
			});
			await engine.write({
				collection: 'customers',
				operation: 'create',
				recordId: ORDER_UUID,
				payload: { first_name: 'Ada', total: '1.00' },
			});
			await engine.sync('write-drain');
			expect(divergenceEvents(events)).toEqual([]);
		} finally {
			await engine.dispose();
		}
	});
});
