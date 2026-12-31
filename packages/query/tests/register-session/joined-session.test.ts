import { filter, firstValueFrom, of } from 'rxjs';
import { addRxPlugin, createRxDatabase, type RxCollection, type RxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';

import type { ClosureRow, RegisterSessionRow, StoreDatabase, UserDatabase } from '@wcpos/database';
import { cashMovementsLiteral } from '@wcpos/database/collections/schemas/cash-movements';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';
import { registerSessionsLiteral } from '@wcpos/database/collections/schemas/register-sessions';
import {
	RECORD_UUID_META_KEY,
	recordMutationQueueSchema,
	remoteIdOrNull,
	remoteKeyFor,
} from '@wcpos/sync-core';
import { schedulerTaskStateSchema } from '@wcpos/sync-engine/testing';

import { type CloseContext, closeRegister } from '../../src/register-session/close';
import { observeRegisterDrawer } from '../../src/register-session/drawer';
import {
	closureHeld,
	closureIncomplete,
	SESSION_JOINED,
	SESSION_SET_ASIDE,
} from '../../src/register-session/drawer-rules';
import { asOneSession, joinedSessions } from '../../src/register-session/joined';
import {
	drainRegisterSessionQueue,
	type ServerMovementRow,
	sessionAlreadyOpen,
} from '../../src/register-session/queue';
import { readSessionSales } from '../../src/register-session/reads';
import { refreshSessions } from '../../src/register-session/refresh';
import {
	adoptCounters,
	readRegister,
	type RegisterDocument,
	remintRegister,
} from '../../src/register-session/register-document';
import { fetchSessionRecords } from '../../src/register-session/session-records';
import {
	backToSelling,
	findHeldCloses,
	recoverClosureReservation,
	requeueClose,
	retryMovement,
	setAsideSession,
	setClosureReceiptSnapshot,
	startCounting,
} from '../../src/register-session/session-store';
import { claimRoute, markSent, releaseClaim } from '../../src/store-local/money-commands';
import {
	createEngineDatabase,
	createFakeEngine,
	engineOrder,
	type FakeEngine,
} from '../../src/testing';

addRxPlugin(RxDBLocalDocumentsPlugin);
let storeDB: StoreDatabase;
let userDB: UserDatabase;
let engineDB: RxDatabase;
let engine: FakeEngine;
const http = { get: jest.fn(), post: jest.fn() };
const a = { id: 'A', opened_at_gmt: '2026-10-28 09:00:00', opened_by: 7, counted_float: '50' };
const b: RegisterSessionRow = {
	id: 'B',
	register_id: 'register',
	status: 'counting',
	server_status: 'counting',
	opened_at_gmt: '2026-10-28T10:00:00.000Z',
	opened_by: 8,
	counted_float: '100',
	business_day: '2026-10-28',
	sync_status: 'synced',
	sync_attempts: 0,
};
const listing = { joined_sessions: [a], order_ids: [1], ledger_row_ids: ['cash-1'] };

beforeEach(async () => {
	storeDB = await createRxDatabase({
		name: `joined${Math.random().toString(36).slice(2)}`,
		storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }),
		localDocuments: true,
		multiInstance: false,
	});
	await storeDB.addCollections({
		register_sessions: { schema: registerSessionsLiteral, autoMigrate: false },
		cash_movements: { schema: cashMovementsLiteral, autoMigrate: false },
		closures: { schema: closuresLiteral, autoMigrate: false },
	});
	userDB = await createRxDatabase({
		name: `joineduser${Math.random().toString(36).slice(2)}`,
		storage: getRxStorageMemory(),
		localDocuments: true,
		multiInstance: false,
	});
	await remintRegister(userDB);
	const counters = {
		last_closure_number: 0,
		perpetual_sales_total: '0',
		perpetual_refunds_total: '0',
	};
	await adoptCounters(userDB, 'site', 'register', counters);
	engineDB = await createEngineDatabase(['orders', 'refunds']);
	// Without these a close cannot tell whether a sale is still unsent, and is held.
	await engineDB.addCollections({
		recordMutations: { schema: recordMutationQueueSchema },
		schedulerTaskStates: { schema: schedulerTaskStateSchema },
	});
	engine = createFakeEngine(engineDB);
	http.get.mockReset().mockResolvedValue({ data: listing });
	http.post.mockReset();
});

afterEach(async () => {
	await storeDB.remove();
	await userDB.remove();
	await engineDB.close();
});

const taxed = (total: string, tax: string) => ({
	line_items: [{ product_id: 7, quantity: 1, total, taxes: [{ id: 1, total: tax }] }],
	tax_lines: [{ rate_id: 1, rate_percent: 9, label: 'VAT', tax_total: tax }],
});
const payment = (id = 1, session_id = 'A', kind = 'cash', amount = '1.09') => ({
	id: `${kind}-${id}`,
	session_id,
	kind,
	method_id: kind,
	status: 'captured',
	amount,
	refunded_amount: '0',
	created_at_gmt: '2026-10-28T11:00:00',
});
const split = [payment(1, 'A', 'cash', '1.00'), payment(1, 'A', 'card', '0.09')];
function sale(
	id = 1,
	session = 'A',
	payments = [payment(id, session)],
	modified = '2026-10-28T11:00:00',
	// An order that was never paid never completed.
	completed = payments.length ? ['old', session] : []
) {
	const meta = (value: unknown) => (id === 1 ? JSON.stringify(value) : value);
	return engineOrder({
		id,
		uuid: `order-${id}`,
		date_modified_gmt: modified,
		total: '1.09',
		...taxed('1.00', '0.09'),
		discount_total: '0.10',
		coupon_lines: [{ code: 'coupon' }],
		meta_data: [
			{ key: RECORD_UUID_META_KEY, value: `order-${id}` },
			{ key: '_wcpos_session', value: session },
			{ key: '_wcpos_sale_counter', value: id },
			{ key: '_wcpos_payments', value: meta({ schema: 1, payments }) },
			{ key: '_wcpos_completions', value: meta(completed.map((id) => ({ session: id }))) },
		],
	});
}

async function refusedTill() {
	await storeDB.register_sessions.insert({
		...b,
		...a,
		status: 'open',
		server_status: null,
		sync_status: 'failed',
		sync_error: SESSION_JOINED,
	});
}

type Mark = 'sale' | 'payment' | 'no_answer' | 'missing';
async function closeB(waits?: Mark) {
	const ctx: CloseContext = {
		storeDB,
		userDB,
		engine,
		http,
		siteUuid: 'site',
		actor: { id: '7', name: 'Pat' },
		site: { get$: () => of([]) } as unknown as CloseContext['site'],
		credentials: { id: 7, display_name: 'Pat' },
		timezone: 'device',
		registerName: 'Front',
	};
	await closeRegister(ctx, 'B', { counted: { cash: '101.09' } });
	const closure = (await storeDB.closures.findOne('B').exec())!.toMutableJSON();
	expect(closureIncomplete(closure)?.reason).toBe(waits);
	return closure;
}

async function close(patch: Partial<RegisterSessionRow> = {}, waits?: Mark) {
	await storeDB.register_sessions.insert({ ...b, ...patch });
	return closeB(waits);
}

const method = (method: string, sales: string, refunds = '0.0000') => ({
	method,
	name: '',
	sales,
	refunds,
});
const tax = (net: string, tax: string, gross: string) => ({
	1: { name: 'VAT 9%', rate: 9, net, tax, gross },
});
const single = {
	till_expected: { cash: '101.0900' },
	period_sales_total: '1.0900',
	transaction_count: 1,
	payment_methods: { cash: method('cash', '1.0900') },
	tax_rates: tax('1.0000', '0.0900', '1.0900'),
};
const double = {
	till_expected: { cash: '102.1800' },
	period_sales_total: '2.1800',
	transaction_count: 2,
	payment_methods: { cash: method('cash', '2.1800') },
	tax_rates: tax('2.0000', '0.1800', '2.1800'),
};
function figures(
	closure: ClosureRow,
	expected: {
		till_expected: Record<string, string>;
		period_sales_total: string;
		transaction_count: number;
		payment_methods: Record<string, ReturnType<typeof method>>;
		tax_rates: Record<string, unknown>;
	} = single
) {
	expect(closure.till_expected).toEqual(expected.till_expected);
	expect(closure.period_sales_total).toBe(expected.period_sales_total);
	expect(closure.breakdowns.transaction_count).toBe(expected.transaction_count);
	expect(closure.breakdowns.payment_methods).toEqual(expected.payment_methods);
	expect(closure.breakdowns.tax_rates).toEqual(expected.tax_rates);
	expect(closure.breakdowns.items_sold).toBe(String(expected.transaction_count));
	expect(closure.breakdowns.discounts).toEqual({
		count: expected.transaction_count,
		amount: ['0.0000', '0.1000', '0.2000'][expected.transaction_count],
	});
}

it('J1: B pulls A’s uploaded sale already counted in the snapshot', async () => {
	const require = engine.require;
	engine.require = (request) => {
		const handle = require(request);
		const ready = engineDB.collections.orders.insert(sale()).then(() => handle.ready);
		return { ...handle, ready };
	};
	const closure = await close({
		server_expected: { cash: '101.0900' },
		server_expected_at: '2026-10-28T12:00:00Z',
		server_ledger_row_ids: ['cash-1'],
	});
	figures(closure);
	expect(engine.requireCalls).toMatchObject([{ kind: 'targeted-records', remoteIds: ['1'] }]);
});

it('J2: B adds A’s sale once when its snapshot predates the upload', async () => {
	await engineDB.collections.orders.insert(sale());
	figures(
		await close({
			server_expected: { cash: '100.0000' },
			server_expected_at: '2026-10-28T10:30:00Z',
			server_ledger_row_ids: [],
		})
	);
});

it.each(['A', 'B'])('J2, N1: a trashed sale of %s reaches B’s closure', async (session) => {
	http.get.mockImplementation(async (url) => ({
		data: url === 'orders' ? [sale(1, session).payload] : listing,
	}));
	const closure = await close();
	figures(closure);
	expect(closure.order_ids).toEqual(['order-1']);
	expect(closure.first_sale_counter).toBe(1);
});

it('J3: A closes B with its own local sale and an unpaid stamped order', async () => {
	await refusedTill();
	const local = await engineDB.collections.orders.insert(sale());
	const original = local.toMutableJSON();
	await engineDB.collections.orders.insert(sale(2, 'A', []));
	const closure = await close();
	figures(closure);
	expect(closure.order_ids.sort()).toEqual(['order-1', 'order-2']);
	expect(local.getLatest().toJSON()).toEqual(original);
});

it('J4: a joined card sale leaves cash unchanged', async () => {
	await engineDB.collections.orders.insert(sale(1, 'A', [payment(1, 'A', 'card')]));
	http.get.mockResolvedValue({ data: { ...listing, ledger_row_ids: ['card-1'] } });
	figures(await close(), {
		...single,
		till_expected: { cash: '100.0000', card: '1.0900' },
		payment_methods: { card: method('card', '1.0900') },
	});
});

it('J5: a split payment counts as one sale', async () => {
	await engineDB.collections.orders.insert(sale(1, 'A', split));
	http.get.mockResolvedValue({ data: { ...listing, ledger_row_ids: ['cash-1', 'card-1'] } });
	figures(await close(), {
		...single,
		till_expected: { cash: '101.0000', card: '0.0900' },
		payment_methods: { cash: method('cash', '1.0000'), card: method('card', '0.0900') },
	});
});

it.each([
	['J6', 'A'],
	['J7', 'B'],
])('%s: cash refunded in %s', async (_, sessionId) => {
	await engineDB.collections.orders.insert(sale());
	const payload = {
		id: 30,
		parent_id: 1,
		amount: '1.09',
		...taxed('-1.00', '-0.09'),
		meta_data: [{ key: '_wcpos_session', value: sessionId }],
	};
	http.get.mockImplementation(async (url) => ({
		data: url === 'refunds' ? [payload] : { ...listing, refund_ids: [30] },
	}));
	const require = engine.require;
	engine.require = (request) => {
		const handle = require(request);
		if (request.kind !== 'refunds-browse') return handle;
		const ready = engineDB.collections.refunds
			.insert({
				uuid: 'refund-30',
				remoteId: remoteIdOrNull(30),
				remoteKey: remoteKeyFor(remoteIdOrNull(30)),
				sessionId,
				payload,
				sync: { revision: '1', partial: false, source: 'woo-rest' },
				local: { dirty: false, pendingMutationIds: [] },
			})
			.then(() => handle.ready);
		return { ...handle, ready };
	};
	const closure = await close();
	figures(closure, {
		...single,
		till_expected: { cash: '100.0000' },
		payment_methods: { cash: method('cash', '1.0900', '1.0900') },
		tax_rates: tax('0.0000', '0.0000', '0.0000'),
	});
	expect(closure.period_refunds_total).toBe('1.0900');
	expect(closure.breakdowns.refund_count).toBe(1);
	expect(engine.requireCalls).toContainEqual(
		expect.objectContaining({
			kind: 'refunds-browse',
			after: Date.parse('2026-10-28T08:00:00Z') / 1000,
		})
	);
});

it('J8: both joined movements enter the drawer and its breakdown', async () => {
	http.get.mockResolvedValue({ data: { joined_sessions: [a] } });
	const movements = [
		{ id: 'in', type: 'paid_in', amount: '10' },
		{ id: 'out', type: 'paid_out', amount: '5' },
	] as const;
	for (const movement of movements) {
		await storeDB.cash_movements.insert({
			...movement,
			session_id: 'A',
			sync_status: 'synced',
			sync_attempts: 0,
			created_at_gmt: '2026-10-28T11:00:00Z',
		});
	}
	const closure = await close();
	figures(closure, {
		till_expected: { cash: '105.0000' },
		period_sales_total: '0.0000',
		transaction_count: 0,
		payment_methods: {},
		tax_rates: {},
	});
	expect(closure.movement_ids.sort()).toEqual(['in', 'out']);
	expect(closure.breakdowns.movements).toEqual(
		expect.arrayContaining(movements.map((movement) => expect.objectContaining(movement)))
	);
	expect((await storeDB.cash_movements.findOne('in').exec())?.session_id).toBe('A');
});

it.each([
	['J9', 'C'],
	['J12', 'B'],
])('%s: one sale each on A and %s', async (_, second) => {
	await engineDB.collections.orders.bulkInsert([sale(), sale(2, second)]);
	http.get.mockResolvedValue({
		data: {
			joined_sessions: second === 'B' ? [a] : [a, { ...a, id: second }],
			order_ids: [1, 2],
			ledger_row_ids: ['cash-1', 'cash-2'],
		},
	});
	const closure = await close();
	figures(closure, double);
	expect(closure.first_sale_counter).toBe(1);
	expect(closure.last_sale_counter).toBe(2);
});

it('J10: A sold before B opened', async () => {
	const early = '2026-10-28T09:30:00';
	await engineDB.collections.orders.insert(
		sale(1, 'A', [{ ...payment(), created_at_gmt: early }], early)
	);
	figures(await close());
});

it('J11, N2: A’s unsent sale counts once and holds the closure until synced', async () => {
	await refusedTill();
	const order = await engineDB.collections.orders.insert({
		...sale(),
		local: { dirty: true, pendingMutationIds: [] },
	});
	const closure = await close({}, 'sale');
	figures(closure);
	expect(closure.unsynced_total).toBe('1.0900');
	expect(closure.order_ids).toEqual(['order-1']);
	const session = (await storeDB.register_sessions.findOne('B').exec())!;
	await session.incrementalPatch({
		sync_status: 'synced',
		server_status: 'closed',
		pending_status: null,
	});
	const drain = () =>
		drainRegisterSessionQueue({
			storeDB,
			userDB,
			siteUuid: 'site',
			engine,
			http,
			scopeId: 'test-scope',
		});
	await drain();
	expect(http.post).not.toHaveBeenCalled();
	await order.incrementalPatch({ local: { dirty: false, pendingMutationIds: [] } });
	const complete = await closeB();
	figures(complete);
	expect(complete.unsynced_total).toBe('0.0000');
	http.post.mockResolvedValue({ data: complete });
	await drain();
	expect(http.post.mock.calls.map(([url]) => url)).toEqual(['closures']);
});

it('N3: a joined till’s unanswered payment lists its order and holds the closure', async () => {
	// Only the command ties this order to A: it was opened earlier and has no payment row yet.
	await engineDB.collections.orders.insert(sale(1, 'old', []));
	const row = payment(1, 'A', 'card');
	const route = { orderUuid: 'order-1', kind: 'record', target: null } as const;
	await claimRoute(storeDB, { ...route, rowId: row.id }, 'till', {
		...route,
		id: row.id,
		path: 'orders/1/payments',
		body: { payment: row },
		approval: { total: '1.09', currency: 'USD' },
		sentAt: null,
		sentRevision: null,
		scope: engine.active()!.scopeId,
	});
	await markSent(storeDB, 'order-1', row.id, 'r1', 'till');
	await releaseClaim(storeDB, 'order-1', row.id, 'till');
	const closure = await close({}, 'payment');
	expect(closure.order_ids).toEqual(['order-1']);
});

it.each(['A', 'B'])('N5: completed in %s, reopened, completed again in B', async (first) => {
	const payments = [payment(1, first, 'cash', '1.00'), payment(1, 'B', 'card', '0.09')];
	await engineDB.collections.orders.insert(sale(1, 'B', payments, undefined, [first, 'B']));
	http.get.mockResolvedValue({ data: { ...listing, ledger_row_ids: ['cash-1', 'card-1'] } });
	const closure = await close();
	expect(closure.breakdowns.transaction_count).toBe(2);
	expect(closure.breakdowns.counted_sales).toMatchObject([{ order_uuid: 'order-1', count: 2 }]);
	expect(closure.period_sales_total).toBe('1.0900');
	expect(closure.till_expected).toEqual({ cash: '101.0000', card: '0.0900' });
	expect(closure.breakdowns.payment_methods).toEqual({
		cash: method('cash', '1.0000'),
		card: method('card', '0.0900'),
	});
});

it.each([{}, { joined_sessions: [] }])('J13, N11: no join with %j', async (detail) => {
	await engineDB.collections.orders.bulkInsert([sale(), sale(2, 'B')]);
	http.get.mockResolvedValue({ data: { ...detail, order_ids: [2], ledger_row_ids: ['cash-2'] } });
	await storeDB.cash_movements.insert({
		id: 'in',
		session_id: 'A',
		type: 'paid_in',
		amount: '10',
		sync_status: 'synced',
		sync_attempts: 0,
		created_at_gmt: '2026-10-28T11:00:00Z',
	});
	const closure = await close();
	figures(closure);
	expect(closure.order_ids).toEqual(['order-2']);
	expect(closure.movement_ids).toEqual([]);
	const lists = { orders: [], refundRecords: [], movements: [] };
	const result = asOneSession('B', [], lists);
	expect(result.orders).toBe(lists.orders);
	expect(result.refundRecords).toBe(lists.refundRecords);
	expect(result.movements).toBe(lists.movements);
});

it('R1: counts a split order once, net of refunds, excluding voids and other sessions', async () => {
	await engineDB.collections.orders.bulkInsert([
		sale(1, 'A', [{ ...split[0], refunded_amount: '0.0101' }, split[1]]),
		sale(2, 'B'),
		sale(3, 'A', [{ ...payment(3), status: 'voided' }]),
		sale(4, 'A', [payment(4)], '2026-10-28T08:00:00'),
	]);
	expect(await readSessionSales(engine, a)).toEqual({ count: 1, total: '1.0799' });
});

/** A cash movement as the store answers it: the cashier under `actor`. */
const answered = (patch: Partial<ServerMovementRow> = {}): ServerMovementRow => ({
	id: 'in',
	session_id: 'A',
	type: 'paid_in',
	amount: '10',
	reason: 'Change',
	created_at_gmt: '2026-10-28 11:00:00',
	actor: 7,
	voids: null,
	voided_by: null,
	...patch,
});
const beforeMovements = {
	server_expected: { cash: '100.0000' },
	server_expected_at: '2026-10-28T10:30:00Z',
	server_movement_ids: [],
	server_ledger_row_ids: [],
	server_refund_ids: [],
};
const answerMovements = (...movements: ServerMovementRow[]) =>
	http.get.mockResolvedValue({ data: { joined_sessions: [a], movements } });

it.each(['A', 'B'])('F1: a paid-in of %s only the store holds is counted', async (session_id) => {
	answerMovements(answered({ session_id }));
	const closure = await close(beforeMovements);
	expect(closure.till_expected).toEqual({ cash: '110.0000' });
	expect(closure.movement_ids).toEqual(['in']);
	expect(closure.breakdowns.movements).toEqual([
		expect.objectContaining({ id: 'in', type: 'paid_in', amount: '10' }),
	]);
	const row = await storeDB.cash_movements.findOne('in').exec();
	expect(row?.toJSON()).toMatchObject({ session_id, created_by: 7, sync_status: 'synced' });
});

it('F2: a paid-in on the device and in the answer counts once', async () => {
	const { actor, ...movement } = answered();
	await storeDB.cash_movements.insert({
		...movement,
		created_by: actor,
		sync_status: 'synced',
		sync_attempts: 0,
	});
	answerMovements(answered());
	const closure = await close(beforeMovements);
	expect(closure.till_expected).toEqual({ cash: '110.0000' });
	expect(closure.movement_ids).toEqual(['in']);
});

it('F3: a paid-in the snapshot already includes is not added again', async () => {
	answerMovements(answered());
	const closure = await close({
		...beforeMovements,
		server_expected: { cash: '110.0000' },
		server_movement_ids: ['in'],
	});
	expect(closure.till_expected).toEqual({ cash: '110.0000' });
	expect(closure.movement_ids).toEqual(['in']);
});

it('F4: a paid-in and its void, both only in the answer, cancel out', async () => {
	answerMovements(
		answered({ amount: '3', voided_by: 'void' }),
		answered({ id: 'void', type: 'void', amount: '0', reason: '', voids: 'in' })
	);
	const closure = await close(beforeMovements);
	expect(closure.till_expected).toEqual({ cash: '100.0000' });
	expect(closure.movement_ids.sort()).toEqual(['in', 'void']);
});

it.each([
	{ joined_sessions: [null] },
	{ joined_sessions: { A: a } },
	{ joined_sessions: 'A' },
	{ joined_sessions: false },
	{ joined_sessions: ['A'] },
	{ joined_sessions: [{ id: 'A' }] },
	{ movements: { in: answered() } },
	{ movements: [{ id: 'in' }] },
	{ movements: [answered({ session_id: undefined })] },
	{ movements: [answered({ type: undefined })] },
	{ movements: [{ ...answered(), type: 'other' }] },
	{ movements: [answered({ created_at_gmt: undefined })] },
	{ movements: [answered(), answered({ id: 'next', session_id: undefined })] },
	{ movements: [answered({ id: undefined })] },
	{ joined_sessions: [{ opened_at_gmt: a.opened_at_gmt }] },
	{ movements: [{ ...answered(), created_at_gmt: 1 }] },
])('F5: a malformed answer %j marks the closure until a good one', async (malformed) => {
	await engineDB.collections.orders.insert(sale());
	http.get.mockResolvedValue({ data: { ...listing, ...malformed } });
	await close({}, 'no_answer');
	http.get.mockResolvedValue({ data: listing });
	figures(await closeB());
});

it('F6: the close leaves a joined sale with plain meta values as stored', async () => {
	await engineDB.collections.orders.insert(sale(2));
	const stored = async () =>
		JSON.stringify((await engineDB.collections.orders.findOne('order-2').exec()).toJSON());
	const original = await stored();
	http.get.mockResolvedValue({
		data: { ...listing, order_ids: [2], ledger_row_ids: ['cash-2'] },
	});
	const closure = await close();
	figures(closure);
	expect(closure.order_ids).toEqual(['order-2']);
	expect(await stored()).toBe(original);
});

/** The same movement answered to a cashier who may not see expected cash. */
const blind = (patch: Partial<ServerMovementRow> = {}) =>
	answered({ ...patch, amount: undefined, reason: undefined });
const unknownAmount = {
	reason: 'no_answer',
	order_ids: [],
	refund_ids: [],
	ledger_row_ids: [],
	tries: 0,
	next_try_at: null,
	final: true,
};

it.each([
	['G1', 'A', 'paid_in'],
	['G1', 'B', 'paid_in'],
	['G2', 'A', 'paid_out'],
	['G2', 'B', 'paid_out'],
] as const)('%s: a blind %s %s only the store holds marks it', async (_, session_id, type) => {
	answerMovements(blind({ session_id, type }));
	const closure = await close({}, 'no_answer');
	expect(closure.till_expected).toEqual({ cash: '100.0000' });
	expect(closure.movement_ids).toEqual(['in']);
	expect(closureIncomplete(closure)).toEqual(unknownAmount);
});

it('G3: a paid-in made on this till keeps its amount and the closure is unmarked', async () => {
	const { actor, ...movement } = answered();
	await storeDB.cash_movements.insert({
		...movement,
		created_by: actor,
		sync_status: 'synced',
		sync_attempts: 0,
	});
	answerMovements(blind());
	const closure = await close();
	expect(closure.till_expected).toEqual({ cash: '110.0000' });
	expect(closureIncomplete(closure)).toBeNull();
});

it.each([
	['G4: a blind no-sale', [blind({ type: 'no_sale' })]],
	[
		'G5: a blind paid-in and its void',
		[blind({ voided_by: 'void' }), blind({ id: 'void', type: 'void', voids: 'in' })],
	],
])('%s leaves the closure unmarked', async (_, movements) => {
	answerMovements(...movements);
	const closure = await close();
	expect(closure.till_expected).toEqual({ cash: '100.0000' });
	expect(closureIncomplete(closure)).toBeNull();
});

it('G6: no answer still holds the closure, and a good one completes the amount', async () => {
	await storeDB.cash_movements.insert({
		id: 'in',
		session_id: 'B',
		type: 'paid_in',
		sync_status: 'synced',
		sync_attempts: 0,
		created_at_gmt: '2026-10-28T11:00:00Z',
	});
	http.get.mockRejectedValue(new Error('offline'));
	const held = await close({}, 'no_answer');
	expect(closureIncomplete(held)).toMatchObject({ final: false, tries: 0 });
	answerMovements(answered({ session_id: 'B' }));
	const closure = await closeB();
	expect(closure.till_expected).toEqual({ cash: '110.0000' });
	expect(closureIncomplete(closure)).toBeNull();
});

it('G7: a missing sale still holds the closure beside a blind paid-in', async () => {
	http.get.mockResolvedValue({ data: { ...listing, movements: [blind()] } });
	const closure = await close({}, 'missing');
	expect(closureIncomplete(closure)).toMatchObject({ order_ids: [1], final: false });
});

const joinA = () => joinedSessions.next(new Map([['B', [a]]]));
afterEach(() => joinedSessions.next(new Map()));

it('T12: a close with no answer counts the joined till already known and waits', async () => {
	joinA();
	await engineDB.collections.orders.insert(sale());
	http.get.mockRejectedValue(new Error('offline'));
	const closure = await close({}, 'no_answer');
	figures(closure);
	expect(closure.order_ids).toEqual(['order-1']);
	expect(closureIncomplete(closure)).toMatchObject({ final: false, tries: 0 });
});

describe('T13: the store answers 404 for the session', () => {
	beforeEach(async () => {
		await engineDB.collections.orders.insert(sale());
		http.get.mockRejectedValue({
			response: { status: 404, data: { code: 'wcpos_session_not_found' } },
		});
	});
	const fetched = (strict: boolean) =>
		fetchSessionRecords(engine, http, b, engine.active()!.scopeId, strict);

	it('is no answer while a joined till is known', async () => {
		joinA();
		expect(await fetched(false)).toBeNull();
		expect(await fetched(true)).toBeNull();
		const closure = await close({}, 'no_answer');
		figures(closure);
		expect(closureIncomplete(closure)).toMatchObject({ final: false, tries: 0 });
	});

	it('is an empty answer when none is', async () => {
		expect(await fetched(false)).toMatchObject({ joined: [], movements: [] });
		expect(await fetched(true)).toMatchObject({ joined: [], movements: [] });
		const closure = await close();
		expect(closure.till_expected).toEqual({ cash: '100.0000' });
		expect(closure.order_ids).toEqual([]);
		expect(closureIncomplete(closure)).toBeNull();
	});
});

describe('T17: the opening float', () => {
	beforeEach(() => http.get.mockResolvedValue({ data: {} }));

	it('marks the closure at once when the store withholds it', async () => {
		const closure = await close({ counted_float: null }, 'no_answer');
		expect(closureIncomplete(closure)).toEqual(unknownAmount);
	});

	it('is not needed beside the store’s own expected cash', async () => {
		const closure = await close({
			...beforeMovements,
			counted_float: null,
			server_expected: { cash: '110.0000' },
		});
		expect(closure.till_expected).toEqual({ cash: '110.0000' });
		expect(closureIncomplete(closure)).toBeNull();
	});

	it('leaves the closure unmarked when this till knows it', async () => {
		const closure = await close();
		expect(closure.till_expected).toEqual({ cash: '100.0000' });
		expect(closureIncomplete(closure)).toBeNull();
	});
});

it('T18: an unsent sale is waited for before a withheld paid-in is final', async () => {
	await engineDB.collections.orders.insert({
		...sale(1, 'B'),
		local: { dirty: true, pendingMutationIds: [] },
	});
	answerMovements(blind());
	const closure = await close({}, 'sale');
	expect(closureIncomplete(closure)?.final).not.toBe(true);
	expect(closure.till_expected).toEqual({ cash: '101.0900' });
	expect(closure.movement_ids).toEqual(['in']);
});

describe('the closure’s figures beside a joined till', () => {
	const snapshot = (
		server_expected: Record<string, string>,
		patch: Partial<RegisterSessionRow> = {}
	): Partial<RegisterSessionRow> => ({
		...beforeMovements,
		server_expected,
		server_expected_at: '2026-10-28T12:00:00.000Z',
		server_order_ids: [],
		server_sales_count: 0,
		...patch,
	});
	const known = { server_ledger_row_ids: ['card-1'], server_order_ids: [1] };
	const refundKnown = { server_refund_ids: [30] };
	beforeEach(() => http.get.mockResolvedValue({ data: { joined_sessions: [a] } }));

	it.each<{
		name: string;
		sold: [session: string, kind: string];
		refund: [session: string, amount: string];
		patch: Partial<RegisterSessionRow>;
		expected: Record<string, string>;
	}>([
		{
			name: 'R1: a card sale of A refunded in B, snapshot from before the join',
			sold: ['A', 'card'],
			refund: ['B', '20'],
			patch: snapshot({ cash: '100.0000', card: '-20.0000' }, refundKnown),
			expected: { cash: '100.0000', card: '0.0000' },
		},
		{
			name: 'R2: the same, refunded in part',
			sold: ['A', 'card'],
			refund: ['B', '5'],
			patch: snapshot({ cash: '100.0000', card: '-5.0000' }, refundKnown),
			expected: { cash: '100.0000', card: '15.0000' },
		},
		{
			name: 'R3: a cash sale of A refunded in B, snapshot from before the join',
			sold: ['A', 'cash'],
			refund: ['B', '20'],
			patch: snapshot({ cash: '80.0000' }, refundKnown),
			expected: { cash: '100.0000' },
		},
		{
			name: 'R4: as R1, snapshot from after the join',
			sold: ['A', 'card'],
			refund: ['B', '20'],
			patch: snapshot({ cash: '100.0000', card: '0.0000' }, { ...known, ...refundKnown }),
			expected: { cash: '100.0000', card: '0.0000' },
		},
		{
			name: 'R5: as R1, no snapshot',
			sold: ['A', 'card'],
			refund: ['B', '20'],
			patch: {},
			expected: { cash: '100.0000', card: '0.0000' },
		},
		{
			name: 'R6: a card sale of B refunded in A since the snapshot',
			sold: ['B', 'card'],
			refund: ['A', '20'],
			patch: snapshot({ cash: '100.0000', card: '20.0000' }, known),
			expected: { cash: '100.0000', card: '0.0000' },
		},
	])('$name', async ({ sold: [session, kind], refund: [sessionId, amount], patch, expected }) => {
		const refunds = [{ id: 30, amount, status: 'succeeded' }];
		const paid = { ...payment(1, session, kind, '20'), refunded_amount: amount, refunds };
		await engineDB.collections.orders.insert(sale(1, session, [paid]));
		await engineDB.collections.refunds.insert({
			uuid: 'refund-30',
			remoteId: remoteIdOrNull(30),
			remoteKey: remoteKeyFor(remoteIdOrNull(30)),
			sessionId,
			payload: {
				id: 30,
				parent_id: 1,
				amount,
				meta_data: [{ key: '_wcpos_session', value: sessionId }],
			},
			sync: { revision: '1', partial: false, source: 'woo-rest' },
			local: { dirty: false, pendingMutationIds: [] },
		});
		expect((await close(patch)).till_expected).toEqual(expected);
	});

	it('R7: a later paid-in of A is added to a snapshot that holds its sale', async () => {
		const payments = [payment(1, 'A', 'cash', '20'), payment(1, 'A', 'card', '5')];
		await engineDB.collections.orders.insert(sale(1, 'A', payments));
		answerMovements(answered());
		const closure = await close(
			snapshot({ cash: '120.0000' }, { ...known, server_ledger_row_ids: ['cash-1'] })
		);
		expect(closure.till_expected).toEqual({ cash: '130.0000', card: '5.0000' });
	});
});

describe('a join first learned by the close', () => {
	const alreadyOpen = 'wcpos_session_already_open';
	const posts: string[] = [];
	const drain = () =>
		drainRegisterSessionQueue({
			storeDB,
			userDB,
			siteUuid: 'site',
			engine,
			http,
			scopeId: 'test-scope',
		});
	const stateOf = async () => ({
		movement: (await storeDB.cash_movements.findOne('in').exec())!.toJSON(),
		closure: (await storeDB.closures.findOne('B').exec())!.toJSON(),
	});

	/** A and a paid-in held as plain refusals, then B closed here while the store has it open. */
	async function closed(patch: { session_id?: string; sync_error?: string } = {}) {
		await refusedTill();
		const till = (await storeDB.register_sessions.findOne('A').exec())!;
		await till.incrementalPatch({ sync_error: alreadyOpen });
		const { actor, ...movement } = answered();
		await storeDB.cash_movements.insert({
			...movement,
			created_by: actor,
			sync_status: 'failed',
			sync_attempts: 1,
			sync_error: alreadyOpen,
			...patch,
		});
		http.get.mockResolvedValue({ data: { joined_sessions: [a] } });
		const closure = await close({ server_status: 'open' });
		expect(closure.movement_ids).toEqual(['in']);
		expect(closure.till_expected).toEqual({ cash: '110.0000' });

		let status = 'open';
		const wire = () => ({ ...a, id: 'B', register_id: 'register', status, counted_float: '100' });
		http.get.mockImplementation(async (url: string) => ({
			data: url === 'sessions' ? [wire()] : { ...wire(), joined_sessions: [a], movements: [] },
		}));
		posts.length = 0;
		http.post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
			posts.push(url.endsWith('/status') ? `${url} ${body.status}` : url);
			if (url === 'movements') return { data: answered() };
			if (!url.endsWith('/status')) return { data: body };
			status = body.status as string;
			return { data: wire() };
		});
		return till;
	}

	it.each(['', ', after a restart'])('sends its cash before the status%s', async (restart) => {
		await closed();
		if (restart) joinedSessions.next(new Map());
		await drain();
		// Nothing of B may leave on the pass that sends the cash.
		expect(posts).toEqual(['movements']);
		expect((await stateOf()).movement.sync_status).toBe('synced');
		for (let pass = 0; pass < 2; pass++) {
			await refreshSessions({ registerId: 'register', http, storeDB });
			await drain();
		}
		expect(posts).toEqual([
			'movements',
			'sessions/B/status counting',
			'sessions/B/status closed',
			'closures',
		]);
		const { movement, closure } = await stateOf();
		expect(movement.sync_status).toBe('synced');
		expect(closure.sync_status).toBe('synced');
	});

	it.each([
		['A', 'movement_refused'],
		['B', alreadyOpen],
	])('leaves the cash of %s failed with %s alone', async (session_id, sync_error) => {
		const till = await closed({ session_id, sync_error });
		await drain();
		expect(posts).not.toContain('movements');
		expect((await stateOf()).movement).toMatchObject({ sync_status: 'failed', sync_error });
		expect(till.getLatest().sync_error).toBe(alreadyOpen);
	});

	describe('when the close itself got no answer', () => {
		const statuses = ['sessions/B/status counting', 'sessions/B/status closed'];

		/** A's refused paid-in, B closed offline, then the store back and B's status sent. */
		async function closedOffline(sync_error = alreadyOpen) {
			await refusedTill();
			const till = (await storeDB.register_sessions.findOne('A').exec())!;
			await till.incrementalPatch({ sync_error: alreadyOpen });
			const { actor, ...movement } = answered();
			await storeDB.cash_movements.insert({
				...movement,
				created_by: actor,
				sync_status: 'failed',
				sync_attempts: 1,
				sync_error,
			});
			http.get.mockRejectedValue(new Error('offline'));
			const held = await close({ server_status: 'open' }, 'no_answer');
			expect(held.movement_ids).toEqual([]);

			let status = 'open';
			const wire = () => ({ ...a, id: 'B', register_id: 'register', status, counted_float: '100' });
			http.get.mockImplementation(async (url: string) => ({
				data: url === 'sessions' ? [wire()] : { ...wire(), joined_sessions: [a], movements: [] },
			}));
			posts.length = 0;
			http.post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
				posts.push(url.endsWith('/status') ? `${url} ${body.status}` : url);
				if (url === 'movements') return { data: answered() };
				if (!url.endsWith('/status')) return { data: body };
				status = body.status as string;
				return { data: wire() };
			});
			await drain();
			expect(posts).toEqual(statuses);
			return till;
		}
		const refresh = () => refreshSessions({ registerId: 'register', http, storeDB });
		/** The bridge finishes a held close after the refresh; only now is A's cash named. */
		async function finishClose() {
			await refresh();
			expect((await closeB()).movement_ids).toEqual(['in']);
		}
		async function settle() {
			for (let pass = 0; pass < 2; pass++) {
				await drain();
				await refresh();
			}
		}

		it.each(['', ', after a restart'])('sends its cash after the status%s', async (restart) => {
			await closedOffline();
			await finishClose();
			if (restart) joinedSessions.next(new Map());
			await settle();
			expect(posts).toEqual([...statuses, 'movements', 'closures']);
			const { movement, closure } = await stateOf();
			expect(movement.sync_status).toBe('synced');
			expect(closure.sync_status).toBe('synced');
			expect(closure.till_expected).toEqual({ cash: '110.0000' });
		});

		it('leaves its cash failed with movement_refused alone', async () => {
			const till = await closedOffline('movement_refused');
			await finishClose();
			await settle();
			expect(posts).toEqual(statuses);
			expect((await stateOf()).movement).toMatchObject({
				sync_status: 'failed',
				sync_error: 'movement_refused',
			});
			expect(till.getLatest().sync_error).toBe(alreadyOpen);
		});

		it.each(['pending', 'failed'] as const)(
			'leaves its cash alone while no pending closure names it: %s',
			async (sync_status) => {
				const till = await closedOffline();
				// Held, the closure is pending without A's cash. Finished, it names it but has failed.
				if (sync_status === 'failed') {
					await finishClose();
					const closure = (await storeDB.closures.findOne('B').exec())!;
					await closure.incrementalPatch({ sync_status });
				}
				await drain();
				expect(posts).toEqual(statuses);
				const { movement, closure } = await stateOf();
				expect(closure.sync_status).toBe(sync_status);
				expect(movement).toMatchObject({ sync_status: 'failed', sync_error: alreadyOpen });
				expect(till.getLatest().sync_error).toBe(alreadyOpen);
			}
		);
	});

	describe('whose closure proves the join', () => {
		const paidIn = (
			id: string,
			session_id: string,
			sync_status: 'pending' | 'failed',
			amount = '10'
		) => {
			const { actor, ...movement } = answered({ id, session_id, amount });
			const sync_error = sync_status === 'failed' ? alreadyOpen : null;
			return storeDB.cash_movements.insert({
				...movement,
				created_by: actor,
				sync_status,
				sync_attempts: 0,
				sync_error,
			});
		};
		const session = async (id: string) =>
			(await storeDB.register_sessions.findOne(id).exec())!.toJSON();
		const cash = async (id: string) => (await storeDB.cash_movements.findOne(id).exec())!.toJSON();

		describe('X, closed offline here and refused twice by the store, never joined', () => {
			const close = async () => {
				const ctx: CloseContext = {
					storeDB,
					userDB,
					engine,
					http,
					siteUuid: 'site',
					actor: { id: '7', name: 'Pat' },
					site: { get$: () => of([]) } as unknown as CloseContext['site'],
					credentials: { id: 7, display_name: 'Pat' },
					timezone: 'device',
					registerName: 'Front',
				};
				await closeRegister(ctx, 'X', { counted: { cash: '110' } });
				return (await storeDB.closures.findOne('X').exec())!.toMutableJSON();
			};
			const refresh = () => refreshSessions({ registerId: 'register', http, storeDB });
			const refusals = ['sessions X', 'sessions X'];
			/** The other tills' session on the register. */
			let holder: { id: string; status: string };
			let first: ClosureRow;

			beforeEach(async () => {
				await storeDB.register_sessions.insert({
					...b,
					id: 'X',
					status: 'open',
					server_status: null,
					sync_status: 'pending',
				});
				await paidIn('in', 'X', 'pending');
				http.get.mockRejectedValue(new Error('offline'));
				first = await close();
				expect(first).toMatchObject({ sync_status: 'pending', movement_ids: ['in'] });

				holder = { id: 'D', status: 'open' };
				let status = 'open';
				const wire = () => ({ ...a, ...holder, register_id: 'register' });
				http.get.mockImplementation(async (url: string) => ({
					data: url === 'sessions' ? [wire()] : { ...wire(), joined_sessions: [], movements: [] },
				}));
				posts.length = 0;
				http.post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
					posts.push(`${url} ${body.id ?? body.status}`);
					if (url === 'sessions' && holder.status !== 'closed') {
						const data = { code: alreadyOpen, data: { session_id: holder.id, joined: false } };
						throw { response: { status: 409, data } };
					}
					if (url === 'movements') return { data: answered({ session_id: 'X' }) };
					if (url === 'closures') return { data: body };
					if (url.endsWith('/status')) status = body.status as string;
					return { data: { ...wire(), id: 'X', status } };
				});

				await drain();
				await refresh();
				holder.status = 'closed';
				await refresh();
				await backToSelling(storeDB, 'X');
				holder = { id: 'E', status: 'open' };
				await drain();
				await refresh();
			});

			it('D1: keeps its cash, which only its own closure names', async () => {
				await drain();
				expect(posts).toEqual(refusals);
				const refused = { sync_status: 'failed', sync_error: alreadyOpen };
				expect(await session('X')).toMatchObject(refused);
				expect(await cash('in')).toMatchObject(refused);
			});

			it('D2: reaches the store once the register is free and its close is retried', async () => {
				holder.status = 'closed';
				await refresh();
				await retryMovement(storeDB, 'in');
				await close();
				for (let pass = 0; pass < 3; pass++) await drain();
				expect(posts).toEqual([
					...refusals,
					'sessions X',
					'movements in',
					'sessions/X/status counting',
					'sessions/X/status closed',
					'closures X',
				]);
				expect((await session('X')).sync_status).toBe('synced');
				expect((await cash('in')).sync_status).toBe('synced');
				const closure = (await storeDB.closures.findOne('X').exec())!.toJSON();
				expect(closure.sync_status).toBe('synced');
				expect(first.till_expected).toEqual({ cash: '110.0000' });
				expect(closure.till_expected).toEqual(first.till_expected);
				expect(closure.counted).toEqual(first.counted);
			});
		});

		const refusedSession = (id: string) =>
			storeDB.register_sessions.insert({
				...b,
				id,
				status: 'open',
				server_status: null,
				sync_status: 'failed',
				sync_error: alreadyOpen,
			});
		const pendingClosure = (id: string, number: number, movement_ids: string[]) =>
			storeDB.closures.insert({
				id,
				session_id: id,
				register_id: 'register',
				number,
				opened_at: b.opened_at_gmt,
				closed_at: '2026-10-28T18:00:00.000Z',
				till_expected: { cash: '110.0000' },
				expected: { cash: '110.0000' },
				counted: { cash: '110' },
				variance: { cash: '0.0000' },
				period_sales_total: '0.0000',
				period_refunds_total: '0.0000',
				perpetual_sales_total: '0.0000',
				perpetual_refunds_total: '0.0000',
				unsynced_count: 0,
				unsynced_total: '0.0000',
				software_version: 'test',
				breakdowns: {},
				order_ids: [],
				movement_ids,
				sync_status: 'pending',
				sync_attempts: 0,
				print_count: 0,
			});
		const answerCash = () => {
			posts.length = 0;
			http.post.mockImplementation(async (url: string, body: Record<string, string>) => {
				posts.push(`${url} ${body.id}`);
				return { data: answered({ id: body.id, session_id: body.session_id }) };
			});
		};

		it('D3: sends the cash of two joined sessions, each named by its own closure', async () => {
			for (const id of ['A', 'C']) {
				await refusedSession(id);
				await paidIn(`in-${id}`, id, 'failed');
			}
			for (const id of ['B', 'F']) await storeDB.register_sessions.insert({ ...b, id });
			await pendingClosure('B', 1, ['in-A']);
			await pendingClosure('F', 2, ['in-C']);
			answerCash();
			await drain();
			expect([...posts].sort()).toEqual(['movements in-A', 'movements in-C']);
			for (const id of ['A', 'C']) {
				expect((await session(id)).sync_error).toBe(SESSION_JOINED);
				expect((await cash(`in-${id}`)).sync_status).toBe('synced');
			}
		});

		it('D4: sends the cash its own closure and the joined session’s both name', async () => {
			await refusedSession('X');
			await paidIn('in', 'X', 'failed');
			await storeDB.register_sessions.insert(b);
			await pendingClosure('X', 1, ['in']);
			await pendingClosure('B', 2, ['in']);
			answerCash();
			await drain();
			expect(posts).toEqual(['movements in']);
			expect((await session('X')).sync_error).toBe(SESSION_JOINED);
			expect((await cash('in')).sync_status).toBe('synced');
			for (const id of ['X', 'B'])
				expect((await storeDB.closures.findOne(id).exec())!.sync_status).toBe('pending');
		});

		describe('X, closed offline here before the store joined it to B', () => {
			type Body = Record<string, unknown>;
			const closeHere = (id: string, cash = '110') => {
				const ctx: CloseContext = {
					storeDB,
					userDB,
					engine,
					http,
					siteUuid: 'site',
					actor: { id: '7', name: 'Pat' },
					site: { get$: () => of([]) } as unknown as CloseContext['site'],
					credentials: { id: 7, display_name: 'Pat' },
					timezone: 'device',
					registerName: 'Front',
				};
				return closeRegister(ctx, id, { counted: { cash } });
			};
			const openHere = (id: string) =>
				storeDB.register_sessions.insert({
					...b,
					id,
					status: 'open',
					server_status: null,
					sync_status: 'pending',
					opened_at_gmt: '2026-10-28T09:00:00.000Z',
				});
			/** Closure 1: X opened offline with 100.00, 10.00 paid in, and closed offline. */
			async function closedOffline(id = 'X', amount = '10') {
				http.get.mockRejectedValue(new Error('offline'));
				await openHere(id);
				await paidIn(`in-${id}`, id, 'pending', amount);
				await closeHere(id);
			}
			let sent: [string, Body][];
			/** Each session the store has open or closed. */
			let known: Record<string, string>;
			/** The store as the plugin answers: a session it joined to B gets the same 409 for ever. */
			function online(joined: string[], says = true) {
				sent = [];
				known = { B: 'open' };
				const wire = (id: string) => ({
					...a,
					id,
					register_id: 'register',
					status: known[id],
					counted_float: '100',
					movements: [],
					joined_sessions:
						id === 'B' ? joined.map((x) => ({ ...a, id: x, counted_float: '100' })) : [],
				});
				http.get.mockImplementation(async (url: string) => ({
					data: url === 'sessions' ? Object.keys(known).map(wire) : wire(url.split('/')[1]),
				}));
				http.post.mockImplementation(async (url: string, body: Body) => {
					sent.push([`${url} ${body.id ?? body.status}`, body]);
					if (url === 'movements') return { data: answered(body as Partial<ServerMovementRow>) };
					if (url === 'closures') return { data: body };
					const id = String(body.id ?? url.split('/')[1]);
					if (url === 'sessions' && (joined.includes(id) || known.B !== 'closed')) {
						const data = { session_id: 'B', joined: says && joined.includes(id) };
						throw { response: { status: 409, data: { code: alreadyOpen, data } } };
					}
					known[id] = String(body.status ?? 'open');
					return { data: wire(id) };
				});
			}
			/** The bridge: send, refresh, finish the held closes. */
			async function cycles(count = 3) {
				const { register_sessions, cash_movements, closures } = storeDB;
				for (let pass = 0; pass < count; pass++) {
					for (const rows of [register_sessions, cash_movements, closures] as RxCollection[])
						for (const row of await rows.find().exec())
							await row.incrementalPatch({ sync_next_at: null });
					await drain();
					await refreshSessions({ registerId: 'register', http, storeDB });
					for (const { id } of await findHeldCloses(storeDB)) await closeHere(id);
				}
			}
			const closure = async (id: string) =>
				(await storeDB.closures.findOne(id).exec())!.toMutableJSON();
			const bodies = (url: string) =>
				sent.filter(([to]) => to.startsWith(`${url} `)).map(([, body]) => body);
			const cashOf = (id: string, amount = '10') =>
				expect.objectContaining({ id: `in-${id}`, session_id: id, type: 'paid_in', amount });
			const closureOf = (id: string, number: number, cash: string) =>
				expect.objectContaining({ id, session_id: id, number, till_expected: { cash } });
			async function superseded(id = 'X') {
				const row = await closure(id);
				expect(row).toMatchObject({
					number: 1,
					sync_status: 'superseded',
					sync_attempts: 0,
					sync_next_at: null,
					sync_error: null,
				});
				// No store closure is known for it, so it stays this till's own row.
				expect(row.server_closure_id ?? null).toBeNull();
				expect(row.synced_rows_at ?? null).toBeNull();
			}

			it.each([
				['held for want of an answer', true],
				['not held', false],
			])(
				'row 1: %s, is superseded, and B’s closure is sent once with X’s cash',
				async (_, held) => {
					await closedOffline();
					const first = (await storeDB.closures.findOne('X').exec())!;
					if (!held) await first.incrementalPatch({ breakdowns: {} });
					expect(closureHeld(first.getLatest())).toBe(held);
					expect((await closure('X')).till_expected).toEqual({ cash: '110.0000' });
					online(['X']);
					await cycles();
					await closeHere('B');
					await cycles();
					expect(bodies('movements')).toEqual([cashOf('X')]);
					expect(bodies('closures')).toEqual([closureOf('B', 2, '110.0000')]);
					expect(bodies('closures')[0].counted).toEqual({ cash: '110' });
					expect((await closure('B')).sync_status).toBe('synced');
					await superseded();
				}
			);

			it('row 2: held, is superseded, while X’s unsent sale still holds B’s closure', async () => {
				const order = await engineDB.collections.orders.insert({
					...sale(1, 'X'),
					local: { dirty: true, pendingMutationIds: [] },
				});
				await closedOffline();
				const held = { reason: 'sale', final: false };
				expect(closureIncomplete(await closure('X'))).toMatchObject(held);
				online(['X']);
				await cycles();
				await closeHere('B', '111.09');
				await cycles();
				await superseded();
				expect(bodies('closures')).toEqual([]);
				const waiting = await closure('B');
				expect(waiting).toMatchObject({ sync_status: 'pending', order_ids: ['order-1'] });
				expect(closureIncomplete(waiting)).toMatchObject(held);

				await order.incrementalPatch({ local: { dirty: false, pendingMutationIds: [] } });
				await cycles();
				expect(bodies('movements')).toEqual([cashOf('X')]);
				expect(bodies('closures')).toEqual([closureOf('B', 2, '111.0900')]);
				expect(bodies('closures')[0].period_sales_total).toBe('1.0900');
			});

			it('row 3: failed, is superseded', async () => {
				await closedOffline();
				const first = (await storeDB.closures.findOne('X').exec())!;
				await first.incrementalPatch({ sync_status: 'failed', sync_attempts: 6, sync_error: 'x' });
				online(['X']);
				await cycles();
				await closeHere('B');
				await cycles();
				await superseded();
				expect(bodies('movements')).toEqual([cashOf('X')]);
				expect(bodies('closures')).toEqual([closureOf('B', 2, '110.0000')]);
			});

			it('row 4: refused with the plain code, sends its cash once the store lists it', async () => {
				await closedOffline();
				online(['X'], false);
				await drain();
				expect((await cash('in-X')).sync_error).toBe(alreadyOpen);
				expect(bodies('movements')).toEqual([]);
				await cycles();
				expect(bodies('movements')).toEqual([cashOf('X')]);
				expect((await cash('in-X')).sync_status).toBe('synced');
				expect((await session('X')).sync_error).toBe(SESSION_JOINED);
				await superseded();
				expect(bodies('closures')).toEqual([]);
			});

			it('row 5: A closed and C open, proven by B’s closure alone, send their cash', async () => {
				await closedOffline('A', '6');
				await openHere('C');
				await paidIn('in-C', 'C', 'pending', '4');
				await storeDB.register_sessions.insert({ ...b, server_status: 'open' });
				online(['A', 'C'], false);
				await drain();
				expect(bodies('movements')).toEqual([]);
				await closeHere('B');
				joinedSessions.next(new Map());
				await drain();
				const cashSent = bodies('movements');
				expect(cashSent).toHaveLength(2);
				expect(cashSent).toEqual(expect.arrayContaining([cashOf('A', '6'), cashOf('C', '4')]));
				await cycles();
				expect(bodies('movements')).toHaveLength(2);
				expect(bodies('closures')).toEqual([closureOf('B', 2, '110.0000')]);
				expect((await closure('B')).sync_status).toBe('synced');
				await superseded('A');
			});

			it('row 6 (guard): refused with the plain code and no proof, sends nothing', async () => {
				await closedOffline();
				online([]);
				await cycles();
				expect(sent.map(([to]) => to)).toEqual(['sessions X']);
				const refused = { sync_status: 'failed', sync_error: alreadyOpen };
				expect(await session('X')).toMatchObject(refused);
				expect(await cash('in-X')).toMatchObject(refused);
				expect((await closure('X')).sync_status).toBe('pending');
			});

			it('row 7: is superseded when the other till closes B', async () => {
				await closedOffline();
				online(['X']);
				await cycles();
				known.B = 'closed';
				await cycles();
				await superseded();
				expect(bodies('movements')).toEqual([cashOf('X')]);
				expect(bodies('closures')).toEqual([]);
			});

			it('row 8 (guard): X still open has no closure, and B’s is sent as number 1', async () => {
				await openHere('X');
				await paidIn('in-X', 'X', 'pending');
				online(['X']);
				await cycles();
				await closeHere('B');
				await cycles();
				expect(await storeDB.closures.findOne('X').exec()).toBeNull();
				expect(await session('X')).toMatchObject({ status: 'open', sync_error: SESSION_JOINED });
				expect(bodies('movements')).toEqual([cashOf('X')]);
				expect(bodies('closures')).toEqual([closureOf('B', 1, '110.0000')]);
			});

			it('row 9 (guard): not joined, still blocks a later closure while the store is down', async () => {
				await closedOffline();
				await storeDB.register_sessions.insert({ ...b, status: 'closed', server_status: 'closed' });
				await pendingClosure('B', 2, []);
				http.post.mockImplementation(async (url: string, body: Body) => {
					if (url === 'sessions') throw { response: { status: 503 } };
					return { data: body };
				});
				await drain();
				expect(http.post.mock.calls.map(([url]) => url)).toEqual(['sessions']);
				for (const id of ['X', 'B']) expect((await closure(id)).sync_status).toBe('pending');
			});

			it('row 10 (guard): set aside, is left as it is', async () => {
				await closedOffline();
				await setAsideSession(storeDB, 'X', { userDB, siteUuid: 'site' });
				const before = await closure('X');
				expect(before).toMatchObject({ sync_status: 'failed', sync_error: SESSION_SET_ASIDE });
				online(['X']);
				await cycles();
				expect(sent).toEqual([]);
				expect(await closure('X')).toEqual(before);
				for (const row of [await session('X'), await cash('in-X')])
					expect(row).toMatchObject({ sync_status: 'failed', sync_error: SESSION_SET_ASIDE });
			});

			it('row 11: after a restart X is not current, and a third closure is sent', async () => {
				await closedOffline();
				online(['X']);
				await cycles();
				await closeHere('B');
				await cycles();
				joinedSessions.next(new Map());
				const ctx = { storeDB, userDB, siteUuid: 'site', engine };
				const drawer = await firstValueFrom(
					observeRegisterDrawer(ctx, 'register').pipe(filter((value) => value !== null))
				);
				expect([drawer?.session?.id, drawer?.refusedClose]).toEqual([undefined, false]);
				await openHere('G');
				await cycles();
				await closeHere('G', '100');
				await cycles();
				expect(bodies('closures')).toEqual([
					closureOf('B', 2, '110.0000'),
					closureOf('G', 3, '100.0000'),
				]);
			});

			describe('X’s period comes out of the running total (#4391)', () => {
				/** A synced cash sale, `refunded` of it given back in the same session. */
				const sell = (id: number, session: string, amount: string, refunded = '0') =>
					engineDB.collections.orders.insert(
						sale(id, session, [
							{ ...payment(id, session, 'cash', amount), refunded_amount: refunded },
						])
					);
				/** X closed offline as closure 1 with sales of 10 and 20 and a refund of 4. */
				async function soldOffline() {
					await sell(1, 'X', '10');
					await sell(2, 'X', '20', '4');
					await closedOffline();
				}
				const totals = (sales: string, refunds: string) => ({
					perpetual_sales_total: sales,
					perpetual_refunds_total: refunds,
				});
				const sentTotals = () =>
					bodies('closures').map(({ id, perpetual_sales_total, perpetual_refunds_total }) => [
						id,
						perpetual_sales_total,
						perpetual_refunds_total,
					]);
				/** The next session here, with one sale of 1. */
				async function closeG() {
					await openHere('G');
					await sell(9, 'G', '1');
					await cycles();
					await closeHere('G', '101');
					await cycles();
				}
				/** B closed here, X's sales in it, before X's closure is given up. */
				async function mintedFirst(joined = ['X'], sales = '65.0000', refunds = '8.0000') {
					// An earlier refusal may have brought B here already.
					if (!(await storeDB.register_sessions.findOne('B').exec()))
						await storeDB.register_sessions.insert({ ...b, server_status: 'open' });
					online(joined, false);
					await drain();
					await sell(3, 'B', '5');
					await closeHere('B');
					expect(await closure('B')).toMatchObject({
						sync_status: 'pending',
						period_sales_total: '35.0000',
						...totals(sales, refunds),
					});
				}
				const register = async () => (await readRegister(userDB))!.sites.site.registers!.register;
				/** The register, its reservation and the reserved closure's row hold the same totals. */
				async function agree(id: string, sales: string, refunds: string) {
					const { closure_reservation, ...held } = await register();
					expect(held).toMatchObject(totals(sales, refunds));
					expect(closure_reservation!.row).toMatchObject({ id, ...totals(sales, refunds) });
					expect(await closure(id)).toMatchObject(totals(sales, refunds));
				}
				/** One drain that dies as it saves B's corrected totals or X's end, or at the row's first save. */
				async function stopWriting(id: string, first = false) {
					let stopped = false;
					storeDB.closures.preSave((next) => {
						const meant =
							id === 'B'
								? next.perpetual_sales_total === '35.0000'
								: next.sync_status === 'superseded';
						if (stopped || next.id !== id || !(first || meant)) return;
						stopped = true;
						throw new Error('disk');
					}, false);
					await expect(drain()).rejects.toThrow('disk');
					expect((await closure('X')).sync_status).toBe('pending');
				}
				const sentB = ['B', '35.0000', '4.0000'];
				const sentG = ['G', '36.0000', '4.0000'];

				it('T1: B, closed after X is given up, and G are sent without X’s period', async () => {
					await soldOffline();
					expect(await closure('X')).toMatchObject(totals('30.0000', '4.0000'));
					online(['X']);
					await cycles();
					await superseded();
					await sell(3, 'B', '5');
					await closeHere('B');
					await cycles();
					await closeG();
					expect(sentTotals()).toEqual([
						['B', '35.0000', '4.0000'],
						['G', '36.0000', '4.0000'],
					]);
					expect(bodies('closures')[0].period_sales_total).toBe('35.0000');
					// X's own row is the record of what was counted here.
					expect(await closure('X')).toMatchObject({
						period_sales_total: '30.0000',
						...totals('30.0000', '4.0000'),
					});
				});

				it('T2: B, numbered before X is given up, is corrected and sent once', async () => {
					await soldOffline();
					await mintedFirst();
					await drain();
					await superseded();
					expect(sentTotals()).toEqual([]);
					await agree('B', '35.0000', '4.0000');
					await cycles();
					expect(sentTotals()).toEqual([sentB]);
				});

				it('T3: X failed and B’s failed closure, retried later, is sent with the right totals', async () => {
					await soldOffline();
					await mintedFirst();
					// Before the closures fail: learning the join puts a failed closure back in the outbox.
					await refreshSessions({ registerId: 'register', http, storeDB });
					for (const id of ['X', 'B'])
						await (await storeDB.closures.findOne(id).exec())!.incrementalPatch({
							sync_status: 'failed',
							sync_attempts: 6,
							sync_error: 'x',
						});
					await drain();
					await superseded();
					// Tried before, so it may have been sent: its totals wait for the retry, which works them out.
					expect(await closure('B')).toMatchObject({
						sync_status: 'failed',
						sync_attempts: 6,
						...totals('65.0000', '8.0000'),
					});
					const { closure_reservation, ...held } = await register();
					expect(held).toMatchObject(totals('35.0000', '4.0000'));
					expect(closure_reservation!.row).toMatchObject(totals('35.0000', '4.0000'));
					expect(sentTotals()).toEqual([]);
					await requeueClose(storeDB, 'B');
					await cycles();
					expect(sentTotals()).toEqual([sentB]);
				});

				it('T3b: B’s closure, set aside and never sent, is corrected', async () => {
					await soldOffline();
					await mintedFirst();
					await refreshSessions({ registerId: 'register', http, storeDB });
					await setAsideSession(storeDB, 'B', { userDB, siteUuid: 'site' });
					await drain();
					await superseded();
					expect(await closure('B')).toMatchObject({ sync_status: 'failed', sync_attempts: 0 });
					await agree('B', '35.0000', '4.0000');
					expect(sentTotals()).toEqual([]);
				});

				it('T4a: a stop before X is saved takes its period out once', async () => {
					await soldOffline();
					online(['X']);
					await stopWriting('X');
					expect(await register()).toMatchObject(totals('0.0000', '0.0000'));
					await drain();
					await superseded();
					expect(await register()).toMatchObject(totals('0.0000', '0.0000'));
					await cycles();
					await sell(3, 'B', '5');
					await closeHere('B');
					await agree('B', '35.0000', '4.0000');
					await cycles();
					expect(sentTotals()).toEqual([sentB]);
				});

				it.each([
					['T4b', 'B', '65.0000', '8.0000'],
					['T4c', 'X', '35.0000', '4.0000'],
				])(
					'%s: a stop writing %s’s row takes X’s period out once',
					async (_, id, sales, refunds) => {
						await soldOffline();
						await mintedFirst();
						await stopWriting(id);
						expect(await register()).toMatchObject(totals('35.0000', '4.0000'));
						expect(await closure('B')).toMatchObject(totals(sales, refunds));
						await drain();
						await superseded();
						await agree('B', '35.0000', '4.0000');
						await cycles();
						expect(sentTotals()).toEqual([sentB]);
					}
				);

				it('T4d: a stop at B’s first save, before the correction, takes nothing out', async () => {
					await soldOffline();
					await mintedFirst();
					await stopWriting('B', true);
					await agree('B', '65.0000', '8.0000');
					// The stop left X's cash pending: one drain refuses it again, the next has the proof.
					await drain();
					expect((await closure('X')).sync_status).toBe('pending');
					await agree('B', '65.0000', '8.0000');
					await drain();
					await superseded();
					await agree('B', '35.0000', '4.0000');
					await cycles();
					expect(sentTotals()).toEqual([sentB]);
				});

				it('T5: two closures given up for one session both come out once', async () => {
					await sell(1, 'A', '10');
					await closedOffline('A');
					online(['A', 'X'], false);
					await drain();
					await sell(2, 'X', '20', '4');
					await closedOffline('X');
					expect(await closure('X')).toMatchObject({ number: 2, ...totals('30.0000', '4.0000') });
					// A is not given up yet: this till has only the plain refusal, no proof of the join.
					await mintedFirst(['A', 'X'], '65.0000', '8.0000');
					await drain();
					for (const id of ['A', 'X']) expect((await closure(id)).sync_status).toBe('superseded');
					await agree('B', '35.0000', '4.0000');
					await cycles();
					expect(sentTotals()).toEqual([sentB]);
					expect(bodies('closures')[0].number).toBe(3);
				});

				it.each([
					['T6a', 'before'],
					['T6b', 'after'],
				])('%s: the store’s counters adopted %s X is given up', async (_, when) => {
					const adopt = () =>
						adoptCounters(userDB, 'site', 'register', {
							last_closure_number: 1,
							...totals('35.0000', '4.0000'),
						});
					await soldOffline();
					if (when === 'before') await adopt();
					online(['X']);
					known.B = 'closed';
					await cycles();
					await superseded();
					if (when === 'after') await adopt();
					expect(await register()).toMatchObject(totals('35.0000', '4.0000'));
					await closeG();
					expect(sentTotals()).toEqual([sentG]);
				});

				it('T7 (guard): X, not joined, is sent and stays counted', async () => {
					await soldOffline();
					online([]);
					known.B = 'closed';
					await cycles();
					expect((await closure('X')).sync_status).toBe('synced');
					await closeG();
					expect(sentTotals()).toEqual([
						['X', '30.0000', '4.0000'],
						['G', '31.0000', '4.0000'],
					]);
				});

				it('T8: B, renumbered after the store refuses its number, keeps the right totals', async () => {
					await soldOffline();
					await mintedFirst();
					const [get, post] = [
						http.get.getMockImplementation()!,
						http.post.getMockImplementation()!,
					];
					const counters = { last_closure_number: 5, ...totals('0.0000', '0.0000') };
					http.get.mockImplementation(async (url: string) =>
						url === 'registers/register' ? { data: { counters } } : get(url)
					);
					let refused = false;
					http.post.mockImplementation(async (url: string, body: Body) => {
						const reply = await post(url, body);
						if (url !== 'closures' || refused) return reply;
						refused = true;
						const data = { code: 'wcpos_closure_number_invalid' };
						throw { response: { status: 409, data } };
					});
					await cycles();
					expect(sentTotals()).toEqual([sentB, sentB]);
					expect(bodies('closures').map(({ number }) => number)).toEqual([2, 6]);
					await agree('B', '35.0000', '4.0000');
				});

				it('T9: X held with zero figures has nothing to take out', async () => {
					await closedOffline();
					await sell(1, 'X', '10');
					await sell(2, 'X', '20', '4');
					expect(closureHeld(await closure('X'))).toBe(true);
					expect(await closure('X')).toMatchObject(totals('0.0000', '0.0000'));
					online(['X']);
					await cycles();
					await superseded();
					await sell(3, 'B', '5');
					await closeHere('B');
					await cycles();
					expect(sentTotals()).toEqual([sentB]);
				});

				it('T10: a period the register never received is not taken out of its totals', async () => {
					const before = totals('100.0000', '7.0000');
					await adoptCounters(userDB, 'site', 'register', { last_closure_number: 0, ...before });
					await soldOffline();
					// The till died after X's row and before the register took its period.
					const doc = (await userDB.getLocal<RegisterDocument>('register'))!;
					await doc.incrementalModify((data) => {
						const held = data.sites.site.registers!.register;
						Object.assign(held, before);
						held.closure_reservation!.applied = false;
						return data;
					});
					online(['X']);
					await drain();
					await superseded();
					expect(await register()).toMatchObject(before);
					// The next cycle finishes the reservation before it sends.
					const { row } = (await register()).closure_reservation!;
					await recoverClosureReservation({ storeDB, userDB, siteUuid: 'site' }, row);
					expect(await register()).toMatchObject(before);
					await cycles();
					await sell(3, 'B', '5');
					await closeHere('B');
					await cycles();
					expect(sentTotals()).toEqual([['B', '135.0000', '11.0000']]);
				});

				it('T11: B’s printed receipt, which holds the old totals, is dropped', async () => {
					await soldOffline();
					await mintedFirst();
					await setClosureReceiptSnapshot(storeDB, 'B', '{"total":"65.0000"}');
					await drain();
					await superseded();
					expect((await closure('B')).receipt_snapshot).toBeUndefined();
					await agree('B', '35.0000', '4.0000');
				});

				/** The store's counters, with P: a closure of the other till this one has not read. */
				const countersWithP = () =>
					adoptCounters(
						userDB,
						'site',
						'register',
						{ last_closure_number: 1, ...totals('100.0000', '10.0000') },
						{ storeDB }
					);
				async function closeB() {
					await sell(3, 'B', '5');
					await closeHere('B');
					await cycles();
				}
				const sentOnP = [
					['B', '135.0000', '14.0000'],
					['G', '136.0000', '14.0000'],
				];

				it.each([
					['J1', 'after'],
					['J2', 'before'],
				])('%s: counters read %s B is numbered, then X given up', async (_, when) => {
					await soldOffline();
					if (when === 'before') {
						await countersWithP();
						await mintedFirst(['X'], '165.0000', '18.0000');
					} else {
						await mintedFirst();
						await countersWithP();
					}
					expect(await register()).toMatchObject(totals('165.0000', '18.0000'));
					await drain();
					await superseded();
					await cycles();
					await closeG();
					expect(sentTotals()).toEqual(sentOnP);
				});

				it('J3: a stop before X’s period reaches the register, then counters read', async () => {
					storeDB.closures.postInsert(({ id }) => {
						if (id === 'X') jest.spyOn(userDB, 'getLocal').mockRejectedValueOnce(new Error('disk'));
					}, false);
					await expect(soldOffline()).rejects.toThrow('disk');
					expect((await register()).closure_reservation!.applied).toBe(false);
					joinedSessions.next(new Map());
					await countersWithP();
					expect(await register()).toMatchObject(totals('100.0000', '10.0000'));
					online(['X']);
					await drain();
					await superseded();
					expect(await register()).toMatchObject(totals('100.0000', '10.0000'));
					// The next cycle finishes the reservation before it sends.
					const { row } = (await register()).closure_reservation!;
					await recoverClosureReservation({ storeDB, userDB, siteUuid: 'site' }, row);
					await cycles();
					await closeB();
					await closeG();
					expect(sentTotals()).toEqual(sentOnP);
				});

				it('J4: a stop once X is known joined, X2 closed offline, then counters read', async () => {
					await soldOffline();
					online(['X']);
					http.get.mockRejectedValueOnce(new Error('offline'));
					await expect(drain()).rejects.toThrow('offline');
					expect((await session('X')).sync_error).toBe(SESSION_JOINED);
					expect((await closure('X')).sync_status).toBe('pending');
					await sell(4, 'X2', '10', '1');
					await closedOffline('X2');
					expect(await closure('X2')).toMatchObject({ number: 2, ...totals('40.0000', '5.0000') });
					await countersWithP();
					online(['X', 'X2']);
					await cycles();
					await superseded();
					expect((await closure('X2')).sync_status).toBe('superseded');
					await closeB();
					await closeG();
					expect(sentTotals()).toEqual([
						['B', '145.0000', '15.0000'],
						['G', '146.0000', '15.0000'],
					]);
				});

				it('J6: a stop before X is marked, and counters read before the next drain', async () => {
					await soldOffline();
					await mintedFirst();
					await stopWriting('X');
					await agree('B', '35.0000', '4.0000');
					await countersWithP();
					await drain();
					await superseded();
					await cycles();
					await closeG();
					expect(sentTotals()).toEqual(sentOnP);
				});

				it.each([
					['J7', 'not answered', 'pending', new Error('Network Error')],
					['J8', 'refused', 'failed', { response: { status: 422, data: { code: 'refused' } } }],
				])(
					'%s: B, sent and %s before X is given up, keeps its totals',
					async (_, _answer, status, answer) => {
						await soldOffline();
						// The store has no session X, so its held close is finished and fails with its cash.
						const missing = { status: 404, data: { code: 'wcpos_session_not_found' } };
						http.get.mockRejectedValue({ response: missing });
						await closeHere('X');
						online([]);
						await cycles(6);
						expect(await closure('X')).toMatchObject({ sync_status: 'failed', sync_attempts: 6 });

						// The store joins X to B and has its cash.
						online(['X']);
						const get = http.get.getMockImplementation()!;
						const joinedCash = async (url: string) => {
							const { data } = await get(url);
							const movements = [answered({ id: 'in-X', session_id: 'X' })];
							return { data: url === 'sessions/B' ? { ...data, movements } : data };
						};
						http.get.mockImplementation(joinedCash);
						const post = http.post.getMockImplementation()!;
						http.post.mockImplementation(async (url: string, body: Body) => {
							const reply = await post(url, body);
							if (url === 'closures' && bodies('closures').length === 1) throw answer;
							// Asked by its id alone, the store answers with the closure it filed (#4401).
							const asked = url === 'closures' && !body.session_id;
							return asked ? { data: bodies('closures')[0], status: 200 } : reply;
						});
						await sell(3, 'B', '5');
						await closeHere('B');
						expect(await closure('B')).toMatchObject(totals('65.0000', '8.0000'));
						await drain();
						const kept = { sync_attempts: 1, ...totals('35.0000', '4.0000') };
						expect(sentTotals()).toEqual([sentB]);
						expect(await closure('B')).toMatchObject({ sync_status: status, ...kept });

						// G is numbered before X is given up, so the register's reservation is no longer B's.
						http.get.mockRejectedValue(new Error('offline'));
						await openHere('G');
						await sell(9, 'G', '1');
						await closeHere('G', '101');
						http.get.mockImplementation(joinedCash);
						// G's session goes first: X's, closed and unsent too, would wait for it.
						await drain();
						await requeueClose(storeDB, 'X');
						await drain();
						await superseded();
						expect(await closure('B')).toMatchObject({ sync_status: status, ...kept });
						expect(sentTotals()).toEqual([sentB]);

						if (status === 'failed') await requeueClose(storeDB, 'B');
						await cycles();
						// A refused B was never filed and is sent again as it was; a filed one is only asked for.
						const [first, second] = bodies('closures');
						expect(second).toEqual(status === 'failed' ? first : { id: 'B' });
						const inFull = sentTotals().filter(([, sales]) => sales);
						expect(inFull).toEqual(status === 'failed' ? [sentB, sentB, sentG] : [sentB, sentG]);
						expect(bodies('closures')).toHaveLength(3);
						const end = { sync_status: 'synced', ...totals('35.0000', '4.0000') };
						expect(await closure('B')).toMatchObject(end);
					}
				);

				it('J9: a waiting closure of another register keeps its totals when X is given up', async () => {
					await soldOffline();
					const held = totals('70.0000', '7.0000');
					await adoptCounters(userDB, 'site', 'other', { last_closure_number: 5, ...held });
					await pendingClosure('O', 5, []);
					await (await storeDB.closures.findOne('O').exec())!.incrementalPatch({
						register_id: 'other',
						period_sales_total: '20.0000',
						period_refunds_total: '2.0000',
						...held,
					});
					const other = async () => [
						await closure('O'),
						(await readRegister(userDB))!.sites.site.registers!.other,
					];
					const before = await other();
					expect(before).toEqual([
						expect.objectContaining({ register_id: 'other', sync_status: 'pending', ...held }),
						expect.objectContaining(held),
					]);
					online(['X']);
					await drain();
					await superseded();
					expect(await register()).toMatchObject(totals('0.0000', '0.0000'));
					expect(await other()).toEqual(before);
				});

				it('J10: X, given up, is not written or taken out again by the next drain', async () => {
					await soldOffline();
					await countersWithP();
					online(['X']);
					const state = async () => [
						(await storeDB.closures.findOne('X').exec())!.revision,
						await register(),
					];
					await drain();
					await superseded();
					const before = await state();
					expect(before[1]).toMatchObject(totals('100.0000', '10.0000'));
					await drain();
					await superseded();
					expect(await state()).toEqual(before);
				});

				it('a register with no totals here does not stop the outbox', async () => {
					await soldOffline();
					const doc = (await userDB.getLocal<RegisterDocument>('register'))!;
					await doc.incrementalModify((data) => ({ ...data, sites: {} }));
					online(['X']);
					await drain();
					await superseded();
				});

				describe('K: a session the store joins to B after B was numbered here (#4376)', () => {
					const both = ([sales, refunds]: string[]) => [`${sales}.0000`, `${refunds}.0000`];
					let store: {
						/** What the store lists as joined to B, in the order their openings arrived. */
						joined: string[];
						/** How many more times an opening gets a 503. */
						busy: Record<string, number>;
						/** What happens while the next opening of a session is on its way. */
						onTheWay: Record<string, () => Promise<unknown>>;
						/** The next answer to this session's opening does not arrive. */
						loses?: string;
						/** The next closure is not filed, or filed with its answer lost. */
						closureLost?: 'unfiled' | 'unanswered';
						/** Whether a joined refusal says so. */
						says: boolean;
						/** The next answers to the reads of B once it is closed. */
						reads: ({ status: number } | { joined_sessions: unknown })[];
						/** The period the store works out for B, where it is not the one sent. */
						period?: string[];
						filed: Map<string, Body>;
					};
					/** The store as the plugin answers, joining a session to B when its opening arrives. */
					function arriving(before: string[] = ['0', '0']) {
						online([]);
						store = {
							joined: [],
							busy: {},
							onTheWay: {},
							says: true,
							reads: [],
							filed: new Map(),
						};
						const [get, post] = [
							http.get.getMockImplementation()!,
							http.post.getMockImplementation()!,
						];
						const refuse = (status: number, code?: string, data?: unknown) => ({
							response: { status, data: { code, data } },
						});
						const counters = () => {
							const filed = [...store.filed.values()];
							const sum = (field: string, start: string) =>
								filed.reduce((total, row) => total + Number(row[field]), Number(start)).toFixed(4);
							return {
								last_closure_number: Math.max(
									Number(before[0]) ? 1 : 0,
									...filed.map(({ number }) => Number(number))
								),
								...totals(
									sum('period_sales_total', before[0]),
									sum('period_refunds_total', before[1])
								),
							};
						};
						http.get.mockImplementation(async (url: string) => {
							if (url === 'registers/register') return { data: { counters: counters() } };
							const { data } = await get(url);
							if (url !== 'sessions/B') return { data };
							const joined_sessions = store.joined.map((id) => ({
								...a,
								id,
								counted_float: '100',
							}));
							const next = known.B === 'closed' ? store.reads.shift() : undefined;
							if (next && 'status' in next) throw refuse(next.status);
							return { data: { ...data, joined_sessions, ...next } };
						});
						http.post.mockImplementation(async (url: string, body: Body) => {
							const id = String(body.id);
							if (url === 'sessions') {
								if (store.busy[id]) {
									store.busy[id] -= 1;
									throw refuse(503);
								}
								const task = store.onTheWay[id];
								delete store.onTheWay[id];
								await task?.();
								if (known.B !== 'closed' && !store.joined.includes(id)) store.joined.push(id);
								if (store.loses === id) {
									store.loses = undefined;
									throw new Error('Network Error');
								}
								if (store.joined.includes(id))
									throw refuse(409, alreadyOpen, {
										session_id: 'B',
										...(store.says ? { joined: true } : {}),
									});
							}
							if (url !== 'closures') return post(url, body);
							sent.push([`${url} ${id}`, body]);
							const filed = store.filed.get(id);
							if (filed) return { data: filed, status: 200 };
							if (!body.session_id) throw refuse(404, 'wcpos_closure_not_found');
							const lost = store.closureLost;
							store.closureLost = undefined;
							if (lost !== 'unfiled') {
								const [period_sales_total, period_refunds_total] =
									id === 'B' && store.period
										? both(store.period)
										: [body.period_sales_total, body.period_refunds_total];
								store.filed.set(id, { ...body, period_sales_total, period_refunds_total });
								const { last_closure_number: _, ...now } = counters();
								Object.assign(store.filed.get(id)!, now);
							}
							if (lost) throw new Error('Network Error');
							return { data: store.filed.get(id), status: 201 };
						});
					}
					/** Every closure sent in full: id, number, period and running total. */
					const sentInFull = () =>
						bodies('closures')
							.filter(({ session_id }) => session_id)
							.map((body) => [
								body.id,
								body.number,
								body.period_sales_total,
								body.period_refunds_total,
								body.perpetual_sales_total,
								body.perpetual_refunds_total,
							]);
					/** B's row and the register hold these figures. */
					async function holds(period: string[], total: string[]) {
						const [period_sales_total, period_refunds_total] = both(period);
						const [sales, refunds] = both(total);
						expect(await closure('B')).toMatchObject({
							period_sales_total,
							period_refunds_total,
							...totals(sales, refunds),
						});
						expect(await register()).toMatchObject(totals(sales, refunds));
					}
					/** B is sent once, in full, with these figures; then G; and nothing is left. */
					async function ends(
						number: number,
						period: string[],
						total: string[],
						earlier: unknown[] = []
					) {
						await cycles();
						const sentOnce = [...earlier, ['B', number, ...both(period), ...both(total)]];
						expect(sentInFull()).toEqual(sentOnce);
						await holds(period, total);
						await closeG();
						const after = both([String(Number(total[0]) + 1), total[1]]);
						const one = both(['1', '0']);
						expect(sentInFull()).toEqual([...sentOnce, ['G', number + 1, ...one, ...after]]);
						expect(await register()).toMatchObject(totals(after[0], after[1]));
						expect([...store.filed.keys()]).toEqual(['B', 'G']);
						const left = { selector: { sync_status: 'pending' } } as const;
						expect(await storeDB.closures.find(left).exec()).toEqual([]);
					}
					/**
					 * X (30/4) is closed offline and its opening gets a 503. The till takes over B, which sells 5
					 * and is closed here while the retry is on its way: a retry after that waits for B's close.
					 */
					async function closedOnTheWay(before?: string[]) {
						await soldOffline();
						arriving(before);
						if (before) await countersWithP();
						store.busy.X = 1;
						await cycles(1);
						expect(store.joined).toEqual([]);
						await sell(3, 'B', '5');
						store.onTheWay.X = async () => {
							await closeHere('B');
							expect(await closure('B')).toMatchObject({ number: 2, period_sales_total: '5.0000' });
						};
					}
					/** B sells 5 and is closed here, then the store joins the other till's Y, with a sale of 7. */
					async function otherTill(before?: string[]) {
						arriving(before);
						await cycles(1);
						await sell(3, 'B', '5');
						await sell(5, 'Y', '7');
						await closeHere('B');
						expect(await closure('B')).toMatchObject({ number: 1, period_sales_total: '5.0000' });
						store.joined.push('Y');
					}
					/** The store joins X to B, which sells 5 and is still open here, but the answer is lost (#4468). */
					async function answerLost(
						before?: string[],
						offline: () => Promise<unknown> = soldOffline,
						already: string[] = []
					) {
						await offline();
						arriving(before);
						if (before) await countersWithP();
						store.busy.X = 1;
						await cycles(1);
						await sell(3, 'B', '5');
						store.joined.push(...already);
						store.loses = 'X';
						await retryX();
						expect(await session('X')).toMatchObject({
							sync_status: 'pending',
							server_status: null,
						});
						expect(store.joined).toEqual([...already, 'X']);
					}
					/** B is closed here and its unsent closure names X. */
					async function closeNamingX(number = 2, period = ['35', '4'], joined = ['X']) {
						await closeHere('B');
						const [period_sales_total, period_refunds_total] = both(period);
						const row = await closure('B');
						expect(row).toMatchObject({ sync_status: 'pending', number });
						expect(row).toMatchObject({ period_sales_total, period_refunds_total });
						expect(row.breakdowns.joined_session_ids).toEqual(joined);
					}
					/** The first request that starts with `first` left before the first that starts with `then`. */
					function sentBefore(first: string, then: string) {
						const at = (start: string) => sent.findIndex(([to]) => to.startsWith(start));
						expect(at(first)).toBeGreaterThanOrEqual(0);
						expect(at(then)).toBeGreaterThan(at(first));
					}
					const restart = () => joinedSessions.next(new Map());
					/** One drain with X's retry due, stopped before the bridge finishes the held closes. */
					async function retryX() {
						const row = (await storeDB.register_sessions.findOne('X').exec())!;
						await row.incrementalPatch({ sync_next_at: null });
						await drain();
					}

					it('K1: X, joined after B was numbered, is counted in B', async () => {
						await closedOnTheWay();
						await ends(2, ['35', '4'], ['35', '4']);
						await superseded();
					});

					it('K2: K1 with another till’s closure on the store', async () => {
						await closedOnTheWay(['100', '10']);
						await ends(2, ['35', '4'], ['135', '14']);
						await superseded();
					});

					it('K3: X listed when B is closed, X2 joined after it', async () => {
						await soldOffline();
						arriving(['100', '10']);
						const get = http.get.getMockImplementation()!;
						// The connection drops once X is known to be joined, and X2 is closed offline too.
						http.get.mockRejectedValueOnce(new Error('offline'));
						await expect(drain()).rejects.toThrow('offline');
						await sell(4, 'X2', '10', '1');
						await closedOffline('X2');
						http.get.mockImplementation(get);
						await countersWithP();
						store.busy.X2 = 1;
						await cycles(1);
						expect(store.joined).toEqual(['X']);
						await sell(3, 'B', '5');
						store.onTheWay.X2 = async () => {
							await closeHere('B');
							expect(await closure('B')).toMatchObject({
								number: 3,
								period_sales_total: '35.0000',
							});
						};
						await ends(3, ['45', '5'], ['145', '15']);
						expect(store.joined).toEqual(['X', 'X2']);
					});

					it('K4: the answer to X’s opening is lost and the till restarted', async () => {
						await closedOnTheWay();
						store.loses = 'X';
						await retryX();
						expect(await session('X')).toMatchObject({
							sync_status: 'pending',
							server_status: null,
						});
						expect(store.joined).toEqual(['X']);
						restart();
						await ends(2, ['35', '4'], ['35', '4']);
						await superseded();
					});

					it('K5: the till is restarted before B is worked out again', async () => {
						await closedOnTheWay();
						await retryX();
						await superseded();
						restart();
						await ends(2, ['35', '4'], ['35', '4']);
					});

					it('K6: B is worked out again while an unsent sale still keeps its close waiting', async () => {
						await closedOnTheWay();
						// A sale of X's, which B's close waits for once it contains X.
						const sale = async (dirty: boolean) =>
							(await engineDB.collections.orders.findOne('order-2').exec())!.incrementalPatch({
								local: { dirty, pendingMutationIds: [] },
							});
						await sale(true);
						await cycles(1);
						await superseded();
						await holds(['35', '4'], ['35', '4']);
						expect(known.B).toBe('open');
						await cycles(1);
						await holds(['35', '4'], ['35', '4']);
						expect(bodies('closures')).toEqual([]);
						await sale(false);
						await ends(2, ['35', '4'], ['35', '4']);
					});

					it('K7: another till’s session, joined after B was numbered, is counted in B', async () => {
						await otherTill();
						await ends(1, ['12', '0'], ['12', '0']);
					});

					it('K8: B, sent without X and never filed, is worked out before it is sent again', async () => {
						await closedOnTheWay(['100', '10']);
						// The refusal does not name the join, and the store refuses the read before the first send.
						store.says = false;
						store.reads.push({ status: 403 });
						store.closureLost = 'unfiled';
						await cycles(2);
						await superseded();
						const first = ['B', 2, ...both(['5', '0']), ...both(['105', '10'])];
						expect(sentInFull()).toEqual([first]);
						expect(store.filed.size).toBe(0);
						await ends(2, ['35', '4'], ['135', '14'], [first]);
						expect(bodies('closures')[1]).toEqual({ id: 'B' });
					});

					it('K9: B, filed with its answer lost, takes the store’s figures', async () => {
						await otherTill();
						store.reads.push({ status: 403 });
						store.period = ['12', '0'];
						store.closureLost = 'unanswered';
						await cycles();
						expect(sentInFull()).toEqual([['B', 1, ...both(['5', '0']), ...both(['5', '0'])]]);
						expect((await closure('B')).sync_status).toBe('synced');
						await holds(['12', '0'], ['12', '0']);
						await closeG();
						expect(sentInFull().slice(1)).toEqual([
							['G', 2, ...both(['1', '0']), ...both(['13', '0'])],
						]);
						expect(await register()).toMatchObject(totals('13.0000', '0.0000'));
					});

					it('K10: a 503 to the read before the send keeps B for the next pass', async () => {
						await otherTill();
						store.reads.push({ status: 503 });
						await cycles(1);
						expect(known.B).toBe('closed');
						expect(store.reads).toEqual([]);
						expect(bodies('closures')).toEqual([]);
						expect(await closure('B')).toMatchObject({ sync_status: 'pending', sync_attempts: 0 });
						await ends(1, ['12', '0'], ['12', '0']);
					});

					it.each([
						['refused', { status: 403 }],
						['malformed', { joined_sessions: [{ id: 'Y' }] }],
					])('K11: with the read before the send %s, B is sent as it stands', async (_, read) => {
						await otherTill();
						store.reads.push(read);
						await cycles(1);
						expect(store.reads).toEqual([]);
						expect(sentInFull()).toEqual([['B', 1, ...both(['5', '0']), ...both(['5', '0'])]]);
						await cycles();
						expect(bodies('closures')).toHaveLength(1);
						expect((await closure('B')).sync_status).toBe('synced');
					});

					it('K12: B with final figures is sent as it stands', async () => {
						await otherTill();
						const ids = { order_ids: [], refund_ids: [], ledger_row_ids: [] };
						const incomplete = {
							reason: 'missing',
							...ids,
							tries: 5,
							next_try_at: null,
							final: true,
						};
						await (await storeDB.closures.findOne('B').exec())!.incrementalModify((row) => ({
							...row,
							breakdowns: { ...row.breakdowns, incomplete },
						}));
						await cycles();
						expect(sentInFull()).toEqual([['B', 1, ...both(['5', '0']), ...both(['5', '0'])]]);
						expect(bodies('closures')).toHaveLength(1);
						expect((await closure('B')).sync_status).toBe('synced');
					});

					it('K13: X’s cash is in B’s expected cash', async () => {
						await closedOnTheWay();
						await cycles();
						expect(sentInFull()).toHaveLength(1);
						// 100 float, 10 paid in at X, 26 of X's sales and 5 of B's.
						expect(bodies('closures')[0].till_expected).toEqual({ cash: '141.0000' });
						expect((await closure('B')).movement_ids).toEqual(['in-X']);
						expect(bodies('movements')).toEqual([cashOf('X')]);
					});

					it('K14 (guard): with nothing joined, B is sent on the same pass', async () => {
						await otherTill();
						store.joined = [];
						await cycles(1);
						expect(sentInFull()).toHaveLength(1);
						expect((await closure('B')).breakdowns).not.toHaveProperty('joined_session_ids');
						await ends(1, ['5', '0'], ['5', '0']);
					});

					it('K15: a row that does not say what it contains is worked out once more', async () => {
						await soldOffline();
						arriving();
						await cycles();
						await superseded();
						await sell(3, 'B', '5');
						await closeHere('B');
						await (await storeDB.closures.findOne('B').exec())!.incrementalModify((row) => {
							const { joined_session_ids: _, ...breakdowns } = row.breakdowns;
							return { ...row, breakdowns };
						});
						await holds(['35', '4'], ['35', '4']);
						await cycles(1);
						expect(sentInFull()).toEqual([]);
						expect((await closure('B')).breakdowns).toMatchObject({ joined_session_ids: ['X'] });
						await ends(2, ['35', '4'], ['35', '4']);
					});

					it.each(['unfiled', 'unanswered'] as const)(
						'K16: the join is found after B was sent without X, %s',
						async (lost) => {
							await closedOnTheWay();
							store.loses = 'X';
							await retryX();
							// Failed, X's closure does not hold B's back; the read before B's send is refused.
							const own = (await storeDB.closures.findOne('X').exec())!;
							await own.incrementalPatch({ sync_status: 'failed' });
							store.reads.push({ status: 403 });
							store.closureLost = lost;
							if (lost === 'unanswered') store.period = ['35', '4'];
							await cycles(1);
							const first = ['B', 2, ...both(['5', '0']), ...both(['5', '0'])];
							expect(sentInFull()).toEqual([first]);
							expect(await closure('B')).toMatchObject({
								sync_status: 'pending',
								sync_attempts: 1,
							});
							expect((await session('X')).sync_error).not.toBe(SESSION_JOINED);

							if (lost === 'unfiled') await ends(2, ['35', '4'], ['35', '4'], [first]);
							else {
								await cycles();
								expect(sentInFull()).toEqual([first]);
								expect((await closure('B')).sync_status).toBe('synced');
								await holds(['35', '4'], ['35', '4']);
								await closeG();
								const next = ['G', 3, ...both(['1', '0']), ...both(['36', '4'])];
								expect(sentInFull()).toEqual([first, next]);
								expect(await register()).toMatchObject(totals('36.0000', '4.0000'));
							}
							const asked = bodies('closures').filter(({ session_id }) => !session_id);
							expect(asked).toEqual([{ id: 'B' }]);
							expect(bodies('closures')[1]).toEqual({ id: 'B' });
							await superseded();
						}
					);

					/** B is closed here before X's opening is tried again, and the store refuses its close. */
					async function closeRefused(status: number, code: string) {
						await closedOnTheWay();
						const closeHereFirst = store.onTheWay.X;
						store.onTheWay = {};
						await closeHereFirst();
						const post = http.post.getMockImplementation()!;
						http.post.mockImplementation(async (url: string, body: Body) => {
							if (url !== 'sessions/B/status') return post(url, body);
							throw { response: { status, data: { code } } };
						});
						await drain();
						http.post.mockImplementation(post);
						expect(await session('B')).toMatchObject({ status: 'closed', sync_status: 'failed' });
						expect(store.joined).toEqual([]);
					}

					it('K17: the store no longer has B when the join is found', async () => {
						await closeRefused(404, 'wcpos_session_not_found');
						await retryX();
						expect(store.joined).toEqual(['X']);
						await superseded();
						expect((await closure('B')).sync_status).toBe('pending');
						expect(closureIncomplete(await closure('B'))).toBeNull();
						expect(bodies('closures')).toEqual([]);
						await requeueClose(storeDB, 'B');
						await ends(2, ['35', '4'], ['35', '4']);
					});

					it('K17b: B’s close is refused and X waits for it, then all three are sent once', async () => {
						await closeRefused(422, 'refused');
						await retryX();
						await cycles(4);
						expect(store.joined).toEqual([]);
						expect(sentInFull()).toEqual([]);
						expect((await closure('X')).sync_status).toBe('pending');
						expect((await closure('B')).sync_status).toBe('pending');
						expect(closureIncomplete(await closure('B'))).toBeNull();
						expect(await register()).toMatchObject(totals('35.0000', '4.0000'));
						await requeueClose(storeDB, 'B');
						await cycles(4);
						const sentOnce = [
							['X', 1, ...both(['30', '4']), ...both(['30', '4'])],
							['B', 2, ...both(['5', '0']), ...both(['35', '4'])],
						];
						expect(sentInFull()).toEqual(sentOnce);
						expect(store.joined).toEqual([]);
						expect((await closure('X')).sync_status).toBe('synced');
						expect((await closure('B')).sync_status).toBe('synced');
						expect(await register()).toMatchObject(totals('35.0000', '4.0000'));
						await closeG();
						const next = ['G', 3, ...both(['1', '0']), ...both(['36', '4'])];
						expect(sentInFull()).toEqual([...sentOnce, next]);
						expect(await register()).toMatchObject(totals('36.0000', '4.0000'));
					});

					it('K18: B is held though the till has switched to another store', async () => {
						await otherTill();
						const [get, own] = [http.get.getMockImplementation()!, engine.active];
						// The switch happens while the read before the send is on its way.
						http.get.mockImplementation(async (url: string) => {
							if (url === 'sessions/B' && known.B === 'closed')
								engine.active = () => ({ ...own()!, scopeId: 'other-scope' });
							return get(url);
						});
						await drain();
						expect(engine.active()!.scopeId).toBe('other-scope');
						expect(bodies('closures')).toEqual([]);
						expect(closureHeld(await closure('B'))).toBe(true);
						http.get.mockImplementation(get);
						engine.active = own;
						await ends(1, ['12', '0'], ['12', '0']);
					});

					it('K19: B, already waiting when the join is found, keeps its tries and next try', async () => {
						await closedOnTheWay();
						// The answer to X's opening is lost, and B's close is sent before X is tried again.
						store.loses = 'X';
						await retryX();
						await drain();
						expect(await session('B')).toMatchObject({
							status: 'closed',
							server_status: 'closed',
							sync_status: 'synced',
							counted: { cash: '110' },
						});
						const incomplete = {
							reason: 'missing',
							order_ids: [3],
							refund_ids: [],
							ledger_row_ids: [],
							tries: 3,
							next_try_at: new Date(Date.now() + 3_600_000).toISOString(),
							final: false,
						};
						await (await storeDB.closures.findOne('B').exec())!.incrementalModify((row) => ({
							...row,
							breakdowns: { ...row.breakdowns, incomplete },
						}));
						expect((await closure('B')).breakdowns).not.toHaveProperty('joined_session_ids');
						expect((await session('X')).sync_error).not.toBe(SESSION_JOINED);
						await retryX();
						expect(await session('X')).toMatchObject({
							sync_status: 'failed',
							sync_error: SESSION_JOINED,
						});
						expect(bodies('closures')).toEqual([]);
						expect((await closure('B')).breakdowns.incomplete).toEqual(incomplete);
					});

					it('K20: a closure held for a join drops the receipt data printed before it', async () => {
						await otherTill();
						await setClosureReceiptSnapshot(storeDB, 'B', '{"total":"5.0000"}');
						await drain();
						expect(bodies('closures')).toEqual([]);
						const held = await closure('B');
						expect(closureIncomplete(held)).toMatchObject({ final: false });
						expect(held.receipt_snapshot).toBeUndefined();
					});

					it.each<[string, string[] | undefined, string[], () => Promise<void>]>([
						['K21: B is closed here', undefined, ['35', '4'], () => closeNamingX()],
						[
							'K22: K21 with another till’s closure on the store',
							['100', '10'],
							['135', '14'],
							() => closeNamingX(),
						],
						[
							'K23: K21 and the till is restarted',
							undefined,
							['35', '4'],
							async () => {
								await closeNamingX();
								restart();
							},
						],
						[
							'K24: K21 and the answer is lost a second time',
							undefined,
							['35', '4'],
							async () => {
								await closeNamingX();
								store.loses = 'X';
							},
						],
						[
							'K25: K21 and the refusal does not name the join',
							undefined,
							['35', '4'],
							async () => {
								await closeNamingX();
								store.says = false;
								await cycles(1);
							},
						],
						[
							'K31: K21 and the closure is marked incomplete',
							undefined,
							['35', '4'],
							async () => {
								await closeNamingX();
								const ids = { order_ids: [], refund_ids: [], ledger_row_ids: [] };
								const incomplete = { reason: 'no_answer', ...ids, tries: 0, next_try_at: null };
								await (await storeDB.closures.findOne('B').exec())!.incrementalModify((row) => ({
									...row,
									breakdowns: { ...row.breakdowns, incomplete },
								}));
							},
						],
					])('the answer to X’s opening is lost, then %s', async (_, before, total, closeB) => {
						const notice = jest.fn();
						const subscription = sessionAlreadyOpen.subscribe(notice);
						await answerLost(before);
						await closeB();
						await ends(2, ['35', '4'], total);
						await superseded();
						expect(await session('X')).toMatchObject({
							sync_status: 'failed',
							sync_error: SESSION_JOINED,
						});
						sentBefore('movements in-X', 'sessions/B/status');
						expect(bodies('closures').filter(({ id }) => id === 'X')).toEqual([]);
						subscription.unsubscribe();
						// N1: B was closed on this till, not left open on another (#4494).
						expect(notice).not.toHaveBeenCalled();
					});

					it.each([
						['N3: B is still open here', async () => {}],
						['N4: B is being counted here', () => startCounting(storeDB, 'B')],
					])(
						'the answer to X’s opening is lost, then the till is told once: %s',
						async (_, then) => {
							const notice = jest.fn();
							const subscription = sessionAlreadyOpen.subscribe(notice);
							await answerLost();
							await then();
							await retryX();
							await cycles();
							subscription.unsubscribe();
							expect(notice).toHaveBeenCalledTimes(1);
							expect(notice).toHaveBeenCalledWith(
								expect.objectContaining({
									sessionId: 'B',
									joined: true,
									refused: expect.objectContaining({ id: 'X' }),
								})
							);
						}
					);

					it('N5: B’s close was refused by the store, so B is open again and the till is told once', async () => {
						const notice = jest.fn();
						const subscription = sessionAlreadyOpen.subscribe(notice);
						// X has no cash in, or B's close would wait for it.
						await answerLost(undefined, () => openHere('X'));
						await closeNamingX(1, ['5', '0']);
						const post = http.post.getMockImplementation()!;
						http.post.mockImplementation(async (url: string, body: Body) => {
							if (url !== 'sessions/B/status') return post(url, body);
							throw { response: { status: 422, data: { code: 'refused' } } };
						});
						await drain();
						http.post.mockImplementation(post);
						expect(await session('B')).toMatchObject({ status: 'closed', sync_status: 'failed' });
						expect(notice).not.toHaveBeenCalled();
						await retryX();
						subscription.unsubscribe();
						expect(notice).toHaveBeenCalledTimes(1);
						expect(await session('B')).toMatchObject({ status: 'open', sync_status: 'synced' });
					});

					it('K32: K24 and B’s closure is failed, X’s opening is sent all the same', async () => {
						await answerLost();
						await closeNamingX();
						store.loses = 'X';
						await retryX();
						const refused = {
							sync_status: 'failed',
							sync_attempts: 6,
							sync_error: 'refused',
						} as const;
						await (await storeDB.closures.findOne('B').exec())!.incrementalPatch(refused);
						const openings = () =>
							http.post.mock.calls.filter(([url]) => url === 'sessions').length;
						const before = openings();
						await retryX();
						expect(openings()).toBe(before + 1);
						expect(await session('X')).toMatchObject({
							sync_status: 'failed',
							sync_error: SESSION_JOINED,
						});
						expect(await closure('B')).toMatchObject(refused);
					});

					it('K26 (guard): B is closed here while the store cannot be reached', async () => {
						await answerLost();
						const get = http.get.getMockImplementation()!;
						http.get.mockRejectedValue(new Error('offline'));
						await closeHere('B');
						http.get.mockImplementation(get);
						const [period_sales_total, period_refunds_total] = both(['5', '0']);
						expect(await closure('B')).toMatchObject({ period_sales_total, period_refunds_total });
						await ends(2, ['35', '4'], ['35', '4']);
					});

					it('K27: X2, closed offline behind X and not named by B, waits for B’s close', async () => {
						await answerLost(undefined, async () => {
							await soldOffline();
							await sell(4, 'X2', '10', '1');
							await closedOffline('X2');
						});
						await closeNamingX(3);
						await cycles(5);
						expect(store.joined).toEqual(['X']);
						sentBefore('sessions/B/status closed', 'sessions X2');
						expect(sentInFull()).toEqual([
							['X2', 2, ...both(['10', '1']), ...both(['10', '1'])],
							['B', 3, ...both(['35', '4']), ...both(['45', '5'])],
						]);
						const left = { selector: { sync_status: 'pending' } } as const;
						expect(await storeDB.closures.find(left).exec()).toEqual([]);
					});

					it('K28: X is still open here with only its cash in', async () => {
						const notice = jest.fn();
						const subscription = sessionAlreadyOpen.subscribe(notice);
						await answerLost(undefined, async () => {
							await openHere('X');
							await paidIn('in-X', 'X', 'pending');
						});
						await closeNamingX(1, ['5', '0']);
						expect((await closure('B')).movement_ids).toEqual(['in-X']);
						await cycles();
						sentBefore('movements in-X', 'sessions/B/status');
						expect(sentInFull()).toEqual([['B', 1, ...both(['5', '0']), ...both(['5', '0'])]]);
						expect([...store.filed.keys()]).toEqual(['B']);
						const left = { selector: { sync_status: 'pending' } } as const;
						expect(await storeDB.closures.find(left).exec()).toEqual([]);
						expect(await storeDB.cash_movements.find(left).exec()).toEqual([]);
						subscription.unsubscribe();
						// N2: B was closed on this till (#4494).
						expect(notice).not.toHaveBeenCalled();
					});

					it('K30: B’s closure names another till’s session before X', async () => {
						await sell(5, 'Y', '7');
						await answerLost(undefined, undefined, ['Y']);
						await closeNamingX(2, ['42', '4'], ['Y', 'X']);
						await ends(2, ['42', '4'], ['42', '4']);
						await superseded();
						expect(await session('X')).toMatchObject({
							sync_status: 'failed',
							sync_error: SESSION_JOINED,
						});
						expect(bodies('closures').filter(({ id }) => id === 'X')).toEqual([]);
					});

					it('K29 (guards #4392’s rule, passes without #4468’s change): a join found by the read before the send, on a till that never read the totals', async () => {
						const doc = await userDB.getLocal<RegisterDocument>('register');
						await doc!.incrementalModify((data) => {
							delete data.sites.site.registers!.register.totals_read;
							return data;
						});
						await otherTill(['100', '10']);
						expect((await register()).totals_read).toBeUndefined();
						await drain();
						expect(joinedSessions.value.get('B')!.map(({ id }) => id)).toContain('Y');
						await cycles(1);
						expect(sentInFull()).toEqual([]);
						await holds(['12', '0'], ['112', '10']);
					});
				});
			});
		});
	});
});
