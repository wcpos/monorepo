import { of } from 'rxjs';
import { addRxPlugin, createRxDatabase, type RxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';

import type { RegisterSessionRow, StoreDatabase, UserDatabase } from '@wcpos/database';
import { cashMovementsLiteral } from '@wcpos/database/collections/schemas/cash-movements';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';
import { registerSessionsLiteral } from '@wcpos/database/collections/schemas/register-sessions';
import { readLedger } from '@wcpos/order-math';
import type { CoverageOutcome, EngineRequirement } from '@wcpos/sync-engine';
import { createEngineHarness, schedulerTaskStateSchema } from '@wcpos/sync-engine/testing';
import { recordMutationQueueSchema, remoteIdOrNull, remoteKeyFor } from '@wcpos/sync-core';
import { getLogger } from '@wcpos/utils/logger';

import { afterBaseline } from '../../src/register-session/baseline';
import { type CloseContext, closeRegister } from '../../src/register-session/close';
import { closureHeld } from '../../src/register-session/drawer-rules';
import { drainRegisterSessionQueue } from '../../src/register-session/queue';
import { remintRegister } from '../../src/register-session/register-document';
import * as records from '../../src/register-session/session-records';
import { resetCollectionsAndRefill } from '../../src/requirement-bridge';
import {
	createEngineDatabase,
	createFakeEngine,
	engineOrder,
	type FakeEngine,
} from '../../src/testing';

// The fake site answers populate$; the live read's get$/find path needs a real site document.
jest.mock('../../src/user-db/reads', () => ({
	...jest.requireActual('../../src/user-db/reads'),
	observeSiteCredentials: (site: { populate$: (key: string) => never }) =>
		jest.requireActual('rxjs').defer(() => site.populate$('wp_credentials')),
}));
jest.mock('@wcpos/utils/logger', () => {
	const categories = new Map();
	return {
		...jest.requireActual('@wcpos/utils/logger'),
		getLogger: jest.fn((category: string[]) => {
			const key = category.join('.');
			if (!categories.has(key))
				categories.set(key, {
					info: jest.fn(),
					warn: jest.fn(),
					debug: jest.fn(),
					error: jest.fn(),
				});
			return categories.get(key);
		}),
	};
});
const logger = jest.mocked(getLogger(['wcpos', 'registerSession']));

addRxPlugin(RxDBLocalDocumentsPlugin);
setPremiumFlag();
let storeDB: StoreDatabase;
let userDB: UserDatabase;
let engineDB: RxDatabase;
let engine: FakeEngine;
let ctx: CloseContext;
const actor = { id: '7', name: 'Pat' };
const row = {
	id: 's1',
	register_id: 'A',
	status: 'counting' as const,
	opened_at_gmt: '2026-10-28T13:05:00.000Z',
	opened_by: 8,
	expected_float: '100.0000',
	counted_float: '100.0000',
	business_day: '2026-10-28',
	sync_status: 'synced' as const,
	sync_attempts: 0,
};

const http = { get: jest.fn(), post: jest.fn() };
const updated = '2026-10-28T15:00:00';
const detail = {
	order_ids: [101, 102],
	refund_ids: [30, 20],
	ledger_row_ids: ['cash-101', 'cash-102', 'stripe-102'],
	ledger_rows: ['cash-101', 'cash-102', 'stripe-102'].map((id) => ({
		id,
		updated_at_gmt: `${updated}+00:00`,
	})),
};

// The store's own period figures.
const figures = {
	period_sales_total: '36.2400',
	period_refunds_total: '26.0400',
	breakdowns: {
		transaction_count: 2,
		payment_methods: {
			cash: { sales: '17.0800', refunds: '0.0000' },
			stripe: { sales: '19.1600', refunds: '26.0400' },
		},
		tax_rates: { '1': { net: '27.4500', tax: '2.7500', gross: '30.2000' } },
	},
};
const expected = { cash: '117.0800', stripe: '-6.8800' };

const taxed = (total: string, tax: string) => ({
	line_items: [{ product_id: 7, total, taxes: [{ id: 1, total: tax }] }],
	tax_lines: [{ rate_id: 1, rate_percent: 10, label: 'VAT', tax_total: tax }],
});
const payment = (id: string, amount: string) => ({
	id,
	amount,
	created_at_gmt: '2026-10-28T14:00:00+00:00',
	updated_at_gmt: `${updated}+00:00`,
	session_id: 's1',
	kind: 'cash',
	method_id: 'cash',
	status: 'captured',
	refunded_amount: '0',
});
const stripe = {
	...payment('stripe-102', '19.16'),
	kind: 'card',
	method_id: 'stripe',
	refunded_amount: '6.04',
	refunds: [{ id: 30, amount: '6.04', status: 'succeeded' }],
};
const old = {
	...payment('stripe-1', '100'),
	created_at_gmt: '2026-10-01T10:00:00+00:00',
	session_id: 'old',
	kind: 'card',
	method_id: 'stripe',
};
const order = (id: number, payments: Record<string, unknown>[], lines = {}) =>
	engineOrder({
		uuid: `order-${id}`,
		id,
		status: 'completed',
		date_modified_gmt: id === 1 ? old.created_at_gmt : updated,
		meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments } }],
		refunds: [],
		...lines,
	});
const split = (leg = stripe, refunds = [{ id: 30 }]) =>
	order(102, [payment('cash-102', '5.00'), leg], { ...taxed('21.96', '2.20'), refunds });
const orders = new Map([
	[101, order(101, [payment('cash-101', '12.08')], taxed('10.98', '1.10'))],
	[102, split()],
	[
		1,
		order(
			1,
			[
				{
					...old,
					refunded_amount: '20',
					refunds: [{ id: 20, amount: '20', status: 'succeeded' }],
				},
			],
			{ refunds: [{ id: 20 }] }
		),
	],
]);
const refund = (id: number, parent_id: number, amount: string, lines = {}) => ({
	uuid: `refund-${id}`,
	remoteId: remoteIdOrNull(id),
	remoteKey: remoteKeyFor(remoteIdOrNull(id)),
	sessionId: 's1',
	payload: {
		id,
		parent_id,
		amount,
		date_created_gmt: updated,
		meta_data: [{ key: '_wcpos_session', value: 's1' }],
		...lines,
	},
	sync: { revision: '1', partial: false, source: 'woo-rest' },
	local: { dirty: false, pendingMutationIds: [] },
});
const refunds = new Map([
	[30, refund(30, 102, '6.04', taxed('-5.49', '-0.55'))],
	[20, refund(20, 1, '20')],
]);

let failOrders: boolean;
let failRefunds: boolean;
let stalled: EngineRequirement['kind'] | undefined;
async function serve(request: EngineRequirement) {
	if (request.kind === 'targeted-records' && request.collection === 'orders') {
		for (const id of request.remoteIds) {
			await engineDB.collections.orders.incrementalUpsert(orders.get(Number(id))!);
		}
		if (failOrders) throw new Error('1 required order(s) remain absent');
	}
	if (request.kind === 'refunds-browse') {
		if (failRefunds) throw new Error('refunds unavailable');
		for (const record of refunds.values()) {
			const at = Date.parse(`${record.payload.date_created_gmt}Z`) / 1000;
			if (request.after <= at && at <= request.before) {
				const parent = await engineDB.collections.orders
					.findOne(`order-${record.payload.parent_id}`)
					.exec();
				const listed = parent?.payload.refunds;
				if (Array.isArray(listed) && !listed.some(({ id }) => id === record.payload.id)) continue;
				await engineDB.collections.refunds.incrementalUpsert(record);
			}
		}
	}
}

const site = {
	populate$: () => of([{ id: 8, display_name: 'Alex' }]),
} as unknown as CloseContext['site'];

beforeEach(async () => {
	jest.clearAllMocks();
	storeDB = await createRxDatabase({
		name: `close${Math.random().toString(36).slice(2)}`,
		storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }),
		localDocuments: true,
		multiInstance: false,
	});
	userDB = await createRxDatabase({
		name: `closeuser${Math.random().toString(36).slice(2)}`,
		storage: getRxStorageMemory(),
		localDocuments: true,
		multiInstance: false,
	});
	await storeDB.addCollections({
		register_sessions: { schema: registerSessionsLiteral, autoMigrate: false },
		cash_movements: { schema: cashMovementsLiteral, autoMigrate: false },
		closures: { schema: closuresLiteral, autoMigrate: false },
	});
	await remintRegister(userDB);
	engineDB = await createEngineDatabase(['orders', 'refunds']);
	await engineDB.addCollections({
		recordMutations: { schema: recordMutationQueueSchema },
		schedulerTaskStates: { schema: schedulerTaskStateSchema },
	});
	engine = createFakeEngine(engineDB);
	failOrders = false;
	failRefunds = false;
	stalled = undefined;
	http.get.mockReset().mockImplementation(async (url, options) => {
		if (url === 'sessions/s1') return { data: detail };
		if (url === 'orders') return { data: [] };
		if (url === 'refunds') {
			const ids = options.params.include.split(',').map(Number);
			return {
				data: [...refunds.values()]
					.map(({ payload }) => payload)
					.filter(({ id }) => ids.includes(id)),
			};
		}
		if (url.startsWith('registers/')) {
			return {
				data: {
					counters: {
						last_closure_number: 0,
						perpetual_sales_total: '0.0000',
						perpetual_refunds_total: '0.0000',
					},
				},
			};
		}
		throw new Error(`Unexpected request: ${url}`);
	});
	const require = engine.require;
	engine.require = (request) => {
		const handle = require(request);
		if (request.kind === stalled) {
			let release!: () => void;
			const ready = new Promise<CoverageOutcome>((resolve) => {
				release = () => {
					handle.release();
					resolve({ action: 'released', missingRecordIds: [], reason: 'released' });
				};
			});
			return { ...handle, ready, release };
		}
		return { ...handle, ready: serve(request).then(() => handle.ready) };
	};
	ctx = {
		storeDB,
		userDB,
		siteUuid: 'site',
		actor,
		engine,
		http,
		site,
		credentials: { id: 7, display_name: 'Pat' },
		timezone: 'device',
		registerName: 'Front',
	};
});
afterEach(async () => {
	await storeDB.remove();
	await userDB.remove();
	await engineDB.close();
});

async function close(patch: Partial<RegisterSessionRow> = {}) {
	await storeDB.register_sessions.insert({ ...row, ...patch });
	await closeRegister(ctx, 's1', { counted: { cash: '117.08' } });
	return (await storeDB.closures.findOne('s1').exec())!.toJSON();
}

it('S1: a second till pulls both sales, both refunds and the stale old sale', async () => {
	await engineDB.collections.orders.insert(order(1, [old]));
	const closure = await close();
	expect(closure).toMatchObject(figures);
	expect(closure.till_expected).toEqual(expected);
	expect(http.get).toHaveBeenCalledWith('sessions/s1');
	expect(engine.requireCalls).toMatchObject([
		{
			id: 'register-session:session-orders',
			kind: 'targeted-records',
			collection: 'orders',
			remoteIds: expect.arrayContaining(['101', '102', '1']),
			forceRefresh: true,
		},
		{
			id: 'register-session:session-refunds',
			kind: 'refunds-browse',
			collection: 'refunds',
			after: Date.parse('2026-10-28T12:05:00Z') / 1000,
			limit: 'all',
			forceRefresh: true,
		},
	]);
	expect(engine.requireCalls[0]).toMatchObject({ remoteIds: { length: 3 } });
});

it('S2: the server snapshot already counts the fetched payments and refunds', async () => {
	await engineDB.collections.orders.insert(order(1, [old]));
	const closure = await close({
		server_expected: expected,
		server_expected_at: '2026-10-28T16:00:00.000Z',
		server_order_ids: detail.order_ids,
		server_ledger_row_ids: detail.ledger_row_ids,
		server_refund_ids: detail.refund_ids,
		server_movement_ids: [],
	});
	expect(closure.till_expected).toEqual(expected);
	expect(closure).toMatchObject(figures);
});

it('S3: an older pending stripe leg is captured on the server', async () => {
	await engineDB.collections.orders.bulkInsert([
		orders.get(1)!,
		orders.get(101)!,
		split({ ...stripe, status: 'pending', updated_at_gmt: '2026-10-28T14:00:00+00:00' }, []),
	]);
	await engineDB.collections.refunds.bulkInsert([...refunds.values()]);
	expect(await close()).toMatchObject(figures);
	expect(engine.requireCalls).toMatchObject([
		{ kind: 'targeted-records', remoteIds: ['101', '102'] },
	]);
});

it('S4: a fully supplied till reads the detail once and needs no demand', async () => {
	await engineDB.collections.orders.bulkInsert([...orders.values()]);
	await engineDB.collections.refunds.bulkInsert([...refunds.values()]);
	expect(await close()).toMatchObject(figures);
	expect(http.get).toHaveBeenCalledTimes(1);
	expect(engine.requireCalls).toEqual([]);
});

it('S5: an unavailable session closes from the sale held here', async () => {
	http.get.mockRejectedValueOnce(new Error('offline'));
	await engineDB.collections.orders.insert(orders.get(101)!);
	expect(await close()).toMatchObject({
		period_sales_total: '12.0800',
		breakdowns: { incomplete: { reason: 'no_answer' } },
	});
	expect(engine.requireCalls).toEqual([]);
	expect(logger.warn).toHaveBeenCalledWith(
		'Session records unavailable; closing with available accounting',
		{ context: { sessionId: 's1', error: 'offline' } }
	);
});

it('S6: a failed refund demand is released and the sales still arrive', async () => {
	failRefunds = true;
	expect(await close()).toMatchObject({ period_sales_total: '36.2400' });
	expect(engine.demandEvents).toContain('release:refunds-browse');
	expect(logger.warn).toHaveBeenCalledWith(
		'Session records unavailable; closing with available accounting',
		{ context: { sessionId: 's1', error: 'refunds unavailable' } }
	);
});

it('S7: the close times out at 15 seconds and a late detail starts no demand', async () => {
	jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
	try {
		let arrive!: () => void;
		http.get.mockReturnValueOnce(
			new Promise((resolve) => (arrive = () => resolve({ data: detail })))
		);
		const closing = close();
		await jest.advanceTimersByTimeAsync(14_999);
		expect(await storeDB.closures.findOne('s1').exec()).toBeNull();
		await jest.advanceTimersByTimeAsync(1);
		expect(await closing).toMatchObject({
			period_sales_total: '0.0000',
			breakdowns: { incomplete: { reason: 'no_answer' } },
		});
		expect(logger.warn).toHaveBeenCalledWith(
			'Session records wait timed out; closing with available accounting',
			{ context: { sessionId: 's1' } }
		);
		arrive();
		await jest.advanceTimersByTimeAsync(0);
		expect(engine.requireCalls).toEqual([]);
	} finally {
		jest.useRealTimers();
	}
});

it('S8: a detail without ids starts no demand', async () => {
	http.get.mockResolvedValueOnce({ data: {} });
	await close();
	expect(engine.requireCalls).toEqual([]);
});

it('S9: the order and sale lists contribute each order once', async () => {
	http.get.mockResolvedValueOnce({ data: { order_ids: [101], sale_order_ids: [101, 102] } });
	await close();
	expect(engine.requireCalls).toMatchObject([
		{ kind: 'targeted-records', collection: 'orders', remoteIds: ['101', '102'] },
	]);
});

it('S10: another till refunded two orders already held here', async () => {
	await engineDB.collections.orders.bulkInsert([
		orders.get(101)!,
		split({ ...stripe, refunded_amount: '0', refunds: [] }, []),
		order(1, [old]),
	]);
	const closure = await close();
	expect(closure).toMatchObject(figures);
	expect(closure.till_expected).toEqual(expected);
	expect(engine.requireCalls).toMatchObject([
		{ kind: 'targeted-records', remoteIds: ['102', '1'] },
		{ kind: 'refunds-browse' },
	]);
});

it('S11: a store switch before the records step prevents requests and demands', async () => {
	ctx.site = {
		populate$: () => {
			const scope = engine.active()!;
			engine.active = () => ({ ...scope, scopeId: 'other-scope' });
			return of([]);
		},
	} as unknown as CloseContext['site'];
	await expect(close()).rejects.toThrow('The store changed while the close was settling');
	expect(http.get).not.toHaveBeenCalled();
	expect(engine.requireCalls).toEqual([]);
});

it('S12: a failed parent lookup still pulls the sales and requests refunds', async () => {
	http.get
		.mockResolvedValueOnce({ data: detail })
		.mockRejectedValueOnce(new Error('lookup failed'));
	expect(await close()).toMatchObject({ period_sales_total: '36.2400' });
	expect(engine.requireCalls).toContainEqual(expect.objectContaining({ kind: 'refunds-browse' }));
	expect(logger.warn).toHaveBeenCalledWith(
		'Session records unavailable; closing with available accounting',
		{ context: { sessionId: 's1', error: 'lookup failed' } }
	);
});

it('S13: 101 missing refunds require parent lookups of 100 and 1', async () => {
	const ids = Array.from({ length: 101 }, (_, i) => i + 1);
	http.get.mockResolvedValueOnce({ data: { ...detail, refund_ids: ids } });
	expect(await close()).toMatchObject({
		breakdowns: {
			incomplete: { reason: 'missing', refund_ids: ids.filter((id) => !refunds.has(id)) },
		},
	});
	expect(http.get.mock.calls).toEqual([
		['sessions/s1'],
		['refunds', { params: { include: ids.slice(0, 100).join(','), per_page: 100 } }],
		['refunds', { params: { include: '101', per_page: 100 } }],
	]);
});

it('S14: a refund held here pulls the parent whose ledger does not allocate it', async () => {
	await engineDB.collections.orders.bulkInsert([
		orders.get(101)!,
		orders.get(102)!,
		order(1, [old], { refunds: [{ id: 20 }] }),
	]);
	await engineDB.collections.refunds.bulkInsert([...refunds.values()]);
	const closure = await close();
	expect(closure).toMatchObject(figures);
	expect(closure.till_expected).toEqual(expected);
	expect(engine.requireCalls).toMatchObject([
		{ kind: 'targeted-records', collection: 'orders', remoteIds: ['1'] },
	]);
	expect(http.get).toHaveBeenCalledTimes(1);
});

it('S15: the deadline releases stalled orders once and skips refunds', async () => {
	jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
	try {
		stalled = 'targeted-records';
		const closing = close();
		await jest.advanceTimersByTimeAsync(14_999);
		expect(await storeDB.closures.findOne('s1').exec()).toBeNull();
		expect(engine.demandEvents).toEqual(['require:targeted-records']);
		await jest.advanceTimersByTimeAsync(1);
		expect(await closing).toMatchObject({
			period_sales_total: '0.0000',
			breakdowns: {
				incomplete: {
					reason: 'missing',
					order_ids: detail.order_ids,
					refund_ids: detail.refund_ids,
					ledger_row_ids: detail.ledger_row_ids,
				},
			},
		});
		expect(engine.demandEvents).toEqual(['require:targeted-records', 'release:targeted-records']);
		expect(logger.warn).toHaveBeenCalledWith(
			'Session records wait timed out; closing with available accounting',
			{ context: { sessionId: 's1' } }
		);
	} finally {
		jest.useRealTimers();
	}
});

it('S16: the deadline releases stalled refunds once after orders arrive', async () => {
	jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
	try {
		stalled = 'refunds-browse';
		const closing = close();
		await jest.advanceTimersByTimeAsync(14_999);
		expect(await storeDB.closures.findOne('s1').exec()).toBeNull();
		const events = [
			'require:targeted-records',
			'release:targeted-records',
			'require:refunds-browse',
		];
		expect(engine.demandEvents).toEqual(events);
		await jest.advanceTimersByTimeAsync(1);
		expect(await closing).toMatchObject({
			period_sales_total: '36.2400',
			breakdowns: { incomplete: { reason: 'missing', refund_ids: detail.refund_ids } },
		});
		expect(engine.demandEvents).toEqual([...events, 'release:refunds-browse']);
	} finally {
		jest.useRealTimers();
	}
});

it('S17: one absent order does not prevent refunds for the orders that arrived', async () => {
	failOrders = true;
	await engineDB.collections.orders.insert(order(1, [old]));
	const closure = await close();
	expect(engine.requireCalls).toMatchObject([
		{ kind: 'targeted-records' },
		{ kind: 'refunds-browse' },
	]);
	expect(closure).toMatchObject(figures);
	expect(closure.till_expected).toEqual(expected);
	expect(logger.warn).toHaveBeenCalledTimes(1);
	expect(logger.warn).toHaveBeenCalledWith(
		'Session records unavailable; closing with available accounting',
		{ context: { sessionId: 's1', error: '1 required order(s) remain absent' } }
	);
});

describe('trashed orders', () => {
	beforeEach(() => {
		// Neither the order nor its refunds arrive through the engine.
		ctx.engine = createFakeEngine(engineDB);
	});

	it('T1: counts and sends a trashed sale without restoring it to the till', async () => {
		http.get.mockResolvedValueOnce({
			data: { order_ids: [101], ledger_rows: [detail.ledger_rows[0]] },
		});
		http.get.mockResolvedValueOnce({
			data: [
				{
					id: 101,
					status: 'trash',
					date_paid_gmt: '2026-10-28T14:00:00',
					meta_data: [
						{ key: '_woocommerce_pos_uuid', value: 'order-101' },
						{
							key: '_wcpos_payments',
							value: { schema: 1, payments: [payment('cash-101', '12.08')] },
						},
					],
					...taxed('10.98', '1.10'),
					line_items: [{ quantity: 2, total: '10.98', taxes: [{ id: 1, total: '1.10' }] }],
				},
			],
		});
		const closure = await close({ server_status: 'counting' });
		expect(http.get).toHaveBeenCalledWith('orders', {
			params: { include: '101', per_page: 100, status: 'trash' },
		});
		expect(closure).toMatchObject({
			order_ids: ['order-101'],
			period_sales_total: '12.0800',
			till_expected: { cash: '112.0800' },
			breakdowns: {
				transaction_count: 1,
				items_sold: '2',
				payment_methods: { cash: { sales: '12.0800', refunds: '0.0000' } },
				tax_rates: { '1': { net: '10.9800', tax: '1.1000', gross: '12.0800' } },
			},
		});
		expect(closure.breakdowns).not.toHaveProperty('incomplete');
		expect(await engineDB.collections.orders.find().exec()).toEqual([]);
		http.post
			.mockResolvedValueOnce({ data: { id: 's1', status: 'closed' } })
			.mockResolvedValueOnce({ data: closure });
		await drainRegisterSessionQueue({ ...ctx, scopeId: 'test-scope' });
		expect(http.post).toHaveBeenCalledWith(
			'closures',
			expect.objectContaining({ period_sales_total: '12.0800' })
		);
	});

	it('C3: counts a trashed sale once when the till has its UUID but no server ID', async () => {
		const uuid = 'order-101';
		const sale = {
			...taxed('10.98', '1.10'),
			status: 'completed',
			total: '12.08',
			date_modified_gmt: updated,
			meta_data: [
				{ key: '_woocommerce_pos_uuid', value: uuid },
				{ key: '_wcpos_payments', value: { schema: 1, payments: [payment('cash-101', '12.08')] } },
			],
		};
		await engineDB.collections.orders.insert(engineOrder({ uuid, ...sale }));
		http.get
			.mockResolvedValueOnce({ data: { order_ids: [101], ledger_rows: [detail.ledger_rows[0]] } })
			.mockResolvedValueOnce({
				data: [{ ...sale, id: 101, status: 'trash', date_paid_gmt: '2026-10-28T14:00:00' }],
			});
		const closure = await close();
		expect(http.get).toHaveBeenCalledWith('orders', {
			params: { include: '101', per_page: 100, status: 'trash' },
		});
		expect(closure).toMatchObject({
			period_sales_total: '12.0800',
			till_expected: { cash: '112.0800' },
			breakdowns: { transaction_count: 1, payment_methods: { cash: { sales: '12.0800' } } },
		});
	});

	it('C3: matches trashed orders with empty UUIDs by ID alone', () => {
		const held = { uuid: '', payload: { id: 101 } };
		const other = { uuid: '', payload: { id: 102 } };
		const merged = records.withTrashed(
			{ orders: [held as never], refundRecords: [], refundSources: [] },
			{
				orderIds: [101, 102],
				refundIds: [],
				ledgerRows: [],
				joined: [],
				movements: [],
				trashed: { orders: [held, other], refunds: [] },
			}
		);
		expect(merged.orders).toEqual([held, other]);
	});

	it('D1: uses the trashed card refund over a stale UUID-only sale', async () => {
		const uuid = 'order-102';
		const payments = [
			payment('cash-102', '5.00'),
			{ ...payment('stripe-102', '19.16'), kind: 'card', method_id: 'stripe' },
		];
		await engineDB.collections.orders.insert(
			engineOrder({
				uuid,
				status: 'completed',
				date_modified_gmt: updated,
				...taxed('21.96', '2.20'),
				meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments } }],
			})
		);
		const sale = split().payload as { meta_data: unknown[] };
		const trashed = {
			...sale,
			status: 'trash',
			date_paid_gmt: '2026-10-28T14:00:00',
			meta_data: [...sale.meta_data, { key: '_woocommerce_pos_uuid', value: uuid }],
		};
		http.get
			.mockResolvedValueOnce({ data: { order_ids: [102], refund_ids: [30] } })
			.mockResolvedValueOnce({ data: [refunds.get(30)!.payload] })
			.mockResolvedValueOnce({ data: [trashed] });
		const closure = await close();
		expect(closure).toMatchObject({
			period_sales_total: '24.1600',
			period_refunds_total: '6.0400',
			till_expected: { cash: '105.0000', stripe: '13.1200' },
			breakdowns: { transaction_count: 1 },
		});
		expect(closure.breakdowns).not.toHaveProperty('incomplete');
	});

	it.each([
		{ dirty: true, pendingMutationIds: [] },
		{ dirty: false, pendingMutationIds: ['mutation-101'] },
	])('K1: keeps unsent cash and lines when dirty is $dirty', async (local) => {
		const uuid = 'order-101';
		const cash = payment('cash-101', '5.00');
		const payments = [cash, payment('cash-101-2', '19.16')];
		await engineDB.collections.orders.insert({
			...engineOrder({
				uuid,
				status: 'completed',
				date_modified_gmt: updated,
				total: '24.16',
				...taxed('21.96', '2.20'),
				meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments } }],
			}),
			local,
		});
		const trashed = {
			id: 101,
			status: 'trash',
			date_paid_gmt: '2026-10-28T14:00:00',
			total: '5.00',
			...taxed('4.55', '0.45'),
			meta_data: [
				{ key: '_woocommerce_pos_uuid', value: uuid },
				{ key: '_wcpos_payments', value: { schema: 1, payments: [cash] } },
			],
		};
		http.get
			.mockResolvedValueOnce({ data: { order_ids: [101], ledger_rows: [detail.ledger_rows[0]] } })
			.mockResolvedValueOnce({ data: [trashed] });
		const closure = await close();
		expect(closure).toMatchObject({
			period_sales_total: '24.1600',
			till_expected: { cash: '124.1600' },
			unsynced_total: '24.1600',
			breakdowns: {
				transaction_count: 1,
				tax_rates: { '1': { net: '21.9600', tax: '2.2000', gross: '24.1600' } },
			},
		});
		expect(closure.breakdowns.incomplete).toMatchObject({ reason: 'sale' });
	});

	it('K2: applies the trashed card refund to the unsent split sale', async () => {
		const uuid = 'order-102';
		const payments = [
			payment('cash-102', '5.00'),
			{ ...stripe, refunded_amount: '0', refunds: [] },
		];
		await engineDB.collections.orders.insert({
			...engineOrder({
				uuid,
				status: 'completed',
				date_modified_gmt: updated,
				...taxed('21.96', '2.20'),
				meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments } }],
			}),
			local: { dirty: true, pendingMutationIds: [] },
		});
		const sale = split().payload as { meta_data: unknown[] };
		const trashed = {
			...sale,
			status: 'trash',
			date_paid_gmt: '2026-10-28T14:00:00',
			meta_data: [...sale.meta_data, { key: '_woocommerce_pos_uuid', value: uuid }],
		};
		http.get
			.mockResolvedValueOnce({ data: { order_ids: [102], refund_ids: [30] } })
			.mockResolvedValueOnce({ data: [refunds.get(30)!.payload] })
			.mockResolvedValueOnce({ data: [trashed] });
		const closure = await close();
		expect(closure).toMatchObject({
			period_sales_total: '24.1600',
			period_refunds_total: '6.0400',
			till_expected: { cash: '105.0000', stripe: '13.1200' },
			unsynced_total: '18.1200',
			breakdowns: { transaction_count: 1 },
		});
		expect(closure.breakdowns.incomplete).toMatchObject({ reason: 'sale' });
	});

	it('D1b: keeps the till’s UUID match when it has a server ID', () => {
		const held = { uuid: 'order-102', payload: { id: 101 } };
		const trashed = { uuid: held.uuid, payload: { id: 102 } };
		const merged = records.withTrashed(
			{ orders: [held as never], refundRecords: [], refundSources: [] },
			{
				orderIds: [102],
				refundIds: [],
				ledgerRows: [],
				joined: [],
				movements: [],
				trashed: { orders: [trashed], refunds: [] },
			}
		);
		expect(merged.orders).toEqual([held]);
	});

	const originalCash = payment('cash-101', '12.08');
	const newCash = payment('cash-201', '24.16');
	const originalFigures = {
		sales: '12.0800',
		refunded: '0.0000',
		cash: '112.0800',
		count: 1,
		net: '10.9800',
		tax: '1.1000',
	};
	it.each([
		{
			name: 'R1: counts the original when the re-created order is unpaid',
			id: 201,
			payments: [],
			...originalFigures,
		},
		{
			name: 'R2: counts both sales when the re-created order has a new payment',
			id: 201,
			payments: [newCash],
			sales: '36.2400',
			refunded: '0.0000',
			cash: '136.2400',
			count: 2,
			net: '32.9400',
			tax: '3.3000',
		},
		{
			name: 'R3: uses the edited lines when the payment is shared',
			id: 201,
			payments: [originalCash],
			...originalFigures,
			net: '21.9600',
			tax: '2.2000',
		},
		{
			name: 'R4: counts a shared payment and a new payment as one transaction',
			id: 201,
			payments: [originalCash, newCash],
			sales: '36.2400',
			refunded: '0.0000',
			cash: '136.2400',
			count: 1,
			net: '21.9600',
			tax: '2.2000',
		},
		{
			name: 'R5: applies the refund to the original when the re-created order is unpaid',
			id: 201,
			payments: [],
			sales: '12.0800',
			refunded: '6.0400',
			cash: '106.0400',
			count: 1,
			net: '5.4900',
			tax: '0.5500',
		},
		{
			name: 'R6: merges the original refund into the shared payment',
			id: 201,
			payments: [originalCash],
			sales: '12.0800',
			refunded: '6.0400',
			cash: '106.0400',
			count: 1,
			net: '16.4700',
			tax: '1.6500',
		},
		{
			name: 'R7: an unsent copy without an ID reports the tax of the original, 1.10 (the edited cart’s 2.20 before #4249)',
			id: undefined,
			payments: [],
			...originalFigures,
		},
		{
			name: 'R8: counts both sales when an unsent copy has its own new payment',
			id: undefined,
			payments: [newCash],
			sales: '36.2400',
			refunded: '0.0000',
			cash: '136.2400',
			count: 2,
			net: '32.9400',
			tax: '3.3000',
		},
	])('$name', async ({ id, payments, sales, refunded, cash, count, net, tax }) => {
		const uuid = 'order-101';
		const held = {
			...engineOrder({
				uuid,
				id,
				status: payments.length ? 'completed' : undefined,
				date_modified_gmt: updated,
				...taxed('21.96', '2.20'),
				meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments } }],
			}),
			local: { dirty: id === undefined, pendingMutationIds: [] },
		};
		await engineDB.collections.orders.insert(held);
		const hasRefund = refunded === '6.0400';
		const paid = hasRefund
			? {
					...originalCash,
					refunded_amount: '6.04',
					refunds: [{ id: 30, amount: '6.04', status: 'succeeded' }],
				}
			: originalCash;
		const trashed = {
			id: 101,
			status: 'trash',
			date_paid_gmt: '2026-10-28T14:00:00',
			...taxed('10.98', '1.10'),
			meta_data: [
				{ key: '_woocommerce_pos_uuid', value: uuid },
				{ key: '_wcpos_payments', value: { schema: 1, payments: [paid] } },
			],
			refunds: hasRefund ? [{ id: 30 }] : [],
		};
		const child = refund(30, 101, '6.04', taxed('-5.49', '-0.55'));
		const ledgerRows = [detail.ledger_rows[0]];
		http.get.mockImplementation(async (url) => {
			if (url === 'sessions/s1')
				return {
					data: { order_ids: [101], ledger_rows: ledgerRows, refund_ids: hasRefund ? [30] : [] },
				};
			if (url === 'orders') return { data: [trashed] };
			if (url === 'refunds') return { data: [child.payload] };
			throw new Error(`Unexpected request: ${url}`);
		});
		const closure = await close();
		expect(closure).toMatchObject({
			period_sales_total: sales,
			period_refunds_total: refunded,
			till_expected: { cash },
			breakdowns: {
				transaction_count: count,
				payment_methods: { cash: { sales, refunds: refunded } },
				tax_rates: { '1': { net, tax } },
			},
		});
		if (id === undefined) expect(closure.breakdowns.incomplete).toMatchObject({ reason: 'sale' });
		else expect(closure.breakdowns).not.toHaveProperty('incomplete');
		if (count === 2) {
			// The queue looks the same local order up twice, which is harmless.
			expect(closure.order_ids).toEqual([uuid, uuid]);
		}
		if (id && !payments.length && !hasRefund) expect(closure.order_ids).toContain(uuid);
		if (hasRefund && payments.length) {
			const merged = records.withTrashed(
				{ orders: [held as never], refundRecords: [], refundSources: [] },
				{
					orderIds: [101],
					refundIds: [30],
					ledgerRows,
					joined: [],
					movements: [],
					trashed: { orders: [{ uuid, payload: trashed }], refunds: [child] },
				}
			);
			expect(
				readLedger(merged.orders[0].payload.meta_data).find((r) => r.id === 'cash-101')
			).toMatchObject({ refunded_amount: '6.04', refunds: [{ id: 30 }] });
		}
	});

	it("R9: keeps only the till's copy when the trashed original has no payment rows", async () => {
		const uuid = 'order-101';
		await engineDB.collections.orders.insert(
			engineOrder({
				uuid,
				id: 201,
				status: 'completed',
				date_modified_gmt: updated,
				...taxed('21.96', '2.20'),
				meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments: [newCash] } }],
			})
		);
		const trashed = {
			id: 101,
			status: 'trash',
			...taxed('10.98', '1.10'),
			meta_data: [
				{ key: '_woocommerce_pos_uuid', value: uuid },
				{ key: '_wcpos_session', value: 's1' },
			],
		};
		http.get
			.mockResolvedValueOnce({ data: { order_ids: [101], ledger_rows: [] } })
			.mockResolvedValueOnce({ data: [trashed] });
		const closure = await close();
		expect(closure).toMatchObject({
			period_sales_total: '24.1600',
			till_expected: { cash: '124.1600' },
			breakdowns: {
				transaction_count: 1,
				payment_methods: { cash: { sales: '24.1600', refunds: '0.0000' } },
				tax_rates: { '1': { net: '21.9600', tax: '2.2000' } },
			},
		});
		expect(closure.order_ids).toEqual([uuid]);
	});

	it('K3: uses the store’s copy when the till’s has nothing unsent', () => {
		const held = {
			uuid: 'order-101',
			local: { dirty: false },
			payload: taxed('4.55', '0.45'),
		};
		const trashed = {
			uuid: held.uuid,
			payload: { id: 101, ...taxed('10.98', '1.10') },
		};
		const merged = records.withTrashed(
			{ orders: [held as never], refundRecords: [], refundSources: [] },
			{
				orderIds: [101],
				refundIds: [],
				ledgerRows: [],
				joined: [],
				movements: [],
				trashed: { orders: [trashed], refunds: [] },
			}
		);
		expect(merged.orders).toEqual([trashed]);
	});

	it('K4: keeps the till’s void of a payment the store still has captured', async () => {
		const uuid = 'order-101';
		const cash = payment('cash-101', '50.00');
		const payments = [
			{ ...cash, status: 'voided' },
			{ ...payment('stripe-101', '50.00'), kind: 'card', method_id: 'stripe' },
		];
		const sale = { ...taxed('45.45', '4.55'), total: '50.00', date_modified_gmt: updated };
		const payload = {
			...sale,
			status: 'completed',
			meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments } }],
		};
		await engineDB.collections.orders.insert({
			...engineOrder({ uuid, ...payload }),
			payload,
			local: { dirty: true, pendingMutationIds: [] },
		});
		const trashed = {
			...sale,
			id: 101,
			status: 'trash',
			date_paid_gmt: '2026-10-28T14:00:00',
			meta_data: [
				{ key: '_woocommerce_pos_uuid', value: uuid },
				{ key: '_wcpos_payments', value: { schema: 1, payments: [cash] } },
			],
		};
		http.get
			.mockResolvedValueOnce({ data: { order_ids: [101], ledger_rows: [detail.ledger_rows[0]] } })
			.mockResolvedValueOnce({ data: [trashed] });
		const closure = await close();
		expect(closure).toMatchObject({
			period_sales_total: '50.0000',
			till_expected: { cash: '100.0000', stripe: '50.0000' },
			breakdowns: { transaction_count: 1 },
		});
		expect(closure.breakdowns).not.toHaveProperty('payment_methods.cash');
	});

	it('K5: counts a payment the till has captured and the store has pending', async () => {
		const uuid = 'order-102';
		const card = { ...payment('stripe-102', '24.16'), kind: 'card', method_id: 'stripe' };
		const sale = { ...taxed('21.96', '2.20'), total: '24.16', date_modified_gmt: updated };
		const payload = {
			...sale,
			status: 'completed',
			meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments: [card] } }],
		};
		await engineDB.collections.orders.insert({
			...engineOrder({ uuid, ...payload }),
			payload,
			local: { dirty: true, pendingMutationIds: [] },
		});
		const payments = [{ ...card, status: 'pending' }];
		const trashed = {
			...sale,
			id: 102,
			status: 'trash',
			meta_data: [
				{ key: '_woocommerce_pos_uuid', value: uuid },
				{ key: '_wcpos_payments', value: { schema: 1, payments } },
			],
		};
		http.get
			.mockResolvedValueOnce({ data: { order_ids: [102], ledger_rows: [detail.ledger_rows[2]] } })
			.mockResolvedValueOnce({ data: [trashed] });
		expect(await close()).toMatchObject({
			period_sales_total: '24.1600',
			till_expected: { stripe: '24.1600' },
		});
	});

	it.each([stripe.updated_at_gmt, '2026-10-28T16:00:00+00:00'])(
		'K6: applies the store’s refund to a payment the till has not changed (store stamp %s)',
		(updated_at_gmt) => {
			const payments = [
				payment('cash-102', '5.00'),
				{ ...stripe, refunded_amount: '0', refunds: [] },
			];
			const held = {
				uuid: 'order-102',
				local: { dirty: true, pendingMutationIds: [] },
				payload: {
					status: 'completed',
					meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments } }],
				},
			};
			const trashed = split({ ...stripe, updated_at_gmt });
			const merged = records.withTrashed(
				{ orders: [held as never], refundRecords: [], refundSources: [] },
				{
					orderIds: [102],
					refundIds: [30],
					ledgerRows: [],
					joined: [],
					movements: [],
					trashed: { orders: [trashed as never], refunds: [refunds.get(30)!] },
				}
			);
			const rows = readLedger(merged.orders[0].payload.meta_data);
			expect(rows.find((r) => r.id === stripe.id)).toMatchObject({
				refunded_amount: '6.04',
				refunds: [{ id: 30 }],
				status: 'captured',
			});
		}
	);

	it('K7: takes the more final status when the stamps are equal', () => {
		const cash = payment('cash-101', '50.00');
		const held = {
			uuid: 'order-101',
			local: { dirty: true, pendingMutationIds: [] },
			payload: {
				status: 'completed',
				meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments: [cash] } }],
			},
		};
		const trashed = order(101, [{ ...cash, status: 'voided' }]);
		const merged = records.withTrashed(
			{ orders: [held as never], refundRecords: [], refundSources: [] },
			{
				orderIds: [101],
				refundIds: [],
				ledgerRows: [],
				joined: [],
				movements: [],
				trashed: { orders: [trashed as never], refunds: [] },
			}
		);
		expect(readLedger(merged.orders[0].payload.meta_data)[0].status).toBe('voided');
	});

	it.each(['store', 'till'])(
		'K8: takes the newer row when the stamps differ (%s newer)',
		(newer) => {
			const cash = payment('cash-101', '50.00');
			const captured = { ...cash, updated_at_gmt: '2026-10-28T16:00:00+00:00' };
			const voided = { ...cash, status: 'voided' };
			const payments = [newer === 'till' ? captured : voided];
			const held = {
				uuid: 'order-101',
				local: { dirty: true, pendingMutationIds: [] },
				payload: {
					status: 'completed',
					meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments } }],
				},
			};
			const trashed = order(101, [newer === 'store' ? captured : voided]);
			const merged = records.withTrashed(
				{ orders: [held as never], refundRecords: [], refundSources: [] },
				{
					orderIds: [101],
					refundIds: [],
					ledgerRows: [],
					joined: [],
					movements: [],
					trashed: { orders: [trashed as never], refunds: [] },
				}
			);
			expect(readLedger(merged.orders[0].payload.meta_data)[0].status).toBe('captured');
		}
	);

	it('T2: debits the refunded card leg of a trashed split sale', async () => {
		http.get
			.mockResolvedValueOnce({ data: { order_ids: [102], refund_ids: [30] } })
			.mockResolvedValueOnce({ data: [refunds.get(30)!.payload] })
			.mockResolvedValueOnce({ data: [split().payload] });
		const closure = await close();
		expect(closure).toMatchObject({
			period_sales_total: '24.1600',
			period_refunds_total: '6.0400',
			till_expected: { cash: '105.0000', stripe: '13.1200' },
			breakdowns: {
				payment_methods: {
					cash: { sales: '5.0000', refunds: '0.0000' },
					stripe: { sales: '19.1600', refunds: '6.0400' },
				},
				tax_rates: { '1': { net: '16.4700', tax: '1.6500', gross: '18.1200' } },
			},
		});
		expect(closure.breakdowns).not.toHaveProperty('incomplete');
		expect(await engineDB.collections.refunds.find().exec()).toEqual([]);
	});

	it('T3: excludes a trashed sale’s refund stamped with another session', async () => {
		http.get
			.mockResolvedValueOnce({ data: { order_ids: [102] } })
			.mockResolvedValueOnce({ data: [split().payload] })
			.mockResolvedValueOnce({
				data: [
					{ ...refunds.get(30)!.payload, meta_data: [{ key: '_wcpos_session', value: 's2' }] },
				],
			});
		const closure = await close();
		expect(http.get).toHaveBeenCalledWith('refunds', { params: { include: '30', per_page: 100 } });
		expect(closure.period_refunds_total).toBe('0.0000');
		expect(closure.till_expected).toEqual({ cash: '105.0000', stripe: '19.1600' });
	});

	it('T4: debits the older trashed order’s tender without counting its sale', async () => {
		http.get
			.mockResolvedValueOnce({ data: { refund_ids: [20] } })
			.mockResolvedValueOnce({ data: [refunds.get(20)!.payload] })
			.mockResolvedValueOnce({ data: [orders.get(1)!.payload] });
		const closure = await close();
		expect(http.get).toHaveBeenCalledWith('orders', {
			params: { include: '1', per_page: 100, status: 'trash' },
		});
		expect(closure).toMatchObject({
			period_sales_total: '0.0000',
			period_refunds_total: '20.0000',
			till_expected: { cash: '100.0000', stripe: '-20.0000' },
			breakdowns: {
				transaction_count: 0,
				payment_methods: { stripe: { sales: '0', refunds: '20.0000' } },
			},
		});
		expect(closure.breakdowns).not.toHaveProperty('incomplete');
	});

	it('T7: holds the whole trashed sale when its refund request fails', async () => {
		http.get
			.mockResolvedValueOnce({ data: { order_ids: [102] } })
			.mockResolvedValueOnce({ data: [split().payload] })
			.mockRejectedValueOnce(new Error('refund lookup failed'));
		const closure = await close();
		expect(closure).toMatchObject({
			period_sales_total: '0.0000',
			period_refunds_total: '0.0000',
			breakdowns: { incomplete: { reason: 'missing', order_ids: [102] } },
		});
		expect(closureHeld(closure)).toBe(true);
		expect(logger.warn).toHaveBeenCalledWith(
			'Session records unavailable; closing with available accounting',
			{ context: { sessionId: 's1', error: 'refund lookup failed' } }
		);
	});

	it('T8: ignores a trash response after the 15 second deadline', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
		const check = jest.spyOn(records, 'missingSessionRecords');
		try {
			let arrive!: () => void;
			http.get
				.mockResolvedValueOnce({ data: { order_ids: [101] } })
				.mockReturnValueOnce(
					new Promise((resolve) => (arrive = () => resolve({ data: [orders.get(101)!.payload] })))
				);
			const closing = close();
			await jest.advanceTimersByTimeAsync(14_999);
			expect(await storeDB.closures.findOne('s1').exec()).toBeNull();
			await jest.advanceTimersByTimeAsync(1);
			const closure = await closing;
			expect(closure).toMatchObject({
				period_sales_total: '0.0000',
				breakdowns: { incomplete: { reason: 'missing', order_ids: [101] } },
			});
			arrive();
			await jest.advanceTimersByTimeAsync(0);
			expect(check.mock.calls[0][1].trashed).toEqual({ orders: [], refunds: [] });
			expect((await storeDB.closures.findOne('s1').exec())!.toJSON()).toEqual(closure);
		} finally {
			check.mockRestore();
			jest.useRealTimers();
		}
	});

	it("P1: does not wait for a refund's parent already read from the trash", async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
		try {
			await engineDB.collections.refunds.insert(refunds.get(20)!);
			http.get
				.mockResolvedValueOnce({ data: { refund_ids: [20] } })
				.mockResolvedValueOnce({ data: [orders.get(1)!.payload] });
			const closing = close();
			await jest.advanceTimersByTimeAsync(1_000);
			expect(await storeDB.closures.findOne('s1').exec()).not.toBeNull();
			const closure = await closing;
			expect(closure.period_refunds_total).toBe('20.0000');
			expect(closure.till_expected).toEqual({ cash: '100.0000', stripe: '-20.0000' });
			expect(closure.breakdowns).not.toHaveProperty('incomplete');
			expect((ctx.engine as FakeEngine).requireCalls).not.toContainEqual(
				expect.objectContaining({ id: 'register-session:refund-parents' })
			);
			expect(logger.warn).not.toHaveBeenCalledWith(
				'Refund parent wait timed out; closing with available accounting'
			);
		} finally {
			jest.useRealTimers();
		}
	});

	it('P1b: does not wait on the second read either, once missing records arrive', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
		const check = jest
			.spyOn(records, 'missingSessionRecords')
			.mockResolvedValueOnce({ order_ids: [101], refund_ids: [], ledger_row_ids: [] });
		try {
			await engineDB.collections.refunds.insert(refunds.get(20)!);
			http.get
				.mockResolvedValueOnce({ data: { refund_ids: [20] } })
				.mockResolvedValueOnce({ data: [orders.get(1)!.payload] });
			const closing = close();
			await jest.advanceTimersByTimeAsync(1_000);
			expect(await storeDB.closures.findOne('s1').exec()).not.toBeNull();
			expect(check).toHaveBeenCalledTimes(2);
			const closure = await closing;
			expect(closure.breakdowns).not.toHaveProperty('incomplete');
		} finally {
			check.mockRestore();
			jest.useRealTimers();
		}
	});

	it('P2: still waits the full time for another parent that is missing', async () => {
		jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
		try {
			await engineDB.collections.refunds.insert(refunds.get(20)!);
			await engineDB.collections.refunds.insert(refund(40, 900, '5'));
			http.get
				.mockResolvedValueOnce({ data: { refund_ids: [20, 40] } })
				.mockResolvedValueOnce({ data: [orders.get(1)!.payload] });
			const closing = close();
			await jest.advanceTimersByTimeAsync(14_999);
			expect(await storeDB.closures.findOne('s1').exec()).toBeNull();
			await jest.advanceTimersByTimeAsync(1);
			expect(await storeDB.closures.findOne('s1').exec()).not.toBeNull();
			await closing;
			const { requireCalls } = ctx.engine as FakeEngine;
			expect(
				requireCalls.filter(({ id }) => id === 'register-session:refund-parents')
			).toMatchObject([{ remoteIds: ['900'] }]);
		} finally {
			jest.useRealTimers();
		}
	});
});

it('T9: makes no orders request when the demand supplied every order', async () => {
	await close();
	expect(http.get.mock.calls.map(([url]) => url)).toEqual(['sessions/s1', 'refunds']);
});

it.each([
	['2026-10-28T15:00:00+00:00', '2026-10-28T14:00:00', true],
	['2026-10-28T15:00:00Z', '2026-10-28T14:00:00+00:00', true],
	['2026-10-28T10:00:00-05:00', '2026-10-28T14:00:00Z', true],
	['2026-10-28T10:00:00-0500', '2026-10-28T14:00:00Z', true],
	['2026-10-28T10:00:00-05:00', '2026-10-28T15:00:00Z', false],
	[undefined, updated, false],
	[updated, null, false],
	['malformed', updated, false],
	[updated, 'malformed', false],
] as const)('afterBaseline(%s, %s) returns %s', (at, baselineAt, result) => {
	expect(afterBaseline(at, baselineAt)).toBe(result);
});

it('R1: counts an unsent sale when the orders were cleared before the close', async () => {
	const site = 'https://clear.example.test';
	const harness = createEngineHarness({
		site,
		identity: { site, storeId: 7, cashierId: 'clear-close' },
		fetch: async () => {
			throw new TypeError('offline');
		},
		awaitReady: false,
	});
	const { engine } = harness;
	try {
		await engine.ready;
		const uuid = crypto.randomUUID();
		const sale = orders.get(101)!;
		const payload = { ...(sale.payload as Record<string, unknown>) };
		delete payload.id;
		await harness.collection('orders').insert({
			...sale,
			uuid,
			remoteId: null,
			remoteKey: '',
			payload,
			local: { dirty: true, pendingMutationIds: [] },
		});
		await engine.write({ collection: 'orders', operation: 'create', recordId: uuid, payload });
		await resetCollectionsAndRefill(engine, 'orders', { confirmDestroyQueue: true });

		ctx.engine = engine;
		http.get.mockResolvedValue({ data: {} });
		expect(await close()).toMatchObject({ period_sales_total: '12.0800', order_ids: [uuid] });
	} finally {
		await harness.dispose();
	}
});
