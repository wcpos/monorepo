import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';

import type { StoreDatabase, UserDatabase } from '@wcpos/database';
import { cashMovementsLiteral } from '@wcpos/database/collections/schemas/cash-movements';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';
import { registerSessionsLiteral } from '@wcpos/database/collections/schemas/register-sessions';

import { SESSION_JOINED } from '../../src/register-session/drawer-rules';
import { drainRegisterSessionQueue } from '../../src/register-session/queue';
import { remintRegister } from '../../src/register-session/register-document';
import * as cashier from '../../src/register-session/session-store';

addRxPlugin(RxDBLocalDocumentsPlugin);
type Row = Record<string, unknown>;
type Route = (body: Row) => Row;
type Lost = 'request' | 'answer';
const NOT_OPEN = 'wcpos_session_not_open';
const NOT_ALLOWED = 'wcpos_session_transition_refused';
const NEXT: Record<string, string[]> = { open: ['counting'], counting: ['open', 'closed'] };
const refusal = (status: number, code: string) => ({ response: { status, data: { code } } });
const money = (amount: number) => ({ cash: amount.toFixed(4) });
/** The store keeps whole seconds, in its own form. */
const gmt = (at: unknown) => String(at).slice(0, 19).replace('T', ' ');

/** The store as plugin 2.0.0 to 2.0.12 answers: its own rows, and every request it was sent. */
function createStore() {
	const sessions = new Map<string, Row>();
	const movements = new Map<string, Row>();
	const closures = new Map<string, Row>();
	const faults = new Map<string, Lost>();
	/** Movement ids another session already holds as late movements. */
	const reused = new Set<string>();
	const sent: string[] = [];
	/** `joins`: until it is rolled back, the plugin is a later one, which joins a second session. */
	const rules = { needsApproval: false, joins: false };
	function open({ opened_at, ...body }: Row) {
		const empty = { counted: null, counting_by: null, counting_started_at_gmt: null };
		const times = { opened_at_gmt: gmt(opened_at), closed_at_gmt: null, closure_id: null };
		const id = String(body.id);
		const first = [...sessions.values()].find((row) => row.id !== id && row.status !== 'closed');
		if (!sessions.has(id)) sessions.set(id, { ...body, ...empty, ...times, status: 'open' });
		if (rules.joins && first) {
			// Kept as closed, counted at the moment it joined.
			const at = gmt(new Date().toISOString());
			const joined = { status: 'closed', counting_started_at_gmt: at, closed_at_gmt: at };
			Object.assign(sessions.get(id)!, joined);
			const data = { status: 409, session_id: first.id, joined: true };
			throw { response: { status: 409, data: { code: 'wcpos_session_already_open', data } } };
		}
		return sessions.get(id)!;
	}
	function move(id: string, { status, at, counted }: Row) {
		const session = sessions.get(id)!;
		if (session.status === status) return session;
		if (!NEXT[String(session.status)]?.includes(String(status))) throw refusal(409, NOT_ALLOWED);
		const closed = { status, counted, closed_at_gmt: gmt(at) };
		const counting_started_at_gmt = status === 'counting' ? gmt(at) : null;
		if (status !== 'closed') return Object.assign(session, { status, counting_started_at_gmt });
		if (rules.needsApproval) throw refusal(403, 'wcpos_override_refused');
		return Object.assign(session, closed);
	}
	function take({ created_at, ...body }: Row) {
		const id = String(body.id);
		if (movements.has(id)) return movements.get(id)!;
		const session = sessions.get(String(body.session_id))!;
		const created_at_gmt = gmt(created_at);
		if (session.status !== 'open' && !(created_at_gmt < String(session.counting_started_at_gmt)))
			throw refusal(409, NOT_OPEN);
		if (reused.has(id)) throw refusal(409, 'wcpos_movement_id_reused');
		movements.set(id, { ...body, created_at_gmt, actor: 7, voids: null, voided_by: null });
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
			.filter((row) => row.session_id === session.id)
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
			if (route === 'sessions') return { data: { ...sessions.get(id), joined_sessions: [] } };
			const totals = { perpetual_sales_total: '0', perpetual_refunds_total: '0' };
			return { data: { counters: { last_closure_number: closures.size, ...totals } } };
		},
		post: async (url: string, input: unknown) => {
			const body = input as Row;
			const [route, id] = url.split('/');
			const step = id ? String(body.status) : route;
			sent.push(step);
			const status = closures.has(String(body.id)) ? 200 : 201;
			const lost = faults.get(step);
			// Only a request that took effect can lose its answer: a refusal always arrives.
			const data = lost === 'request' ? {} : { ...(id ? move(id, body) : routes[route](body)) };
			faults.delete(step);
			if (lost) throw new Error('Network Error');
			return { data, status };
		},
	};
	return { sessions, movements, closures, faults, reused, sent, rules, move, http };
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
	return cashier.recordMovement(db, { sessionId, type, amount, reason: '', actor: 7 });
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
/** The first count reached the store. */
async function counted() {
	const id = await start();
	await count(id);
	await pass();
	expect(store.sessions.get(id)).toMatchObject({ status: 'counting' });
	store.sent.length = 0;
	return id;
}
/** The store took "back to selling" and its answer was lost. */
async function lostOpen() {
	const id = await counted();
	store.faults.set('open', 'answer');
	await sell(id);
	await pass();
	expect(store.sessions.get(id)).toMatchObject({ status: 'open' });
	expect(await till(id)).toMatchObject({ pending_status: 'open', server_status: 'counting' });
	return id;
}
/** Closed at the store, with one closure whose figures the till and the store agree on. */
async function expectClosed(id: string, at: unknown, expected: number, variance = 0) {
	const session = { status: 'closed', counting_started_at_gmt: gmt(at) };
	expect(store.sessions.get(id)).toMatchObject(session);
	const filed = [...store.closures.values()].filter((row) => row.session_id === id);
	expect(filed).toHaveLength(1);
	const drawer = { till_expected: money(expected), expected: money(expected) };
	const period = { period_sales_total: '0.0000', period_refunds_total: '0.0000' };
	const total = { perpetual_sales_total: '0.0000', perpetual_refunds_total: '0.0000' };
	expect(filed[0]).toMatchObject({ ...drawer, variance: money(variance), ...period, ...total });
	expect(await unsent()).toEqual([]);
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
	await pass(2);
	expect(store.sent).toEqual(['movements', 'open', ...taken, 'counting', 'closed', 'closures']);
	expect(store.movements.size).toBe(taken.length);
	await expectClosed(id, second, expected, 106 - expected);
});

it.each<Lost>(['request', 'answer'])('S3: cash while the step waits, its %s lost', async (what) => {
	const id = await counted();
	store.faults.set('open', what);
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

it.each([
	['S4: a close', 0, false],
	['S6: cash and a close', 10, false],
	['S12: Retry of a close refused for good', 0, true],
])('%s after a "back to selling" whose answer was lost', async (_, paid, refused) => {
	const id = await lostOpen();
	if (paid) await cash(id, String(paid));
	const second = await close(id, '110');
	if (refused) {
		const row = await db.register_sessions.findOne(id).exec();
		await row!.incrementalPatch({ sync_status: 'failed', sync_error: NOT_ALLOWED });
		await cashier.requeueClose(db, id);
	}
	await drain();
	await drain();
	const taken = paid ? ['movements'] : [];
	const closing = ['closed', 'counting', 'closed', 'closures'];
	expect(store.sent).toEqual(['open', ...taken, ...closing]);
	await expectClosed(id, second, 100 + paid, 10 - paid);
	const following = await start();
	await cash(following, '5');
	const at = await close(following, '105');
	await pass(2);
	await expectClosed(following, at, 105);
});

it('S5: earlier cash is stored once, movements lost', async () => {
	const id = await start();
	store.faults.set('movements', 'answer');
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
	expect([...store.movements.values()].map((row) => row.amount)).toEqual(['5', '10']);
	await expectClosed(id, second, 115);
});

it('S7: a count another till made is never undone', async () => {
	const id = await start();
	store.move(id, { status: 'counting', at: new Date().toISOString() });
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
	store.move(id, { status: 'closed', at: new Date().toISOString(), counted: { cash: '100' } });
	const closed = { ...store.sessions.get(id) };
	const paid = await cash(id, '10');
	await pass(2);
	expect(store.sessions.get(id)).toEqual(closed);
	expect(store.movements.size).toBe(0);
	expect(paid.getLatest().toJSON()).toMatchObject({ sync_status: 'failed', sync_error: NOT_OPEN });
});

it.each([
	['a plain close', counted, ['closed']],
	['a repaired close', lostOpen, ['open', 'closed', 'counting', 'closed']],
])('S9: the answer to %s was lost: asked again, without a count', async (_, begin, sent) => {
	const id = await begin();
	await close(id, '100');
	store.faults.set('closed', 'answer');
	await pass();
	expect(store.sent).toEqual(sent);
	const { status, counting_started_at_gmt } = store.sessions.get(id)!;
	expect(status).toBe('closed');
	await pass();
	expect(store.sent).toEqual([...sent, 'closed', 'closures']);
	await expectClosed(id, counting_started_at_gmt, 100);
});

it.each<Lost>(['request', 'answer'])('S10: the repair itself loses its %s', async (what) => {
	const id = await counted();
	await sell(id);
	const paid = await cash(id, '10');
	const second = await close(id, '110');
	store.faults.set('open', what);
	await pass();
	expect(store.sent).toEqual(['movements', 'open']);
	expect(paid.getLatest().sync_status).toBe('pending');
	expect(paid.getLatest().sync_next_at).toBeGreaterThan(Date.now());
	await pass(2);
	expect([...store.movements.keys()]).toEqual([paid.id]);
	await expectClosed(id, second, 110);
});

it('S11: the repeated close needs an approval: back at counting', async () => {
	const id = await lostOpen();
	store.rules.needsApproval = true;
	await close(id, '50');
	await pass();
	expect(store.sent).toEqual(['open', 'closed', 'counting', 'closed']);
	expect(store.sessions.get(id)).toMatchObject({ status: 'counting' });
	const recount = { status: 'counting', pending_status: null, approval_required: true };
	expect(await till(id)).toMatchObject(recount);
	expect(store.closures.size).toBe(0);
});

// Red when `reopenForCash` no longer asks for `server_status` `counting` before it sends `open`.
it.each([
	['the outbox runs once', false],
	['after Retry', true],
])('S13: a count here does not undo the count another till made: %s', async (_, retried) => {
	const id = await start();
	store.move(id, { status: 'counting', at: new Date().toISOString() });
	const counting = { ...store.sessions.get(id) };
	const paid = await cash(id, '10');
	const refused = { sync_status: 'failed', sync_error: NOT_OPEN };
	if (retried) {
		await pass();
		expect(paid.getLatest().toJSON()).toMatchObject(refused);
	}
	await count(id);
	if (retried) await cashier.retryMovement(db, paid.id);
	await pass(2);
	expect(store.sent).not.toContain('open');
	expect(store.sessions.get(id)).toEqual(counting);
	expect(counting).toMatchObject({ status: 'counting' });
	store.move(id, { status: 'closed', at: new Date().toISOString(), counted: { cash: '100' } });
	expect(store.sessions.get(id)).toMatchObject({ status: 'closed', counted: { cash: '100' } });
	expect(store.movements.size).toBe(0);
	expect(paid.getLatest().toJSON()).toMatchObject(refused);
});

it('S14: the answer to the first count was lost too: the cash stays refused', async () => {
	// This pins a limit, not a wish: a repair that covers this case may change it.
	const id = await start();
	await cash(id, '5');
	await pass();
	store.faults.set('counting', 'answer');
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
	expect([...store.movements.values()].map((row) => row.amount)).toEqual(['5']);
	expect(store.closures.size).toBe(0);
});

// Red when `reopenForCash` no longer leaves out a joined session before it sends `open`.
it('S15: cash of a joined session sends no step of its own', async () => {
	const opened_at = new Date().toISOString();
	const other = { id: 'other', register_id: 'register', opened_at, counted_float: '100' };
	await store.http.post('sessions', other);
	// Offline, this till opens too, takes cash, counts and goes back to selling.
	store.faults.set('sessions', 'request');
	const id = await start();
	const paid = await cash(id, '10');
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
	later();
	const undo = await cashier.voidMovement(db, paid.id, 7);
	await pass();
	expect(store.sent).toEqual(['movements']);
	expect(undo.getLatest().toJSON()).toMatchObject({ sync_status: 'failed', sync_error: NOT_OPEN });
	expect(await till(id)).toMatchObject(joined);
});

// Red when `reopenForCash` takes any 409 for the refusal of a store that still counts.
it('S16: cash refused for another reason does not send "back to selling"', async () => {
	const id = await start();
	// From before the count, so the store looks past the count and refuses the id.
	const paid = await cash(id, '10');
	const refused = { sync_status: 'failed', sync_error: 'wcpos_movement_id_reused' };
	store.reused.add(paid.id);
	await pass();
	expect(paid.getLatest().toJSON()).toMatchObject(refused);
	await count(id);
	await pass();
	const counting = { ...store.sessions.get(id) };
	expect(counting).toMatchObject({ status: 'counting' });
	store.sent.length = 0;
	await sell(id);
	await cashier.retryMovement(db, paid.id);
	await pass();
	expect(store.sent).toEqual(['movements']);
	expect(store.sessions.get(id)).toEqual(counting);
	expect(paid.getLatest().toJSON()).toMatchObject(refused);
	expect(store.movements.size).toBe(0);
});
