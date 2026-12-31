import { of } from 'rxjs';
import { addRxPlugin, createRxDatabase, type RxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';

import type { StoreDatabase, UserDatabase } from '@wcpos/database';
import { cashMovementsLiteral } from '@wcpos/database/collections/schemas/cash-movements';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';
import { registerSessionsLiteral } from '@wcpos/database/collections/schemas/register-sessions';
import { recordMutationQueueSchema, remoteIdOrNull, remoteKeyFor } from '@wcpos/sync-core';
import { schedulerTaskStateSchema } from '@wcpos/sync-engine/testing';

import { type CloseContext, closeRegister } from '../../src/register-session/close';
import { drainRegisterSessionQueue } from '../../src/register-session/queue';
import * as till from '../../src/register-session/register-document';
import { startCounting } from '../../src/register-session/session-store';
import { createEngineDatabase, createFakeEngine, engineOrder } from '../../src/testing';

// The fake site answers populate$; the live read's get$/find path needs a real site document.
jest.mock('../../src/user-db/reads', () => ({
	...jest.requireActual('../../src/user-db/reads'),
	observeSiteCredentials: (site: { populate$: (key: string) => never }) =>
		jest.requireActual('rxjs').defer(() => site.populate$('wp_credentials')),
}));
addRxPlugin(RxDBLocalDocumentsPlugin);
type Row = Record<string, unknown>;
const money = (amount: number) => amount.toFixed(4);
const refusal = (status: number, code: string) => ({ response: { status, data: { code } } });
const running = (sales: number, refunds: number) => ({
	perpetual_sales_total: money(sales),
	perpetual_refunds_total: money(refunds),
});
const http = { get: jest.fn(), post: jest.fn() };

describe('retrying a refused close once a later one holds the reservation (#3361)', () => {
	let storeDB: StoreDatabase;
	let userDB: UserDatabase;
	let engineDB: RxDatabase;
	let ctx: CloseContext;
	/** What the store refuses A's close with, until the row lifts it. */
	let refused: string | null;
	let sessions: Map<string, Row>;
	/** Every closure the store filed as the till sent it, and the totals that are right for each. */
	let filed: Row[];
	let right: Row[];
	const sum = (key: string) => filed.reduce((total, row) => total + Number(row[key]), 0);
	/** The floor and the period of every closure filed so far. */
	const storeTotals = () => running(100 + sum('period_sales_total'), sum('period_refunds_total'));
	const storeCounters = () => ({
		...storeTotals(),
		last_closure_number: Math.max(4, ...filed.map((row) => Number(row.number))),
		counters_started_at: '2026-10-01T09:00:00.000Z',
	});
	function sessionAtStore(id: unknown) {
		const session = sessions.get(String(id));
		if (!session) throw refusal(404, 'wcpos_session_not_found');
		return session;
	}
	async function get(url: string) {
		const [route, id] = url.split('/');
		if (route === 'registers') return { data: { id, counters: storeCounters() } };
		if (route === 'sessions') return { data: { ...sessionAtStore(id) } };
		throw new Error(`Unexpected request: ${url}`);
	}
	function openAtStore({ opened_at, ...body }: Row) {
		if ([...sessions.values()].some((other) => other.status !== 'closed'))
			throw refusal(409, 'wcpos_session_already_open');
		const empty = { counted: null, counting_started_at_gmt: null, closed_at_gmt: null };
		const opened = { opened_at_gmt: opened_at, counting_by: null, status: 'open' };
		sessions.set(String(body.id), { ...body, ...empty, ...opened });
		return { status: 201, data: { ...sessionAtStore(body.id) } };
	}
	function moveAtStore(id: string, { status, at, counted }: Row) {
		const session = sessionAtStore(id);
		if (status === 'closed' && id === 'A' && refused) throw refusal(403, refused);
		// The first close stands: a repeat gets the session with the count it was closed with.
		if (session.status === 'closed') return { status: 200, data: { ...session } };
		const closed = { closed_at_gmt: at, counted };
		const counting = { counting_started_at_gmt: at };
		Object.assign(session, { status }, status === 'closed' ? closed : counting);
		return { status: 200, data: { ...session } };
	}
	function fileAtStore(body: Row) {
		const known = filed.find((row) => row.id === body.id);
		if (known) return { status: 200, data: { ...known } };
		if (Number(body.number) <= storeCounters().last_closure_number)
			throw refusal(409, 'wcpos_closure_number_invalid');
		const { counted } = sessionAtStore(body.session_id);
		if (JSON.stringify(counted) !== JSON.stringify(body.counted))
			throw refusal(409, 'wcpos_closure_counted_mismatch');
		filed.push(body);
		right.push({ id: body.id, ...storeTotals() });
		return { status: 201, data: { ...body } };
	}
	beforeEach(async () => {
		refused = 'wcpos_override_refused';
		sessions = new Map();
		[filed, right] = [[], []];
		http.get.mockReset().mockImplementation(get);
		http.post.mockReset().mockImplementation(async (url: string, body: Row) => {
			const [route, id] = url.split('/');
			if (route === 'closures') return fileAtStore(body);
			return id ? moveAtStore(id, body) : openAtStore(body);
		});
		const name = Math.random().toString(36).slice(2);
		const options = { localDocuments: true, multiInstance: false };
		const storage = wrappedValidateAjvStorage({ storage: getRxStorageMemory() });
		storeDB = await createRxDatabase({ name: `refused${name}`, storage, ...options });
		await storeDB.addCollections({
			register_sessions: { schema: registerSessionsLiteral, autoMigrate: false },
			cash_movements: { schema: cashMovementsLiteral, autoMigrate: false },
			closures: { schema: closuresLiteral, autoMigrate: false },
		});
		userDB = await createRxDatabase({ name: `refuseduser${name}`, storage, ...options });
		await till.remintRegister(userDB);
		await till.adoptCounters(userDB, 'site', 'register', storeCounters());
		engineDB = await createEngineDatabase(['orders', 'refunds']);
		const recordMutations = { schema: recordMutationQueueSchema };
		const schedulerTaskStates = { schema: schedulerTaskStateSchema };
		await engineDB.addCollections({ recordMutations, schedulerTaskStates });
		const site = { populate$: () => of([]) } as unknown as CloseContext['site'];
		const who = { actor: { id: '7', name: 'Pat' }, credentials: { id: 7, display_name: 'Pat' } };
		const place = { siteUuid: 'site', site, timezone: 'device', registerName: 'Front' };
		ctx = { storeDB, userDB, engine: createFakeEngine(engineDB), ...who, ...place };
	});
	afterEach(() => Promise.all([storeDB.remove(), userDB.remove(), engineDB.close()]));
	const register = async () => (await till.readRegister(userDB))!.sites.site.registers!.register;
	const closure = async (id: string) => (await storeDB.closures.findOne(id).exec())!;
	const close = (id: string, cash: string) => closeRegister(ctx, id, { counted: { cash } });
	/** A paid cash sale of the session, with what was refunded of it in the same session. */
	async function sell(session_id: string, id: number, total: string, refund?: string) {
		const at = '2026-10-28T15:00:00';
		const refunds = refund ? [{ id: id + 1, amount: refund, status: 'succeeded' }] : [];
		const method = { kind: 'cash', method_id: 'cash', status: 'captured', refunds };
		const times = { created_at_gmt: at, updated_at_gmt: at };
		const paid = { id: `cash-${id}`, session_id, amount: total, refunded_amount: refund ?? '0' };
		const ledger = { schema: 1, payments: [{ ...paid, ...method, ...times }] };
		const order = { id, uuid: `order-${id}`, status: 'completed', total, date_modified_gmt: at };
		const meta_data = [{ key: '_wcpos_payments', value: ledger }];
		await engineDB.collections.orders.insert(engineOrder({ ...order, meta_data, refunds }));
		if (!refund) return;
		const remoteId = remoteIdOrNull(id + 1);
		const payload = { id: id + 1, parent_id: id, amount: refund, date_created_gmt: at };
		const tagged = { ...payload, meta_data: [{ key: '_wcpos_session', value: session_id }] };
		const keys = { uuid: `refund-${id}`, remoteId, remoteKey: remoteKeyFor(remoteId) };
		const sync = { revision: '1', partial: false, source: 'woo-rest' };
		const local = { dirty: false, pendingMutationIds: [] };
		const row = { ...keys, sessionId: session_id, payload: tagged, sync, local };
		await engineDB.collections.refunds.insert(row);
	}

	/** Rounds of the outbox, each after the wait a failed request asked for. */
	async function settle() {
		for (let round = 0; round < 6; round++) {
			await storeDB.register_sessions.find().incrementalPatch({ sync_next_at: null });
			await storeDB.closures.find().incrementalPatch({ sync_next_at: null });
			await drainRegisterSessionQueue({ ...ctx, http });
		}
	}

	/** One closed shift with one sale, not sent yet; A is miscounted. */
	async function shift(index: number, amount: number) {
		const id = 'ABC'[index];
		const opened = { opened_at_gmt: `2026-10-${26 + index}T09:00:00.000Z`, opened_by: 7 };
		const state = { status: 'open', sync_status: 'pending', sync_attempts: 0 } as const;
		const drawer = { register_id: 'register', expected_float: null, counted_float: '100' };
		const place = { store_id: null, business_day: '2026-10-26' };
		const row = { id, ...place, ...drawer, ...opened, ...state };
		await storeDB.register_sessions.insert(row);
		await sell(id, 100 + index * 10, String(amount));
		await startCounting(storeDB, id);
		await close(id, id === 'A' ? '90' : String(100 + amount));
	}

	/** One closed shift per sale, A miscounted, none sent yet; then the store refuses A's close. */
	async function refusedOlderClose(...sales: number[]) {
		for (const [index, amount] of sales.entries()) await shift(index, amount);
		await settle();
		expect([...sessions.values()]).toMatchObject([{ id: 'A', status: 'counting' }]);
		expect(filed).toEqual([]);
		expect((await register()).closure_reservation!.row.id).toBe('ABC'[sales.length - 1]);
	}
	async function retry(cash = '110') {
		refused = null;
		await close('A', cash);
		await settle();
	}
	async function closeAgain(cash = '110') {
		await retry(cash);
		expect(filed.find(({ id }) => id === 'A')?.counted).toEqual({ cash });
	}
	/** A closed again, but the write of its closure row fails, once. */
	async function closeLosingWrite(cash: string) {
		const row = await closure('A');
		const write = jest.fn(row.incrementalModify).mockRejectedValueOnce(new Error('disk'));
		// Not spyOn: RxDB's own property cannot be deleted, so jest could not restore it.
		Object.defineProperty(row, 'incrementalModify', { value: write });
		await expect(close('A', cash)).rejects.toThrow('disk');
	}
	/** Another till closes A at the store with another count, and files A's closure. */
	const closedByOther = () =>
		Object.assign(sessionAtStore('A'), {
			status: 'closed',
			closed_at_gmt: '2026-10-29T09:00:00.000Z',
			counted: { cash: '105' },
		});
	const filedByOther = () =>
		fileAtStore({
			id: 'A',
			session_id: 'A',
			number: storeCounters().last_closure_number + 1,
			counted: { cash: '105' },
			period_sales_total: '10.0000',
			period_refunds_total: '0.0000',
			...running(110 + sum('period_sales_total'), 0),
		});

	/** Filed in this order, each with the right totals; the till agrees and has nothing left to send. */
	async function expectFiled(...expected: [id: string, sales: number, refunds?: number][]) {
		const totals = expected.map(([id, sales, back = 0]) => ({ id, ...running(sales, back) }));
		expect(filed).toMatchObject(totals);
		expect(right).toEqual(totals);
		expect(await register()).toMatchObject(storeTotals());
		const unsent = { selector: { sync_status: { $ne: 'synced' as const } } };
		expect(await storeDB.register_sessions.find(unsent).exec()).toHaveLength(0);
		expect(await storeDB.closures.find(unsent).exec()).toHaveLength(0);
	}

	it.each(['P1 wcpos_override_refused', 'P2 rest_forbidden'])('%s: A, then B', async (row) => {
		refused = row.slice(3);
		await refusedOlderClose(10, 20);
		await closeAgain();
		await expectFiled(['A', 110], ['B', 130]);
	});

	it("E2: the corrected closure of A is answered with another row's id: A, then B (#4432)", async () => {
		await refusedOlderClose(10, 20);
		refused = null;
		await close('A', '110');
		const store = http.post.getMockImplementation()!;
		const closuresSent: Row[] = [];
		http.post.mockImplementation(async (url: string, body: Row) => {
			if (url !== 'closures') return store(url, body);
			closuresSent.push(body);
			if (closuresSent.length > 1) return store(url, body);
			return { status: 200, data: { ...body, id: 'foreign', ...running(999, 99) } };
		});
		// The second round finds A waiting for its next try: B's session goes, its closure does not.
		await drainRegisterSessionQueue({ ...ctx, http });
		await drainRegisterSessionQueue({ ...ctx, http });
		expect(closuresSent.map(({ id }) => id)).toEqual(['A']);
		expect(filed).toEqual([]);
		expect((await closure('A')).toJSON()).toMatchObject({
			sync_status: 'pending',
			sync_attempts: 1,
			sync_error: 'store_answer_unknown',
			counted: { cash: '110' },
			...running(110, 0),
		});
		const waiting = { sync_status: 'pending', sync_attempts: 0, ...running(130, 0) };
		expect((await closure('B')).toJSON()).toMatchObject(waiting);
		expect(await register()).toMatchObject(running(130, 0));
		await settle();
		expect(closuresSent.map(({ id }) => id)).toEqual(['A', 'A', 'B']);
		expect(closuresSent[1]).toEqual(closuresSent[0]);
		expect(filed[0].counted).toEqual({ cash: '110' });
		await expectFiled(['A', 110], ['B', 130]);
	});

	it('P3: a late sale and refund of A move the totals of both', async () => {
		await refusedOlderClose(10, 20);
		await sell('A', 200, '5', '3');
		refused = null;
		await close('A', '112');
		// The later row is right on the till itself, not only once it is sent.
		expect((await closure('B')).toJSON()).toMatchObject(running(135, 3));
		expect(filed).toEqual([]);
		await settle();
		expect(filed[0]?.counted).toEqual({ cash: '112' });
		const period = { period_sales_total: '15.0000', period_refunds_total: '3.0000' };
		expect(filed[0]).toMatchObject(period);
		await expectFiled(['A', 115, 3], ['B', 135, 3]);
	});

	it('P4: with C closed too, all three go out in order', async () => {
		await refusedOlderClose(10, 20, 40);
		await closeAgain();
		await expectFiled(['A', 110], ['B', 130], ['C', 170]);
	});

	it('P5: a retry refused again counts no period twice', async () => {
		await refusedOlderClose(10, 20);
		await close('A', '100');
		await settle();
		expect(filed).toEqual([]);
		await closeAgain();
		await expectFiled(['A', 110], ['B', 130]);
	});

	it('P6: a lost write of the closure row is made good by the next close', async () => {
		await refusedOlderClose(10, 20);
		await sell('A', 200, '5', '3');
		refused = null;
		await closeLosingWrite('112');
		expect((await register()).perpetual_sales_total).toBe('135.0000');
		expect((await closure('A')).perpetual_sales_total).toBe('110.0000');
		await closeAgain('112');
		await expectFiled(['A', 115, 3], ['B', 135, 3]);
	});

	it('P8: without any reservation the retry is refused on the till, and the closure stays as it was (#3440)', async () => {
		await refusedOlderClose(10, 20);
		const session = async () => (await storeDB.register_sessions.findOne('A').exec())!;
		const statuses = async () => [(await session()).sync_status, (await closure('A')).sync_status];
		expect(await statuses()).toEqual(['synced', 'pending']);
		await till.remintRegister(userDB);
		refused = null;
		await expect(close('A', '110')).rejects.toThrow('closure_reservation_missing');
		// Held out of the outbox until its closure is rewritten.
		expect(await statuses()).toEqual(['failed', 'pending']);
		expect((await closure('A')).counted).toEqual({ cash: '90' });
		await settle();
		expect(filed).toEqual([]);
	});

	it('P9: with B on file already, A takes the next number and counts once', async () => {
		await refusedOlderClose(10, 20);
		const sent = (await closure('B')).toMutableJSON();
		sessions.set('B', { id: 'B', status: 'closed', counted: sent.counted });
		fileAtStore({ ...sent, ...running(120, 0) });
		const synced = { sync_status: 'synced', sync_next_at: null } as const;
		await (await closure('B')).incrementalPatch({ ...synced, ...running(120, 0) });
		const session = (await storeDB.register_sessions.findOne('B').exec())!;
		await session.incrementalPatch({ ...synced, server_status: 'closed', pending_status: null });
		const options = { storeDB, delivered: sent };
		await till.adoptCounters(userDB, 'site', 'register', storeCounters(), options);
		expect(filed).toMatchObject([{ id: 'B', number: 6 }]);
		await closeAgain();
		expect(filed[1]).toMatchObject({ id: 'A', number: 7 });
		await expectFiled(['B', 120], ['A', 130]);
	});

	it('P10: a lost write of the closure row, then B closed: the late figures of A count once', async () => {
		await refusedOlderClose(10);
		await sell('A', 200, '5', '3');
		refused = null;
		await closeLosingWrite('112');
		await shift(1, 20);
		expect(await register()).toMatchObject(running(135, 3));
		await closeAgain('112');
		await expectFiled(['A', 115, 3], ['B', 135, 3]);
	});

	it('P11: the total of the store rose before B was closed: the row of A follows it', async () => {
		await refusedOlderClose(10);
		await sell('A', 200, '5', '3');
		await close('A', '112');
		await settle();
		expect(filed).toEqual([]);
		const risen = { ...storeCounters(), perpetual_sales_total: '107.0000' };
		await till.adoptCounters(userDB, 'site', 'register', risen, { storeDB });
		expect(await register()).toMatchObject(running(122, 3));
		await shift(1, 20);
		refused = null;
		await close('A', '112');
		// Not settled: the row is about the till before anything is sent.
		expect((await closure('A')).toJSON()).toMatchObject(running(122, 3));
		expect((await closure('B')).toJSON()).toMatchObject(running(142, 3));
		expect(filed).toEqual([]);
	});

	it('P12: two corrections of A in a row: the row of B has both before it is sent', async () => {
		await refusedOlderClose(10, 20);
		await sell('A', 200, '5', '3');
		await close('A', '112');
		await settle();
		await sell('A', 300, '2');
		refused = null;
		await close('A', '114');
		expect((await closure('B')).toJSON()).toMatchObject(running(137, 3));
		await settle();
		await expectFiled(['A', 117, 3], ['B', 137, 3]);
	});

	it('C1: another till closed and filed A first: its count stands, and B follows', async () => {
		await refusedOlderClose(10, 20);
		closedByOther();
		filedByOther();
		await retry();
		expect(filed[0].counted).toEqual({ cash: '105' });
		await expectFiled(['A', 110], ['B', 130]);
	});

	/** A's closure is refused for its count, stays on the till with its figures, and B is filed. */
	async function refusedForItsCount() {
		await refusedOlderClose(10, 20);
		closedByOther();
		await retry();
		// The store has no closure of A yet, so B's total is the floor and B's own period.
		expect(filed).toMatchObject([{ id: 'B', number: 6, ...running(120, 0) }]);
		expect((await closure('B')).sync_status).toBe('synced');
	}
	const expectKept = async () =>
		expect((await closure('A')).toJSON()).toMatchObject({
			sync_status: 'failed',
			sync_error: 'wcpos_closure_counted_mismatch',
			counted: { cash: '110' },
			period_sales_total: '10.0000',
			period_refunds_total: '0.0000',
		});

	it('C2: the other till files A only after this till tried: both are at the store once', async () => {
		await refusedForItsCount();
		await expectKept();
		filedByOther();
		await settle();
		await expectKept();
		expect(filed.map(({ id, counted }) => ({ id, counted }))).toEqual([
			{ id: 'B', counted: { cash: '120' } },
			{ id: 'A', counted: { cash: '105' } },
		]);
	});

	it('C3: the other till never files A: the refused closure stays on this till', async () => {
		await refusedForItsCount();
		await expectKept();
	});
});
