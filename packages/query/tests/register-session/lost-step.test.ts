import { filter, firstValueFrom } from 'rxjs';
import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';

import type { StoreDatabase, UserDatabase } from '@wcpos/database';
import { cashMovementsLiteral } from '@wcpos/database/collections/schemas/cash-movements';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';
import { registerSessionsLiteral } from '@wcpos/database/collections/schemas/register-sessions';

import { observeRegisterDrawer } from '../../src/register-session/drawer';
import { SESSION_JOINED } from '../../src/register-session/drawer-rules';
import {
	adoptMovementRow,
	adoptSessionRow,
	drainRegisterSessionQueue,
} from '../../src/register-session/queue';
import { remintRegister } from '../../src/register-session/register-document';
import * as cashier from '../../src/register-session/session-store';
import { createEngineDatabase, createFakeEngine } from '../../src/testing';

addRxPlugin(RxDBLocalDocumentsPlugin);
type Row = Record<string, unknown>;
type Route = (body: Row) => Row;
type Lost = 'request' | 'answer';
/** What goes wrong with a request: it or its answer is lost, or it is refused with this status.
 * `page`: something that is not the store answers, such as a Wi-Fi login page. */
type Fault = Lost | 'page' | number;
const NOT_OPEN = 'wcpos_session_not_open';
const NOT_ALLOWED = 'wcpos_session_transition_refused';
const ALREADY_OPEN = 'wcpos_session_already_open';
const NOT_VOIDED = 'wcpos_movement_void_refused';
const NEXT: Record<string, string[]> = { open: ['counting'], counting: ['open', 'closed'] };
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const refusal = (status: number, code: string, data: Row = { status }) => ({
	response: { status, data: { code, data } },
});
const failure = (fault: Exclude<Fault, 'page'>) =>
	typeof fault === 'number' ? refusal(fault, 'rest_forbidden') : new Error('Network Error');
const money = (amount: number) => ({ cash: amount.toFixed(4) });
const clock = () => new Date().toISOString();
/** The store keeps whole seconds, in its own form. */
const gmt = (at: unknown) => String(at).slice(0, 19).replace('T', ' ');
/** The store refuses a time it is sent without a zone. */
function received(at: unknown) {
	if (!TIME.test(String(at))) throw refusal(400, 'rest_invalid_param');
	return gmt(at);
}

/** The store as plugin 2.0.12 answers: its own rows, and every request it was sent. */
function createStore() {
	const sessions = new Map<string, Row>();
	const movements = new Map<string, Row>();
	const closures = new Map<string, Row>();
	/** By step, or `get` for reading a session: what goes wrong with the next requests. */
	const faults = new Map<string, Fault[]>();
	const sent: string[] = [];
	/** The sessions that were read, and the time each `open` step was sent with. */
	const asked: string[] = [];
	const opens: unknown[] = [];
	/**
	 * `joins`: until it is rolled back, the plugin is a later one, which joins a second session.
	 * `beforeAnswer`: what another till does before the store answers a read.
	 */
	const rules: { joins: boolean; beforeAnswer?: () => void } = { joins: false };
	function open({ opened_at, ...body }: Row) {
		const empty = { counted: null, counting_by: null, counting_started_at_gmt: null };
		const times = { opened_at_gmt: received(opened_at), closed_at_gmt: null, closure_id: null };
		const id = String(body.id);
		const first = [...sessions.values()].find((row) => row.id !== id && row.status !== 'closed');
		const taken = { status: 409, session_id: first?.id };
		if (first && !rules.joins) throw refusal(409, ALREADY_OPEN, taken);
		if (!sessions.has(id)) sessions.set(id, { ...body, ...empty, ...times, status: 'open' });
		if (first) {
			// Kept as closed, counted at the moment it joined.
			const at = gmt(clock());
			const joined = { status: 'closed', counting_started_at_gmt: at, closed_at_gmt: at };
			Object.assign(sessions.get(id)!, joined);
			throw refusal(409, ALREADY_OPEN, { ...taken, joined: true });
		}
		return sessions.get(id)!;
	}
	function move(id: string, { status, at, counted }: Row, by = 7) {
		const session = sessions.get(id)!;
		if (session.status === status) return session;
		if (!NEXT[String(session.status)]?.includes(String(status))) throw refusal(409, NOT_ALLOWED);
		const time = received(at);
		const closed = { status, counted, closed_at_gmt: time };
		if (status === 'closed') return Object.assign(session, closed);
		const counts = status === 'counting';
		const counting_started_at_gmt = counts ? time : null;
		return Object.assign(session, {
			status,
			counting_started_at_gmt,
			counting_by: counts ? by : null,
		});
	}
	function take({ created_at, ...body }: Row) {
		const id = String(body.id);
		if (movements.has(id)) return movements.get(id)!;
		const session = sessions.get(String(body.session_id))!;
		const created_at_gmt = received(created_at);
		if (session.status !== 'open' && !(created_at_gmt < String(session.counting_started_at_gmt)))
			throw refusal(409, NOT_OPEN);
		if (body.type !== 'void' && !String(body.reason ?? '').trim())
			throw refusal(400, 'rest_invalid_param');
		const target = movements.get(String(body.voids));
		if (body.type === 'void') {
			if (!target || target.voided_by || target.type === 'void') throw refusal(409, NOT_VOIDED);
			target.voided_by = id;
		}
		movements.set(id, { voids: null, ...body, created_at_gmt, actor: 7, voided_by: null });
		return movements.get(id)!;
	}
	/** Works out the drawer from its own cash, not from what the till says. */
	function file(body: Row) {
		const id = String(body.id);
		if (closures.has(id)) return closures.get(id)!;
		if (!body.session_id) throw refusal(404, 'wcpos_closure_not_found');
		const session = sessions.get(String(body.session_id))!;
		if (session.status !== 'closed') throw refusal(409, 'wcpos_session_not_closed');
		const expected = [...movements.values()]
			.filter((row) => row.session_id === session.id && !row.voided_by)
			.map((row) => Number(row.amount) * (row.type === 'paid_out' ? -1 : 1))
			.reduce((sum, amount) => sum + amount, Number(session.counted_float));
		const variance = money(Number((session.counted as Row).cash) - expected);
		closures.set(id, { ...body, expected: money(expected), variance });
		return closures.get(id)!;
	}
	const routes: Record<string, Route> = { sessions: open, movements: take, closures: file };
	const http = {
		get: async (url: string) => {
			const [route, id] = url.split('/');
			if (route === 'sessions') {
				asked.push(id);
				const fault = faults.get('get')?.shift();
				if (fault === 'page') return { data: '<html></html>' };
				if (fault) throw failure(fault);
				rules.beforeAnswer?.();
				return { data: { ...sessions.get(id), joined_sessions: [] } };
			}
			const totals = { perpetual_sales_total: '0', perpetual_refunds_total: '0' };
			return { data: { counters: { last_closure_number: closures.size, ...totals } } };
		},
		post: async (url: string, input: unknown) => {
			const body = input as Row;
			const [route, id] = url.split('/');
			const step = id ? String(body.status) : route;
			sent.push(step);
			if (step === 'open') opens.push(body.at);
			const status = closures.has(String(body.id)) ? 200 : 201;
			const fault = faults.get(step)?.[0];
			// Only a request that took effect can lose its answer: a refusal always arrives.
			const arrives = !fault || fault === 'answer';
			const data = arrives ? { ...(id ? move(id, body) : routes[route](body)) } : {};
			faults.get(step)?.shift();
			if (fault && fault !== 'page') throw failure(fault);
			return { data, status };
		},
	};
	const seen = { faults, sent, asked, opens, rules };
	return { sessions, movements, closures, ...seen, move, take, file, http };
}

/** Only the clock is a stand-in; the database needs its timers. */
const TIMERS =
	'hrtime nextTick performance queueMicrotask setImmediate clearImmediate setInterval ' +
	'clearInterval setTimeout clearTimeout requestIdleCallback cancelIdleCallback';
let db: StoreDatabase;
let userDB: UserDatabase;
let store: ReturnType<typeof createStore>;
beforeEach(async () => {
	const now = new Date('2026-12-30T09:00:00.000Z');
	jest.useFakeTimers({ now, doNotFake: TIMERS.split(' ') as never[] });
	store = createStore();
	const name = `loststep${Math.random().toString(36).slice(2)}`;
	const storage = wrappedValidateAjvStorage({ storage: getRxStorageMemory() });
	const options = { storage, localDocuments: true, multiInstance: false };
	db = await createRxDatabase({ name, ...options });
	await db.addCollections({
		register_sessions: { schema: registerSessionsLiteral, autoMigrate: false },
		cash_movements: { schema: cashMovementsLiteral, autoMigrate: false },
		closures: { schema: closuresLiteral, autoMigrate: false },
	});
	userDB = await createRxDatabase({ name: `${name}user`, ...options });
	await remintRegister(userDB);
});
afterEach(async () => {
	jest.useRealTimers();
	await db.remove();
	await userDB.remove();
});

/** Every step of the cashier gets a second of its own. */
const later = (ms = 1000) => jest.setSystemTime(Date.now() + ms);
const drain = () => {
	const scope = { engine: { active: () => null }, scopeId: null, siteUuid: 'site' };
	return drainRegisterSessionQueue({ storeDB: db, userDB, http: store.http, ...scope });
};
/** Runs of the outbox, each after the longest wait a failed request can ask for. */
async function pass(times = 1) {
	for (let run = 0; run < times; run++) {
		later(3600_000);
		await drain();
	}
}
async function start() {
	later();
	const businessDay = { year: 2026, month: 12, day: 30 };
	const opening = { openedBy: 7, businessDay, expectedFloat: '100', countedFloat: '100' };
	const { id } = await cashier.openSession(db, { registerId: 'register', ...opening });
	await pass();
	return id;
}
function cash(sessionId: string, amount: string, type: 'paid_in' | 'paid_out' = 'paid_in') {
	later();
	return cashier.recordMovement(db, { sessionId, type, amount, reason: 'Change', actor: 7 });
}
function undo(movementId: string) {
	later();
	return cashier.voidMovement(db, movementId, 7);
}
function count(id: string) {
	later();
	return cashier.startCounting(db, id);
}
function sell(id: string) {
	later();
	return cashier.backToSelling(db, id);
}
/** Counts and closes; returns the time of that count. */
async function close(id: string, counted: string) {
	const { counting_started_at_gmt } = await count(id);
	later();
	const row = await cashier.closeSession(db, id, { counted: { cash: counted }, closedBy: 7 });
	const session = row.toMutableJSON();
	const movements = (await db.cash_movements.find().exec()).map((doc) => doc.toMutableJSON());
	const drawer = { session, counted, movements, otherTenders: {}, orders: [] };
	await cashier.writeClosure({ storeDB: db, userDB, siteUuid: 'site', ...drawer });
	return counting_started_at_gmt;
}
const till = async (id: string) => (await db.register_sessions.findOne(id).exec())!.toJSON();
/** Every row the store does not have. */
async function unsent() {
	const selector = { sync_status: { $ne: 'synced' } } as const;
	const sessions = await db.register_sessions.find({ selector }).exec();
	const movements = await db.cash_movements.find({ selector }).exec();
	const closures = await db.closures.find({ selector }).exec();
	const rows = [...sessions, ...movements, ...closures];
	return rows.map((row) => `${row.collection.name} ${row.sync_status} ${row.sync_error}`);
}
/** The cash the store holds. */
const amounts = () => [...store.movements.values()].map((row) => row.amount);
/** The first count reached the store. */
async function counted() {
	const id = await start();
	await count(id);
	await pass();
	expect(store.sessions.get(id)).toMatchObject({ status: 'counting', counting_by: 7 });
	store.sent.length = 0;
	return id;
}
/** The store took the count and its answer was lost. */
async function lostCount(id: string) {
	store.faults.set('counting', ['answer']);
	await count(id);
	await pass();
	expect(store.sessions.get(id)).toMatchObject({ status: 'counting', counting_by: 7 });
	expect(await till(id)).toMatchObject({ server_status: 'open' });
	store.sent.length = 0;
}
/** The store took "back to selling" and its answer was lost, so the step waits for its next try. */
async function lostOpen() {
	const id = await counted();
	store.faults.set('open', ['answer']);
	await sell(id);
	await pass();
	expect(store.sessions.get(id)).toMatchObject({ status: 'open' });
	expect(await till(id)).toMatchObject({ pending_status: 'open', server_status: 'counting' });
	expect((await till(id)).sync_next_at).toBeGreaterThan(Date.now());
	return id;
}
/** Another till has the register open; this till, offline, opens it too and takes cash. */
async function openSecond(amount: string) {
	const other = { id: 'other', register_id: 'register', opened_at: clock(), counted_float: '100' };
	await store.http.post('sessions', other);
	store.faults.set('sessions', ['request']);
	const id = await start();
	return { id, paid: await cash(id, amount) };
}
/** The count cashier 8 made at `at` on another till reaches the store, with its close. */
function closeElsewhere(id: string, at: string, amount: string) {
	store.move(id, { status: 'counting', at }, 8);
	store.move(id, { status: 'closed', at: clock(), counted: { cash: amount } }, 8);
	store.file({ id, session_id: id });
	return { session: { ...store.sessions.get(id) }, closure: { ...store.closures.get(id) } };
}
/** Closed at the store, with one closure whose figures the till and the store agree on. */
async function expectClosed(
	id: string,
	at: unknown,
	expected: number,
	variance = 0,
	left: string[] = []
) {
	const session = { status: 'closed', counting_started_at_gmt: gmt(at) };
	expect(store.sessions.get(id)).toMatchObject(session);
	const filed = [...store.closures.values()].filter((row) => row.session_id === id);
	expect(filed).toHaveLength(1);
	const drawer = { till_expected: money(expected), expected: money(expected) };
	const period = { period_sales_total: '0.0000', period_refunds_total: '0.0000' };
	const total = { perpetual_sales_total: '0.0000', perpetual_refunds_total: '0.0000' };
	expect(filed[0]).toMatchObject({ ...drawer, variance: money(variance), ...period, ...total });
	expect(await unsent()).toEqual(left);
}

it.each([
	['S1: cash paid in', '0', 110, ['movements']],
	['S2: cash paid in and out', '3', 107, ['movements', 'movements']],
])('%s after a "back to selling" the store never got', async (_, out, expected, taken) => {
	const id = await counted();
	await sell(id);
	await cash(id, '10');
	if (out !== '0') await cash(id, out, 'paid_out');
	const second = await close(id, '106');
	const { status_at } = await till(id);
	await pass(2);
	expect(store.sent).toEqual(['movements', 'open', ...taken, 'counting', 'closed', 'closures']);
	// The time the till's row has for its step, not the time of sending.
	expect(store.opens).toEqual([status_at]);
	expect(store.movements.size).toBe(taken.length);
	await expectClosed(id, second, expected, 106 - expected);
});

it.each<Lost>(['request', 'answer'])('S3: cash while the step waits, its %s lost', async (what) => {
	const id = await counted();
	store.faults.set('open', [what]);
	await sell(id);
	await drain();
	const paid = await cash(id, '10');
	expect((await till(id)).sync_next_at).toBeGreaterThan(Date.now());
	await drain();
	expect(store.movements.has(paid.id)).toBe(true);
	await pass();
	const repair = what === 'request' ? ['open', 'movements'] : [];
	expect(store.sent).toEqual(['open', 'movements', ...repair, 'open']);
	expect(store.sessions.get(id)).toMatchObject({ status: 'open' });
	const open = { status: 'open', server_status: 'open', pending_status: null };
	expect(await till(id)).toMatchObject(open);
	expect(await unsent()).toEqual([]);
});

it('S5: earlier cash is stored once, movements lost', async () => {
	const id = await start();
	store.faults.set('movements', ['answer']);
	await cash(id, '5');
	await pass();
	await count(id);
	// While the cash waits for its answer the count is held back, so it needs one run more.
	await pass(2);
	expect(store.sessions.get(id)).toMatchObject({ status: 'counting' });
	await sell(id);
	await cash(id, '10');
	const second = await close(id, '115');
	await pass(2);
	expect(amounts()).toEqual(['5', '10']);
	await expectClosed(id, second, 115);
});

it('S7: a count another till made is never undone', async () => {
	const id = await start();
	store.move(id, { status: 'counting', at: clock() }, 8);
	const counting = { ...store.sessions.get(id) };
	await cash(id, '10');
	await pass(2);
	expect(store.sent).toEqual(['sessions', 'movements']);
	expect(store.sessions.get(id)).toEqual(counting);
	expect(await unsent()).toEqual([`cash_movements failed ${NOT_OPEN}`]);
});

it('S7: cash from after the count that waits does not undo a count', async () => {
	const id = await counted();
	await sell(id);
	await count(id);
	const paid = await cash(id, '10');
	await pass();
	expect(store.sent).toEqual(['movements']);
	expect(paid.getLatest().toJSON()).toMatchObject({ sync_status: 'failed', sync_error: NOT_OPEN });
});

it('S8: a session closed at the store stays closed, and the cash keeps its own refusal', async () => {
	const id = await counted();
	await sell(id);
	store.move(id, { status: 'closed', at: clock(), counted: { cash: '100' } });
	const closed = { ...store.sessions.get(id) };
	const paid = await cash(id, '10');
	await pass(2);
	expect(store.sessions.get(id)).toEqual(closed);
	expect(store.movements.size).toBe(0);
	expect(paid.getLatest().toJSON()).toMatchObject({ sync_status: 'failed', sync_error: NOT_OPEN });
});

it('S9: the answer to a plain close was lost: asked again, without a count', async () => {
	const id = await counted();
	await close(id, '100');
	store.faults.set('closed', ['answer']);
	await pass();
	expect(store.sent).toEqual(['closed']);
	const { status, counting_started_at_gmt } = store.sessions.get(id)!;
	expect(status).toBe('closed');
	await pass();
	expect(store.sent).toEqual(['closed', 'closed', 'closures']);
	await expectClosed(id, counting_started_at_gmt, 100);
});

/** Cash and a close behind a "back to selling" whose repair is lost or gets a login page. */
async function lostRepair(what: Lost | 'page') {
	const id = await counted();
	await sell(id);
	const paid = await cash(id, '10');
	const second = await close(id, '110');
	store.faults.set('open', [what]);
	await pass();
	expect(store.sent).toEqual(['movements', 'open']);
	expect(paid.getLatest().sync_status).toBe('pending');
	expect(paid.getLatest().sync_next_at).toBeGreaterThan(Date.now());
	await pass(2);
	expect([...store.movements.keys()]).toEqual([paid.id]);
	return { id, second };
}

// Red in the second row when the repair takes any answer to its `open` for the store's.
it.each<[string, Lost | 'page']>([
	['loses its request', 'request'],
	['is answered by a login page', 'page'],
])('S10: the repair itself %s', async (_, what) => {
	const { id, second } = await lostRepair(what);
	await expectClosed(id, second, 110);
});

it('S10: the repair itself loses its answer: the cash goes in, the close is refused (#4475)', async () => {
	const { id } = await lostRepair('answer');
	expect(store.sent).toEqual(['movements', 'open', 'movements', 'closed']);
	expect(store.sessions.get(id)).toMatchObject({ status: 'open' });
	expect(store.closures.size).toBe(0);
	const left = [`register_sessions failed ${NOT_ALLOWED}`, 'closures pending null'];
	expect(await unsent()).toEqual(left);
});

// Red in the first two rows when the till asks without a sign that its own count reached the store,
// and in the third when it no longer compares `counting_by`.
it.each([
	['the outbox runs once', false, false],
	['after Retry', true, false],
	['a refresh showed that count here', false, true],
])('S13: a count here does not undo the count another till made: %s', async (_, retried, seen) => {
	const id = await start();
	store.move(id, { status: 'counting', at: clock() }, 8);
	const counting = { ...store.sessions.get(id) };
	const paid = await cash(id, '10');
	const refused = { sync_status: 'failed', sync_error: NOT_OPEN };
	if (retried) {
		await pass();
		expect(paid.getLatest().toJSON()).toMatchObject(refused);
	}
	if (seen) {
		const row = await db.register_sessions.findOne(id).exec();
		await row!.incrementalPatch({ status: 'counting', server_status: 'counting' });
	}
	await count(id);
	if (retried) await cashier.retryMovement(db, paid.id);
	await pass(2);
	expect(store.asked).toEqual(seen ? [id] : []);
	expect(store.sent).not.toContain('open');
	expect(store.sessions.get(id)).toEqual(counting);
	expect(counting).toMatchObject({ status: 'counting', counting_by: 8 });
	store.move(id, { status: 'closed', at: clock(), counted: { cash: '100' } }, 8);
	expect(store.sessions.get(id)).toMatchObject({ status: 'closed', counted: { cash: '100' } });
	expect(store.movements.size).toBe(0);
	expect(paid.getLatest().toJSON()).toMatchObject(refused);
});

it('S14: the answer to the first count was lost too: the cash stays refused', async () => {
	// This pins a limit, not a wish: a repair that covers this case may change it.
	const id = await start();
	await cash(id, '5');
	await pass();
	store.faults.set('counting', ['answer']);
	await count(id);
	await pass();
	expect(store.sessions.get(id)).toMatchObject({ status: 'counting' });
	expect(await till(id)).toMatchObject({ server_status: 'open' });
	await sell(id);
	const paid = await cash(id, '10');
	await close(id, '115');
	await pass(2);
	expect(paid.getLatest().toJSON()).toMatchObject({ sync_status: 'failed', sync_error: NOT_OPEN });
	expect(store.sent).not.toContain('open');
	expect(amounts()).toEqual(['5']);
	expect(store.closures.size).toBe(0);
});

// Red when `reopenForCash` no longer leaves out a joined session before it sends `open`.
it('S15: cash of a joined session sends no step of its own', async () => {
	const { id, paid } = await openSecond('10');
	await count(id);
	await sell(id);
	store.rules.joins = true;
	await pass();
	expect(paid.getLatest().sync_status).toBe('synced');
	const joined = { sync_error: SESSION_JOINED, pending_status: 'open', server_status: null };
	expect(await till(id)).toMatchObject(joined);
	// The plugin is rolled back. New cash goes to the other session; an Undo stays with this one.
	store.rules.joins = false;
	store.sent.length = 0;
	store.asked.length = 0;
	const undone = await undo(paid.id);
	await pass();
	expect(store.sent).toEqual(['movements']);
	expect(store.asked).toEqual([]);
	const refused = { sync_status: 'failed', sync_error: NOT_OPEN };
	expect(undone.getLatest().toJSON()).toMatchObject(refused);
	expect(await till(id)).toMatchObject(joined);
});

// Red when `reopenForCash` takes any 409 for the refusal of a store that still counts.
it('S16: an Undo refused for another reason does not send "back to selling"', async () => {
	const id = await start();
	const paid = await cash(id, '10');
	await pass();
	// Another till undid this cash first. Both are from before the count, so the store looks past it.
	later();
	const first = { id: 'undo', session_id: id, type: 'void', amount: '0', voids: paid.id };
	store.take({ ...first, created_at: clock() });
	const undone = await undo(paid.id);
	await pass();
	const refused = { sync_status: 'failed', sync_error: NOT_VOIDED };
	expect(undone.getLatest().toJSON()).toMatchObject(refused);
	await count(id);
	await pass();
	const counting = { ...store.sessions.get(id) };
	expect(counting).toMatchObject({ status: 'counting' });
	store.sent.length = 0;
	await sell(id);
	await cashier.retryMovement(db, undone.id);
	await pass();
	expect(store.sent).toEqual(['movements']);
	expect(store.asked).toEqual([]);
	expect(store.sessions.get(id)).toEqual(counting);
	expect(undone.getLatest().toJSON()).toMatchObject(refused);
	expect([...store.movements.keys()]).toEqual([paid.id, 'undo']);
});

// Red without `|| row.sync_attempts > 0`: no answer ever told this till that its count arrived.
it('S17: the answer to the count and the repair are lost, then a close: all is filed', async () => {
	const id = await start();
	await lostCount(id);
	await sell(id);
	const paid = await cash(id, '10');
	// Every `open` of this run. The step waits for the cash and the close then overwrites it, so only the repair sends one.
	store.faults.set('open', ['request', 'request']);
	await pass();
	store.faults.clear();
	expect(paid.getLatest().toJSON()).toMatchObject({ sync_status: 'pending', sync_attempts: 1 });
	const second = await close(id, '110');
	await pass(2);
	const repair = ['movements', 'open'];
	const closing = ['movements', 'counting', 'closed', 'closures'];
	expect(store.sent).toEqual([...repair, ...repair, ...closing]);
	expect([...store.movements.keys()]).toEqual([paid.id]);
	await expectClosed(id, second, 110);
});

// Red when a waiting `open` no longer lets the cash through by itself: Retry set its attempts to 0.
it('S18: cash given up because the store did not say whose count it is goes in on Retry', async () => {
	const id = await start();
	await lostCount(id);
	const { status_at } = await sell(id);
	const paid = await cash(id, '10');
	store.faults.set('get', [403]);
	await pass();
	expect(store.sent).toEqual(['movements']);
	const refused = { sync_status: 'failed', sync_error: NOT_OPEN };
	expect(paid.getLatest().toJSON()).toMatchObject(refused);
	store.faults.set('open', ['request']);
	await drain();
	expect((await till(id)).sync_next_at).toBeGreaterThan(Date.now());
	await cashier.retryMovement(db, paid.id);
	await drain();
	const repaired = ['movements', 'open', 'movements', 'open', 'movements'];
	expect(store.sent).toEqual(repaired);
	expect(store.opens).toEqual([status_at, status_at]);
	expect([...store.movements.keys()]).toEqual([paid.id]);
	const second = await close(id, '110');
	await pass(2);
	expect(store.sent).toEqual([...repaired, 'counting', 'closed', 'closures']);
	await expectClosed(id, second, 110);
});

// Red when `reopenForCash` no longer compares `counting_by` with the cashier of the cash.
it('S19: a waiting "back to selling" does not undo the count of another cashier', async () => {
	const id = await lostOpen();
	later();
	store.move(id, { status: 'counting', at: clock() }, 8);
	const counting = { ...store.sessions.get(id) };
	await cash(id, '10');
	await drain();
	expect(store.sent).toEqual(['open', 'movements']);
	expect(store.asked).toEqual([id]);
	expect(store.sessions.get(id)).toEqual(counting);
	expect(store.movements.size).toBe(0);
	const left = ['register_sessions pending Network Error', `cash_movements failed ${NOT_OPEN}`];
	expect(await unsent()).toEqual(left);
});

// Red when `reopenForCash` sends `open` although this till has no step waiting.
it('S22: cash retried after the count arrived does not undo a count', async () => {
	const id = await start();
	store.faults.set('movements', [403]);
	const paid = await cash(id, '10');
	await pass();
	expect(paid.getLatest().sync_status).toBe('failed');
	// A day, because the store's form of a time sorts before every ISO time of the same day.
	later(24 * 3600_000);
	await count(id);
	await pass();
	expect(store.sessions.get(id)).toMatchObject({ status: 'counting', counting_by: 7 });
	expect(await till(id)).toMatchObject({ pending_status: null, server_status: 'counting' });
	// The same cashier, on another till, sold again and counted at a time before this cash.
	store.move(id, { status: 'open', at: clock() });
	const at = new Date(Date.parse(paid.created_at_gmt) - 1000).toISOString();
	const counting = { ...store.move(id, { status: 'counting', at }) };
	store.sent.length = 0;
	await cashier.retryMovement(db, paid.id);
	await pass();
	expect(store.sent).toEqual(['movements']);
	expect(store.sessions.get(id)).toEqual(counting);
	expect(store.movements.size).toBe(0);
	expect(paid.getLatest().toJSON()).toMatchObject({ sync_status: 'failed', sync_error: NOT_OPEN });
});

// Red when `reopenForCash` takes two unknown cashiers for the same one.
it('S23: cash with no known cashier does not undo a count', async () => {
	const id = await counted();
	await sell(id);
	const paid = await cash(id, '10');
	await paid.incrementalPatch({ created_by: null });
	store.sessions.get(id)!.counting_by = null;
	await pass();
	expect(store.sent).toEqual(['movements']);
	expect(store.sessions.get(id)).toMatchObject({ status: 'counting' });
	expect(paid.getLatest().toJSON()).toMatchObject({ sync_status: 'failed', sync_error: NOT_OPEN });
});

/** Cashier 8's count is at the store; this till went back to selling and took 10, all unsent. */
async function countedElsewhere() {
	const id = await start();
	await count(id);
	later();
	store.move(id, { status: 'counting', at: clock() }, 8);
	await sell(id);
	const paid = await cash(id, '10');
	store.sent.length = 0;
	return { id, paid };
}

// Red when a waiting `open` is held back by cash the store refused because it counts.
it('S24: the store does not say whose count it is: "back to selling" goes before the cash', async () => {
	const { id, paid } = await countedElsewhere();
	store.faults.set('get', ['request']);
	await pass();
	expect(store.sent).toEqual(['movements']);
	const refused = { sync_status: 'pending', sync_error: NOT_OPEN };
	expect(paid.getLatest().toJSON()).toMatchObject(refused);
	await drain();
	expect(store.sent).toEqual(['movements', 'open']);
	expect(store.sessions.get(id)).toMatchObject({ status: 'open' });
	const second = await close(id, '110');
	await pass(2);
	expect([...store.movements.keys()]).toEqual([paid.id]);
	await expectClosed(id, second, 110);
});

// Red when a repair whose own `open` got no answer writes that over the refusal of the cash.
it('S25: the "back to selling" of the repair gets no answer: the step goes before the cash', async () => {
	const id = await counted();
	await sell(id);
	const paid = await cash(id, '10');
	store.faults.set('open', ['request']);
	await pass();
	expect(store.sent).toEqual(['movements', 'open']);
	const refused = { sync_status: 'pending', sync_error: NOT_OPEN };
	expect(paid.getLatest().toJSON()).toMatchObject(refused);
	await drain();
	expect(store.sent).toEqual(['movements', 'open', 'open']);
	expect(store.movements.size).toBe(0);
	await pass();
	expect(store.sent).toEqual(['movements', 'open', 'open', 'movements']);
	expect([...store.movements.keys()]).toEqual([paid.id]);
	expect(await unsent()).toEqual([]);
});

// Red when the cash takes over the refusal of the `open` the repair sent.
it('S26: the store refuses the "back to selling" of the repair (403): the cash keeps its own refusal', async () => {
	const id = await counted();
	await sell(id);
	const paid = await cash(id, '10');
	store.faults.set('open', [403]);
	await pass();
	expect(store.sent).toEqual(['movements', 'open']);
	expect(paid.getLatest().toJSON()).toMatchObject({ sync_status: 'failed', sync_error: NOT_OPEN });
	expect(store.sessions.get(id)).toMatchObject({ status: 'counting', counting_by: 7 });
	expect(store.movements.size).toBe(0);
});

// Red when the cash is marked as refused only after the store has answered whose count it is.
it('S27: the app stops during the question: the cash is already marked as refused', async () => {
	const id = await counted();
	await sell(id);
	const paid = await cash(id, '10');
	const during: Row[] = [];
	store.rules.beforeAnswer = () => {
		const { sync_status, sync_error } = paid.getLatest();
		during.push({ sync_status, sync_error });
	};
	await pass();
	expect(during).toEqual([{ sync_status: 'pending', sync_error: NOT_OPEN }]);
});

// Red when a waiting `open` goes before cash that was tried but not refused.
it('S28: cash that got no answer still goes before "back to selling"', async () => {
	const { id, paid } = await countedElsewhere();
	const counting = { ...store.sessions.get(id) };
	store.faults.set('movements', ['request']);
	await pass();
	expect(store.sent).toEqual(['movements']);
	const waiting = { sync_status: 'pending', sync_error: 'Network Error' };
	expect(paid.getLatest().toJSON()).toMatchObject(waiting);
	await drain();
	expect(store.sent).toEqual(['movements']);
	expect(store.sessions.get(id)).toEqual(counting);
	expect(counting).toMatchObject({ status: 'counting', counting_by: 8 });
});

// Red when `open` waits until the store has refused every pending movement, not one of them.
it('S29: an Undo of the refused cash does not hold "back to selling" back', async () => {
	const { id, paid } = await countedElsewhere();
	store.faults.set('get', ['request']);
	await pass();
	const undone = await undo(paid.id);
	await drain();
	expect(store.sent).toEqual(['movements', 'open']);
	expect(store.sessions.get(id)).toMatchObject({ status: 'open' });
	expect(undone.getLatest().toJSON()).toMatchObject({ sync_status: 'pending', sync_attempts: 0 });
	await pass(2);
	expect([...store.movements.keys()]).toEqual([paid.id, undone.id]);
	expect(await unsent()).toEqual([]);
});

// Red when the note that the store counts stays on cash the store later refuses for good.
it('S30: cash the store later refuses for good (403) gets that refusal', async () => {
	const { paid } = await countedElsewhere();
	store.faults.set('get', ['request']);
	await pass();
	const refused = { sync_status: 'pending', sync_error: NOT_OPEN };
	expect(paid.getLatest().toJSON()).toMatchObject(refused);
	store.faults.set('movements', [403]);
	await pass();
	expect(store.sent).toEqual(['movements', 'open', 'movements']);
	const final = { sync_status: 'failed', sync_error: 'rest_forbidden' };
	expect(paid.getLatest().toJSON()).toMatchObject(final);
});

// Red when any waiting step, not only `open`, goes before cash the store refused because it counts.
it('S31: a new count does not go before the refused cash', async () => {
	const { id, paid } = await countedElsewhere();
	store.faults.set('get', ['request']);
	await pass();
	const refused = { sync_status: 'pending', sync_error: NOT_OPEN };
	expect(paid.getLatest().toJSON()).toMatchObject(refused);
	await count(id);
	await drain();
	expect(store.sent).toEqual(['movements']);
	await pass();
	expect(store.sent.slice(0, 2)).toEqual(['movements', 'movements']);
	expect(store.sessions.get(id)).toMatchObject({ status: 'counting', counting_by: 8 });
});

// Red when a mark counts only on cash that was already tried.
it('S32: the app stopped during the question: "back to selling" goes before the cash', async () => {
	const id = await counted();
	await sell(id);
	const paid = await cash(id, '10');
	// What an app stopped at the question leaves (S27): marked, without a try.
	await paid.incrementalPatch({ sync_error: NOT_OPEN });
	await pass();
	expect(store.sent).toEqual(['open', 'movements']);
	expect(store.sessions.get(id)).toMatchObject({ status: 'open' });
	expect(amounts()).toEqual(['10']);
	expect(await unsent()).toEqual([]);
});

// Red when the mark is kept at the first try only.
it('S33: cash refused at its second try, the question lost: the step goes before the cash', async () => {
	const id = await counted();
	await sell(id);
	const paid = await cash(id, '10');
	store.faults.set('movements', [503]);
	await pass();
	store.faults.set('get', ['request']);
	await pass();
	const refused = { sync_status: 'pending', sync_error: NOT_OPEN };
	expect(paid.getLatest().toJSON()).toMatchObject(refused);
	expect(store.sent).toEqual(['movements', 'movements']);
	// At once: the cash is not due yet.
	await drain();
	expect(store.sent).toEqual(['movements', 'movements', 'open']);
	await pass();
	expect(amounts()).toEqual(['10']);
	expect(await unsent()).toEqual([]);
});

// Red when cash is marked only while "back to selling" waits.
it('S34: cash refused under a new count, the question lost, then back to selling', async () => {
	const id = await counted();
	store.faults.set('open', ['request']);
	await sell(id);
	await drain();
	const paid = await cash(id, '10');
	await count(id);
	store.faults.set('get', ['request']);
	await pass();
	const refused = { sync_status: 'pending', sync_error: NOT_OPEN };
	expect(paid.getLatest().toJSON()).toMatchObject(refused);
	await sell(id);
	store.sent.length = 0;
	await drain();
	expect(store.sent).toEqual(['open']);
	await pass();
	expect(amounts()).toEqual(['10']);
	expect(store.sessions.get(id)).toMatchObject({ status: 'open' });
	expect(await unsent()).toEqual([]);
});

// Red when `reopenForCash` takes only a store that counts, not one that is open again.
it('S20: another till went back to selling before the store answered: the cash goes in', async () => {
	const id = await counted();
	await sell(id);
	const paid = await cash(id, '10');
	store.rules.beforeAnswer = () => store.move(id, { status: 'open', at: clock() }, 8);
	await pass();
	expect(store.asked).toEqual([id]);
	expect([...store.movements.keys()]).toEqual([paid.id]);
	await pass();
	expect(store.sent).toEqual(['movements', 'open', 'movements', 'open']);
	expect(store.sessions.get(id)).toMatchObject({ status: 'open', counting_by: null });
	expect(await unsent()).toEqual([]);
});

// Red when `reopenForCash` gives the cash up although the store was not reached.
it.each<Fault>(['request', 503, 'page'])(
	'S21: no answer from the store about the session (%s): the cash waits',
	async (fault) => {
		const id = await counted();
		await sell(id);
		const paid = await cash(id, '10');
		store.faults.set('get', [fault]);
		await pass();
		expect(store.sent).toEqual(['movements']);
		expect(paid.getLatest().sync_status).toBe('pending');
		expect(paid.getLatest().sync_next_at).toBeGreaterThan(Date.now());
		await pass();
		expect(store.sent).toEqual(['movements', 'open', 'movements']);
		expect([...store.movements.keys()]).toEqual([paid.id]);
		await pass();
		expect(store.sessions.get(id)).toMatchObject({ status: 'open' });
		expect(await unsent()).toEqual([]);
	}
);

// Red when the cash takes over the refusal of the read, or when `open` is sent without an answer.
it('S21: reading the session is refused (403): the cash keeps its own refusal', async () => {
	const id = await counted();
	await sell(id);
	await cash(id, '10');
	store.faults.set('get', [403]);
	await pass();
	expect(store.sent).toEqual(['movements']);
	expect(store.sessions.get(id)).toMatchObject({ status: 'counting', counting_by: 7 });
	expect(store.movements.size).toBe(0);
	const left = ['register_sessions pending null', `cash_movements failed ${NOT_OPEN}`];
	expect(await unsent()).toEqual(left);
});

// Pins a limit, not a wish: a repair that covers it may change it.
it("limit: another till's refused cash arrives after the closure (seeds 31, 5069, 505675)", async () => {
	const id = await counted();
	await sell(id);
	await cash(id, '10');
	await pass();
	later();
	const early = { id: 'elsewhere', session_id: id, type: 'paid_in', amount: '5', reason: 'Change' };
	const created_at = clock();
	const second = await close(id, '115');
	await pass(2);
	await expectClosed(id, second, 110, 5);
	const filed = { ...store.closures.get(id) };
	store.take({ ...early, created_at });
	expect(amounts()).toEqual(['10', '5']);
	expect(store.closures.get(id)).toEqual(filed);
});

// Pins a limit, not a wish: a repair that covers it may change it.
it('limit: another till files a count older than the repaired cash (seed 3390)', async () => {
	const id = await start();
	await cash(id, '17');
	await count(id);
	await pass(2);
	await sell(id);
	later();
	const at = clock();
	await cash(id, '19');
	await pass(2);
	expect(await unsent()).toEqual([]);
	const { closure } = closeElsewhere(id, at, '117');
	expect(closure).toMatchObject({ expected: money(136), variance: money(-19) });
	expect(store.sessions.get(id)).toMatchObject({ status: 'closed', counting_by: 8 });
	expect(amounts()).toEqual(['17', '19']);
});

// Pins a limit, not a wish: a repair that covers it may change it.
it('limit: an older count is filed over a repaired payment, and its Undo is refused (seed 187)', async () => {
	const id = await counted();
	await sell(id);
	later();
	const at = clock();
	const paid = await cash(id, '17', 'paid_out');
	await pass(2);
	expect(await unsent()).toEqual([]);
	const { session, closure } = closeElsewhere(id, at, '100');
	expect(closure).toMatchObject({ expected: money(83), variance: money(17) });
	await undo(paid.id);
	await pass();
	expect(await unsent()).toEqual([`cash_movements failed ${NOT_OPEN}`]);
	expect(store.sessions.get(id)).toEqual(session);
	expect(store.closures.get(id)).toEqual(closure);
	expect([...store.movements.keys()]).toEqual([paid.id]);
});

// Pins a limit, not a wish: a repair that covers it may change it.
it('limit: cash taken in a session the store refused is missing from the closure (seed 505568)', async () => {
	await openSecond('12');
	// The refusal names the other session, and the till takes over its row.
	await pass();
	expect(await till('other')).toMatchObject({ sync_status: 'synced', server_status: 'open' });
	await lostCount('other');
	await sell('other');
	await cash('other', '16');
	store.faults.set('open', ['request']);
	await pass();
	expect(store.sent).toEqual(['movements', 'open']);
	const second = await close('other', '128');
	await pass(2);
	expect(amounts()).toEqual(['16']);
	// The refused session and its 12.
	const refused = `failed ${ALREADY_OPEN}`;
	const left = [`register_sessions ${refused}`, `cash_movements ${refused}`];
	await expectClosed('other', second, 116, 12, left);
});

// Pins a limit, not a wish: a repair that covers it may change it.
it("limit: one cashier at two tills, the other till's count is ended (seed 2579)", async () => {
	const id = await lostOpen();
	const { status_at } = await till(id);
	later();
	store.move(id, { status: 'counting', at: clock() }, 7);
	const paid = await cash(id, '10');
	await drain();
	expect(store.sent).toEqual(['open', 'movements', 'open', 'movements']);
	expect(store.opens).toEqual([status_at, status_at]);
	const open = { status: 'open', counting_by: null, counting_started_at_gmt: null };
	expect(store.sessions.get(id)).toMatchObject(open);
	expect([...store.movements.keys()]).toEqual([paid.id]);
	await pass();
	expect(await unsent()).toEqual([]);
});

// Pins a limit, not a wish: a repair that covers it may change it.
// The cashier sees "1 movement refused by the store" with Retry, and "Refused" on the row.
it("limit: cash taken after another till's count is refused for good (seed 732478)", async () => {
	const id = await counted();
	await sell(id);
	await cash(id, '1', 'paid_out');
	await pass(2);
	expect(await unsent()).toEqual([]);
	expect(amounts()).toEqual(['1']);
	later();
	const { closure } = closeElsewhere(id, clock(), '99');
	expect(closure).toMatchObject({ expected: money(99), variance: money(0) });
	later();
	const late = await cash(id, '19');
	for (const retried of [false, true]) {
		if (retried) await cashier.retryMovement(db, late.id);
		await pass(2);
		expect(await unsent()).toEqual([`cash_movements failed ${NOT_OPEN}`]);
		expect(amounts()).toEqual(['1']);
		expect(store.closures.get(id)).toEqual(closure);
	}
});

// Pins a limit, not a wish: a repair that covers it may change it.
// The panel shows the closure as "Unsynced" with the refusal, and its counted cash.
it("limit: both tills undo the same cash, this till's closure is not filed (seed 713205)", async () => {
	const id = await start();
	const paid = await cash(id, '17', 'paid_out');
	await pass();
	const first = { id: 'elsewhere', session_id: id, type: 'void', voids: paid.id, amount: '0' };
	store.take({ ...first, reason: '', created_at: clock() });
	await undo(paid.id);
	await close(id, '100');
	// As many runs as the closure has tries (`MAX_SEND_ATTEMPTS`).
	await pass(6);
	expect(store.sessions.get(id)).toMatchObject({ status: 'closed', counted: { cash: '100' } });
	expect(store.closures.size).toBe(0);
	const left = [`cash_movements failed ${NOT_VOIDED}`, `closures failed ${NOT_VOIDED}`];
	expect(await unsent()).toEqual(left);
	const closure = (await db.closures.findOne(id).exec())!.toJSON();
	expect(closure).toMatchObject({ synced_rows_at: null, counted: { cash: '100' } });
});

// Pins a limit, not a wish: a repair that covers it may change it.
// The cashier sees "The store refused this close. Your count is kept." with Retry.
it('limit: another till went back to selling before this close: it is refused until a recount (seed 831703)', async () => {
	const id = await counted();
	later();
	store.move(id, { status: 'open', at: clock() }, 8);
	const paid = { id: 'elsewhere', session_id: id, type: 'paid_in', amount: '7', reason: 'Change' };
	store.take({ ...paid, created_at: clock() });
	await close(id, '107');
	await pass(3);
	// The remembered count is not sent again, and a refused close is not tried again.
	expect(store.sent).toEqual(['closed']);
	const left = [`register_sessions failed ${NOT_ALLOWED}`, 'closures pending null'];
	expect(await unsent()).toEqual(left);
	expect(store.closures.size).toBe(0);
	const engineDB = await createEngineDatabase(['orders', 'refunds']);
	try {
		const ctx = { storeDB: db, userDB, siteUuid: 'site', engine: createFakeEngine(engineDB) };
		/** What this till shows. */
		const shows = () =>
			firstValueFrom(
				observeRegisterDrawer(ctx, 'register').pipe(filter((value) => value !== null))
			);
		const lastClosure = { synced_rows_at: null, counted: { cash: '107' } };
		const notFiled = { refusedClose: true, lastClosure };
		expect(await shows()).toMatchObject(notFiled);
		// The next refresh brings the store's session and the other till's cash.
		await adoptSessionRow(db.register_sessions, { ...store.sessions.get(id) } as never);
		await adoptMovementRow(db.cash_movements, { ...store.movements.get('elsewhere') } as never);
		expect(await till(id)).toMatchObject({ status: 'open', sync_status: 'synced' });
		expect(await shows()).toMatchObject(notFiled);
		// The recount, as `closeRegister` does it after a refused close.
		await count(id);
		later();
		const input = { counted: { cash: '107' }, closedBy: 7 };
		const session = (await cashier.closeSession(db, id, input)).toMutableJSON();
		const movements = (await db.cash_movements.find().exec()).map((doc) => doc.toMutableJSON());
		const drawer = { session, counted: '107', movements, otherTenders: {}, orders: [] };
		const scope = { storeDB: db, userDB, siteUuid: 'site' };
		await cashier.writeClosure({ ...scope, ...drawer, revise: true });
		await cashier.requeueClose(db, id, session);
		store.sent.length = 0;
		await pass(2);
		expect(store.sent).toEqual(['counting', 'closed', 'closures']);
		const figures = { till_expected: money(107), expected: money(107), variance: money(0) };
		expect(store.closures.get(id)).toMatchObject({ counted: { cash: '107' }, ...figures });
		expect(await unsent()).toEqual([]);
		const filed = { refusedClose: false, lastClosure: { synced_rows_at: expect.any(String) } };
		expect(await shows()).toMatchObject(filed);
	} finally {
		await engineDB.close();
	}
});
