import { of } from 'rxjs';
import { addRxPlugin, createRxDatabase, type RxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';

import type { StoreDatabase, UserDatabase } from '@wcpos/database';
import { cashMovementsLiteral } from '@wcpos/database/collections/schemas/cash-movements';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';
import { registerSessionsLiteral } from '@wcpos/database/collections/schemas/register-sessions';
import type { CoverageOutcome, EngineRequirement } from '@wcpos/sync-engine';
import { recordMutationQueueSchema, remoteIdOrNull, remoteKeyFor } from '@wcpos/sync-core';
import { schedulerTaskStateSchema } from '@wcpos/sync-engine/testing';
import { getLogger } from '@wcpos/utils/logger';

import { closureHeld, closureIncomplete } from '../../src/register-session/drawer-rules';
import { drainRegisterSessionQueue } from '../../src/register-session/queue';
import * as reads from '../../src/register-session/reads';
import { findHeldCloses } from '../../src/register-session/session-store';
import { type CloseContext, closeRegister } from '../../src/register-session/close';
import {
	readLiveSession,
	readRegister,
	recordLiveSession,
	remintRegister,
} from '../../src/register-session/register-document';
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
	server_status: 'counting' as const,
	opened_at_gmt: '2026-10-28T13:05:00.000Z',
	opened_by: 8,
	expected_float: '100.0000',
	counted_float: '100.0000',
	business_day: '2026-10-28',
	sync_status: 'synced' as const,
	sync_attempts: 0,
};

const http = { get: jest.fn(), post: jest.fn() };
/** The register's totals: a closure leaves only once they are read (#4420). */
const counters = {
	last_closure_number: 0,
	perpetual_sales_total: '0.0000',
	perpetual_refunds_total: '0.0000',
};
const updated = '2026-10-28T15:00:00';
const detail = { order_ids: [101], ledger_row_ids: ['cash-101', 'card-101'] };
const cash = {
	id: 'cash-101',
	amount: '5.10',
	created_at_gmt: updated,
	updated_at_gmt: updated,
	session_id: 's1',
	kind: 'cash',
	method_id: 'cash',
	status: 'captured',
	refunded_amount: '0',
};
const card = { ...cash, id: 'card-101', amount: '16.90', kind: 'card', method_id: 'stripe' };
const sale = engineOrder({
	id: 101,
	status: 'completed',
	uuid: 'order-101',
	date_modified_gmt: updated,
	payment_method: 'stripe',
	payment_method_title: 'Card',
	meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments: [cash, card] } }],
	line_items: [{ product_id: 7, quantity: 2, total: '20', taxes: [{ id: 1, total: '2' }] }],
	tax_lines: [{ rate_id: 1, rate_percent: 10, label: 'VAT', tax_total: '2' }],
});
const cash102 = { ...cash, id: 'cash-102', amount: '11.00', session_id: 's2' };
const sale102 = engineOrder({
	id: 102,
	status: 'completed',
	uuid: 'order-102',
	date_modified_gmt: updated,
	payment_method: 'cash',
	payment_method_title: 'Cash',
	meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments: [cash102] } }],
	line_items: [{ product_id: 8, quantity: 1, total: '10', taxes: [{ id: 1, total: '1' }] }],
	tax_lines: [{ rate_id: 1, rate_percent: 10, label: 'VAT', tax_total: '1' }],
});
const old = {
	...card,
	id: 'old-card',
	session_id: 'old',
	refunded_amount: '8',
	refunds: [{ id: 20, amount: '8', status: 'succeeded' }],
};
const parent = engineOrder({
	id: 1,
	status: 'completed',
	uuid: 'order-1',
	date_modified_gmt: '2026-10-01T10:00:00',
	meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments: [old] } }],
	refunds: [{ id: 20 }],
});
const refund = {
	uuid: 'refund-20',
	remoteId: remoteIdOrNull(20),
	remoteKey: remoteKeyFor(remoteIdOrNull(20)),
	sessionId: 's1',
	payload: {
		id: 20,
		parent_id: 1,
		amount: '8',
		date_created_gmt: updated,
		meta_data: [{ key: '_wcpos_session', value: 's1' }],
	},
	sync: { revision: '1', partial: false, source: 'woo-rest' },
	local: { dirty: false, pendingMutationIds: [] },
};

let failOrders: boolean;
let failRefunds: boolean;
let secondSale: boolean;
let stalled: string | undefined;
async function serve(request: EngineRequirement) {
	if (request.kind === 'targeted-records' && request.collection === 'orders') {
		if (failOrders) throw new Error('orders unavailable');
		for (const id of request.remoteIds) {
			const order = secondSale && Number(id) === 102 ? sale102 : sale;
			await engineDB.collections.orders.incrementalUpsert(Number(id) === 1 ? parent : order);
		}
	}
	if (request.kind === 'refunds-browse') {
		if (failRefunds) throw new Error('refunds unavailable');
		await engineDB.collections.refunds.incrementalUpsert(refund);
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
	secondSale = false;
	stalled = undefined;
	await storeDB.register_sessions.insert(row);
	http.get.mockReset().mockImplementation(async (url) => {
		if (secondSale) {
			if (url === 'sessions/s1') return { data: { ...detail, refund_ids: [20] } };
			if (url === 'sessions/s2')
				return { data: { order_ids: [102], ledger_row_ids: ['cash-102'] } };
			if (url === 'sessions/s3') return { data: {} };
		}
		if (url === 'sessions/s1') return { data: detail };
		if (url === 'sessions/s2') return { data: {} };
		if (url === 'orders') return { data: [] };
		if (url === 'refunds') return { data: [refund.payload] };
		if (url.startsWith('registers/')) {
			return { data: { counters } };
		}
		throw new Error(`Unexpected request: ${url}`);
	});
	http.post.mockReset().mockImplementation(async (url, body) => {
		if (url === 'closures') return { data: body };
		const session = await storeDB.register_sessions.findOne(url.split('/')[1]).exec();
		return { data: { ...session!.toJSON(), closed_at_gmt: '2026-10-28 17:00:00' } };
	});
	const require = engine.require;
	engine.require = (request) => {
		const handle = require(request);
		if (request.id === stalled) {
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
	jest.useRealTimers();
	jest.restoreAllMocks();
	await storeDB.remove();
	await userDB.remove();
	await engineDB.close();
});

const close = async (id = 's1') =>
	(await closeRegister(ctx, id, { counted: { cash: '105.10' } })).closure;
const drain = () =>
	drainRegisterSessionQueue({
		storeDB,
		userDB,
		siteUuid: 'site',
		engine,
		scopeId: 'test-scope',
		http,
	});
const posts = () =>
	http.post.mock.calls.filter(([url]) => url === 'closures').map(([, body]) => body);
const due = async (now?: number) =>
	(await findHeldCloses(storeDB, now)).map((session) => session.id);

it('N1: all listed records held, the closure goes out without a mark or a demand', async () => {
	await engineDB.collections.orders.bulkInsert([sale, parent]);
	await engineDB.collections.refunds.insert(refund);
	http.get.mockResolvedValueOnce({ data: { ...detail, refund_ids: [20] } });
	const closure = await close();
	expect(closure.breakdowns).not.toHaveProperty('incomplete');
	expect(closure.till_expected).toEqual({ cash: '105.1000', stripe: '8.9000' });
	expect(engine.requireCalls).toEqual([]);
	await drain();
	expect(posts()).toMatchObject([
		{ number: 1, period_sales_total: '22.0000', period_refunds_total: '8.0000' },
	]);
});

it('N2: no session answer holds the closure but sends the session status', async () => {
	http.get.mockRejectedValueOnce(new Error('offline'));
	const closure = await close();
	expect(closureIncomplete(closure)).toEqual({
		reason: 'no_answer',
		order_ids: [],
		refund_ids: [],
		ledger_row_ids: [],
		tries: 0,
		next_try_at: null,
		final: false,
	});
	await drain();
	expect(http.post.mock.calls.map(([url]) => url)).toEqual(['sessions/s1/status']);
	expect(closureHeld(closure.getLatest())).toBe(true);
	expect(await due()).toEqual(['s1']);
});

it('N3: a 404 detail lists nothing and lets the closure through', async () => {
	http.get.mockRejectedValueOnce({ response: { status: 404 } });
	expect((await close()).breakdowns).not.toHaveProperty('incomplete');
	await drain();
	expect(posts()).toHaveLength(1);
});

it('N4: a timed out order leaves its id and both missing ledger rows on hold', async () => {
	jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
	stalled = 'register-session:session-orders';
	const closing = close();
	await jest.advanceTimersByTimeAsync(15_000);
	const closure = await closing;
	jest.useRealTimers();
	expect(closureIncomplete(closure)).toEqual({
		reason: 'missing',
		...detail,
		refund_ids: [],
		tries: 0,
		next_try_at: null,
		final: false,
	});
	await drain();
	expect(posts()).toEqual([]);
});

it('N5: the fetched split sale completes the original number and time, sent and recorded once', async () => {
	failOrders = true;
	const first = await close();
	expect(closureHeld(first)).toBe(true);
	await drain();
	expect(posts()).toEqual([]);
	expect((await storeDB.register_sessions.findOne('s1').exec())!.closed_at_gmt).not.toBe(
		first.closed_at
	);
	failOrders = false;
	const closure = await close();
	expect(closure.number).toBe(first.number);
	expect(closure.closed_at).toBe(first.closed_at);
	expect(closure.breakdowns).not.toHaveProperty('incomplete');
	expect(closure.breakdowns.payment_methods).toEqual({
		cash: { method: 'cash', name: '', sales: '5.1000', refunds: '0.0000' },
		stripe: { method: 'stripe', name: 'Card', sales: '16.9000', refunds: '0.0000' },
	});
	expect(closure.breakdowns.tax_rates).toEqual({
		'1': { rate: 10, name: 'VAT 10%', net: '20.0000', tax: '2.0000', gross: '22.0000' },
	});
	expect(closure.breakdowns.transaction_count).toBe(1);
	expect(closure.breakdowns.items_sold).toBe('2');
	expect(closure.period_sales_total).toBe('22.0000');
	expect(closure.till_expected).toEqual({ cash: '105.1000', stripe: '16.9000' });
	const { totals_unread, ...breakdowns } = closure.toJSON().breakdowns;
	expect(totals_unread).toBe(true);
	await drain();
	await drain();
	expect(posts()).toHaveLength(1);
	expect(posts()[0]).toMatchObject({
		number: first.number,
		breakdowns,
	});
	expect(posts()[0].breakdowns).not.toHaveProperty('totals_unread');
	expect(
		logger.info.mock.calls.filter(([message]) => message === 'Register session closed')
	).toHaveLength(1);
});

it('N6: a missing older refund parent holds the closure until its card ledger arrives', async () => {
	await engineDB.collections.refunds.insert(refund);
	http.get.mockImplementation(async (url) => ({
		data: url === 'orders' ? [] : { refund_ids: [20], counters },
	}));
	failOrders = true;
	jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
	const closing = close();
	await jest.advanceTimersByTimeAsync(15_000);
	const first = await closing;
	jest.useRealTimers();
	expect(closureIncomplete(first)).toMatchObject({
		reason: 'missing',
		order_ids: [1],
		refund_ids: [],
	});
	await drain();
	expect(posts()).toEqual([]);
	failOrders = false;
	const closure = await close();
	expect(closureIncomplete(closure)).toBeNull();
	expect(closure.number).toBe(first.number);
	expect(closure.till_expected).toEqual({ cash: '100.0000', stripe: '-8.0000' });
	await drain();
	expect(posts()).toHaveLength(1);
});

it('N7: the parent wait succeeds after the first fetch stalls and accounting includes the late sale', async () => {
	await engineDB.collections.refunds.insert(refund);
	http.get.mockResolvedValueOnce({ data: { ...detail, refund_ids: [20] } });
	stalled = 'register-session:session-orders';
	const settle = reads.settleSessionAccounting;
	// The stalled sale lands between the first accounting snapshot and the check for missing records.
	jest.spyOn(reads, 'settleSessionAccounting').mockImplementationOnce(async (...args) => {
		const accounting = await settle(...args);
		await engineDB.collections.orders.insert(sale);
		return accounting;
	});
	jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
	const closing = close();
	await jest.advanceTimersByTimeAsync(15_000);
	const closure = await closing;
	expect(engine.requireCalls).toMatchObject([
		{ id: 'register-session:session-orders', remoteIds: ['101', '1'] },
		{ id: 'register-session:refund-parents', remoteIds: ['1'], ownTasksOnly: true },
	]);
	expect(closureIncomplete(closure)).toBeNull();
	expect(closure.till_expected).toEqual({ cash: '105.1000', stripe: '8.9000' });
});

it('T6: holds a listed order returned neither live nor trashed', async () => {
	failOrders = true;
	const closure = await close();
	expect(http.get).toHaveBeenCalledWith('orders', {
		params: { include: '101', per_page: 100, status: 'trash' },
	});
	expect(closureIncomplete(closure)).toMatchObject({ reason: 'missing', order_ids: [101] });
	expect(closureHeld(closure)).toBe(true);
	await drain();
	expect(posts()).toEqual([]);
});

it('N8: after five tries the closure goes out with a final mark and one error naming the ids', async () => {
	await engineDB.collections.orders.insert(sale);
	const ids = { order_ids: [102], refund_ids: [20], ledger_row_ids: ['card-101'] };
	const listing = {
		order_ids: [101, 102],
		refund_ids: [20],
		ledger_rows: [
			{ id: 'cash-101', updated_at_gmt: updated },
			{ id: 'card-101', updated_at_gmt: '2026-10-28T15:00:01Z' },
		],
		counters,
	};
	http.get.mockImplementation(async (url) => ({
		data: url === 'orders' ? [] : url === 'refunds' ? [refund.payload] : listing,
	}));
	failOrders = true;
	failRefunds = true;
	const first = await close();
	expect(await due()).toEqual(['s1']);
	await drain();
	for (const [index, wait] of [60_000, 120_000, 300_000, 600_000].entries()) {
		const before = Date.now();
		const mark = closureIncomplete(await close())!;
		expect(mark).toMatchObject({ tries: index + 1, final: false, ...ids });
		const next = Date.parse(mark.next_try_at!);
		expect(next).toBeGreaterThanOrEqual(before + wait);
		expect(next).toBeLessThanOrEqual(Date.now() + wait);
		expect(await due(next - 1)).toEqual([]);
		expect(await due(next)).toEqual(['s1']);
		await drain();
		expect(posts()).toEqual([]);
	}
	expect(logger.error).not.toHaveBeenCalled();
	const final = await close();
	const mark = { reason: 'missing', ...ids, tries: 5, final: true, next_try_at: null };
	expect(closureIncomplete(final)).toEqual(mark);
	expect(await due()).toEqual([]);
	expect(logger.error).toHaveBeenCalledTimes(1);
	expect(logger.error).toHaveBeenCalledWith('Closure sent with incomplete figures', {
		code: expect.any(String),
		context: {
			sessionId: 's1',
			closureId: first.id,
			number: first.number,
			reason: 'missing',
			...ids,
		},
	});
	await drain();
	expect(posts()).toMatchObject([{ number: first.number, breakdowns: { incomplete: mark } }]);
});

it('N9: completing an earlier number moves later totals and leaves the open session live', async () => {
	const listing = { ...detail, refund_ids: [20] };
	http.get.mockResolvedValueOnce({ data: listing });
	failOrders = true;
	failRefunds = true;
	const first = await close();
	await first.incrementalPatch({ number_retried: true });
	await storeDB.register_sessions.insert({ ...row, id: 's2' });
	const second = await close('s2');
	expect(second.perpetual_sales_total).toBe('0.0000');
	expect(second.perpetual_refunds_total).toBe('0.0000');
	await storeDB.register_sessions.insert({
		...row,
		id: 's3',
		status: 'open',
		server_status: 'open',
	});
	await recordLiveSession(userDB, 'site', 'A', {
		session_id: 's3',
		status: 'open',
		opened_at_gmt: row.opened_at_gmt,
		opened_by: { id: 7, name: actor.name },
		acknowledged: true,
		expected_float: row.expected_float,
		counted_float: row.counted_float,
		business_day: row.business_day,
	});
	const register = (await readRegister(userDB))!.sites.site.registers!.A;
	http.get.mockResolvedValueOnce({ data: listing });
	failOrders = false;
	failRefunds = false;
	const completed = await close();
	expect(readLiveSession('site', 'A')?.session_id).toBe('s3');
	const totals = { perpetual_sales_total: '22.0000', perpetual_refunds_total: '8.0000' };
	const reservation = register.closure_reservation!;
	expect((await readRegister(userDB))!.sites.site.registers!.A).toEqual({
		...register,
		...totals,
		closure_reservation: { ...reservation, row: { ...reservation.row, ...totals } },
		closure_corrections: {
			s1: { period_sales_total: '22.0000', period_refunds_total: '8.0000', ...totals },
			s2: { period_sales_total: '0.0000', period_refunds_total: '0.0000', ...totals },
		},
	});
	expect(completed.toJSON()).toMatchObject({ number: 1, number_retried: true, ...totals });
	expect(second.getLatest().toJSON()).toMatchObject({ number: 2, ...totals });
});

it('N10: two held numbers go out in order even when the second completes first', async () => {
	http.get.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
	await close();
	await storeDB.register_sessions.insert({ ...row, id: 's2' });
	await close('s2');
	expect(await due()).toEqual(['s1', 's2']);
	await storeDB.register_sessions.insert({ ...row, id: 'other', register_id: 'B' });
	http.get.mockRejectedValueOnce(new Error('offline'));
	await close('other');
	expect(await due()).toContain('other');
	await close('s2');
	await drain();
	expect(posts()).toEqual([]);
	await close();
	await drain();
	expect(posts().map(({ number }) => number)).toEqual([1, 2]);
});

describe('two closures held with zero figures', () => {
	const zero = { perpetual_sales_total: '0.0000', perpetual_refunds_total: '0.0000' };
	const first = { perpetual_sales_total: '22.0000', perpetual_refunds_total: '8.0000' };
	const both = { perpetual_sales_total: '33.0000', perpetual_refunds_total: '8.0000' };

	async function expectTotals(registerTotals: typeof zero, ...rows: (typeof zero)[]) {
		const register = (await readRegister(userDB))!.sites.site.registers!.A;
		expect(register).toMatchObject(registerTotals);
		expect(register.closure_reservation!.row).toMatchObject({
			id: `s${rows.length}`,
			number: rows.length,
			...registerTotals,
		});
		const closures = await storeDB.closures.find().exec();
		expect(closures.sort((a, b) => a.number - b.number).map((doc) => doc.toJSON())).toMatchObject(
			rows.map((totals, i) => ({ id: `s${i + 1}`, number: i + 1, ...totals }))
		);
	}

	beforeEach(async () => {
		secondSale = true;
		failOrders = true;
		failRefunds = true;
		await close();
		await storeDB.register_sessions.insert({ ...row, id: 's2' });
		await close('s2');
		expect(await due()).toEqual(['s1', 's2']);
		await expectTotals(zero, zero, zero);
		failOrders = false;
		failRefunds = false;
	});

	it('N11: completing 1 then 2 carries the first period into the second', async () => {
		await close();
		await expectTotals(first, first, first);
		await close('s2');
		await expectTotals(both, first, both);
	});

	it('N12: completing 2 then 1 corrects the already completed second row', async () => {
		await close('s2');
		const second = { ...zero, perpetual_sales_total: '11.0000' };
		await expectTotals(second, zero, second);
		await close();
		await expectTotals(both, first, both);
	});

	it('N13: a third number starts with period 1 and gains period 2 when it completes', async () => {
		await close();
		expect(await due()).toEqual(['s2']);
		await storeDB.register_sessions.insert({ ...row, id: 's3' });
		await close('s3');
		await expectTotals(first, first, first, first);
		await close('s2');
		await expectTotals(both, first, both, both);
	});

	it('N14: a partial retry counts the sale once and adds the refund when it arrives', async () => {
		failRefunds = true;
		const partial = await close();
		expect(closureHeld(partial)).toBe(true);
		expect(closureIncomplete(partial)).toMatchObject({ order_ids: [], refund_ids: [20] });
		const sales = { ...first, perpetual_refunds_total: '0.0000' };
		await expectTotals(sales, sales, sales);
		failRefunds = false;
		expect(closureIncomplete(await close())).toBeNull();
		await expectTotals(first, first, first);
		await close('s2');
		await expectTotals(both, first, both);
	});

	async function stopCorrectingFirstAt(id: string) {
		let stopped = false;
		storeDB.closures.preSave((next) => {
			if (stopped || next.id !== id) return;
			stopped = true;
			throw new Error('disk');
		}, false);
		await expect(close()).rejects.toThrow('disk');
	}

	it.each([
		['N15a', 's2'],
		['N15b', 's1'],
	])('%s: a stop writing %s leaves 1 due and its correction counted once', async (_, id) => {
		await stopCorrectingFirstAt(id);
		expect(closureHeld(await storeDB.closures.findOne('s1').exec())).toBe(true);
		expect(await due()).toEqual(['s1', 's2']);
		await expectTotals(first, zero, id === 's2' ? zero : first);
		await close();
		await expectTotals(first, first, first);
		await close('s2');
		await expectTotals(both, first, both);
	});

	it('N16: adopting each posted total as store counters counts both periods once', async () => {
		await close();
		await close('s2');
		await expectTotals(both, first, both);
		const post = http.post.getMockImplementation()!;
		http.post.mockImplementation(async (url, body) => {
			if (url !== 'closures') return post(url, body);
			const { number, perpetual_sales_total, perpetual_refunds_total } = body;
			const counters = {
				last_closure_number: number,
				perpetual_sales_total,
				perpetual_refunds_total,
			};
			return { data: { ...body, counters } };
		});
		await drain();
		expect(posts()).toMatchObject([
			{ number: 1, ...first },
			{ number: 2, ...both },
		]);
		expect((await storeDB.closures.find().exec()).map((doc) => doc.sync_status)).toEqual([
			'synced',
			'synced',
		]);
		await expectTotals(both, first, both);
	});

	it.each([
		['N17a', 's2'],
		['N17b', 's1'],
	])('%s: retrying 1 after a stop at %s keeps the totals from completing 2', async (_, id) => {
		await stopCorrectingFirstAt(id);
		await close('s2');
		await close();
		await expectTotals(both, first, both);
	});

	it('N18: numbering 3 after a stop at 2 carries both periods through the retries', async () => {
		await stopCorrectingFirstAt('s2');
		await storeDB.register_sessions.insert({ ...row, id: 's3' });
		await close('s3');
		await close();
		await close('s2');
		await expectTotals(both, first, both, both);
	});

	it.each([
		['N19', 's1'],
		['N20', 's2'],
	])('%s: with 3 numbered, a stop at %s lets 2 finish before 1 is retried', async (_, id) => {
		await storeDB.register_sessions.insert({ ...row, id: 's3' });
		await close('s3');
		await stopCorrectingFirstAt(id);
		await close('s2');
		await close();
		await expectTotals(both, first, both, both);
	});

	it('N21: retrying 1 keeps the totals from 2 after 3 takes the reservation', async () => {
		await stopCorrectingFirstAt('s1');
		await close('s2');
		await storeDB.register_sessions.insert({ ...row, id: 's3' });
		await close('s3');
		await close();
		await expectTotals(both, first, both, both);
	});
});

it('N22: a stop after completing the latest held closure counts its period once when 2 follows', async () => {
	secondSale = true;
	failOrders = true;
	failRefunds = true;
	await close();
	failOrders = false;
	failRefunds = false;
	let stopped = false;
	storeDB.closures.preSave((next) => {
		if (stopped || next.id !== 's1') return;
		stopped = true;
		throw new Error('disk');
	}, false);
	await expect(close()).rejects.toThrow('disk');
	await storeDB.register_sessions.insert({ ...row, id: 's2' });
	await close('s2');
	await close();
	const both = { perpetual_sales_total: '33.0000', perpetual_refunds_total: '8.0000' };
	expect((await readRegister(userDB))!.sites.site.registers!.A).toMatchObject(both);
	expect((await storeDB.closures.findOne('s1').exec())!.toJSON()).toMatchObject({
		perpetual_sales_total: '22.0000',
		perpetual_refunds_total: '8.0000',
	});
	expect((await storeDB.closures.findOne('s2').exec())!.toJSON()).toMatchObject(both);
});

it('N23: a held closure whose reservation a re-mint dropped completes and goes out before 2', async () => {
	secondSale = true;
	failOrders = true;
	failRefunds = true;
	await close();
	await remintRegister(userDB);
	failOrders = false;
	failRefunds = false;
	await close();
	await storeDB.register_sessions.insert({ ...row, id: 's2' });
	await close('s2');
	await drain();
	expect(posts()).toMatchObject([
		{ number: 1, perpetual_sales_total: '22.0000', perpetual_refunds_total: '8.0000' },
		{ number: 2, perpetual_sales_total: '33.0000', perpetual_refunds_total: '8.0000' },
	]);
});
