import { of } from 'rxjs';
import {
	addRxPlugin,
	createRevision,
	createRxDatabase,
	flatCloneDocWithMeta,
	now,
	type RxDatabase,
} from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';

import type { StoreDatabase, UserDatabase } from '@wcpos/database';
import { cashMovementsLiteral } from '@wcpos/database/collections/schemas/cash-movements';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';
import { registerSessionsLiteral } from '@wcpos/database/collections/schemas/register-sessions';
import { recordMutationQueueSchema, remoteIdOrNull, remoteKeyFor } from '@wcpos/sync-core';
import { schedulerTaskStateSchema } from '@wcpos/sync-engine/testing';
import { getLogger } from '@wcpos/utils/logger';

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
jest.setTimeout(60_000);

type Row = Record<string, unknown>;
type Cashier = CloseContext & { storeDB: StoreDatabase };
/** A full POST: the till's total, the store's own, if first sent after the first good read. */
type Sent = { id: string; till: Row; store: Row; afterRead: boolean; skipped: boolean };
const money = (amount: number) => amount.toFixed(4);
const refusal = (status: number, code: string) => ({ response: { status, data: { code } } });
const running = (sales: number, refunds: number) => ({
	perpetual_sales_total: money(sales),
	perpetual_refunds_total: money(refunds),
});
const totalsOf = ({ perpetual_sales_total, perpetual_refunds_total }: Row) => ({
	perpetual_sales_total,
	perpetual_refunds_total,
});
const options = () => ({
	name: `inflated${Math.random().toString(36).slice(2)}`,
	storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }),
	localDocuments: true,
	multiInstance: false,
});
const http = { get: jest.fn(), post: jest.fn() };
const LOWERED = "Register running total replaced by the store's";
const info = getLogger(['test']).info as unknown as jest.Mock;
const logged = () => info.mock.calls.filter(([message]) => message === LOWERED);
/** Checks of a sent total over all random histories. */
const seen = { checked: 0, skipped: 0 };
/** Seeded, so a history that ends wrong can be run again (mulberry32). */
function generator(seed: number) {
	let state = seed * 7919;
	const next = () => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
	const upTo = (max: number) => Math.floor(next() * (max + 1));
	return { upTo, pick: <T>(...from: T[]) => from[upTo(from.length - 1)] };
}

describe('a running total left too high by app 2.0.0 to 2.0.7 (#3526)', () => {
	let userDB: UserDatabase;
	let engineDB: RxDatabase;
	let pat: Cashier;
	let sam: Cashier;
	/** The store: its own totals, the last number, its sessions, and each closure it filed. */
	let store: { sales: number; refunds: number; number: number };
	let sessions: Map<string, Row>;
	let filed: Row[];
	let sent: Sent[];
	/** The closures the store refuses, and whose each closure is. */
	let refused: Set<string>;
	let owner: Map<string, Cashier>;
	/** How the store answers a read of the register. */
	let answers: 'full' | 'none' | 'partial' | 'blind' | 'refused';
	/** The next closure POST gets no answer: the store did not get it, or filed it. */
	let lose: 'before' | 'after' | null;
	/** The till runs the new version; another till closed after its first good read. */
	let updated: boolean;
	let elsewhere: boolean;
	const register = async () => (await till.readRegister(userDB))!.sites.site.registers!.register;
	const closure = async (id: string) =>
		(await owner.get(id)!.storeDB.closures.findOne(id).exec())!.toJSON();
	const unsent = { selector: { sync_status: { $in: ['pending' as const, 'failed' as const] } } };
	const unsentOf = (who: Cashier) => who.storeDB.closures.find(unsent).exec();
	const storeTotals = () => running(store.sales, store.refunds);
	function counters() {
		const rest = { last_closure_number: store.number, counters_started_at: '2026-10-01T09:00:00Z' };
		if (answers === 'blind') return rest;
		if (answers === 'partial') return { ...rest, perpetual_sales_total: money(store.sales) };
		return { ...rest, ...storeTotals() };
	}
	async function get(url: string) {
		const [route, id] = url.split('/');
		if (route === 'sessions' && !sessions.has(id)) throw refusal(404, 'wcpos_session_not_found');
		if (route === 'sessions') return { data: { ...sessions.get(id), joined_sessions: [] } };
		if (route !== 'registers') throw new Error(`Unexpected request: ${url}`);
		if (answers === 'none') throw new Error('no answer');
		if (answers === 'refused') throw refusal(403, 'rest_forbidden');
		return { data: { id, counters: counters() } };
	}
	function openAtStore({ opened_at, ...body }: Row) {
		const session = { ...body, opened_at_gmt: opened_at, status: 'open' };
		sessions.set(String(body.id), session);
		return { status: 201, data: { ...session } };
	}
	function moveAtStore(id: string, { status, at, counted }: Row) {
		const moment = status === 'closed' ? 'closed_at_gmt' : 'counting_started_at_gmt';
		sessions.set(id, { ...sessions.get(id), status, counted, [moment]: at });
		return { status: 200, data: { ...sessions.get(id) } };
	}
	async function fileAtStore(body: Row) {
		const id = String(body.id);
		const known = filed.find((row) => row.id === id);
		if (known) return { status: 200, data: { ...known } };
		if (Object.keys(body).length === 1) throw refusal(404, 'wcpos_closure_not_found');
		const sales = store.sales + Number(body.period_sales_total);
		const refunds = store.refunds + Number(body.period_refunds_total);
		const own = running(sales, refunds);
		const [at, other] = [await register(), await unsentOf(owner.get(id) === pat ? sam : pat)];
		sent.push({
			id,
			till: totalsOf(body),
			store: own,
			afterRead: sent.find((row) => row.id === id)?.afterRead ?? (updated && !!at.totals_read),
			// Of another cashier's unsent closures, the till can take out only the one in the reservation.
			skipped: elsewhere || other.some((row) => row.id !== at.closure_reservation?.row.id),
		});
		if (refused.has(id)) throw refusal(403, 'rest_forbidden');
		const lost = lose;
		lose = null;
		if (lost === 'before') throw new Error('no answer');
		store = { sales, refunds, number: Math.max(store.number, Number(body.number)) };
		// The store's own total is the closure's; the figure the till sent is kept beside it.
		filed.push({ ...body, ...own, till: totalsOf(body) });
		if (lost) throw new Error('no answer');
		return { status: 201, data: { ...filed[filed.length - 1] } };
	}
	async function cashier(id: number, name: string): Promise<Cashier> {
		const storeDB: StoreDatabase = await createRxDatabase(options());
		await storeDB.addCollections({
			register_sessions: { schema: registerSessionsLiteral, autoMigrate: false },
			cash_movements: { schema: cashMovementsLiteral, autoMigrate: false },
			closures: { schema: closuresLiteral, autoMigrate: false },
		});
		const site = { populate$: () => of([]) } as unknown as CloseContext['site'];
		const who = { actor: { id: String(id), name }, credentials: { id, display_name: name } };
		const place = { siteUuid: 'site', site, timezone: 'device', registerName: 'Front' };
		return { storeDB, userDB, http, engine: createFakeEngine(engineDB), ...who, ...place };
	}
	beforeEach(async () => {
		store = { sales: 150, refunds: 15, number: 4 };
		[sessions, owner, refused] = [new Map(), new Map(), new Set()];
		[filed, sent, answers, lose] = [[], [], 'full', null];
		[updated, elsewhere] = [false, false];
		info.mockClear();
		http.get.mockReset().mockImplementation(get);
		http.post.mockReset().mockImplementation(async (url: string, body: Row) => {
			const [route, id] = url.split('/');
			if (route === 'closures') return fileAtStore(body);
			return id ? moveAtStore(id, body) : openAtStore(body);
		});
		userDB = await createRxDatabase(options());
		await till.remintRegister(userDB);
		await till.adoptCounters(userDB, 'site', 'register', till.readCounters(counters())!);
		engineDB = await createEngineDatabase(['orders', 'refunds']);
		const recordMutations = { schema: recordMutationQueueSchema };
		const schedulerTaskStates = { schema: schedulerTaskStateSchema };
		await engineDB.addCollections({ recordMutations, schedulerTaskStates });
		[pat, sam] = [await cashier(7, 'Pat'), await cashier(8, 'Sam')];
	});
	afterEach(() =>
		Promise.all([pat.storeDB.remove(), sam.storeDB.remove(), userDB.remove(), engineDB.close()])
	);
	/** Written by hand: the too high total, and later the missing `totals_read`, of a 2.0.7 till. */
	async function rewrite(change: (register: Row) => void) {
		const doc = (await userDB.getLocal<till.RegisterDocument>('register'))!;
		await doc.incrementalModify((data) => {
			const copy = JSON.parse(JSON.stringify(data)) as till.RegisterDocument;
			change(copy.sites.site.registers!.register);
			return copy;
		});
	}
	/** The till says 200/20, and then closes these shifts. */
	async function inflate(...shifts: Parameters<typeof close>[]) {
		await rewrite((found) => Object.assign(found, running(200, 20)));
		for (const shift of shifts) await close(...shift);
	}
	async function update() {
		await rewrite((found) => delete found.totals_read);
		updated = true;
	}
	async function inflateAndUpdate(...shifts: Parameters<typeof close>[]) {
		await inflate(...shifts);
		await update();
	}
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
		const row = { ...keys, sessionId: session_id, payload: tagged };
		await engineDB.collections.refunds.insert({ ...row, sync, local });
	}
	/** One shift of this cashier, from open to closed, with nothing sent. */
	async function close(who: Cashier, id: string, sales: number, refunds: number) {
		const index = owner.size;
		owner.set(id, who);
		const opened_at_gmt = new Date(Date.UTC(2026, 9, 26, 9, index)).toISOString();
		const state = { status: 'open', sync_status: 'pending', sync_attempts: 0 } as const;
		const drawer = { register_id: 'register', expected_float: null, counted_float: '100' };
		const place = { store_id: null, business_day: '2026-10-26' };
		const opened = { opened_at_gmt, opened_by: who.credentials.id };
		await who.storeDB.register_sessions.insert({ id, ...place, ...drawer, ...opened, ...state });
		await sell(id, 100 + index * 10, String(sales), refunds ? String(refunds) : undefined);
		await startCounting(who.storeDB, id);
		await closeRegister(who, id, { counted: { cash: String(100 + sales - refunds) } });
	}
	/** Rounds of a cashier's outbox, each after the wait a failed request asked for. */
	async function outbox(who: Cashier, done = () => false) {
		for (let round = 0; round < 6 && !done(); round++) {
			await who.storeDB.register_sessions.find().incrementalPatch({ sync_next_at: null });
			await who.storeDB.closures.find().incrementalPatch({ sync_next_at: null });
			await drainRegisterSessionQueue({ ...who, scopeId: 'test-scope' });
		}
	}
	/** Sent by the old version with the total it had: the answer is lost, or a refusal. */
	async function sentBefore(who: Cashier, id: string, how: 'before' | 'after' | 'refused') {
		answers = 'refused';
		if (how === 'refused') refused.add(id);
		else lose = how;
		await outbox(who, () => how !== 'refused' && lose === null);
		[answers, lose] = ['full', null];
		expect((await closure(id)).sync_status).toBe(how === 'refused' ? 'failed' : 'pending');
		expect(sent.some((row) => row.id === id)).toBe(true);
	}
	/** A read of the register's totals outside the outbox, as the app does one. */
	async function read(who: Cashier) {
		const options = { storeDB: who.storeDB, asked: till.closuresDelivered('site', 'register') };
		const response = await http.get('registers/register').catch(() => null);
		// A cashier counting blind hands on the number without the totals, as a closure's answer does.
		const given = response?.data.counters;
		const found = answers === 'blind' ? given : till.readCounters(given);
		if (found) await till.adoptCounters(userDB, 'site', 'register', found, options);
	}
	it('I1: with nothing unsent the read takes the store total, and the next closure has it', async () => {
		await inflateAndUpdate();
		await read(pat);
		expect(await register()).toMatchObject(running(150, 15));
		await close(pat, 'A', 7, 1);
		expect(await closure('A')).toMatchObject(running(157, 16));
		await outbox(pat);
		expect(filed).toMatchObject([{ id: 'A', till: running(157, 16), ...running(157, 16) }]);
	});
	it('I2: an unsent closure stays on top of the store total', async () => {
		await inflateAndUpdate([pat, 'A', 7, 1]);
		await outbox(pat);
		expect(filed).toMatchObject([{ id: 'A', till: running(157, 16) }]);
		expect(await register()).toMatchObject(running(157, 16));
	});
	it('I3: a closure refused for good stays on top, the next one is filed without it', async () => {
		await inflate([pat, 'A', 7, 1]);
		await sentBefore(pat, 'A', 'refused');
		await close(pat, 'B', 10, 0);
		await update();
		await outbox(pat);
		expect(filed).toMatchObject([{ id: 'B', till: running(160, 15) }]);
		expect(await register()).toMatchObject(running(167, 16));
	});
	it.each(['I4: NOT at the store', 'I5: at the store'])('%s, after a lost answer', async (row) => {
		await inflate([pat, 'A', 7, 1]);
		await sentBefore(pat, 'A', row.startsWith('I4') ? 'before' : 'after');
		await update();
		await read(pat);
		expect(await register()).toMatchObject(running(207, 21));
		expect((await register()).totals_read).toBeUndefined();
		expect(logged()).toEqual([]);
		await outbox(pat);
		expect(filed).toMatchObject([{ id: 'A', ...running(157, 16) }]);
		if (row.startsWith('I4')) expect(filed[0].till).toEqual(running(157, 16));
		expect(await register()).toMatchObject({ ...running(157, 16), totals_read: true });
		expect(logged()).toHaveLength(1);
	});
	it('I6: a read by a cashier counting blind takes nothing, the next full one does', async () => {
		await inflateAndUpdate();
		answers = 'blind';
		await read(pat);
		expect(await register()).toMatchObject(running(200, 20));
		expect((await register()).totals_read).toBeUndefined();
		answers = 'full';
		await read(pat);
		expect(await register()).toMatchObject(running(150, 15));
	});
	it('I7: nothing is sent or taken until the store gives both totals', async () => {
		await inflateAndUpdate([pat, 'A', 7, 1]);
		for (answers of ['none', 'partial'] as const) {
			await outbox(pat);
			expect(sent).toEqual([]);
			expect(await register()).toMatchObject(running(207, 21));
			expect((await register()).totals_read).toBeUndefined();
		}
		answers = 'full';
		await outbox(pat);
		expect(filed).toMatchObject([{ id: 'A', till: running(157, 16) }]);
		expect(await register()).toMatchObject(running(157, 16));
	});
	it("I8: another cashier's unsent closure stays on top", async () => {
		await inflateAndUpdate([sam, 'A', 7, 1]);
		await read(pat);
		expect(await register()).toMatchObject(running(157, 16));
		expect((await register()).closure_reservation!.row).toMatchObject(running(157, 16));
	});
	it("I9: of another cashier's two only the newest is known, and their outbox makes it good", async () => {
		await inflateAndUpdate([sam, 'A', 7, 1], [sam, 'B', 10, 0]);
		await read(pat);
		expect(await register()).toMatchObject(running(160, 15));
		await outbox(sam);
		expect(filed.map((row) => row.till)).toEqual([running(157, 16), running(167, 16)]);
		expect(await register()).toMatchObject(running(167, 16));
	});
	it('I10: the closure number never goes back', async () => {
		await inflate();
		await rewrite((found) => (found.last_closure_number = 9));
		await update();
		await read(pat);
		expect(await register()).toMatchObject({ last_closure_number: 9, ...running(150, 15) });
	});
	it('I11: after the first read the higher total wins again', async () => {
		await inflateAndUpdate();
		await read(pat);
		const before = totalsOf(await register());
		store = { ...store, sales: 100, refunds: 10 };
		await read(pat);
		expect(await register()).toMatchObject(before);
	});
	it('I12: a right total stays as it was, and nothing is logged', async () => {
		await close(pat, 'A', 7, 1);
		await update();
		await outbox(pat);
		expect(filed).toMatchObject([{ id: 'A', till: running(157, 16) }]);
		expect(await register()).toMatchObject(running(157, 16));
		expect(logged()).toEqual([]);
	});
	it('L1: the replaced total is logged once', async () => {
		await inflateAndUpdate();
		await read(pat);
		await read(pat);
		const before = { sales: '200.0000', refunds: '20.0000' };
		const after = { sales: '150.0000', refunds: '15.0000' };
		expect(logged()).toEqual([[LOWERED, { context: { registerId: 'register', before, after } }]]);
	});
	it('L2: refunds alone that were too high are logged too', async () => {
		await rewrite((found) => (found.perpetual_refunds_total = money(20)));
		await update();
		await read(pat);
		expect(await register()).toMatchObject(running(150, 15));
		const before = { sales: '150.0000', refunds: '20.0000' };
		const after = { sales: '150.0000', refunds: '15.0000' };
		expect(logged()).toEqual([[LOWERED, { context: { registerId: 'register', before, after } }]]);
	});
	// Revert: without the reset in the modifier the row says 200.0000 before.
	it('L3: a write that met a newer one logs the figures of the write that was kept', async () => {
		await inflateAndUpdate();
		// The other write goes to the storage itself: RxDB would queue it behind this one.
		const { originalStorageInstance: storage } = [...userDB.storageInstances].find(
			({ collectionName }) => collectionName === 'plugin-local-documents-'
		)!;
		const write = storage.bulkWrite.bind(storage);
		const writes = jest.spyOn(storage, 'bulkWrite');
		writes.mockImplementationOnce(async (rows, context) => {
			const previous = rows[0].previous!;
			const document = flatCloneDocWithMeta(previous);
			document.data = JSON.parse(JSON.stringify(previous.data));
			document.data.sites.site.registers.register.perpetual_sales_total = money(230);
			document._meta.lwt = now();
			document._rev = createRevision('other', previous);
			expect(await write([{ previous, document }], 'other')).toEqual({ error: [] });
			return write(rows, context);
		});
		await read(pat);
		const answers = await Promise.all(writes.mock.results.map(({ value }) => value));
		const conflict = { documentId: 'register', status: 409 };
		expect(answers).toMatchObject([{ error: [conflict] }, { error: [] }]);
		expect(await register()).toMatchObject(running(150, 15));
		const before = { sales: '230.0000', refunds: '20.0000' };
		const after = { sales: '150.0000', refunds: '15.0000' };
		expect(logged()).toEqual([[LOWERED, { context: { registerId: 'register', before, after } }]]);
	});
	it('L4: a later read that lowers the total is not logged again', async () => {
		await inflateAndUpdate();
		await read(pat);
		expect(logged()).toHaveLength(1);
		await rewrite((found) => Object.assign(found, running(200, 20), { retake_totals: true }));
		await read(pat);
		expect(await register()).toMatchObject(running(150, 15));
		expect(logged()).toHaveLength(1);
	});
	it.each(Array.from({ length: 40 }, (_, index) => index + 1))('R, seed %i', async (seed) => {
		const { upTo, pick } = generator(seed);
		const steps: string[] = [];
		const someone = pick([pat], [pat, sam]);
		async function shift(who: Cashier, how = '') {
			const [id, sales, refunds] = [`C${owner.size + 1}`, 5 + upTo(35), upTo(3)];
			steps.push(`${who.actor.name} closes ${id} ${sales}/${refunds} ${how}`);
			await close(who, id, sales, refunds);
			return id;
		}
		const extra = pick([0, 0], [50, 5], [50, 5], [1 + upTo(99), upTo(20)]);
		steps.push(`too high by ${extra.join('/')}`);
		await rewrite((found) => Object.assign(found, running(150 + extra[0], 15 + extra[1])));
		// Behind a closure that waits, a cashier's next one has not been sent.
		const waiting = new Set<Cashier>();
		for (let count = upTo(3); count > 0; count--) {
			const who = pick(...someone);
			const how = waiting.has(who) ? 'unsent' : pick('unsent', 'refused', 'before', 'after');
			const id = await shift(who, how);
			if (how !== 'refused') waiting.add(who);
			if (how !== 'unsent') await sentBefore(who, id, how);
		}
		await update();
		for (let count = 6 + upTo(6); count > 0; count--) {
			const who = pick(...someone);
			const step = pick('read', 'read', 'outbox', 'closure', 'other till', 'lost answer');
			answers = step === 'read' ? pick('full', 'none', 'partial', 'blind') : 'full';
			lose = step === 'lost answer' ? pick('before', 'after') : null;
			steps.push(`${who.actor.name}: ${step} ${step === 'read' ? answers : (lose ?? '')}`);
			if (step === 'closure') await shift(who);
			else if (step === 'read') await read(who);
			else if (step === 'outbox') await outbox(who);
			else if (step === 'lost answer') await outbox(who, () => lose === null);
			else {
				const { sales, refunds, number } = store;
				store = { sales: sales + 1 + upTo(8), refunds: refunds + upTo(2), number: number + 1 };
				elsewhere ||= !!(await register()).totals_read;
			}
		}
		[answers, lose] = ['full', null];
		refused.clear();
		for (const who of [pat, sam, pat, sam]) {
			for (const { id, sync_status, counted } of await unsentOf(who))
				if (sync_status === 'failed')
					await closeRegister(who, id, { counted: { cash: counted.cash } });
			await outbox(who);
		}
		await read(pat);
		const after = sent.filter(({ afterRead }) => afterRead);
		const checked = after.filter(({ skipped }) => !skipped);
		seen.checked += checked.length;
		seen.skipped += after.length - checked.length;
		expect({
			history: { seed, steps },
			till: totalsOf(await register()),
			filed: filed.map(({ id }) => id).sort(),
			unsent: [...(await unsentOf(pat)), ...(await unsentOf(sam))].map(({ id }) => id),
			sent: checked.map((row) => ({ id: row.id, ...row.till })),
		}).toEqual({
			history: { seed, steps },
			till: storeTotals(),
			filed: [...owner.keys()].sort(),
			unsent: [],
			sent: checked.map((row) => ({ id: row.id, ...row.store })),
		});
	});
	it('R: the histories did check the totals sent', () => {
		expect(seen.checked).toBeGreaterThan(40);
	});
});
