import { filter, firstValueFrom, of, type Subscription, timeout } from 'rxjs';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { addRxPlugin, createRxDatabase, type RxCollectionCreator, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';

import { getLogger } from '@wcpos/utils/logger';
import { backoffMs } from '@wcpos/utils/outbox-backoff';
import type {
	CashMovementRow,
	ClosureDocument,
	ClosureRow,
	RegisterSessionRow,
	StoreDatabase,
	UserDatabase,
} from '@wcpos/database';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';
import { registerSessionsLiteral } from '@wcpos/database/collections/schemas/register-sessions';
import { cashMovementsLiteral } from '@wcpos/database/collections/schemas/cash-movements';
import { joinedSessions, readRegister } from '@wcpos/query/register-session';
import { recordMutationQueueSchema } from '@wcpos/sync-core';
import { createFakeWriteServer } from '@wcpos/sync-core/testing';
import {
	createEngineHarness,
	engineSyncCollectionCreators,
	schedulerTaskStateSchema,
} from '@wcpos/sync-engine/testing';

import { type CloseContext, closeRegister } from '../../src/register-session/close';
import { waitingMark } from '../../src/register-session/closure-wait';
import { claimRoute, deferEntry } from '../../src/store-local/money-commands';
import { resetCashierCollections } from '../../src/cashier-reset';
import {
	backToSelling,
	closeSession,
	findHeldCloses,
	openSession,
	pending,
	readCurrentSession,
	recordApproval,
	recordClosurePrint,
	recordMovement,
	recoverClosureReservation,
	requeueClose,
	retryMovement,
	setAsideSession,
	startCounting,
	voidMovement,
	writeClosure,
} from '../../src/register-session/session-store';
import {
	currentSession,
	SESSION_JOINED,
	SESSION_SET_ASIDE,
	sessionJoined,
	sessionUnreachable,
} from '../../src/register-session/drawer-rules';
import {
	adoptCounters,
	closuresDelivered,
	isoGmt,
	markReservationDelivered,
	readLiveSession,
	recordLiveSession,
	type RegisterCounters,
	type RegisterDocument,
	remintRegister,
	reviseClosureReservation,
} from '../../src/register-session/register-document';
import {
	adoptSessionRow,
	drainRegisterSessionQueue,
	type ServerMovementRow,
	sessionAlreadyOpen,
	sessionRestored,
} from '../../src/register-session/queue';
import { observeRegisterDrawer } from '../../src/register-session/drawer';
import { createEngineDatabase, createFakeEngine, engineOrder } from '../../src/testing';
import { refreshSessions } from '../../src/register-session/refresh';
import { deriveDrawerTerms } from '../../src/register-session/expected';
import { reversalsInFlight } from '../../src/register-session/reversal-claims';
import stuckTill from './__fixtures__/stuck-two-offline-2.0.json';

setPremiumFlag();
addRxPlugin(RxDBLocalDocumentsPlugin);
let db: StoreDatabase;
let userDB: UserDatabase;
const http = { post: jest.fn(), get: jest.fn() };
const logger = jest.mocked(getLogger(['wcpos', 'registerSession']));
/** A store with nothing in the register's totals: a closure leaves only once they are read (#4420). */
const counters = {
	last_closure_number: 0,
	perpetual_sales_total: '0',
	perpetual_refunds_total: '0',
};
beforeEach(async () => {
	jest.clearAllMocks();
	http.post.mockReset();
	http.get
		.mockReset()
		.mockImplementation(async (url) =>
			url === 'registers/register' ? { data: { counters } } : undefined
		);
	db = await createRxDatabase({
		name: `queue${Math.random().toString(36).slice(2)}`,
		storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }),
		localDocuments: true,
		multiInstance: false,
	});
	userDB = await createRxDatabase({
		name: `queueuser${Math.random().toString(36).slice(2)}`,
		storage: getRxStorageMemory(),
		localDocuments: true,
		multiInstance: false,
	});
	await remintRegister(userDB);
	await db.addCollections({
		closures: { schema: closuresLiteral, autoMigrate: false },
		register_sessions: { schema: registerSessionsLiteral, autoMigrate: false },
		cash_movements: { schema: cashMovementsLiteral, autoMigrate: false },
	});
});
afterEach(async () => {
	await db.remove();
	await userDB.remove();
});
const open = (countedFloat = '100') =>
	openSession(db, {
		registerId: 'register',
		expectedFloat: null,
		countedFloat,
		openedBy: 7,
		businessDay: { year: 2026, month: 9, day: 16 },
	});
/** The closure `closeRegister` writes before its close may leave (#3289), from the recorded count. */
async function seedClosure(id: string) {
	const session = (await db.register_sessions.findOne(id).exec())!.toJSON(true);
	const { cash = '0', ...otherTenders } = (session.counted ?? {}) as Record<string, string>;
	await writeClosure({
		storeDB: db,
		userDB,
		siteUuid: 'site',
		session,
		counted: cash,
		otherTenders,
		movements: [],
		orders: [],
	});
}
const drain = (storeDB = { collections: db.collections }) =>
	drainRegisterSessionQueue({
		storeDB,
		userDB,
		siteUuid: 'site',
		engine: { active: () => null },
		scopeId: null,
		http,
	});
it('acknowledges a create, never resends it, and shares the in-flight drain', async () => {
	const alreadyOpen = jest.fn();
	const subscription = sessionAlreadyOpen.subscribe(alreadyOpen);
	const row = await open();
	http.post.mockResolvedValue({ status: 201, data: { ...row.toJSON(), status: 'open' } });
	const { replacement } = await db.addCollections({
		replacement: { schema: registerSessionsLiteral, autoMigrate: false },
	});
	const storeDB = { collections: { ...db.collections } };
	const first = drain();
	// Handles share a flight only while they resolve to the same collection.
	expect(drain(storeDB)).toBe(first);
	storeDB.collections.register_sessions = replacement;
	const next = drain(storeDB);
	expect(next).not.toBe(first);
	expect(drain(storeDB)).toBe(next);
	await Promise.all([first, next]);
	expect(row.getLatest().sync_status).toBe('synced');
	await drain();
	subscription.unsubscribe();
	expect(alreadyOpen).not.toHaveBeenCalled();
	expect(http.post).toHaveBeenCalledTimes(1);
	expect(http.post).toHaveBeenCalledWith(
		'sessions',
		// Revert: omit business_day from the session-create POST.
		expect.objectContaining({
			id: row.id,
			opened_at: row.opened_at_gmt,
			business_day: '2026-09-16',
		})
	);
});
// #3251: the server serves `YYYY-MM-DD HH:MM:SS`, and POST closures refuses it as `opened_at`.
it('rewrites only the server space form of a GMT time as ISO', () => {
	expect(isoGmt('2026-09-16 09:05:07')).toBe('2026-09-16T09:05:07.000Z');
	expect(isoGmt('2026-09-16T09:05:07.123Z')).toBe('2026-09-16T09:05:07.123Z');
	expect(isoGmt('2026-09-16T09:05:07Z')).toBe('2026-09-16T09:05:07Z');
});
it('stores the ISO opening time when a create is acknowledged with the server form', async () => {
	const row = await open();
	http.post.mockResolvedValue({
		status: 201,
		data: { ...row.toJSON(), status: 'open', opened_at_gmt: '2026-09-16 09:05:07' },
	});
	await drain();
	expect(row.getLatest().opened_at_gmt).toBe('2026-09-16T09:05:07.000Z');
});
it('marks a losing create failed and adopts the server session', async () => {
	const alreadyOpen = jest.fn();
	const subscription = sessionAlreadyOpen.subscribe(alreadyOpen);
	const row = await open('50');
	http.post.mockRejectedValue({
		response: {
			status: 409,
			data: { code: 'wcpos_session_already_open', data: { session_id: 'winner' } },
		},
	});
	http.get.mockResolvedValue({
		data: {
			...row.toJSON(),
			id: 'winner',
			status: 'open',
			counted_float: '100.0000',
			created_at_gmt: '2026-09-18 10:31:06',
			movements: [],
			sales_count: 0,
		},
	});
	await drain();
	subscription.unsubscribe();
	expect(alreadyOpen).toHaveBeenCalledTimes(1);
	expect(alreadyOpen).toHaveBeenCalledWith({
		sessionId: 'winner',
		registerId: 'register',
		countedFloat: '100.0000',
		joined: false,
		refused: { id: row.id, opened_at_gmt: row.opened_at_gmt },
	});
	expect(row.getLatest().sync_status).toBe('failed');
	const adopted = (await db.register_sessions.findOne('winner').exec())?.toJSON();
	expect(adopted).toMatchObject({ sync_status: 'synced', server_status: 'open' });
	expect(adopted).not.toHaveProperty('created_at_gmt');
	expect(logger.info).toHaveBeenCalledWith(
		'Register session adopted',
		expect.objectContaining({
			// Its own operationId: two adoptions in one drain must stay two rows.
			terminal: { operationId: 'winner' },
			context: { type: 'register.session-adopted', sessionId: 'winner', registerId: 'register' },
		})
	);
	expect(logger.info.mock.calls[0][1]).not.toHaveProperty('actor');
	// The lost race is recovered, not refused: no "refused upload" title on its failure row.
	const failures = [
		...logger.debug.mock.calls,
		...logger.warn.mock.calls,
		...logger.error.mock.calls,
	];
	expect(failures).toHaveLength(1);
	expect(failures[0][1]?.terminal).toMatchObject({ outcome: 'recovered' });
	expect(failures[0][1]?.context).not.toHaveProperty('type');
});
async function refusedOpen(joined: boolean) {
	const row = await open('50');
	const refused = { id: row.id, opened_at_gmt: row.opened_at_gmt };
	const winner = { ...row.toJSON(), id: 'B', counted_float: '100' };
	const movement = await recordMovement(db, {
		sessionId: row.id,
		type: 'paid_in',
		amount: '10',
		reason: '',
		actor: 7,
	});
	const data = { status: 409, session_id: 'B', ...(joined && { joined }) };
	http.post
		.mockRejectedValueOnce({
			response: { status: 409, data: { code: 'wcpos_session_already_open', data } },
		})
		.mockResolvedValue({ data: serverMovementRow(movement.toJSON()) });
	http.get.mockResolvedValue({ data: winner });
	const event = jest.fn();
	const subscription = sessionAlreadyOpen.subscribe(event);
	await drain();
	subscription.unsubscribe();
	return { row, movement, refused, winner, event };
}

it('Q1, Q4: posts the joined movement under the refused id and announces the join', async () => {
	const { row, movement, refused, event } = await refusedOpen(true);
	expect(row.getLatest()).toMatchObject({ sync_status: 'failed', sync_error: SESSION_JOINED });
	expect(sessionJoined(row.getLatest())).toBe(true);
	expect(event).toHaveBeenCalledWith({
		sessionId: 'B',
		registerId: 'register',
		countedFloat: '100',
		joined: true,
		refused,
	});
	expect(http.post).toHaveBeenCalledWith(
		'movements',
		expect.objectContaining({
			id: movement.id,
			session_id: row.id,
		})
	);
	expect(movement.getLatest().sync_status).toBe('synced');
});

it('Q2, Q4: without joined the refused movement fails and the event says false', async () => {
	const { row, movement, refused, event } = await refusedOpen(false);
	expect(sessionJoined(row.getLatest())).toBe(false);
	expect(event).toHaveBeenCalledWith(expect.objectContaining({ joined: false, refused }));
	expect(http.post).toHaveBeenCalledTimes(1);
	expect(movement.getLatest()).toMatchObject({
		sync_status: 'failed',
		sync_error: 'wcpos_session_already_open',
	});
});

it('Q3: a closure waits for its joined movement by id and sends once it syncs', async () => {
	const { session, row } = await closure();
	await session.incrementalPatch({
		sync_status: 'synced',
		server_status: 'closed',
		pending_status: null,
	});
	const movement = await recordMovement(db, {
		sessionId: 'A',
		type: 'paid_out',
		amount: '5',
		reason: '',
		actor: 7,
	});
	await row.incrementalPatch({ movement_ids: [movement.id] });
	await drain();
	expect(http.post).not.toHaveBeenCalled();
	await movement.incrementalPatch({ sync_status: 'synced' });
	http.post.mockResolvedValue({ data: row.getLatest().toJSON() });
	await drain();
	await drain();
	expect(http.post.mock.calls.map(([url]) => url)).toEqual(['closures']);
	expect(row.getLatest().sync_status).toBe('synced');
});

const cashInA = () =>
	recordMovement(db, { sessionId: 'A', type: 'paid_in', amount: '5', reason: '', actor: 7 });

it('N6: B’s close waits for the joined cash its closure names', async () => {
	const { session, row } = await closure();
	await db.register_sessions.insert({
		...session.toMutableJSON(),
		id: 'A',
		status: 'open',
		server_status: null,
		pending_status: null,
		sync_status: 'failed',
		sync_error: SESSION_JOINED,
	});
	const movement = await cashInA();
	await row.incrementalPatch({ movement_ids: [movement.id] });
	http.post.mockImplementation(async (url, body) => ({
		data:
			url === 'movements'
				? serverMovementRow(movement.toJSON())
				: url === 'closures'
					? row.getLatest().toJSON()
					: { ...session.toJSON(), status: body.status },
	}));
	await drain();
	expect(http.post.mock.calls).toEqual([
		['movements', expect.objectContaining({ id: movement.id, session_id: 'A' })],
	]);
	await drain();
	const status = `sessions/${session.id}/status`;
	expect(http.post.mock.calls.slice(1)).toEqual([
		[status, expect.objectContaining({ status: 'counting' })],
		[status, expect.objectContaining({ status: 'closed' })],
		['closures', expect.objectContaining({ id: row.id })],
	]);
});

it('N7: a till without the joined session voids its cash, then sends the closure', async () => {
	const { session, row } = await closure();
	await session.incrementalPatch({
		sync_status: 'synced',
		server_status: 'closed',
		pending_status: null,
	});
	const target = await cashInA();
	await target.incrementalPatch({ sync_status: 'synced' });
	const reversal = await voidMovement(db, target.id, 7);
	await row.incrementalPatch({ movement_ids: [target.id, reversal.id] });
	http.post.mockImplementation(async (url) => ({
		data: url === 'movements' ? serverMovementRow(reversal.toJSON()) : row.getLatest().toJSON(),
	}));
	await drain();
	expect(http.post.mock.calls[0]).toEqual([
		'movements',
		expect.objectContaining({ id: reversal.id, session_id: 'A', voids: target.id }),
	]);
	expect(reversal.getLatest().sync_status).toBe('synced');
	await drain();
	expect(http.post.mock.calls.map(([url]) => url)).toEqual(['movements', 'closures']);
	expect(row.getLatest().sync_status).toBe('synced');
});

it('N8, N9: without the joined session its cash stays pending and a void waits for it', async () => {
	const target = await cashInA();
	const reversal = await voidMovement(db, target.id, 7);
	await drain();
	expect(http.post).not.toHaveBeenCalled();
	expect(target.getLatest()).toMatchObject({ sync_status: 'pending', sync_attempts: 0 });
	expect(reversal.getLatest()).toMatchObject({ sync_status: 'pending', sync_attempts: 0 });
	await target.incrementalPatch({ sync_status: 'failed', sync_error: 'movement_refused' });
	await drain();
	expect(http.post).not.toHaveBeenCalled();
	expect(reversal.getLatest()).toMatchObject({
		sync_status: 'failed',
		sync_error: 'movement_refused',
	});
});

it('Q5: refreshing B keeps the refused till on B and emits only changed joins', async () => {
	const { row, winner, refused } = await refusedOpen(true);
	const changes = jest.fn();
	const subscription = joinedSessions.subscribe(changes);
	http.get.mockImplementation(async (url) => ({
		data: url === 'sessions' ? [winner] : { ...winner, joined_sessions: [refused] },
	}));
	for (let i = 0; i < 2; i++) {
		await refreshSessions({ registerId: 'register', storeDB: db, http });
		const active = await db.register_sessions.find().exec();
		expect(currentSession({ active, closed: [] }, [])?.id).toBe('B');
		expect(row.getLatest()).toMatchObject({ sync_status: 'failed', sync_error: SESSION_JOINED });
		expect(joinedSessions.value.get('B')).toEqual([refused]);
	}
	subscription.unsubscribe();
	expect(changes).toHaveBeenCalledTimes(2);
});

it.each([{ malformed: [null] }, { malformed: [{ id: 'A' }] }])(
	'F7: a refresh with a joined list %j keeps the last good one',
	async ({ malformed }) => {
		const { winner, refused } = await refusedOpen(true);
		let joined_sessions: unknown = [refused];
		http.get.mockImplementation(async (url) => ({
			data: url === 'sessions' ? [winner] : { ...winner, joined_sessions },
		}));
		const refresh = () => refreshSessions({ registerId: 'register', storeDB: db, http });
		await refresh();
		joined_sessions = malformed;
		const failure = await refresh().catch((error: Error) => error.message);
		expect(joinedSessions.value.get('B')).toEqual([refused]);
		expect(failure).toContain('joined_sessions');
		joinedSessions.next(new Map());
	}
);

describe('a till refused before it knew the refusal was a join', () => {
	afterEach(() => joinedSessions.next(new Map()));
	const plain = 'wcpos_session_already_open';
	/** The next cycle: refresh, then send. */
	async function nextCycle(winner: object, joined_sessions: object[]) {
		http.get.mockImplementation(async (url) => ({
			data: url === 'sessions' ? [winner] : { ...winner, joined_sessions },
		}));
		http.post.mockReset().mockImplementation(async (_url, { id }) => ({
			data: serverMovementRow((await db.cash_movements.findOne(id).exec())!.toJSON()),
		}));
		await refreshSessions({ registerId: 'register', storeDB: db, http });
		expect(http.post).not.toHaveBeenCalled();
		await drain();
	}

	it('T14: sends its paid-in once a refresh says it is joined', async () => {
		const { row, movement, winner, refused } = await refusedOpen(false);
		expect(movement.getLatest()).toMatchObject({ sync_status: 'failed', sync_error: plain });
		await nextCycle(winner, [refused]);
		expect(row.getLatest().toJSON()).toMatchObject({
			sync_status: 'failed',
			sync_error: SESSION_JOINED,
		});
		expect(http.post.mock.calls).toEqual([
			['movements', expect.objectContaining({ id: movement.id, session_id: row.id })],
		]);
		expect(movement.getLatest().sync_status).toBe('synced');
	});

	it('T14: sends its paid-in before the void of it', async () => {
		const { row, movement, winner, refused } = await refusedOpen(false);
		const reversal = await voidMovement(db, movement.id, 7);
		// The outbox sends in order of time, and here both can fall in one millisecond.
		const later = new Date(Date.parse(movement.created_at_gmt) + 1000).toISOString();
		await reversal.incrementalPatch({ created_at_gmt: later });
		await drain();
		expect(reversal.getLatest()).toMatchObject({ sync_status: 'failed', sync_error: plain });
		await nextCycle(winner, [refused]);
		expect(http.post.mock.calls).toEqual([
			['movements', expect.objectContaining({ id: movement.id, session_id: row.id })],
			['movements', expect.objectContaining({ id: reversal.id, voids: movement.id })],
		]);
		expect(movement.getLatest()).toMatchObject({ sync_status: 'synced', voided_by: reversal.id });
		expect(reversal.getLatest().sync_status).toBe('synced');
	});

	it.each([
		['is not joined', {}, plain, false],
		['was refused for another reason', { sync_error: 'rest_forbidden' }, plain, true],
		['holds cash refused for another reason', {}, 'movement_refused', true],
	])('T15: cash of a session that %s stays failed', async (_, patch, sync_error, joined) => {
		const { row, movement, winner, refused } = await refusedOpen(false);
		await row.incrementalPatch(patch);
		await movement.incrementalPatch({ sync_error });
		await nextCycle(winner, joined ? [refused] : []);
		expect(http.post).not.toHaveBeenCalled();
		expect(row.getLatest().sync_status).toBe('failed');
		expect(movement.getLatest().toJSON()).toMatchObject({ sync_status: 'failed', sync_error });
	});

	it('T15: cash of a session that is closed here is sent once a refresh says it is joined', async () => {
		const { row, movement, winner, refused } = await refusedOpen(false);
		await row.incrementalPatch({ status: 'closed' });
		await nextCycle(winner, [refused]);
		expect(row.getLatest().toJSON()).toMatchObject({
			sync_status: 'failed',
			sync_error: SESSION_JOINED,
		});
		expect(http.post.mock.calls).toEqual([
			['movements', expect.objectContaining({ id: movement.id, session_id: row.id, amount: '10' })],
		]);
		expect(movement.getLatest().sync_status).toBe('synced');
	});
});

it('does not announce a winning session that closed before it was fetched', async () => {
	const row = await open();
	http.post.mockRejectedValue({
		response: {
			status: 409,
			data: { code: 'wcpos_session_already_open', data: { session_id: 'winner' } },
		},
	});
	http.get.mockResolvedValue({ data: { ...row.toJSON(), id: 'winner', status: 'closed' } });
	const alreadyOpen = jest.fn();
	const subscription = sessionAlreadyOpen.subscribe(alreadyOpen);
	await drain();
	subscription.unsubscribe();
	expect(http.get).toHaveBeenCalledWith('sessions/winner');
	expect(alreadyOpen).not.toHaveBeenCalled();
});
it('backs off a 5xx without posting dependent movements', async () => {
	const row = await open();
	const movement = await recordMovement(db, {
		sessionId: row.id,
		type: 'paid_out',
		amount: '5',
		reason: 'Milk',
		actor: 7,
	});
	http.post.mockRejectedValue({ response: { status: 503 } });
	await drain();
	expect(row.getLatest()).toMatchObject({ sync_status: 'pending', sync_attempts: 1 });
	expect(row.getLatest().sync_next_at).toBeGreaterThan(Date.now());
	expect(movement.getLatest().sync_attempts).toBe(0);
	expect(http.post).toHaveBeenCalledTimes(1);
});
it('sends movements after create but before a deferred counting transition', async () => {
	const row = await open();
	await row.incrementalPatch({ server_expected: { cash: '100' } });
	const movement = await recordMovement(db, {
		sessionId: row.id,
		type: 'paid_out',
		amount: '5',
		reason: 'Milk',
		actor: 7,
	});
	await startCounting(db, row.id);
	http.post.mockImplementation(async (url, body) => ({
		data:
			url === 'movements'
				? { ...movement.toJSON() }
				: { ...row.getLatest().toJSON(), status: url === 'sessions' ? 'open' : body.status },
	}));
	await drain();
	expect(http.post.mock.calls.map(([url]) => url)).toEqual(['sessions', 'movements']);
	expect(logger.info).toHaveBeenCalledWith(
		'Register cash movement accepted',
		expect.objectContaining({
			context: expect.objectContaining({
				type: 'register.movement-accepted',
				sessionId: row.id,
				registerId: 'register',
				movementId: movement.id,
				amount: '5',
				movementType: 'paid_out',
			}),
		})
	);
	expect(logger.info.mock.calls[0][1]).not.toHaveProperty('actor');
	expect(row.getLatest().toJSON()).toMatchObject({
		status: 'counting',
		pending_status: 'counting',
	});
	await drain();
	expect(http.post.mock.calls[2][0]).toBe(`sessions/${row.id}/status`);
	expect(row.getLatest()).toMatchObject({ sync_status: 'synced', pending_status: null });
	expect(row.getLatest().server_expected).toEqual({ cash: '100' });
	http.get.mockResolvedValueOnce({ data: [row.getLatest().toJSON()] }).mockResolvedValueOnce({
		data: { ...row.getLatest().toJSON(), expected: { cash: '95' }, sales_count: 0, movements: [] },
		headers: { date: 'Tue, 15 Sep 2026 10:00:05 GMT' },
	});
	await refreshSessions({
		registerId: 'register',
		http,

		storeDB: db,
	});
	const refreshed = row.getLatest().toJSON();
	expect(refreshed).toMatchObject({
		server_expected: { cash: '95' },
		server_expected_at: expect.any(String),
	});
});
/** The server's session table (`Register_Session_Store::schema_sql`): what the list route serves. */
const SERVER_SESSION_COLUMNS = [
	'id',
	'register_id',
	'store_id',
	'status',
	'business_day',
	'opened_at_gmt',
	'opened_by',
	'expected_float',
	'counted_float',
	'opening_variance',
	'counting_started_at_gmt',
	'closed_at_gmt',
	'closed_by',
	'approved_by',
	'approved_counted',
	'counted',
	'closure_id',
] as const;
const serverListRow = (local: Record<string, unknown>) => ({
	...Object.fromEntries(SERVER_SESSION_COLUMNS.map((key) => [key, local[key] ?? null])),
	created_at_gmt: local.opened_at_gmt,
});
const serverTerms = (cashSales: string) => ({
	float: '100.0000',
	cash_sales: { amount: cashSales, count: 2 },
	paid_in: [{ amount: '5.0000', reason: null }],
	paid_out: { amount: '5.0000', count: 1, note: 'milk' },
	cash_refunds: { amount: '0.0000', count: 0 },
	no_sales: 0,
	voids: 0,
});
const anchor = {
	server_expected: { cash: '679' },
	server_terms: serverTerms('579.0000'),
	server_expected_at: '2026-10-18T09:00:00.000Z',
	server_ledger_row_ids: ['row-1'],
	server_movement_ids: ['movement-1'],
};
it('keeps the server anchor through the list adoption while the detail read is in flight', async () => {
	const row = await open();
	http.post.mockResolvedValue({ data: { ...row.toJSON(), status: 'open' } });
	await drain();
	// Device-only columns the server never serves must survive the list adoption as well.
	await row.getLatest().incrementalPatch({ ...anchor, approval_required: true });
	const listRow = serverListRow(row.getLatest().toJSON());
	let betweenReads: Record<string, unknown> | undefined;
	http.get.mockImplementation(async (url: string) => {
		if (url === 'sessions') return { data: [listRow] };
		// The list adoption has landed; this is the window the till strip renders.
		betweenReads = row.getLatest().toJSON();
		return {
			data: {
				...listRow,
				expected: { cash: '679' },
				terms: serverTerms('580.0000'),
				as_of_gmt: '2026-10-18T09:05:00Z',
				movements: [],
			},
		};
	});
	await refreshSessions({ registerId: 'register', http, storeDB: db });
	expect(betweenReads).toMatchObject({ ...anchor, approval_required: true });
	expect(row.getLatest().toJSON()).toMatchObject({
		server_expected: { cash: '679' },
		server_terms: serverTerms('580.0000'),
		server_expected_at: '2026-10-18T09:05:00.000Z',
		server_movement_ids: [],
		approval_required: true,
		sync_status: 'synced',
	});
});
it('adopts and derives a partial terms block rather than refusing the session', async () => {
	const row = await open();
	http.post.mockResolvedValue({ data: { ...row.toJSON(), status: 'open' } });
	await drain();
	const listRow = serverListRow(row.getLatest().toJSON());
	const partial = { float: '100.0000', cash_sales: { amount: '579.0000', count: 3 } };
	http.get.mockImplementation(async (url: string) =>
		url === 'sessions'
			? { data: [listRow] }
			: {
					data: {
						...listRow,
						expected: { cash: '679.0000' },
						terms: partial,
						as_of_gmt: '2026-10-18T09:05:00Z',
						movements: [],
					},
				}
	);
	await refreshSessions({ registerId: 'register', http, storeDB: db });
	const session = row.getLatest().toJSON();
	expect(session).toMatchObject({ server_expected: { cash: '679.0000' }, server_terms: partial });
	expect(
		deriveDrawerTerms({ session, movements: [], ledgerRowsBySession: [] }, () => false)
	).toEqual({
		float: '100.0000',
		cashSales: { amount: '579.0000', count: 3 },
		paidIn: [],
		paidOut: { amount: '0.0000', count: 0, note: undefined },
		cashRefunds: { amount: '0.0000', count: 0 },
		cashCorrections: '0.0000',
		noSales: 0,
		voids: 0,
		expected: '679.0000',
	});
});
it('keeps a cashier transition that lands while the list row is being adopted', async () => {
	const row = await open();
	http.post.mockResolvedValue({ data: { ...row.toJSON(), status: 'open' } });
	await drain();
	await row.getLatest().incrementalPatch(anchor);
	const listRow = serverListRow(row.getLatest().toJSON());
	http.get.mockImplementation(async (url: string) => {
		if (url !== 'sessions')
			return { data: { ...listRow, expected: { cash: '679' }, movements: [] } };
		// Queued, not awaited: it lands between the adoption's read of the row and its write.
		void row.getLatest().incrementalPatch({
			status: 'counting',
			pending_status: 'counting',
			sync_status: 'pending',
			status_at: '2026-10-18T09:01:00.000Z',
		});
		return { data: [listRow] };
	});
	await refreshSessions({ registerId: 'register', http, storeDB: db });
	expect(row.getLatest().toJSON()).toMatchObject({
		...anchor,
		status: 'counting',
		pending_status: 'counting',
		sync_status: 'pending',
	});
});
it('never reopens a closed session that has its closure from a stale list snapshot', async () => {
	const row = await open();
	http.post.mockResolvedValue({ data: { ...row.toJSON(), status: 'open' } });
	await drain();
	const stale = serverListRow(row.getLatest().toJSON());
	await row.getLatest().incrementalPatch({
		status: 'closed',
		server_status: 'closed',
		closure_id: 'closure',
		closed_at_gmt: '2026-10-18T09:05:00.000Z',
	});
	http.get.mockImplementation(async (url: string) => ({
		data: url === 'sessions' ? [stale] : stale,
	}));
	await refreshSessions({ registerId: 'register', http, storeDB: db });
	expect(row.getLatest().toJSON()).toMatchObject({ status: 'closed', closure_id: 'closure' });
});
it('a refused close is recovered from the server row: the session reopens at counting', async () => {
	const row = await open();
	http.post.mockResolvedValue({ data: { ...row.toJSON(), status: 'open' } });
	await drain();
	await row.getLatest().incrementalPatch({
		status: 'closed',
		closure_id: row.id,
		sync_status: 'failed',
		sync_error: 'wcpos_session_transition_refused',
	});
	const reopened = serverListRow({ ...row.getLatest().toJSON(), status: 'counting' });
	http.get.mockImplementation(async (url: string) => ({
		data: url === 'sessions' ? [reopened] : reopened,
	}));
	await refreshSessions({ registerId: 'register', http, storeDB: db });
	expect(row.getLatest().toJSON()).toMatchObject({ status: 'counting' });
});
/** A movement as `Cash_Movement_Store` serves it: `SELECT *`, the cashier under `actor`. */
const serverMovementRow = (
	local: CashMovementRow,
	server: Partial<Pick<ServerMovementRow, 'voided_by'>> = {}
): ServerMovementRow => ({
	id: local.id,
	session_id: local.session_id,
	type: local.type,
	amount: local.amount,
	reason: local.reason,
	actor: local.created_by ?? 0,
	voids: local.voids ?? null,
	// The server knows nothing of a void this device has not posted yet.
	voided_by: server.voided_by ?? null,
	created_at_gmt: local.created_at_gmt,
});
it.each(['acknowledgement', 'refresh'])('keeps withheld local cash fields on %s', async (path) => {
	const row = await open();
	await row.incrementalPatch({ expected_float: '90', opening_variance: '10' });
	const movement = await recordMovement(db, {
		sessionId: row.id,
		type: 'paid_in',
		amount: '5',
		reason: 'Float',
		actor: 7,
	});
	const sessionRow: Record<string, unknown> = serverListRow(row.getLatest().toJSON());
	for (const key of ['counted_float', 'expected_float', 'opening_variance']) delete sessionRow[key];
	const movementRow = serverMovementRow(movement.toJSON());
	delete movementRow.amount;
	delete movementRow.reason;
	if (path === 'acknowledgement') {
		delete sessionRow.created_at_gmt;
		http.post.mockImplementation(async (url) => ({
			data: url === 'movements' ? movementRow : sessionRow,
		}));
		await drain();
	} else {
		await row.getLatest().incrementalPatch({ sync_status: 'synced' });
		await movement.incrementalPatch({ sync_status: 'synced' });
		http.get.mockResolvedValueOnce({ data: [sessionRow] }).mockResolvedValueOnce({
			data: { ...sessionRow, movements: [movementRow] },
		});
		await refreshSessions({ registerId: 'register', http, storeDB: db });
	}
	expect(row.getLatest().toJSON()).toMatchObject({
		counted_float: '100',
		expected_float: '90',
		opening_variance: '10',
		sync_status: 'synced',
	});
	expect(movement.getLatest().toJSON()).toMatchObject({
		amount: '5',
		reason: 'Float',
		sync_status: 'synced',
	});
});
it('reports a numeric server amount as a local write failure, not a delivery retry', async () => {
	const session = await open();
	await session.incrementalPatch({ server_status: 'open', sync_status: 'synced' });
	const movement = await recordMovement(db, {
		sessionId: session.id,
		type: 'paid_in',
		amount: '20',
		reason: 'Bread money',
		actor: 7,
	});
	http.post.mockResolvedValueOnce({
		data: { ...serverMovementRow(movement.toJSON()), amount: 42 },
	});
	await drain();
	const calls = [...logger.debug.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls];
	expect(calls).toHaveLength(1);
	expect(calls[0][1]?.context).toMatchObject({ endpoint: 'movements', movementId: movement.id });
	expect(calls[0][1]?.context).not.toHaveProperty('type');
	expect(logger.info).not.toHaveBeenCalledWith(
		'Register cash movement accepted',
		expect.anything()
	);
	expect(movement.getLatest().amount).toBe('20');
});
it.each(['acknowledgement', 'refresh'])(
	'keeps local counted_float when null on %s',
	async (path) => {
		const row = await open();
		const sessionRow: Record<string, unknown> = {
			...serverListRow(row.toJSON()),
			counted_float: null,
		};
		if (path === 'acknowledgement') {
			delete sessionRow.created_at_gmt;
			http.post.mockResolvedValue({ data: sessionRow });
			await drain();
		} else {
			await row.incrementalPatch({ sync_status: 'synced' });
			http.get.mockResolvedValueOnce({ data: [sessionRow] }).mockResolvedValueOnce({
				data: { ...sessionRow, movements: [] },
			});
			await refreshSessions({ registerId: 'register', http, storeDB: db });
		}
		expect(row.getLatest().toJSON()).toMatchObject({ counted_float: '100', sync_status: 'synced' });
	}
);
it('adopts a server movement row in the local shape: `actor` is `created_by`, nothing else', async () => {
	const row = await open();
	const movement = await recordMovement(db, {
		sessionId: row.id,
		type: 'paid_in',
		amount: '5',
		reason: 'Float',
		actor: 7,
	});
	http.post.mockImplementation(async (url) => ({
		data:
			url === 'movements'
				? serverMovementRow(movement.toJSON())
				: { ...row.getLatest().toJSON(), status: 'open' },
	}));
	await drain();
	expect(movement.getLatest().toJSON()).toMatchObject({ sync_status: 'synced', created_by: 7 });
	expect(movement.getLatest().toJSON()).not.toHaveProperty('actor');
});
it('posts a paid-in reversal with zero amount and no reason', async () => {
	const session = await open();
	await session.incrementalPatch({ server_status: 'open', sync_status: 'synced' });
	const target = await recordMovement(db, {
		sessionId: session.id,
		type: 'paid_in',
		amount: '5',
		reason: 'Float',
		actor: 7,
	});
	await target.incrementalPatch({ sync_status: 'synced' });
	const reversal = await voidMovement(db, target.id, 7);
	http.post.mockResolvedValueOnce({ data: serverMovementRow(reversal.toJSON()) });
	await drain();
	expect(http.post).toHaveBeenCalledTimes(1);
	expect(http.post).toHaveBeenCalledWith(
		'movements',
		expect.objectContaining({
			id: reversal.id,
			type: 'void',
			amount: '0',
			reason: '',
			voids: target.id,
		})
	);
	expect(reversal.getLatest().sync_status).toBe('synced');
});
it('a refresh keeps a reversal claim the server has not acknowledged, and the cashier', async () => {
	const row = await open();
	const target = await recordMovement(db, {
		sessionId: row.id,
		type: 'paid_out',
		amount: '5',
		reason: 'Milk',
		actor: 7,
	});
	// Seeded as synced rather than drained, so the refresh alone is under test here.
	await target.incrementalPatch({ sync_status: 'synced' });
	// The void claims the target locally; its reversal is still pending when the refresh lands.
	const reversal = await voidMovement(db, target.id, 7);
	expect(target.getLatest().voided_by).toBe(reversal.id);
	const listRow = serverListRow(row.getLatest().toJSON());
	http.get.mockImplementation(async (url: string) =>
		url === 'sessions'
			? { data: [listRow] }
			: {
					data: {
						...listRow,
						expected: { cash: '95' },
						movements: [serverMovementRow(target.getLatest().toJSON())],
					},
				}
	);
	await refreshSessions({ registerId: 'register', http, storeDB: db });
	expect(target.getLatest().toJSON()).toMatchObject({
		sync_status: 'synced',
		created_by: 7,
		voided_by: reversal.id,
	});
	expect(target.getLatest().toJSON()).not.toHaveProperty('actor');
	expect(reversal.getLatest().sync_status).toBe('pending');
});
it('a refresh drops a reversal claim whose reversal the server refused', async () => {
	const row = await open();
	const target = await recordMovement(db, {
		sessionId: row.id,
		type: 'paid_out',
		amount: '5',
		reason: 'Milk',
		actor: 7,
	});
	await target.incrementalPatch({ sync_status: 'synced' });
	const reversal = await voidMovement(db, target.id, 7);
	// The refusal leaves the original standing on the server; the reversal row is `failed`.
	await reversal.incrementalPatch({ sync_status: 'failed', sync_error: 'void_refused' });
	const listRow = serverListRow(row.getLatest().toJSON());
	http.get.mockImplementation(async (url: string) =>
		url === 'sessions'
			? { data: [listRow] }
			: {
					data: {
						...listRow,
						expected: { cash: '95' },
						movements: [serverMovementRow(target.getLatest().toJSON())],
					},
				}
	);
	await refreshSessions({ registerId: 'register', http, storeDB: db });
	expect(target.getLatest().toJSON()).toMatchObject({ sync_status: 'synced', voided_by: null });
	// Retrying the refused reversal restores the claim, so a close before the server's next
	// snapshot still records the target as voided; the claim then stands through a refresh.
	await retryMovement(db, reversal.id);
	expect(target.getLatest().voided_by).toBe(reversal.id);
	await refreshSessions({ registerId: 'register', http, storeDB: db });
	expect(target.getLatest().voided_by).toBe(reversal.id);
});
it.each([
	['mid-flight (voidMovement has claimed, not yet inserted)', true, 'reversal-not-yet-written'],
	['an orphan (the insert failed or the process died in between)', false, null],
])('a refresh with a claim naming a missing reversal row that is %s', async (_, inFlight, kept) => {
	const row = await open();
	const target = await recordMovement(db, {
		sessionId: row.id,
		type: 'paid_out',
		amount: '5',
		reason: 'Milk',
		actor: 7,
	});
	// `voidMovement` claims the target first and inserts the reversal after; this is the gap.
	await target.incrementalPatch({ sync_status: 'synced', voided_by: 'reversal-not-yet-written' });
	if (inFlight) reversalsInFlight.add('reversal-not-yet-written');
	const listRow = serverListRow(row.getLatest().toJSON());
	http.get.mockImplementation(async (url: string) =>
		url === 'sessions'
			? { data: [listRow] }
			: {
					data: {
						...listRow,
						expected: { cash: '95' },
						movements: [serverMovementRow(target.getLatest().toJSON())],
					},
				}
	);
	try {
		await refreshSessions({ registerId: 'register', http, storeDB: db });
	} finally {
		reversalsInFlight.delete('reversal-not-yet-written');
	}
	expect(target.getLatest().voided_by).toBe(kept);
});
it('a void whose reversal insert fails rolls its claim back and leaves nothing in flight', async () => {
	const row = await open();
	const target = await recordMovement(db, {
		sessionId: row.id,
		type: 'paid_out',
		amount: '5',
		reason: 'Milk',
		actor: 7,
	});
	jest.spyOn(db.cash_movements, 'insert').mockRejectedValueOnce(new Error('disk'));
	await expect(voidMovement(db, target.id, 7)).rejects.toThrow('disk');
	expect(target.getLatest().voided_by).toBeNull();
	expect(reversalsInFlight.size).toBe(0);
	// The next tap starts clean and creates the reversal.
	const reversal = await voidMovement(db, target.id, 7);
	expect(target.getLatest().voided_by).toBe(reversal.id);
	expect(reversalsInFlight.size).toBe(0);
});
it('a void whose reversal another tap inserted first returns that row and keeps the claim', async () => {
	const row = await open();
	const target = await recordMovement(db, {
		sessionId: row.id,
		type: 'paid_out',
		amount: '5',
		reason: 'Milk',
		actor: 7,
	});
	const movements = db.cash_movements;
	const insert = movements.insert.bind(movements);
	let theirs: Awaited<ReturnType<typeof insert>> | undefined;
	// The other tap's insert lands between this tap's lookup and its own insert.
	jest.spyOn(movements, 'insert').mockImplementationOnce(async (json) => {
		theirs = await insert({ ...json, reason: 'their tap' });
		return insert(json);
	});
	const reversal = await voidMovement(db, target.id, 7);
	expect(reversal.id).toBe(theirs!.id);
	expect(reversal.reason).toBe('their tap');
	expect(target.getLatest().voided_by).toBe(reversal.id);
	expect(reversalsInFlight.size).toBe(0);
});
it('a refresh adopts a void made on another device, and keeps a movement posted meanwhile', async () => {
	const row = await open();
	const movement = await recordMovement(db, {
		sessionId: row.id,
		type: 'paid_in',
		amount: '5',
		reason: 'Float',
		actor: 7,
	});
	http.post.mockImplementation(async (url) => ({
		data:
			url === 'movements'
				? serverMovementRow(movement.toJSON())
				: { ...row.getLatest().toJSON(), status: 'open' },
	}));
	await drain();
	const listRow = serverListRow(row.getLatest().toJSON());
	const served = serverMovementRow(movement.getLatest().toJSON(), { voided_by: 'elsewhere' });
	let raced = false;
	http.get.mockImplementation(async (url: string) => {
		if (url === 'sessions') return { data: [listRow] };
		// Once, queued and not awaited: a local write lands between the adoption's read and its write.
		if (!raced) {
			raced = true;
			void movement.getLatest().incrementalPatch({ sync_status: 'pending', reason: 'Edited' });
		}
		return { data: { ...listRow, expected: { cash: '105' }, movements: [served] } };
	});
	await refreshSessions({ registerId: 'register', http, storeDB: db });
	// The pending local write is kept whole; the server's value for it waits for the next read.
	expect(movement.getLatest().toJSON()).toMatchObject({ sync_status: 'pending', reason: 'Edited' });
	expect(movement.getLatest().voided_by).toBeFalsy();
	await movement.getLatest().incrementalPatch({ sync_status: 'synced' });
	await refreshSessions({ registerId: 'register', http, storeDB: db });
	expect(movement.getLatest().toJSON()).toMatchObject({
		sync_status: 'synced',
		voided_by: 'elsewhere',
		created_by: 7,
	});
});
it('closes a predecessor before creating its successor on the same register', async () => {
	const predecessor = await open();
	await predecessor.incrementalPatch({
		server_status: 'open',
		status: 'closed',
		pending_status: 'closed',
		status_at: new Date().toISOString(),
		closed_at_gmt: new Date().toISOString(),
	});
	await seedClosure(predecessor.id);
	const successor = await open();
	http.post.mockImplementation(async (url) => ({
		data: {
			...(url === 'sessions' ? successor.toJSON() : predecessor.toJSON()),
			status: url === 'sessions' ? 'open' : 'closed',
		},
	}));

	await drain();
	expect(http.post.mock.calls.map(([url]) => url)).toEqual([
		`sessions/${predecessor.id}/status`,
		`sessions/${predecessor.id}/status`,
		'closures',
	]);

	await drain();
	expect(http.post.mock.calls.map(([url]) => url)).toEqual([
		`sessions/${predecessor.id}/status`,
		`sessions/${predecessor.id}/status`,
		'closures',
		'sessions',
	]);
});
it.each([400, 409])('permanently fails HTTP %s', async (status) => {
	const row = await open();
	http.post.mockRejectedValue({ response: { status } });
	await drain();
	expect(row.getLatest().sync_status).toBe('failed');
});
it('retries HTTP 429 with backoff instead of failing', async () => {
	const row = await open();
	http.post.mockRejectedValue({ response: { status: 429 } });
	await drain();
	expect(row.getLatest().sync_status).toBe('pending');
	expect(row.getLatest().sync_next_at).toBeGreaterThan(Date.now());
});

it('recovers a refused close to counting, preserving counts and machine-readable error', async () => {
	const row = await open();
	await row.incrementalPatch({
		server_status: 'counting',
		sync_status: 'synced',
		status: 'counting',
		approved_counted: { cash: '80', card: '10' },
	});
	await closeSession(db, row.id, { counted: { cash: '80', card: '10' } });
	await seedClosure(row.id);
	http.post.mockRejectedValue({
		response: {
			status: 403,
			data: { code: 'wcpos_override_refused', message: 'Manager required' },
		},
	});
	await drain();
	expect(row.getLatest().toJSON()).toMatchObject({
		status: 'counting',
		pending_status: null,
		sync_status: 'synced',
		approval_required: true,
		approved_counted: null,
		sync_error: 'wcpos_override_refused',
		counted: { cash: '80', card: '10' },
	});
	expect(http.post).toHaveBeenCalledWith(`sessions/${row.id}/status`, {
		status: 'closed',
		at: expect.any(String),
		counted: { cash: '80', card: '10' },
	});
});
it('does not apply refused-close recovery to a create', async () => {
	const row = await open();
	http.post.mockRejectedValue({
		response: { status: 403, data: { code: 'wcpos_override_refused', message: 'Refused' } },
	});
	await drain();
	expect(row.getLatest().toJSON()).toMatchObject({
		sync_status: 'failed',
		sync_error: 'wcpos_override_refused',
	});
});

it('prunes movements together with their expired closed session', async () => {
	const row = await open();
	await row.incrementalPatch({
		status: 'closed',
		server_status: 'closed',
		sync_status: 'synced',
		closed_at_gmt: new Date(Date.now() - 8 * 86400_000).toISOString(),
	});
	const movement = await recordMovement(db, {
		sessionId: row.id,
		type: 'paid_in',
		amount: '5',
		reason: 'Float',
		actor: 7,
	});
	await movement.incrementalPatch({ sync_status: 'synced' });
	http.get.mockResolvedValue({ data: [] });

	await refreshSessions({
		registerId: 'register',
		storeDB: db,
		http,
	});

	expect(await db.register_sessions.findOne(row.id).exec()).toBeNull();
	expect(await db.cash_movements.findOne(movement.id).exec()).toBeNull();
	const refreshLogger = jest.mocked(getLogger(['wcpos', 'registerSession']));
	expect(refreshLogger.info).toHaveBeenCalledWith(
		'Register session pruned',
		expect.objectContaining({
			terminal: { operationId: row.id.replace(/-/g, '') },
			context: { type: 'register.session-pruned', sessionId: row.id, registerId: 'register' },
		})
	);
	expect(refreshLogger.info.mock.calls[0][1]).not.toHaveProperty('actor');
});

it.each(['pending', 'failed'] as const)(
	'keeps an expired session whose %s movement the server never accepted',
	async (status) => {
		const row = await open();
		await row.incrementalPatch({
			status: 'closed',
			server_status: 'closed',
			sync_status: 'synced',
			closed_at_gmt: new Date(Date.now() - 8 * 86400_000).toISOString(),
		});
		const movement = await recordMovement(db, {
			sessionId: row.id,
			type: 'paid_in',
			amount: '5',
			reason: 'Float',
			actor: 7,
		});
		await movement.incrementalPatch({ sync_status: status });
		http.get.mockResolvedValue({ data: [] });

		await refreshSessions({
			registerId: 'register',
			storeDB: db,
			http,
		});

		// The cash physically moved and the server never took the row: the device holds the
		// only record of it, so the prune must leave both it and its session alone.
		expect(await db.cash_movements.findOne(movement.id).exec()).not.toBeNull();
		expect(await db.register_sessions.findOne(row.id).exec()).not.toBeNull();
	}
);

it('does not call a local write failure after the store accepted a movement a delivery retry', async () => {
	const session = await open();
	await session.incrementalPatch({ server_status: 'open', sync_status: 'synced' });
	const movement = await recordMovement(db, {
		sessionId: session.id,
		type: 'paid_in',
		amount: '20',
		reason: 'Bread money',
		actor: 7,
	});
	// The store answers, but merging its row into the local document fails: the validating
	// storage rejects a non-string timestamp, while the amount remains a valid string.
	http.post.mockResolvedValueOnce({ data: { ...movement.toJSON(), created_at_gmt: 42 } });
	await drain();
	const calls = [...logger.debug.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls];
	expect(calls).toHaveLength(1);
	expect(calls[0][1]?.context).toMatchObject({ endpoint: 'movements', movementId: movement.id });
	// The store has the movement; "trying again" would tell the merchant it did not arrive.
	expect(calls[0][1]?.context).not.toHaveProperty('type');
	expect(logger.info).not.toHaveBeenCalledWith(
		'Register cash movement accepted',
		expect.anything()
	);
});

it('logs a retryable outbox failure at debug and a permanent one at its registered level, with the transport facts', async () => {
	const session = await open();
	await session.incrementalPatch({ server_status: 'open', sync_status: 'synced' });
	const movement = await recordMovement(db, {
		sessionId: session.id,
		type: 'paid_in',
		amount: '20',
		reason: 'Bread money',
		actor: 7,
	});
	http.post.mockRejectedValueOnce({ response: { status: 503 } });
	await drain();
	expect(logger.error).not.toHaveBeenCalled();
	expect(logger.warn).not.toHaveBeenCalled();
	expect(logger.debug).toHaveBeenCalledWith(
		'Register session outbox request failed',
		expect.objectContaining({
			context: expect.objectContaining({
				type: 'register.movement-retrying',
				movementId: movement.id,
				sessionId: session.id,
				registerId: session.register_id,
				endpoint: 'movements',
				status: 503,
				documentId: movement.id,
				movementType: 'paid_in',
				amount: '20',
			}),
			terminal: expect.objectContaining({ operationType: 'register.outbox', attempt: 1 }),
		})
	);

	expect(logger.debug.mock.calls[0][1]).not.toHaveProperty('actor');
	logger.debug.mockClear();
	await movement.incrementalPatch({ sync_status: 'pending', sync_next_at: null });
	http.post.mockRejectedValueOnce({
		response: {
			status: 400,
			data: { code: 'rest_invalid_param', data: { params: { reason: 'Reason is required.' } } },
		},
	});
	await drain();
	expect(logger.debug).not.toHaveBeenCalled();
	expect(logger.warn).not.toHaveBeenCalled();
	// Money that has physically moved and the server will never take is an `error`: it needs
	// the cashier now, and only a registered code gives the row a merchant-readable title,
	// a Help link and a toast.
	expect(logger.error).toHaveBeenCalledWith(
		'Register session outbox request permanently refused',
		expect.objectContaining({
			code: 'REGISTER101',
			showToast: true,
			context: expect.objectContaining({
				type: 'register.movement-rejected',
				movementId: movement.id,
				sessionId: session.id,
				endpoint: 'movements',
				status: 400,
				serverCode: 'rest_invalid_param',
				field: 'reason',
				documentId: movement.id,
			}),
			terminal: expect.objectContaining({ outcome: 'failed', attempt: 2 }),
		})
	);
	// `logger.error` forwards message AND context to Sentry. The cashier's free text
	// must never ride along.
	expect(JSON.stringify(logger.error.mock.calls)).not.toContain('Bread money');
	for (const [, options] of logger.error.mock.calls) expect(options).not.toHaveProperty('actor');
});

it('gives a refused reversal its own code, below error, because the original still stands', async () => {
	const session = await open();
	await session.incrementalPatch({ server_status: 'open', sync_status: 'synced' });
	const target = await recordMovement(db, {
		sessionId: session.id,
		type: 'paid_out',
		amount: '5',
		reason: 'Milk',
		actor: 7,
	});
	await target.incrementalPatch({ sync_status: 'synced' });
	await voidMovement(db, target.id, 7);
	http.post.mockRejectedValueOnce({
		response: { status: 409, data: { code: 'wcpos_movement_void_refused' } },
	});
	await drain();
	expect(logger.error).not.toHaveBeenCalled();
	expect(logger.warn).toHaveBeenCalledWith(
		expect.any(String),
		expect.objectContaining({ code: 'REGISTER111' })
	);
});

it('names a refused open and a refused close apart', async () => {
	await open();
	http.post.mockRejectedValueOnce({
		response: { status: 400, data: { code: 'rest_invalid_param' } },
	});
	await drain();
	expect(logger.error).toHaveBeenCalledWith(
		expect.any(String),
		expect.objectContaining({ code: 'REGISTER201' })
	);

	expect(logger.error.mock.calls[0][1]?.context).toHaveProperty('type', 'register.upload-refused');
	logger.error.mockClear();
	const other = await open();
	await other.incrementalPatch({
		server_status: 'counting',
		status: 'counting',
		sync_status: 'synced',
	});
	await closeSession(db, other.id, { counted: { cash: '100' } });
	await seedClosure(other.id);
	http.post.mockRejectedValueOnce({
		response: { status: 400, data: { code: 'rest_invalid_param' } },
	});
	await drain();
	expect(logger.error).toHaveBeenCalledWith(
		expect.any(String),
		expect.objectContaining({
			code: 'REGISTER211',
			// The endpoint is searchable, so it must not carry the session id — one unique
			// string per session makes a search for the route match nothing.
			context: expect.objectContaining({ endpoint: 'sessions/status' }),
		})
	);
	expect(logger.error.mock.calls[0][1]?.context).toHaveProperty('type', 'register.upload-refused');
});

it('fails a cash movement on a session the store refused to open', async () => {
	const row = await open();
	const movement = await recordMovement(db, {
		sessionId: row.id,
		type: 'paid_out',
		amount: '5',
		reason: 'Milk',
		actor: 7,
	});
	http.post.mockRejectedValueOnce({
		response: { status: 403, data: { code: 'rest_forbidden' } },
	});
	await drain();
	await drain();
	expect(row.getLatest().sync_status).toBe('failed');
	expect(movement.getLatest()).toMatchObject({
		sync_status: 'failed',
		sync_next_at: null,
		sync_error: 'rest_forbidden',
	});
	expect(http.post).toHaveBeenCalledTimes(1);
	expect(http.post).not.toHaveBeenCalledWith('movements', expect.anything());
});

it('keeps a movement pending on a session whose close was refused', async () => {
	const row = await open();
	await row.incrementalPatch({ server_status: 'open', sync_status: 'failed' });
	const movement = await recordMovement(db, {
		sessionId: row.id,
		type: 'paid_out',
		amount: '5',
		reason: 'Milk',
		actor: 7,
	});
	await drain();
	expect(movement.getLatest()).toMatchObject({ sync_status: 'pending', sync_attempts: 0 });
	expect(http.post).not.toHaveBeenCalledWith('movements', expect.anything());
});

it.each([
	['open', async () => void (await open())],
	[
		'close',
		async () => {
			const row = await open();
			await row.incrementalPatch({
				server_status: 'counting',
				status: 'counting',
				sync_status: 'synced',
			});
			await closeSession(db, row.id, { counted: { cash: '100' } });
			await seedClosure(row.id);
		},
	],
	[
		'movement',
		async () => {
			const row = await open();
			await row.incrementalPatch({ server_status: 'open', sync_status: 'synced' });
			await recordMovement(db, {
				sessionId: row.id,
				type: 'paid_in',
				amount: '20',
				reason: 'Float',
				actor: 7,
			});
		},
	],
])('logs a forbidden %s as REGISTER231 at warn', async (_name, setUp) => {
	await setUp();
	http.post.mockRejectedValueOnce({ response: { status: 403, data: { code: 'rest_forbidden' } } });
	await drain();
	expect(logger.warn).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({ code: 'REGISTER231' })
	);
	const codes = logger.error.mock.calls.map((call) => call[1]?.code);
	expect(codes).not.toContain('REGISTER201');
	expect(codes).not.toContain('REGISTER211');
});

it('keys the forbidden code on rest_forbidden, not on the 403 alone', async () => {
	await open();
	http.post.mockRejectedValueOnce({
		response: { status: 403, data: { code: 'rest_cannot_create' } },
	});
	await drain();
	expect(logger.error).toHaveBeenCalledWith(
		expect.any(String),
		expect.objectContaining({ code: 'REGISTER201' })
	);
});

it('does not call a refused counting transition a refused close', async () => {
	const row = await open();
	await row.incrementalPatch({ server_status: 'open', sync_status: 'synced' });
	await startCounting(db, row.id);
	http.post.mockRejectedValueOnce({
		response: { status: 400, data: { code: 'rest_invalid_param' } },
	});
	await drain();
	// All three transitions share one route, so classifying on the route alone would report a
	// refused "start counting" as a refused close — and the register is still OPEN.
	expect(logger.error).toHaveBeenCalledWith(
		expect.any(String),
		expect.objectContaining({ code: 'REGISTER201' })
	);
});

it('records a takeover as a takeover, not as a refused open', async () => {
	const row = await open();
	http.post.mockRejectedValue({
		response: {
			status: 409,
			data: { code: 'wcpos_session_already_open', data: { session_id: 'winner' } },
		},
	});
	http.get.mockResolvedValue({
		data: {
			...row.toJSON(),
			id: 'winner',
			status: 'open',
			created_at_gmt: '2026-09-18 10:31:06',
			movements: [],
			sales_count: 0,
		},
	});
	await drain();
	// Two tills on one drawer. Today this is completely mute.
	expect(logger.warn).toHaveBeenCalledWith(
		expect.any(String),
		expect.objectContaining({
			code: 'REGISTER221',
			// The till adopts the winning session and carries on, so the arc RECOVERED. Calling
			// it 'failed' would show a broken-looking row for a till that is working.
			terminal: expect.objectContaining({ outcome: 'recovered' }),
		})
	);
	expect(logger.error).not.toHaveBeenCalled();
	expect(await db.register_sessions.findOne('winner').exec()).not.toBeNull();
});

it('puts the store’s own explanation on the row, not the axios transport text', async () => {
	await open();
	http.post.mockRejectedValueOnce(
		Object.assign(new Error('Request failed with status code 400'), {
			response: {
				status: 400,
				data: {
					code: 'rest_invalid_param',
					message: 'The session request could not be completed.',
				},
			},
		})
	);
	await drain();
	expect(logger.error).toHaveBeenCalledWith(
		expect.any(String),
		expect.objectContaining({
			context: expect.objectContaining({
				message: 'The session request could not be completed.',
			}),
		})
	);
});

it('records a refused manager approval, which today leaves no trace at all', async () => {
	const row = await open();
	await row.incrementalPatch({
		server_status: 'counting',
		sync_status: 'synced',
		status: 'counting',
	});
	await closeSession(db, row.id, { counted: { cash: '80' } });
	await seedClosure(row.id);
	http.post.mockRejectedValue({
		response: {
			status: 403,
			data: { code: 'wcpos_override_refused', message: 'Manager required' },
		},
	});
	await drain();
	expect(logger.warn).toHaveBeenCalledWith(
		'Register session close approval refused',
		expect.objectContaining({
			code: 'REGISTER301',
			context: expect.objectContaining({
				type: 'register.approval-refused',
				sessionId: row.id,
				registerId: 'register',
				status: 403,
				serverCode: 'wcpos_override_refused',
			}),
		})
	);
	// The recovery branch returns the session to counting; it must not also be logged as a
	// refused close.
	expect(logger.error).not.toHaveBeenCalled();
	// Neither the approver's username nor their password is ever in scope here, but the
	// session row is — assert the row we log carries no credential-shaped key.
	expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/password|username|approver_token/);
	expect(logger.warn.mock.calls[0][1]).not.toHaveProperty('actor');
});

it('chains outbox attempts on one operation id the ledger can follow', async () => {
	const row = await open();
	http.post.mockRejectedValue({ response: { status: 503 } });
	await drain();
	await row.incrementalPatch({ sync_next_at: null });
	await drain();
	const ids = logger.debug.mock.calls.map(([, options]) => options?.terminal?.operationId);
	expect(ids).toEqual([ids[0], ids[0]]);
	// `operationId` is clamped to 32 characters, so a 36-character UUID would truncate.
	expect(ids[0]).toHaveLength(32);
});

it('holds a successor back while the store still has the refused close open', async () => {
	const predecessor = await open();
	await predecessor.incrementalPatch({ server_status: 'counting', status: 'counting' });
	await closeSession(db, predecessor.id, { counted: { cash: '100' } });
	await seedClosure(predecessor.id);
	http.post.mockRejectedValueOnce({ response: { status: 403, data: { code: 'close_refused' } } });
	await drain();
	expect(predecessor.getLatest().sync_status).toBe('failed');
	const successor = await open();
	await drain();
	expect(successor.getLatest().sync_status).toBe('pending');
	expect(http.post).toHaveBeenCalledTimes(1);
});
it('permanently fails a reversal with its refused target error', async () => {
	const session = await open();
	await session.incrementalPatch({ server_status: 'open', sync_status: 'synced' });
	const target = await recordMovement(db, {
		sessionId: session.id,
		type: 'paid_out',
		amount: '5',
		reason: 'Milk',
		actor: 7,
	});
	const reversal = await voidMovement(db, target.id, 7);
	http.post.mockRejectedValueOnce({
		response: { status: 403, data: { code: 'movement_refused' } },
	});
	await drain();
	await drain();
	expect(reversal.getLatest().toJSON()).toMatchObject({
		sync_status: 'failed',
		sync_error: 'movement_refused',
		sync_next_at: null,
	});
	expect(http.post).toHaveBeenCalledTimes(1);
});

async function closure() {
	const session = await open();
	await session.incrementalPatch({ server_status: 'open' });
	const closed = await closeSession(db, session.id, { counted: { cash: '100' } });
	const row = await writeClosure({
		storeDB: db,
		userDB,
		siteUuid: 'site',
		session: closed.toJSON(true),
		counted: '100',
		otherTenders: {},
		movements: [],
		orders: [],
	});
	return { session: closed, row };
}
it('waits for session rows, then adopts server number, totals and findings', async () => {
	const { session, row } = await closure();
	await session.incrementalPatch({ sync_next_at: Date.now() + 60000 });
	http.post.mockImplementation(async (url, body) => ({
		data:
			url === 'closures'
				? {
						...row.toJSON(),
						number: 4,
						printed_number: 1,
						perpetual_sales_total: '100.1234',
						perpetual_refunds_total: '10.1000',
						period_sales_total: '90.0000',
						period_refunds_total: '5.0000',
						findings: { gap: true },
					}
				: { ...session.toJSON(), status: body.status },
	}));
	await drain();
	expect(http.post).not.toHaveBeenCalled();
	await session.incrementalPatch({ sync_next_at: null });
	await drain();
	expect(http.post.mock.calls.map(([url]) => url)).toEqual([
		`sessions/${session.id}/status`,
		`sessions/${session.id}/status`,
		'closures',
	]);
	expect(row.getLatest()).toMatchObject({
		sync_status: 'synced',
		number: 1,
		server_number: 4,
		printed_number: 1,
		period_sales_total: '90.0000',
		perpetual_sales_total: '100.1234',
		server_findings: { gap: true },
		synced_rows_at: expect.any(String),
	});
	expect((await readRegister(userDB))?.sites.site.registers?.register).toMatchObject({
		last_closure_number: 4,
		perpetual_sales_total: '100.1234',
		perpetual_refunds_total: '10.1000',
	});
});
// WOOCOMMERCE-POS-300: a cashier without reports access gets the closure back less its totals
// (plugin 2.0.0 Closures_Controller::visible); production storage would store them as undefined.
it('keeps the local totals when the server withholds them from a blind cashier', async () => {
	await db.remove();
	db = await createRxDatabase({
		name: `queueprod${Math.random().toString(36).slice(2)}`,
		storage: getRxStorageMemory(),
		multiInstance: false,
	});
	await db.addCollections({
		closures: { schema: closuresLiteral, autoMigrate: false },
		register_sessions: { schema: registerSessionsLiteral, autoMigrate: false },
		cash_movements: { schema: cashMovementsLiteral, autoMigrate: false },
	});
	const { session, row } = await closure();
	const local = row.toJSON();
	http.post.mockImplementation(async (url, body) => {
		if (url !== 'closures') return { data: { ...session.toJSON(), status: body.status } };
		const {
			expected: _e,
			till_expected: _t,
			variance: _v,
			period_sales_total: _ps,
			period_refunds_total: _pr,
			perpetual_sales_total: _qs,
			perpetual_refunds_total: _qr,
			breakdowns: _b,
			...visible
		} = { ...row.toJSON(), number: 4 };
		return { data: visible };
	});
	await drain();
	expect(http.post.mock.calls.map(([url]) => url)).toContain('closures');
	const after = row.getLatest().toMutableJSON();
	expect(after.sync_status).toBe('synced');
	expect(after.server_number).toBe(4);
	expect(after.counted).toEqual(local.counted);
	expect(after.expected).toEqual(local.expected);
	expect({
		period_sales_total: after.period_sales_total,
		period_refunds_total: after.period_refunds_total,
		perpetual_sales_total: after.perpetual_sales_total,
		perpetual_refunds_total: after.perpetual_refunds_total,
	}).toEqual({
		period_sales_total: local.period_sales_total,
		period_refunds_total: local.period_refunds_total,
		perpetual_sales_total: local.perpetual_sales_total,
		perpetual_refunds_total: local.perpetual_refunds_total,
	});
});
it('supersedes a closure that landed as a recount', async () => {
	const { session, row } = await closure();
	await session.incrementalPatch({
		sync_status: 'synced',
		server_status: 'closed',
		pending_status: null,
	});
	http.post.mockRejectedValue({
		response: {
			status: 409,
			data: { code: 'wcpos_closure_exists', data: { closure_id: 'winner' } },
		},
	});
	await drain();
	expect(row.getLatest()).toMatchObject({
		sync_status: 'superseded',
		server_closure_id: 'winner',
		synced_rows_at: expect.any(String),
	});
});
const addWriteQueue = (engineDB: RxDatabase) =>
	engineDB.addCollections({
		recordMutations: { schema: recordMutationQueueSchema },
		schedulerTaskStates: { schema: schedulerTaskStateSchema },
	});

it('T10: sends a closure after a named order is removed from the till', async () => {
	const engineDB = await createEngineDatabase(['orders', 'refunds']);
	try {
		await addWriteQueue(engineDB);
		const order = await engineDB.collections.orders.insert(engineOrder({ uuid: 'order', id: 101 }));
		const { session, row } = await closure();
		await session.incrementalPatch({
			sync_status: 'synced',
			server_status: 'closed',
			pending_status: null,
		});
		await row.incrementalPatch({ order_ids: [order.uuid] });
		await order.remove();
		http.post.mockResolvedValue({ data: row.getLatest().toJSON() });
		await drainRegisterSessionQueue({
			storeDB: db,
			userDB,
			siteUuid: 'site',
			engine: createFakeEngine(engineDB),
			scopeId: 'test-scope',
			http,
		});
		expect(http.post.mock.calls.map(([url]) => url)).toEqual(['closures']);
		expect(row.getLatest().sync_status).toBe('synced');
	} finally {
		await engineDB.close();
	}
});
describe('queued writes for missing orders', () => {
	let engineDB: RxDatabase;
	let row: ClosureDocument;

	beforeEach(async () => {
		engineDB = await createEngineDatabase(['orders', 'refunds']);
		const { session, row: closureRow } = await closure();
		await session.incrementalPatch({
			sync_status: 'synced',
			server_status: 'closed',
			pending_status: null,
		});
		row = await closureRow.incrementalPatch({ order_ids: ['order'] });
		http.post.mockResolvedValue({ data: row.toJSON() });
	});
	afterEach(async () => {
		await engineDB.close();
	});

	const queueCreate = (status?: string, recordId = 'order', collectionName = 'orders') =>
		engineDB.collections.recordMutations.insert({
			mutationId: `create-${collectionName}-${recordId}`,
			collectionName,
			recordId,
			operation: 'create',
			origin: 'minted',
			payload: {},
			baseRevision: null,
			queuedAt: new Date().toISOString(),
			...(status === undefined ? {} : { status }),
		});
	const drainWithOrders = () =>
		drainRegisterSessionQueue({
			storeDB: db,
			userDB,
			siteUuid: 'site',
			engine: createFakeEngine(engineDB),
			scopeId: 'test-scope',
			http,
		});

	async function finishHeld(engine: CloseContext['engine']) {
		http.get.mockResolvedValue({ data: { counters } });
		for (const session of await findHeldCloses(db)) {
			await closeRegister(
				{
					storeDB: db,
					userDB,
					siteUuid: 'site',
					engine,
					http,
					site: { get$: () => of([]) } as unknown as CloseContext['site'],
					actor: { id: '7', name: 'Pat' },
					credentials: { id: 7 },
					timezone: 'device',
					registerName: 'Front',
				},
				session.id,
				{ counted: { ...session.counted } as { cash: string } }
			);
		}
	}

	it.each([false, true])(
		'posts the release once before its successor unless a new command holds it (new %s)',
		async (another) => {
			await addWriteQueue(engineDB);
			await engineDB.collections.orders.insert(engineOrder({ uuid: 'order', id: 101 }));
			const released = [
				{
					command_id: 'p1',
					payment_id: 'p1',
					order_uuid: 'order',
					order_number: '101',
					amount: '1.09',
					currency: 'USD',
					kind: 'payment',
					counted: false,
					released_by: 7,
					released_by_name: 'Pat',
					released_at: new Date().toISOString(),
				},
			];
			await row.incrementalPatch({ breakdowns: { ...row.breakdowns, released } });
			const next = await closure();
			await next.session.incrementalPatch({
				sync_status: 'synced',
				server_status: 'closed',
				pending_status: null,
			});
			for (const id of another ? ['p1', 'p2'] : ['p1']) {
				const route = { orderUuid: 'order', kind: 'record', target: null, rowId: id } as const;
				await claimRoute(db, route, 'till', {
					orderUuid: 'order',
					kind: 'record',
					target: null,
					id,
					path: 'orders/101/payments',
					body: { payment: { id, amount: '1.09', session_id: row.session_id } },
					approval: { total: '1.09', currency: 'USD' },
					sentAt: null,
					sentRevision: null,
					scope: 'test-scope',
				});
				await deferEntry(db, 'order', id, 'till');
			}
			http.post.mockImplementation(async (_url, body) => ({ data: body }));
			await drainWithOrders();
			await drainWithOrders();
			if (another) {
				expect(http.post).not.toHaveBeenCalled();
				expect(row.getLatest().breakdowns).toMatchObject({
					released,
					incomplete: { reason: 'payment' },
				});
			} else {
				expect(http.post.mock.calls.map(([url, body]) => [url, body.id])).toEqual([
					['closures', row.id],
					['closures', next.row.id],
				]);
				expect(http.post.mock.calls[0][1].breakdowns.released).toEqual(released);
			}
		}
	);

	it('Q1: holds a closure whose unsent order was cleared from the till, until the order is sent', async () => {
		await addWriteQueue(engineDB);
		await engineDB.collections.orders.insert({
			...engineOrder({ uuid: 'order' }),
			local: { dirty: true, pendingMutationIds: ['create-orders-order'] },
		});
		const write = await queueCreate('pending');
		await engineDB.collections.orders.remove();
		await engineDB.addCollections({
			orders: engineSyncCollectionCreators().orders as RxCollectionCreator<Record<string, unknown>>,
		});
		expect(await engineDB.collections.orders.findOne('order').exec()).toBeNull();
		await drainWithOrders();
		expect(http.post).not.toHaveBeenCalled();
		expect(row.getLatest().sync_status).toBe('pending');
		await write.remove();
		await finishHeld(createFakeEngine(engineDB));
		await drainWithOrders();
		expect(http.post.mock.calls.map(([url]) => url)).toEqual(['closures']);
		expect(row.getLatest().sync_status).toBe('synced');
	});

	it.each([undefined, 'pending', 'claimed', 'conflicted', 'needs-revision', 'rejected'])(
		'Q2: holds a closure for a missing order with a %s queue row',
		async (status) => {
			await addWriteQueue(engineDB);
			await queueCreate(status);
			await drainWithOrders();
			expect(http.post).not.toHaveBeenCalled();
			expect(row.getLatest().sync_status).toBe('pending');
		}
	);

	it('Q3: sends a closure for a missing order whose only queue row is internal', async () => {
		await addWriteQueue(engineDB);
		await queueCreate('internal');
		await drainWithOrders();
		expect(http.post.mock.calls.map(([url]) => url)).toEqual(['closures']);
		expect(row.getLatest().sync_status).toBe('synced');
	});

	it('Q4: sends a closure for a missing order when the queued writes are for other records', async () => {
		await addWriteQueue(engineDB);
		await queueCreate('pending', 'another-order');
		await queueCreate('pending', 'order', 'customers');
		await drainWithOrders();
		expect(http.post.mock.calls.map(([url]) => url)).toEqual(['closures']);
		expect(row.getLatest().sync_status).toBe('synced');
	});

	it('Q5: holds a closure for a missing order when the write queue cannot be read', async () => {
		await drainWithOrders();
		expect(http.post).not.toHaveBeenCalled();
		expect(row.getLatest().sync_status).toBe('pending');
	});

	it('Q6: a cashier reset never lets a closure go ahead of its unsent order', async () => {
		const server = createFakeWriteServer();
		const harness = await createEngineHarness({ connectivity: 'offline', fetch: server.fetch });
		const { engine } = harness;
		try {
			const { scopeId } = await engine.whenActive();
			const uuid = '11111111-1111-4111-8111-111111111111';
			const payload = {
				status: 'pending',
				billing: { email: 'sale@example.test', phone: '5551234' },
				meta_data: [{ key: '_woocommerce_pos_uuid', value: uuid }],
			};
			await harness.seed('orders', [engineOrder({ uuid, ...payload })]);
			await engine.write({ collection: 'orders', operation: 'create', recordId: uuid, payload });
			await row.incrementalPatch({ order_ids: [uuid] });
			http.post.mockResolvedValue({ data: row.getLatest().toJSON() });
			const drainClosure = () =>
				drainRegisterSessionQueue({ storeDB: db, userDB, siteUuid: 'site', engine, scopeId, http });
			const expectPending = async () => {
				await drainClosure();
				expect(http.post).not.toHaveBeenCalled();
				expect(row.getLatest().sync_status).toBe('pending');
			};
			const reset = engine.scope.resetCollection;
			const wrapped = jest
				.spyOn(engine.scope, 'resetCollection')
				.mockImplementation(async (...args) => {
					await expectPending();
					const result = await reset(...args);
					await expectPending();
					return result;
				});
			await resetCashierCollections(engine, ['customers', 'orders'], {
				scopeId,
				withheld: new Set(),
			});
			expect(wrapped).toHaveBeenCalledTimes(2);
			await expectPending();
			harness.connectivity.set('online');
			await engine.sync('write-drain');
			expect(server.applied.has(uuid)).toBe(true);
			await finishHeld(engine);
			await drainClosure();
			expect(http.post.mock.calls.map(([url]) => url)).toEqual(['closures']);
			expect(row.getLatest().sync_status).toBe('synced');
		} finally {
			await harness.dispose();
		}
	});
});
it.each([
	['C1: holds a closure when an order is absent from another store', 'other-scope'],
	['C2: holds a closure when the store switches during the order lookup', 'test-scope'],
])('%s', async (_, initialScope) => {
	const { session, row } = await closure();
	await session.incrementalPatch({
		sync_status: 'synced',
		server_status: 'closed',
		pending_status: null,
	});
	await row.incrementalPatch({ order_ids: ['order'] });
	let scopeId = initialScope;
	const orders = {
		findOne: () => ({
			exec: async () => {
				scopeId = 'other-scope';
				return null;
			},
		}),
	};
	const recordMutations = { find: () => ({ exec: async () => [] }) };
	const schedulerTaskStates = { find: () => ({ exec: async () => [] }) };
	await drainRegisterSessionQueue({
		storeDB: db,
		userDB,
		siteUuid: 'site',
		scopeId: 'test-scope',
		engine: {
			active: () => ({
				scopeId,
				database: { collections: { orders, recordMutations, schedulerTaskStates } },
			}),
		} as never,
		http,
	});
	expect(http.post).not.toHaveBeenCalled();
	expect(row.getLatest().sync_status).toBe('pending');
});
it('D2: holds a closure when the lookup started in another store', async () => {
	const { session, row } = await closure();
	await session.incrementalPatch({
		sync_status: 'synced',
		server_status: 'closed',
		pending_status: null,
	});
	await row.incrementalPatch({ order_ids: ['order'] });
	const orders = { findOne: () => ({ exec: async () => null }) };
	const recordMutations = { find: () => ({ exec: async () => [] }) };
	const schedulerTaskStates = { find: () => ({ exec: async () => [] }) };
	const active = jest
		.fn()
		.mockReturnValueOnce({
			scopeId: 'other-scope',
			database: { collections: { orders, recordMutations, schedulerTaskStates } },
		})
		.mockReturnValue({ scopeId: 'test-scope', database: { collections: {} } });
	await drainRegisterSessionQueue({
		storeDB: db,
		userDB,
		siteUuid: 'site',
		scopeId: 'test-scope',
		engine: { active } as never,
		http,
	});
	expect(http.post).not.toHaveBeenCalled();
	expect(row.getLatest().sync_status).toBe('pending');
});
it('D2b: holds a closure when the store database is reopened during the drain', async () => {
	const { session, row } = await closure();
	await session.incrementalPatch({
		sync_status: 'synced',
		server_status: 'closed',
		pending_status: null,
	});
	await row.incrementalPatch({ order_ids: ['order'] });
	const orders = { findOne: () => ({ exec: async () => null }) };
	const recordMutations = { find: () => ({ exec: async () => [] }) };
	const schedulerTaskStates = { find: () => ({ exec: async () => [] }) };
	const active = jest
		.fn()
		.mockReturnValueOnce({
			scopeId: 'test-scope',
			database: { collections: { orders, recordMutations, schedulerTaskStates } },
		})
		.mockReturnValue({
			scopeId: 'test-scope',
			database: { collections: { orders, recordMutations, schedulerTaskStates } },
		});
	await drainRegisterSessionQueue({
		storeDB: db,
		userDB,
		siteUuid: 'site',
		scopeId: 'test-scope',
		engine: { active } as never,
		http,
	});
	expect(http.post).not.toHaveBeenCalled();
	expect(row.getLatest().sync_status).toBe('pending');
});
it('T12: waits for an active database when the closure names an order', async () => {
	const { session, row } = await closure();
	await session.incrementalPatch({
		sync_status: 'synced',
		server_status: 'closed',
		pending_status: null,
	});
	await row.incrementalPatch({ order_ids: ['order'] });
	await drain(db);
	expect(http.post).not.toHaveBeenCalled();
	expect(row.getLatest().sync_status).toBe('pending');
});
it('waits for pending movements and dirty named orders before acknowledging a closure', async () => {
	const { session, row } = await closure();
	await session.incrementalPatch({
		sync_status: 'synced',
		server_status: 'closed',
		pending_status: null,
	});
	const movement = await recordMovement(db, {
		sessionId: session.id,
		type: 'paid_in',
		amount: '20',
		reason: '',
		actor: 7,
	});
	await movement.incrementalPatch({ sync_next_at: Date.now() + 60000 });
	await row.incrementalPatch({ movement_ids: [movement.id], order_ids: ['order'] });
	const order = { local: { dirty: true } };
	const recordMutations = { find: () => ({ exec: async () => [] }) };
	const schedulerTaskStates = { find: () => ({ exec: async () => [] }) };
	const drainWithOrder = () =>
		drainRegisterSessionQueue({
			storeDB: db,
			userDB,
			siteUuid: 'site',
			http,
			scopeId: null,
			engine: {
				active: () => ({
					database: {
						collections: {
							orders: { findOne: () => ({ exec: async () => order }) },
							recordMutations,
							schedulerTaskStates,
						},
					},
				}),
			} as never,
		});
	await drainWithOrder();
	expect(http.post).not.toHaveBeenCalled();
	await movement.incrementalPatch({ sync_status: 'synced' });
	await drainWithOrder();
	expect(http.post).not.toHaveBeenCalled();
	expect(row.getLatest().synced_rows_at).toBeNull();
	order.local.dirty = false;
	http.post.mockResolvedValue({ data: { ...row.toJSON(), findings: {} } });
	await drainWithOrder();
	expect(http.post.mock.calls.map(([url]) => url)).toEqual(['closures']);
	expect(row.getLatest().synced_rows_at).toEqual(expect.any(String));
});
it('adopts the floor and re-mints only once, including across drains, before dead-lettering', async () => {
	const { session, row } = await closure();
	await session.incrementalPatch({
		sync_status: 'synced',
		server_status: 'closed',
		pending_status: null,
	});
	http.post.mockRejectedValue({
		response: { status: 409, data: { code: 'wcpos_closure_number_invalid' } },
	});
	http.get.mockResolvedValue({
		data: {
			counters: {
				last_closure_number: 8,
				perpetual_sales_total: '5',
				perpetual_refunds_total: '0',
			},
		},
	});
	await drain();
	await drain();
	expect(http.post.mock.calls.map(([, body]) => body.number)).toEqual([1, 9]);
	expect(row.getLatest()).toMatchObject({
		number: 9,
		number_retried: true,
		sync_status: 'failed',
		sync_error: 'wcpos_closure_number_invalid',
	});
	expect((await readRegister(userDB))?.sites.site.registers?.register.last_closure_number).toBe(9);
});

// Revert: take the store's printed number first, or drop the one the till noted when it renumbered.
// P3 (the store renumbers a closure the till did not) is "adopts server number, totals and findings".
it.each([
	{ name: 'P1: filed under the new number', printed: true, refused: true, paper: 5 },
	{
		name: 'P2: the store renumbers it again',
		printed: true,
		refused: true,
		files: { number: 7, printed_number: 6 },
		paper: 5,
	},
	{ name: 'P4: the answer lost, then found', printed: true, refused: true, lost: true, paper: 5 },
	{ name: 'P5: printed and filed as 5', printed: true, refused: false, paper: null },
	{ name: 'P6: never printed, renumbered', printed: false, refused: true, paper: null },
])('#4482 $name', async ({ printed, refused, files, lost, paper }) => {
	await adoptCounters(userDB, 'site', 'register', { ...counters, last_closure_number: 4 });
	const { session, row } = await closure();
	await session.incrementalPatch({
		sync_status: 'synced',
		server_status: 'closed',
		pending_status: null,
	});
	if (printed) await row.incrementalPatch({ printed_at: '2026-09-11T17:00:00.000Z' });
	const last_closure_number = refused ? 5 : 4;
	http.get.mockResolvedValue({ data: { counters: { ...counters, last_closure_number } } });
	const refuse = (status: number, code: string) =>
		Object.assign(new Error(code), { response: { status, data: { code } } });
	let held: object | undefined;
	http.post.mockImplementation(async (_url, body) => {
		if (Object.keys(body).length === 1) {
			if (!held) throw refuse(404, 'wcpos_closure_not_found');
			return { status: 200, data: held };
		}
		if (refused && body.number === 5) throw refuse(409, 'wcpos_closure_number_invalid');
		held = { ...body, ...files };
		if (lost) throw new Error('Network Error');
		return { status: 201, data: held };
	});
	await drain();
	if (lost) {
		expect(row.getLatest()).toMatchObject({ sync_status: 'pending', number: 6, printed_number: 5 });
		await row.incrementalPatch({ sync_next_at: null });
		await drain();
		expect(http.post).toHaveBeenLastCalledWith('closures', { id: row.id });
	}
	const { sync_status, number, server_number, printed_number } = row.getLatest();
	expect({ sync_status, number, server_number, printed_number }).toEqual({
		sync_status: 'synced',
		number: refused ? 6 : 5,
		server_number: files?.number ?? (refused ? 6 : 5),
		printed_number: paper,
	});
});

// Revert, by row: take the store's print count alone; take the till's alone.
it.each([
	{ till: 2, store: 1, kept: 2 },
	{ till: 1, store: 3, kept: 3 },
])('#4482 T8: printed $till here and $store at the store: $kept', async ({ till, store, kept }) => {
	const { session, row } = await closure();
	await session.incrementalPatch({
		sync_status: 'synced',
		server_status: 'closed',
		pending_status: null,
	});
	await row.incrementalPatch({ print_count: till, printed_at: '2026-09-11T17:00:00.000Z' });
	http.post.mockImplementation(async (_url, body) => ({
		status: 201,
		data: { ...body, print_count: store },
	}));
	await drain();
	expect(row.getLatest()).toMatchObject({ sync_status: 'synced', print_count: kept });
});

// Revert: clear the note, or take the other device's number, when the row is superseded.
it('#4482 T9: a renumbered closure another device filed first keeps its own numbers', async () => {
	await adoptCounters(userDB, 'site', 'register', { ...counters, last_closure_number: 4 });
	const { session, row } = await closure();
	await session.incrementalPatch({
		sync_status: 'synced',
		server_status: 'closed',
		pending_status: null,
	});
	await row.incrementalPatch({ printed_at: '2026-09-11T17:00:00.000Z' });
	http.get.mockResolvedValue({ data: { counters: { ...counters, last_closure_number: 5 } } });
	const exists = { code: 'wcpos_closure_exists', data: { closure_id: 'other' } };
	http.post.mockImplementation(async (_url, body) => {
		const data = body.number === 5 ? { code: 'wcpos_closure_number_invalid' } : exists;
		throw Object.assign(new Error('refused'), { response: { status: 409, data } });
	});
	await drain();
	expect(http.post.mock.calls.map(([, body]) => body.number)).toEqual([5, 6]);
	expect(row.getLatest()).toMatchObject({
		sync_status: 'superseded',
		server_closure_id: 'other',
		number: 6,
		printed_number: 5,
	});
});

describe('#4482: the store holds a closure under the id this till sent', () => {
	/** Closure #5, refused and renumbered to 6; the second post is lost and the store has nothing. */
	async function lost(printed = true) {
		await adoptCounters(userDB, 'site', 'register', { ...counters, last_closure_number: 4 });
		const { session, row } = await closure();
		await session.incrementalPatch({
			sync_status: 'synced',
			server_status: 'closed',
			pending_status: null,
		});
		await row.incrementalPatch({
			closed_at: '2026-09-11T17:00:00.123Z',
			printed_at: printed ? '2026-09-11T17:00:01.000Z' : null,
		});
		http.get.mockResolvedValue({ data: { counters: { ...counters, last_closure_number: 5 } } });
		const refuse = (status: number, code: string) =>
			Object.assign(new Error(code), { response: { status, data: { code } } });
		let held: object | undefined;
		http.post.mockImplementation(async (_url, body) => {
			if (Object.keys(body).length === 1) {
				if (!held) throw refuse(404, 'wcpos_closure_not_found');
				return { status: 200, data: held };
			}
			if (body.number === 5) throw refuse(409, 'wcpos_closure_number_invalid');
			throw new Error('Network Error');
		});
		await drain();
		expect(http.post.mock.calls.map(([, body]) => body.number)).toEqual([5, 6]);
		expect(row.getLatest()).toMatchObject({ sync_status: 'pending', number: 6 });
		/** The till's closing time as the store writes it, some seconds later. */
		const at = (seconds: number) =>
			new Date(Date.parse(row.getLatest().closed_at) + seconds * 1000)
				.toISOString()
				.slice(0, 19)
				.replace('T', ' ');
		const sendAgain = async () => {
			await row.getLatest().incrementalPatch({ sync_next_at: null });
			await drain();
			expect(http.post).toHaveBeenLastCalledWith('closures', { id: row.id });
		};
		/** The store files `filed` under the same id, and the till sends again. */
		const finds = async (filed: object) => {
			const { closed_at: _closed, ...sent } = row.getLatest().toJSON();
			const times = { closed_at_gmt: at(0), till_closed_at_gmt: null };
			held = { ...sent, ...times, printed_number: null, findings: {}, ...filed };
			await sendAgain();
		};
		return { row, at, finds, sendAgain };
	}
	const blind = Object.fromEntries(
		[
			...['expected', 'variance', 'findings', 'breakdowns'],
			...['period_sales_total', 'period_refunds_total'],
			...['perpetual_sales_total', 'perpetual_refunds_total'],
		].map((key) => [key, undefined])
	);

	// Reverts, by row: take any answer as the till's own (1, 6); compare the times alone (2); compare
	// whole units only (3); compare the counts alone (4); read `closed_at_gmt` first (5, 10); compare
	// only the till's tenders (7); compare only the store's tenders (8); compare the values as text
	// (9); compare `expected` too, which a blind answer lacks (11).
	it.each([
		{ name: 'another count and time', number: 10, cash: '80.0000', closed: 60 },
		{ name: 'another count, the same second', number: 10, cash: '80.0000' },
		{ name: 'a count one cent apart, the same second', number: 10, cash: '100.0100' },
		{ name: 'the same count, another time', number: 10, closed: 1 },
		{ name: 'the same count, another till time', number: 10, till: 60 },
		{ name: 'the number this till had picked', number: 6, cash: '80.0000', closed: 60 },
		{ name: 'a second tender only the store has', number: 10, others: { card: '5.0000' } },
		{ name: 'a second tender only this till has', number: 10, mine: { card: '5.0000' } },
		{ name: 'the till’s own', number: 6, own: true },
		{ name: 'the till’s own, closed first elsewhere', number: 6, closed: 60, till: 0, own: true },
		{ name: 'the till’s own, counted blind', number: 6, hidden: blind, own: true },
	])(
		'#4482 T10: $name',
		async ({ number, cash = '100.0000', others, mine, closed = 0, till, hidden, own }) => {
			const { row, at, finds } = await lost();
			if (mine) {
				const counted = { ...row.getLatest().toJSON().counted, ...mine };
				await row.getLatest().incrementalPatch({ counted });
			}
			await finds({
				number,
				counted: { cash, ...others },
				closed_at_gmt: at(closed),
				till_closed_at_gmt: till === undefined ? null : at(till),
				...hidden,
			});
			const { sync_status, server_number, server_closure_id, printed_number } = row.getLatest();
			expect({
				sync_status,
				number: row.getLatest().number,
				server_number,
				server_closure_id,
				printed_number,
			}).toEqual({
				sync_status: own ? 'synced' : 'superseded',
				number: 6,
				server_number: number,
				server_closure_id: row.id,
				printed_number: 5,
			});
		}
	);

	const another = { number: 10, counted: { cash: '80.0000' } };
	// Revert: take the store's `printed_number` whatever closure it is on.
	it('#4482 T11: another device’s printed number is not taken', async () => {
		const { row, finds } = await lost(false);
		await finds({ ...another, printed_number: 7 });
		const { sync_status, printed_number } = row.getLatest();
		expect({ sync_status, printed_number }).toEqual({
			sync_status: 'superseded',
			printed_number: null,
		});
	});

	// Revert: keep the till's own figures on a superseded row.
	it('#4482 T12: the store’s figures are taken as before', async () => {
		const { row, finds } = await lost();
		const figures = { expected: { cash: '75.0000' }, perpetual_sales_total: '300.0000' };
		await finds({ ...another, ...figures });
		expect(row.getLatest().toJSON()).toMatchObject({ sync_status: 'superseded', ...figures });
	});

	// Revert: let only a `synced` row count one more try in `send`'s catch.
	it('#4482 T13: asks again when the totals cannot be saved after the answer', async () => {
		const { row, finds, sendAgain } = await lost();
		let atAdoption: string | undefined;
		// The store's totals are read after the answer; the next read of the register is their write.
		http.get.mockImplementationOnce(async () => {
			jest.spyOn(userDB, 'getLocal').mockImplementationOnce(async () => {
				atAdoption = row.getLatest().sync_status;
				throw new Error('register not saved');
			});
			return { data: { counters: { ...counters, last_closure_number: 10 } } };
		});
		await finds(another);
		expect(atAdoption).toBe('superseded');
		expect(row.getLatest()).toMatchObject({ sync_status: 'pending', sync_attempts: 1 });
		await sendAgain();
		expect(row.getLatest()).toMatchObject({ sync_status: 'superseded', printed_number: 5 });
	});
});

describe('#4482: a print is marked while the closure is being sent', () => {
	const printedAt = () => '2026-09-11T17:00:00.000Z';
	/** Closure #5, which the store refuses and files under the next number. */
	async function refusedOnce(onRefiled?: () => void) {
		await adoptCounters(userDB, 'site', 'register', { ...counters, last_closure_number: 4 });
		const { session, row } = await closure();
		await session.incrementalPatch({
			sync_status: 'synced',
			server_status: 'closed',
			pending_status: null,
		});
		http.get.mockResolvedValue({ data: { counters: { ...counters, last_closure_number: 5 } } });
		const response = { status: 409, data: { code: 'wcpos_closure_number_invalid' } };
		http.post.mockImplementation(async (_url, body) => {
			if (body.number === 5) throw Object.assign(new Error('refused'), { response });
			onRefiled?.();
			return { status: 201, data: body };
		});
		return row;
	}
	const filed = {
		sync_status: 'synced',
		number: 6,
		server_number: 6,
		printed_number: 5,
		print_count: 1,
		printed_at: printedAt(),
	};

	// Revert: decide the refused row's note from `latest`, read before the new number was minted.
	it('#4482 O1: between the refusal’s read of the row and its write', async () => {
		const row = await refusedOnce();
		const getLocal = userDB.getLocal.bind(userDB);
		let marked = false;
		const spies: { mockRestore(): void }[] = [];
		const spy = jest.spyOn(userDB, 'getLocal').mockImplementation(async (id) => {
			const doc = await getLocal(id);
			if (!doc || jest.isMockFunction(doc.incrementalModify)) return doc;
			const modify = doc.incrementalModify.bind(doc);
			const write = jest.spyOn(doc, 'incrementalModify').mockImplementation(async (change) => {
				const written = await modify(change);
				// Only the mint sets 6: the new number is reserved, the row not yet written.
				if (!marked && written.get('sites.site.registers.register.last_closure_number') === 6) {
					marked = true;
					await recordClosurePrint(row, 1, printedAt, false, 5);
				}
				return written;
			});
			spies.push(write);
			return doc;
		});
		spies.push(spy);
		await drain();
		spies.forEach((each) => each.mockRestore());
		expect(marked).toBe(true);
		expect(row.getLatest()).toMatchObject(filed);
	});

	// Revert: read `printed_number` or `print_count` from `row.getLatest()` before the filing is queued.
	it('#4482 O2: its write is still under way when the filing starts', async () => {
		let mark: Promise<void> | undefined;
		let marked = false;
		let overlapped = false;
		const row = await refusedOnce(() => {
			const queue = db.closures.incrementalWriteQueue;
			const addWrite = queue.addWrite.bind(queue);
			const bulkWrite = queue.storageInstance.bulkWrite.bind(queue.storageInstance);
			let release!: () => void;
			const filing = new Promise<void>((resolve) => (release = resolve));
			jest
				.spyOn(queue.storageInstance, 'bulkWrite')
				.mockImplementationOnce(async (...args) => filing.then(() => bulkWrite(...args)));
			mark = recordClosurePrint(row, 1, printedAt, false, 5).then(() => void (marked = true));
			// The next write queued is the filing's: only then may the mark's reach the storage.
			jest.spyOn(queue, 'addWrite').mockImplementationOnce((...args) => {
				overlapped = !marked;
				release();
				return addWrite(...args);
			});
		});
		await drain();
		await mark;
		expect(overlapped).toBe(true);
		expect(row.getLatest()).toMatchObject(filed);
	});
});

it('blocks a failed named movement and dead-letters the closure after six due attempts', async () => {
	const { session, row } = await closure();
	await session.incrementalPatch({
		sync_status: 'synced',
		server_status: 'closed',
		pending_status: null,
	});
	const movement = await recordMovement(db, {
		sessionId: session.id,
		type: 'paid_out',
		amount: '5',
		reason: 'Milk',
		actor: 7,
	});
	await movement.incrementalPatch({ sync_status: 'failed', sync_error: 'movement_refused' });
	await row.incrementalPatch({ movement_ids: [movement.id] });
	for (let attempt = 1; attempt <= 6; attempt++) {
		await row.incrementalPatch({ sync_next_at: null });
		await drain();
		expect(http.post).not.toHaveBeenCalled();
		expect(row.getLatest()).toMatchObject({
			sync_status: attempt < 6 ? 'pending' : 'failed',
			sync_attempts: attempt,
			sync_error: 'movement_refused',
			synced_rows_at: null,
		});
		if (attempt < 6) {
			expect(row.getLatest().sync_next_at).toBeGreaterThan(Date.now());
			await drain();
			expect(row.getLatest().sync_attempts).toBe(attempt);
		}
	}
	expect(row.getLatest().sync_next_at).toBeNull();
});
describe('retrying a refused movement re-queues the closure it dead-lettered', () => {
	async function deadLettered() {
		const { session, row } = await closure();
		await session.incrementalPatch({
			sync_status: 'synced',
			server_status: 'closed',
			pending_status: null,
		});
		const movement = await recordMovement(db, {
			sessionId: session.id,
			type: 'paid_out',
			amount: '5',
			reason: 'Milk',
			actor: 7,
		});
		await movement.incrementalPatch({ sync_status: 'failed', sync_error: 'movement_refused' });
		await row.incrementalPatch({
			movement_ids: [movement.id],
			sync_status: 'failed',
			sync_attempts: 6,
			sync_next_at: null,
			sync_error: 'movement_refused',
		});
		return { session, row, movement };
	}
	it('posts the closure once and ends synced after the movement is accepted', async () => {
		const { row, movement } = await deadLettered();
		await retryMovement(db, movement.id);
		http.post.mockImplementation(async (url) => ({
			data:
				url === 'movements'
					? serverMovementRow(movement.getLatest().toJSON())
					: { ...row.getLatest().toJSON(), findings: {} },
		}));
		await drain();
		await drain();
		expect(http.post.mock.calls.map(([url]) => url)).toEqual(['movements', 'closures']);
		expect(movement.getLatest().sync_status).toBe('synced');
		expect(row.getLatest().toJSON()).toMatchObject({
			sync_status: 'synced',
			synced_rows_at: expect.any(String),
		});
	});
	it('leaves the closure pending and unsent until the movement syncs', async () => {
		const { row, movement } = await deadLettered();
		await retryMovement(db, movement.id);
		expect(row.getLatest().toJSON()).toMatchObject({
			sync_status: 'pending',
			sync_attempts: 0,
			sync_next_at: null,
			sync_error: null,
		});
		await movement.incrementalPatch({ sync_next_at: Date.now() + 60000 });
		await drain();
		expect(http.post).not.toHaveBeenCalled();
		expect(row.getLatest().toJSON()).toMatchObject({
			sync_status: 'pending',
			synced_rows_at: null,
		});
	});
	it('leaves a failed closure that does not list the retried movement alone', async () => {
		const { session, row, movement } = await deadLettered();
		const other = await recordMovement(db, {
			sessionId: session.id,
			type: 'paid_in',
			amount: '1',
			reason: '',
			actor: 7,
		});
		await other.incrementalPatch({ sync_status: 'failed', sync_error: 'movement_refused' });
		await row.incrementalPatch({ movement_ids: [other.id] });
		await retryMovement(db, movement.id);
		expect(row.getLatest().toJSON()).toMatchObject({
			sync_status: 'failed',
			sync_attempts: 6,
			sync_error: 'movement_refused',
		});
	});
	it('leaves a synced closure that lists the retried movement synced and unsent', async () => {
		const { row, movement } = await deadLettered();
		await row.incrementalPatch({ sync_status: 'synced', sync_error: null });
		await retryMovement(db, movement.id);
		expect(row.getLatest().sync_status).toBe('synced');
		http.post.mockImplementation(async () => ({
			data: serverMovementRow(movement.getLatest().toJSON()),
		}));
		await drain();
		await drain();
		expect(http.post.mock.calls.map(([url]) => url)).toEqual(['movements']);
		expect(row.getLatest().sync_status).toBe('synced');
	});
	it('fails the closure again by the existing path when the movement is refused again', async () => {
		const { row, movement } = await deadLettered();
		await retryMovement(db, movement.id);
		http.post.mockRejectedValue({
			response: { status: 403, data: { code: 'movement_refused_again' } },
		});
		await drain();
		expect(movement.getLatest().toJSON()).toMatchObject({
			sync_status: 'failed',
			sync_error: 'movement_refused_again',
		});
		expect(row.getLatest().toJSON()).toMatchObject({ sync_status: 'pending', sync_attempts: 1 });
		for (let attempt = 2; attempt <= 6; attempt++) {
			await row.incrementalPatch({ sync_next_at: null });
			await drain();
		}
		expect(http.post.mock.calls.map(([url]) => url)).toEqual(['movements']);
		expect(row.getLatest().toJSON()).toMatchObject({
			sync_status: 'failed',
			sync_attempts: 6,
			sync_next_at: null,
			sync_error: 'movement_refused_again',
		});
	});
});
it('resubmits the current closure with re-adopted perpetual totals', async () => {
	const { session, row } = await closure();
	await session.incrementalPatch({
		sync_status: 'synced',
		server_status: 'closed',
		pending_status: null,
	});
	await row.incrementalPatch({ period_sales_total: '20', period_refunds_total: '3' });
	http.post.mockRejectedValueOnce({
		response: { status: 409, data: { code: 'wcpos_closure_number_invalid' } },
	});
	http.post.mockImplementation(async (_url, body) => ({
		data: { ...row.getLatest().toJSON(), ...body },
	}));
	http.get.mockResolvedValue({
		data: {
			counters: {
				last_closure_number: 8,
				perpetual_sales_total: '100',
				perpetual_refunds_total: '10',
			},
		},
	});
	await drain();
	expect(http.get).toHaveBeenCalledWith('registers/register');
	expect(http.post.mock.calls[1][1]).toMatchObject({
		number: 9,
		perpetual_sales_total: '120.0000',
		perpetual_refunds_total: '13.0000',
	});
	expect(row.getLatest().sync_status).toBe('synced');
});

it.each([403, 503])(
	'titles a permanent closure upload refusal and leaves a retry untitled (%s)',
	async (status) => {
		const { session, row } = await closure();
		await session.incrementalPatch({
			sync_status: 'synced',
			server_status: 'closed',
			pending_status: null,
		});
		http.post.mockRejectedValueOnce({ response: { status } });
		await drain();
		const calls = [
			...logger.debug.mock.calls,
			...logger.warn.mock.calls,
			...logger.error.mock.calls,
		];
		expect(calls).toHaveLength(1);
		expect(calls[0][1]?.context).toMatchObject({ endpoint: 'closures', closureId: row.id, status });
		if (status === 403) {
			expect(calls[0][1]?.context).toHaveProperty('type', 'register.upload-refused');
		} else {
			expect(calls[0][1]?.context).not.toHaveProperty('type');
		}
	}
);

it.each([
	['2026-09-15T10:00:00', 'Tue, 15 Sep 2026 10:00:05 GMT', '2026-09-15T10:00:00.000Z'],
	[undefined, 'Tue, 15 Sep 2026 10:00:05 GMT', '2026-09-15T10:00:05.000Z'],
	[undefined, undefined, null],
])(
	'anchors detail to server time %s / %s, never device time',
	async (as_of_gmt, date, expectedAt) => {
		const row = await open();
		await row.incrementalPatch({ sync_status: 'synced' });
		const movement = await recordMovement(db, {
			sessionId: row.id,
			type: 'paid_in',
			amount: '20',
			reason: 'Float',
			actor: 7,
		});
		http.get.mockResolvedValueOnce({ data: [row.getLatest().toJSON()] }).mockResolvedValueOnce({
			data: {
				...row.getLatest().toJSON(),
				expected: { cash: '120' },
				as_of_gmt,
				movements: [movement.toJSON()],
			},
			headers: { date },
		});
		await refreshSessions({
			registerId: 'register',
			http,

			storeDB: db,
		});
		expect(row.getLatest().toJSON()).toMatchObject({
			server_expected_at: expectedAt,
			server_movement_ids: [movement.id],
		});
		expect(movement.getLatest().sync_status).toBe('pending');
	}
);

it('persists snapshot membership arrays and clears them when an older detail omits them', async () => {
	const row = await open();
	await row.incrementalPatch({ sync_status: 'synced' });
	for (const ids of [
		{
			order_ids: [1, 2],
			ledger_row_ids: ['cash', 'card'],
			refund_ids: [20],
			ledger_rows: [{ id: 'cash', updated_at_gmt: '2026-09-15T08:00:00', status: 'captured' }],
			refunds: [{ id: 20, updated_at_gmt: '2026-09-15T08:00:00' }],
		},
		{ order_ids: [], ledger_row_ids: [], refund_ids: [], ledger_rows: [], refunds: [] },
		{},
	]) {
		http.get.mockResolvedValueOnce({ data: [row.getLatest().toJSON()] }).mockResolvedValueOnce({
			data: {
				...row.getLatest().toJSON(),
				expected: { cash: '100' },
				as_of_gmt: '2026-09-15T09:00:00',
				movements: [],
				...ids,
			},
		});
		await refreshSessions({
			registerId: 'register',
			http,

			storeDB: db,
		});
		expect(row.getLatest().toJSON()).toMatchObject({
			server_order_ids: ids.order_ids ?? null,
			server_ledger_row_ids: ids.ledger_row_ids ?? null,
			server_refund_ids: ids.refund_ids ?? null,
			server_ledger_rows: ids.ledger_rows ?? null,
			server_refunds: ids.refunds ?? null,
		});
	}
});

// The server stamps who counts; the local transition must not guess that identity.
it('merges counting_by from the server after the local count starts', async () => {
	const row = await open();
	http.post.mockResolvedValueOnce({ data: { ...row.toJSON(), status: 'open' } });
	await drain();
	const counting = await startCounting(db, row.id);
	expect(counting.counting_by).toBeUndefined();
	http.post.mockResolvedValueOnce({ data: { ...counting.toJSON(), counting_by: 8 } });
	await drain();
	expect(row.getLatest().counting_by).toBe(8);
});

// Removing the carry schema properties would silently prune the server's source note.
it('adopts the carried float source fields from a server session', async () => {
	const source = await open();
	await adoptSessionRow(db.register_sessions, {
		...source.toMutableJSON(),
		id: 'carried',
		float_source: 'carried',
		carried_from_closure_id: 'closure',
	});
	expect((await db.register_sessions.findOne('carried').exec())?.toJSON()).toMatchObject({
		float_source: 'carried',
		carried_from_closure_id: 'closure',
		sync_status: 'synced',
	});
});

it('stores the ISO opening time when it adopts a server row in the server form', async () => {
	const source = await open();
	await adoptSessionRow(db.register_sessions, {
		...source.toMutableJSON(),
		id: 'served',
		opened_at_gmt: '2026-09-16 09:05:07',
	});
	expect((await db.register_sessions.findOne('served').exec())?.opened_at_gmt).toBe(
		'2026-09-16T09:05:07.000Z'
	);
});

describe('#3307: a delivered closure is counted once in the register totals', () => {
	type Period = { period_sales_total?: string; period_refunds_total?: string };
	const server = (sales: string, refunds: string) => ({
		last_closure_number: 1,
		perpetual_sales_total: sales,
		perpetual_refunds_total: refunds,
	});
	async function totals() {
		const register = (await readRegister(userDB))!.sites.site.registers!.register;
		const row = register.closure_reservation!.row;
		return {
			register: [register.perpetual_sales_total, register.perpetual_refunds_total],
			reservation: [row.perpetual_sales_total, row.perpetual_refunds_total],
		};
	}
	/** A closed session whose applied closure has a period of 10 on totals of 0: the register carries 10. */
	async function applied(period: Period) {
		const { session, row } = await closure();
		await session.incrementalPatch({
			sync_status: 'synced',
			server_status: 'closed',
			pending_status: null,
		});
		const reserved = await reviseClosureReservation(userDB, 'site', 'register', {
			...row.toJSON(),
			...period,
		});
		await row.incrementalPatch({
			...period,
			perpetual_sales_total: reserved.perpetual_sales_total,
			perpetual_refunds_total: reserved.perpetual_refunds_total,
		});
		return row;
	}
	async function deliver(period: Period, counters: ReturnType<typeof server>) {
		const row = await applied(period);
		http.post.mockImplementation(async () => ({
			data: { ...row.getLatest().toJSON(), number: 1, counters },
		}));
		await drain();
		expect(row.getLatest().sync_status).toBe('synced');
	}

	it.each([
		['sales', { period_sales_total: '10' }, server('10.0000', '0.0000'), ['10.0000', '0.0000']],
		['refunds', { period_refunds_total: '10' }, server('0.0000', '10.0000'), ['0.0000', '10.0000']],
	])(
		'a delivered period of %s is already in the server counters it echoes',
		async (_, period, counters, expected) => {
			await deliver(period, counters);
			expect(await totals()).toEqual({ register: expected, reservation: expected });
		}
	);

	it('a binding refresh after the delivery adopts the same counters without doubling', async () => {
		await deliver({ period_sales_total: '10' }, server('10.0000', '0.0000'));
		await adoptCounters(userDB, 'site', 'register', server('10.0000', '0.0000'));
		expect(await totals()).toEqual({
			register: ['10.0000', '0.0000'],
			reservation: ['10.0000', '0.0000'],
		});
	});

	it('a closure the server already has (409 wcpos_closure_exists) is not counted again by a refresh', async () => {
		const row = await applied({ period_sales_total: '10' });
		http.post.mockRejectedValue({
			response: {
				status: 409,
				data: { code: 'wcpos_closure_exists', data: { closure_id: 'winner' } },
			},
		});
		await drain();
		expect(row.getLatest().sync_status).toBe('superseded');
		await adoptCounters(userDB, 'site', 'register', server('10.0000', '0.0000'));
		expect(await totals()).toEqual({
			register: ['10.0000', '0.0000'],
			reservation: ['10.0000', '0.0000'],
		});
	});
});

describe('#4400: every unsent closure is in the running total once', () => {
	type Period = [sales: string, refunds: string];
	const [first, second, third]: Period[] = [
		['30', '4'],
		['10', '0'],
		['5', '1'],
	];
	type Body = { number: number } & Record<string, unknown>;
	/** The store: 100 / 10 from another till, and each closure filed once by its id. */
	let filed: Map<string, Body>;
	/** Closures whose figure is not what the store holds once it has them. */
	let mismatches: { sent: unknown[]; store: unknown[] }[];
	let tillSales: unknown[];
	/** The store's totals before any closure of this till. */
	let start: number[];
	const totalsOf = (row: object) => {
		const { perpetual_sales_total, perpetual_refunds_total } = row as Record<string, unknown>;
		return [perpetual_sales_total, perpetual_refunds_total];
	};
	const store = () => {
		const bodies = [...filed.values()];
		const sum = (key: string, from: number) =>
			bodies.reduce((total, body) => total + Number(body[key]), from).toFixed(4);
		return {
			last_closure_number: Math.max(0, ...bodies.map(({ number }) => number)),
			perpetual_sales_total: sum('period_sales_total', start[0]),
			perpetual_refunds_total: sum('period_refunds_total', start[1]),
		};
	};
	const register = async () => (await readRegister(userDB))!.sites.site.registers!.register;
	const till = async () => totalsOf((await register()) ?? {});
	const file = async (body: Body & { id: string }) => {
		tillSales.push((await till())[0]);
		// Only the id: has the store got it? (#4401)
		if (!body.session_id && !filed.has(body.id)) throw refuse(404, 'wcpos_closure_not_found');
		if (!filed.has(body.id)) {
			filed.set(body.id, body);
			const [sent, held] = [totalsOf(body), totalsOf(store())];
			if (String(sent) !== String(held)) mismatches.push({ sent, store: held });
			const [perpetual_sales_total, perpetual_refunds_total] = held;
			const data = { ...body, perpetual_sales_total, perpetual_refunds_total };
			filed.set(body.id, data);
			return { status: 201, data };
		}
		return { status: 200, data: filed.get(body.id) };
	};
	const refuse = (status: number, code: string) =>
		Object.assign(new Error(code), { response: { status, data: { code } } });
	const loseAnswer = () =>
		http.post.mockImplementationOnce(async (_url, body) => {
			await file(body);
			throw new Error('Network Error');
		});
	/** The next full send is refused; the store itself answers a question that comes before it. */
	const refuseNextSend = (error: unknown) =>
		http.post.mockImplementation(async (_url, body) => {
			if (!body.session_id) return file(body);
			http.post.mockImplementation(async (_next, later) => file(later));
			throw error;
		});
	const readStore = () => adoptCounters(userDB, 'site', 'register', store(), { storeDB: db });
	const closurePosts = () =>
		http.post.mock.calls.filter(([url]) => url === 'closures').map(([, body]) => body);
	const sent = () =>
		closurePosts()
			.filter((body) => body.session_id)
			.map((body) => totalsOf(body));
	const questions = () =>
		closurePosts()
			.filter((body) => !body.session_id)
			.map(({ id }) => id);
	const printed = (row: ClosureDocument) => totalsOf(row.getLatest().toJSON());
	const statuses = (rows: ClosureDocument[]) => rows.map((row) => row.getLatest().sync_status);
	const drainAgain = async (row: ClosureDocument) => {
		await row.getLatest().incrementalPatch({ sync_next_at: null });
		await drain();
	};
	/** Closed offline, one after the other; the store already has the sessions as closed. */
	async function offline(...periods: Period[]) {
		const rows: ClosureDocument[] = [];
		for (const [period_sales_total, period_refunds_total] of periods) {
			const { session, row } = await closure();
			await session.getLatest().incrementalPatch({
				sync_status: 'synced',
				server_status: 'closed',
				pending_status: null,
			});
			const period = { period_sales_total, period_refunds_total };
			const reserved = await reviseClosureReservation(userDB, 'site', 'register', {
				...row.toJSON(),
				...period,
			});
			await row.incrementalPatch({
				...period,
				perpetual_sales_total: reserved.perpetual_sales_total,
				perpetual_refunds_total: reserved.perpetual_refunds_total,
			});
			rows.push(row);
		}
		return rows;
	}
	const at130 = ['130.0000', '14.0000'];
	const at140 = ['140.0000', '14.0000'];
	const at145 = ['145.0000', '15.0000'];
	beforeEach(() => {
		filed = new Map();
		mismatches = [];
		tillSales = [];
		start = [100, 10];
		http.get.mockReset();
		http.post.mockImplementation(async (_url, body) => file(body));
	});
	afterEach(() => {
		expect(mismatches).toEqual([]);
	});

	it.each([
		['T1, one closure', [first], [at130]],
		['T2, two offline', [first, second], [at130, at140]],
		['T3, three offline', [first, second, third], [at130, at140, at145]],
	])('%s: each is sent as the store will hold it', async (_, periods, figures) => {
		const rows = await offline(...periods);
		const end = figures[figures.length - 1];
		await readStore();
		expect(await till()).toEqual(end);
		await drain();
		expect(statuses(rows)).toEqual(periods.map(() => 'synced'));
		expect(sent()).toEqual(figures);
		expect(rows.map(printed)).toEqual(figures);
		expect(await till()).toEqual(end);
	});

	it('T4: a delivered closure is not counted again on the next read', async () => {
		const rows = await offline(first, second);
		await readStore();
		await rows[1].getLatest().incrementalPatch({ sync_next_at: Date.now() + 60000 });
		await drain();
		expect(statuses(rows)).toEqual(['synced', 'pending']);
		await readStore();
		expect(await till()).toEqual(at140);
		await drainAgain(rows[1]);
		expect(sent()).toEqual([at130, at140]);
		expect(await till()).toEqual(at140);
	});

	it('T5: a closure whose answer was lost is not sent again: the store is asked and has it', async () => {
		const rows = await offline(first, second);
		await readStore();
		loseAnswer();
		await drain();
		expect(rows[0].getLatest()).toMatchObject({ sync_status: 'pending', sync_attempts: 1 });
		await readStore();
		expect(await till()).toEqual(at140);
		await drainAgain(rows[0]);
		expect(sent()).toEqual([at130, at140]);
		expect(statuses(rows)).toEqual(['synced', 'synced']);
		expect(totalsOf(filed.get(rows[0].id)!)).toEqual(at130);
		expect(printed(rows[0])).toEqual(at130);
		expect(tillSales).toEqual(['140.0000', '140.0000', '140.0000']);
		expect(await till()).toEqual(at140);
	});

	it('T5b: a third closure made after the lost answer builds on the kept figure', async () => {
		const rows = await offline(first, second);
		await readStore();
		loseAnswer();
		await drain();
		await readStore();
		const [last] = await offline(third);
		expect(printed(last)).toEqual(at145);
		await drainAgain(rows[0]);
		expect(sent()).toEqual([at130, at140, at145]);
		expect(await till()).toEqual(at145);
	});

	it('T5c: a closure made after the lost answer prints the figure it is sent with', async () => {
		const [row] = await offline(first);
		await readStore();
		loseAnswer();
		await drain();
		await readStore();
		const [next] = await offline(second);
		expect(printed(next)).toEqual(at140);
		await drainAgain(row);
		expect(sent()).toEqual([at130, at140]);
		expect(await till()).toEqual(at140);
	});

	it('T6: each period stays in once when the first closure gets a new number', async () => {
		const rows = await offline(first, second);
		await readStore();
		http.get.mockResolvedValue({ data: { counters: { ...store(), last_closure_number: 5 } } });
		http.post.mockRejectedValueOnce(refuse(409, 'wcpos_closure_number_invalid'));
		await drain();
		expect(rows[0].getLatest()).toMatchObject({ number: 6, number_retried: true });
		expect(statuses(rows)).toEqual(['synced', 'synced']);
		expect(sent()).toEqual([at130, at130, at140]);
		expect(await till()).toEqual(at140);
	});

	it('T8: answers without totals leave the till as it is', async () => {
		const rows = await offline(first, second);
		await readStore();
		http.post.mockImplementation(async (_url, body) => {
			await file(body);
			return { data: { id: body.id, number: body.number } };
		});
		await drain();
		expect(statuses(rows)).toEqual(['synced', 'synced']);
		expect(sent()).toEqual([at130, at140]);
		expect(await till()).toEqual(at140);
		await readStore();
		expect(await till()).toEqual(at140);
	});

	it('T9: the till differs from the store by exactly a refused closure', async () => {
		const rows = await offline(first, second, third);
		await readStore();
		http.post.mockRejectedValueOnce(refuse(422, 'rest_invalid_param'));
		await drain();
		expect(statuses(rows)).toEqual(['failed', 'synced', 'synced']);
		const at115 = ['115.0000', '11.0000'];
		expect(sent()).toEqual([at130, ['110.0000', '10.0000'], at115]);
		expect(await till()).toEqual(at145);
		expect(totalsOf(store())).toEqual(at115);
		expect((await till()).map((total, i) => Number(total) - Number(at115[i]))).toEqual([30, 4]);
	});

	it('T12: a closure that never arrived is sent again as 150 / 14', async () => {
		http.get.mockImplementation(async () => ({ data: { counters: store() } }));
		const [row] = await offline(first);
		await readStore();
		http.post.mockRejectedValueOnce(new Error('Network Error'));
		await drain();
		filed.set('another till', { number: 7, period_sales_total: '20', period_refunds_total: '0' });
		await readStore();
		expect(await register()).toMatchObject({ last_closure_number: 7 });
		expect(await till()).toEqual(at130);
		await drainAgain(row);
		const at150 = ['150.0000', '14.0000'];
		expect(sent()).toEqual([at130, at150]);
		expect(totalsOf(filed.get(row.id)!)).toEqual(at150);
		expect(printed(row)).toEqual(at150);
		expect(await till()).toEqual(at150);
	});

	it.each(['pending', 'failed'] as const)(
		'T13: a %s closure held by a refused movement was never sent',
		async (sync_status) => {
			const [row] = await offline(first);
			const movement = await recordMovement(db, {
				sessionId: row.session_id,
				type: 'paid_out',
				amount: '5',
				reason: 'Milk',
				actor: 7,
			});
			await movement.incrementalPatch({ sync_status: 'failed', sync_error: 'movement_refused' });
			await row.getLatest().incrementalPatch({ movement_ids: [movement.id] });
			await drain();
			expect(row.getLatest()).toMatchObject({ sync_status: 'pending', sync_attempts: 1 });
			await row.getLatest().incrementalPatch({ sync_status });
			await readStore();
			expect(await till()).toEqual(at130);
			await retryMovement(db, movement.id);
			expect(row.getLatest()).toMatchObject({ sync_status: 'pending', sync_attempts: 0 });
			await readStore();
			http.post.mockImplementation(async (url, body) =>
				url === 'movements'
					? { data: serverMovementRow(movement.getLatest().toJSON()) }
					: file(body)
			);
			await drain();
			await drain();
			expect(statuses([row])).toEqual(['synced']);
			expect(sent()).toEqual([at130]);
			expect(await till()).toEqual(at130);
		}
	);

	it('T14: an app killed during the first request finds the closure as sent', async () => {
		const [row] = await offline(first);
		await readStore();
		let saved = row.getLatest().toMutableJSON();
		http.post.mockImplementationOnce(async (_url, body) => {
			await file(body);
			saved = row.getLatest().toMutableJSON();
			throw new Error('killed');
		});
		await drain();
		expect(saved).toMatchObject({ sync_status: 'pending', sync_attempts: 1 });
		expect(totalsOf(saved)).toEqual(at130);
		// As the next start finds it: nothing of the failure was written.
		await row.getLatest().incrementalPatch({ ...saved, sync_next_at: null, sync_error: null });
		await readStore();
		expect(await till()).toEqual(at130);
		await drain();
		expect(sent()).toEqual([at130]);
		expect(await till()).toEqual(at130);
	});

	describe('reading the store before a first send', () => {
		const at110 = ['110.0000', '10.0000'];
		beforeEach(() => {
			http.get.mockImplementation(async () => ({ data: { counters: store() } }));
		});

		it('T15: the first is put back after the second lost its answer', async () => {
			const rows = await offline(first, second);
			http.post.mockRejectedValueOnce(refuse(422, 'refused'));
			loseAnswer();
			await drain();
			expect(statuses(rows)).toEqual(['failed', 'pending']);
			await rows[0].getLatest().incrementalPatch(pending);
			await drainAgain(rows[1]);
			expect(sent()).toEqual([at130, at110, at140]);
			expect(statuses(rows)).toEqual(['synced', 'synced']);
			expect(await till()).toEqual(at140);
		});

		it('T16: the second counts the renumbered first whose answer was lost', async () => {
			const rows = await offline(first, second);
			http.get.mockResolvedValueOnce({ data: { counters: store() } });
			http.get.mockResolvedValueOnce({ data: {} });
			http.get.mockResolvedValueOnce({
				data: { counters: { ...store(), last_closure_number: 5 } },
			});
			http.post.mockRejectedValueOnce(refuse(409, 'wcpos_closure_number_invalid'));
			loseAnswer();
			await drain();
			expect(rows[0].getLatest()).toMatchObject({ number: 6, number_retried: true });
			expect(statuses(rows)).toEqual(['pending', 'pending']);
			expect(sent()).toEqual([at130, at130]);
			await drain();
			expect(statuses(rows)).toEqual(['synced', 'synced']);
			expect(sent()).toEqual([at130, at130, at140]);
			expect(await till()).toEqual(at140);
		});

		it('T17: correcting the first keeps the figure already sent for the second', async () => {
			const [a, b] = await offline(first, second);
			http.post.mockRejectedValueOnce(refuse(422, 'refused'));
			loseAnswer();
			await drain();
			expect(statuses([a, b])).toEqual(['failed', 'pending']);
			const session = (await db.register_sessions.findOne(a.session_id).exec())!;
			const payment = {
				id: 'cash',
				session_id: session.id,
				kind: 'cash',
				method_id: 'cash',
				status: 'captured',
				amount: '35',
				refunded_amount: '4',
			};
			const meta_data = [{ key: '_wcpos_payments', value: { schema: 1, payments: [payment] } }];
			await writeClosure({
				storeDB: db,
				userDB,
				siteUuid: 'site',
				session: session.toJSON(true),
				counted: '131',
				otherTenders: {},
				movements: [],
				orders: [{ uuid: 'order', payload: { meta_data } }],
				revise: true,
			});
			expect(printed(b)).toEqual(at110);
			const engineDB = await createEngineDatabase(['orders', 'refunds']);
			try {
				await addWriteQueue(engineDB);
				await engineDB.collections.orders.insert(
					engineOrder({ uuid: 'order', id: 101, meta_data })
				);
				await b.getLatest().incrementalPatch({ sync_next_at: null });
				await drainRegisterSessionQueue({
					storeDB: db,
					userDB,
					siteUuid: 'site',
					engine: createFakeEngine(engineDB),
					scopeId: 'test-scope',
					http,
				});
			} finally {
				await engineDB.close();
			}
			const corrected = ['145.0000', '14.0000'];
			expect(sent()).toEqual([at130, at110, corrected]);
			expect(statuses([a, b])).toEqual(['synced', 'synced']);
			expect(await till()).toEqual(corrected);
		});

		it('T18: the till has never read the store', async () => {
			await offline(first);
			await drain();
			expect(sent()).toEqual([at130]);
			expect(await till()).toEqual(at130);
		});

		it('T19: a till updated from 2.0 recovers the first period', async () => {
			await offline(first, second);
			await adoptCounters(userDB, 'site', 'register', store());
			expect(await till()).toEqual(at110);
			await drain();
			expect(sent()).toEqual([at130, at140]);
			expect(await till()).toEqual(at140);
		});

		it('T20: a network error and a 503 defer the read without counting a send', async () => {
			const [row] = await offline(first);
			http.get.mockRejectedValueOnce(new Error('Network Error'));
			http.get.mockRejectedValueOnce(refuse(503, 'unavailable'));
			const waiting = {
				sync_status: 'pending',
				sync_attempts: 0,
				sync_next_at: expect.any(Number),
			};
			await drain();
			expect(sent()).toEqual([]);
			expect(row.getLatest()).toMatchObject(waiting);
			await offline(second);
			await drainAgain(row);
			expect(sent()).toEqual([]);
			expect(row.getLatest()).toMatchObject(waiting);
			await drainAgain(row);
			expect(sent()).toEqual([at130, at140]);
			expect(await till()).toEqual(at140);
		});

		it.each([401, 403, 404, 200])(
			'T21, U3, U3b: without totals (%s) nothing is sent until a read has them',
			async (status) => {
				const rows = await offline(first);
				if (status === 200) {
					http.get.mockResolvedValue({ data: { counters: { last_closure_number: 0 } } });
				} else http.get.mockRejectedValue(refuse(status, 'unavailable'));
				const before = Date.now();
				await drain();
				expect(closurePosts()).toEqual([]);
				const held = rows[0].getLatest().toJSON();
				expect(held).toMatchObject({ sync_status: 'pending', sync_attempts: 0 });
				expect(held.sync_next_at).toBeGreaterThanOrEqual(before + backoffMs(0));
				expect(held.sync_next_at).toBeLessThanOrEqual(Date.now() + backoffMs(0));
				http.get.mockImplementation(async () => ({ data: { counters: store() } }));
				await drainAgain(rows[0]);
				expect(questions()).toEqual([]);
				expect(sent()).toEqual([at130]);
				expect(statuses(rows)).toEqual(['synced']);
				expect(await till()).toEqual(at130);
			}
		);

		it('T22: only the two first sends and the resend read the register', async () => {
			const [row, next] = await offline(first, second);
			loseAnswer();
			await drain();
			const reads = [['registers/register'], [`sessions/${row.id}`]];
			expect(http.get.mock.calls).toEqual(reads);
			await drainAgain(row);
			const later = [['registers/register'], ['registers/register'], [`sessions/${next.id}`]];
			expect(http.get.mock.calls).toEqual([...reads, ...later]);
			for (const read of http.get.mock.invocationCallOrder.slice(2)) {
				expect(read).toBeGreaterThan(http.post.mock.invocationCallOrder[1]);
				expect(read).toBeLessThan(http.post.mock.invocationCallOrder[2]);
			}
			expect(sent()).toEqual([at130, at140]);
			expect(await till()).toEqual(at140);
		});

		it('T23: a closure set aside during the read stays unsent', async () => {
			const [row] = await offline(first);
			http.get.mockImplementationOnce(async () => {
				await row.getLatest().incrementalPatch({ sync_status: 'failed' });
				return { data: { counters: store() } };
			});
			await drain();
			expect(sent()).toEqual([]);
			expect(row.getLatest()).toMatchObject({ sync_status: 'failed', sync_attempts: 0 });
		});
	});

	it.each([
		['keeps the receipt snapshot when the figure stays', true, 'old'],
		['drops the receipt snapshot when the figure changes', false, undefined],
	])('%s', async (_, readFirst, kept) => {
		if (readFirst) await readStore();
		const [row] = await offline(first);
		await row.getLatest().incrementalPatch({ receipt_snapshot: 'old' });
		await readStore();
		await drain();
		expect(sent()).toEqual([at130]);
		expect(row.getLatest().receipt_snapshot).toBe(kept);
	});

	it("counts the reservation of a closure in another cashier's database", async () => {
		const rows = await offline(first, second);
		await rows[1].getLatest().remove();
		await readStore();
		expect(await till()).toEqual(at140);
		await drain();
		expect(sent()).toEqual([at130]);
		expect(await till()).toEqual(at140);
	});

	it('T24: a delivered closure of another cashier is not counted again', async () => {
		const [delivered] = await offline(first);
		await readStore();
		await drain();
		expect(await till()).toEqual(at130);
		await delivered.getLatest().remove();
		await readStore();
		expect(await till()).toEqual(at130);
		const [row] = await offline(second);
		expect(printed(row)).toEqual(at140);
		await drain();
		expect(sent()).toEqual([at130, at140]);
		expect(await till()).toEqual(at140);
	});

	it('T25: a closure refused for its number is sent with the totals read after the refusal', async () => {
		const [row] = await offline(first);
		http.get.mockImplementation(async () => ({ data: { counters: store() } }));
		http.post.mockImplementationOnce(async () => {
			filed.set('other-till', {
				id: 'other-till',
				number: 1,
				period_sales_total: '20',
				period_refunds_total: '0',
			});
			throw refuse(409, 'wcpos_closure_number_invalid');
		});
		await drain();
		expect(statuses([row])).toEqual(['synced']);
		expect(row.getLatest()).toMatchObject({ number: 2, number_retried: true });
		const at150 = ['150.0000', '14.0000'];
		expect(sent()).toEqual([at130, at150]);
		expect(printed(row)).toEqual(at150);
		expect(await till()).toEqual(at150);
	});

	const elsewhere = {
		id: 'other-till',
		number: 1,
		period_sales_total: '30',
		period_refunds_total: '4',
	};
	const exists = {
		response: {
			status: 409,
			data: { code: 'wcpos_closure_exists', data: { closure_id: elsewhere.id } },
		},
	};

	it('T26: two offline, the store already has the first under another id', async () => {
		const rows = await offline(first, second);
		filed.set(elsewhere.id, elsewhere);
		http.post.mockRejectedValueOnce(exists);
		http.get.mockImplementation(async () => ({ data: { counters: store() } }));
		await drain();
		expect(statuses(rows)).toEqual(['superseded', 'synced']);
		expect(sent()).toEqual([['160.0000', '18.0000'], at140]);
		expect(await till()).toEqual(at140);
		const [last] = await offline(third);
		expect(printed(last)).toEqual(at145);
		await drain();
		expect(sent()[2]).toEqual(at145);
		expect(await till()).toEqual(at145);
	});

	it('T26b: one after the other, the store already has the first under another id', async () => {
		await offline(first);
		filed.set(elsewhere.id, elsewhere);
		http.post.mockRejectedValueOnce(exists);
		http.get.mockImplementation(async () => ({ data: { counters: store() } }));
		await drain();
		expect(await till()).toEqual(at130);
		const [next] = await offline(second);
		expect(printed(next)).toEqual(at140);
		await drain();
		expect(sent()[1]).toEqual(at140);
		const [last] = await offline(third);
		expect(printed(last)).toEqual(at145);
		await drain();
		expect(sent()[2]).toEqual(at145);
		expect(await till()).toEqual(at145);
	});

	it.each([new Error('Network Error'), refuse(503, 'unavailable')])(
		'T26c: the store goes away before the read after the 409 (%s)',
		async (error) => {
			const rows = await offline(first, second);
			filed.set(elsewhere.id, elsewhere);
			http.get
				.mockImplementationOnce(async () => ({ data: { counters: store() } }))
				.mockResolvedValueOnce({ data: {} })
				.mockRejectedValueOnce(error)
				.mockImplementation(async () => ({ data: { counters: store() } }));
			http.post.mockRejectedValueOnce(exists);
			refuseNextSend(exists);
			await drain();
			expect(rows[0].getLatest()).toMatchObject({
				sync_status: 'pending',
				sync_attempts: 1,
				sync_next_at: expect.any(Number),
			});
			expect(sent()).toHaveLength(1);
			await drainAgain(rows[0]);
			expect(statuses(rows)).toEqual(['superseded', 'synced']);
			const at160 = ['160.0000', '18.0000'];
			expect(sent()).toEqual([at160, at160, at140]);
			expect(await till()).toEqual(at140);
		}
	);

	it('T26d, U5: without totals both wait, then leave in order', async () => {
		http.get.mockRejectedValue(refuse(403, 'unavailable'));
		const rows = await offline(first, second);
		await drain();
		expect(closurePosts()).toEqual([]);
		expect(statuses(rows)).toEqual(['pending', 'pending']);
		http.get.mockImplementation(async () => ({ data: { counters: store() } }));
		await drainAgain(rows[0]);
		expect(closurePosts().map(({ id }) => id)).toEqual(rows.map(({ id }) => id));
		expect(sent()).toEqual([at130, at140]);
		expect(statuses(rows)).toEqual(['synced', 'synced']);
	});

	const at160 = ['160.0000', '18.0000'];
	const at170 = ['170.0000', '18.0000'];
	const answers = async () => ({ data: { counters: store() } });
	/** The next closure is right again: printed, sent and in the till's total. */
	async function thirdIsRight() {
		const [last] = await offline(third);
		expect(printed(last)).toEqual(at145);
		await drain();
		expect(statuses([last])).toEqual(['synced']);
		expect(sent().pop()).toEqual(at145);
		expect(await till()).toEqual(at145);
	}

	it.each([401, 403])(
		'T31: the read after the 409 is refused once (%s), the next one corrects the total',
		async (status) => {
			const [row] = await offline(first);
			filed.set(elsewhere.id, elsewhere);
			http.post.mockRejectedValueOnce(exists);
			http.get
				.mockImplementationOnce(answers)
				.mockResolvedValueOnce({ data: {} })
				.mockRejectedValueOnce(refuse(status, 'unavailable'))
				.mockImplementation(answers);
			await drain();
			expect(statuses([row])).toEqual(['superseded']);
			const [next] = await offline(second);
			expect(printed(next)).toEqual(at170);
			await drain();
			expect(sent()).toEqual([at160, at140]);
			await thirdIsRight();
			expect(sent()).toEqual([at160, at140, at145]);
		}
	);

	it('T32, known limit: while the read stays refused the second goes out at 170 / 18', async () => {
		await offline(first);
		filed.set(elsewhere.id, elsewhere);
		http.post.mockRejectedValueOnce(exists);
		http.get.mockImplementationOnce(answers).mockRejectedValue(refuse(403, 'unavailable'));
		await drain();
		const [next] = await offline(second);
		await drain();
		expect(statuses([next])).toEqual(['synced']);
		expect(sent()).toEqual([at160, at170]);
		expect(mismatches.splice(0)).toEqual([{ sent: at170, store: at140 }]);
		expect(await till()).toEqual(at140);
		await thirdIsRight();
	});

	it('T33: the row cannot be saved after the 409', async () => {
		const rows = await offline(first, second);
		filed.set(elsewhere.id, elsewhere);
		http.post.mockRejectedValueOnce(exists);
		refuseNextSend(exists);
		http.get.mockImplementation(answers);
		let failures = 0;
		db.closures.preSave((next) => {
			if (next.sync_status !== 'superseded' || failures) return;
			failures += 1;
			throw new Error('row not saved');
		}, false);
		await drain();
		expect(failures).toBe(1);
		expect(statuses(rows)).toEqual(['pending', 'pending']);
		await readStore();
		await drainAgain(rows[0]);
		expect(statuses(rows)).toEqual(['superseded', 'synced']);
		expect(sent()).toEqual([at160, at160, at140]);
		expect(await till()).toEqual(at140);
		await thirdIsRight();
	});

	// Revert: count one more try for every superseded row in send's catch.
	it('T33b: the totals cannot be saved after the 409: the closure is sent as a first one, not asked for', async () => {
		const [row] = await offline(first);
		filed.set(elsewhere.id, elsewhere);
		http.post.mockRejectedValueOnce(exists);
		refuseNextSend(exists);
		let atAdoption: string | undefined;
		let spy: { mockRestore(): void } | undefined;
		http.get.mockImplementation(async () => {
			if (!atAdoption && closurePosts().length === 1) {
				spy = jest.spyOn(userDB, 'getLocal').mockImplementationOnce(async () => {
					atAdoption = row.getLatest().sync_status;
					throw new Error('register not saved');
				});
			}
			return answers();
		});
		await drain();
		spy?.mockRestore();
		expect(atAdoption).toBe('superseded');
		expect(row.getLatest()).toMatchObject({ sync_status: 'pending', sync_attempts: 0 });
		await readStore();
		await drainAgain(row);
		expect(row.getLatest().sync_status).toBe('superseded');
		expect(questions()).toEqual([]);
		expect(sent()).toHaveLength(2);
		expect(await till()).toEqual(at130);
	});

	it('T34: the register screen reads the store during the answer', async () => {
		const rows = await offline(first, second);
		filed.set(elsewhere.id, elsewhere);
		http.post.mockRejectedValueOnce(exists);
		http.get
			.mockImplementationOnce(answers)
			.mockImplementationOnce(async () => {
				await readStore();
				return answers();
			})
			.mockImplementation(answers);
		await drain();
		expect(statuses(rows)).toEqual(['superseded', 'synced']);
		expect(sent()).toEqual([at160, at140]);
		expect(await till()).toEqual(at140);
		await thirdIsRight();
	});

	it("T35: the next cashier's read corrects the total", async () => {
		const rows = await offline(first);
		filed.set(elsewhere.id, elsewhere);
		http.post.mockRejectedValueOnce(exists);
		http.get
			.mockImplementationOnce(answers)
			.mockRejectedValueOnce(refuse(401, 'unavailable'))
			.mockImplementation(answers);
		await drain();
		expect(statuses(rows)).toEqual(['superseded']);
		await rows[0].getLatest().remove();
		await readStore();
		expect(await till()).toEqual(at130);
		const [next] = await offline(second);
		expect(printed(next)).toEqual(at140);
		await drain();
		expect(sent()).toEqual([at160, at140]);
		await thirdIsRight();
	});

	it('T36: the total is corrected once the other closure has its answer', async () => {
		const rows = await offline(first, second);
		filed.set(elsewhere.id, elsewhere);
		http.get.mockImplementation(answers);
		http.post.mockRejectedValueOnce(refuse(422, 'refused'));
		loseAnswer();
		await drain();
		expect(statuses(rows)).toEqual(['failed', 'pending']);
		await rows[0].getLatest().incrementalPatch(pending);
		refuseNextSend(exists);
		await drain();
		expect(statuses(rows)).toEqual(['superseded', 'synced']);
		expect(await till()).toEqual(at140);
		await thirdIsRight();
		expect(sent()).toEqual([at160, at140, at170, at145]);
	});

	const unchecked = 'Register totals could not be checked';
	const at180 = ['180.0000', '21.0000'];
	const at185 = ['185.0000', '22.0000'];
	/** 50 / 7, which the store has under another id, then `first`, filed before it: no answer yet. */
	async function filedBeforeAnother() {
		http.get.mockImplementation(answers);
		const rows = await offline(['50', '7'], first);
		http.post.mockRejectedValueOnce(refuse(422, 'refused'));
		loseAnswer();
		await drain();
		expect(statuses(rows)).toEqual(['failed', 'pending']);
		const other = { ...elsewhere, period_sales_total: '50', period_refunds_total: '7' };
		filed.set(other.id, other);
		await rows[0].getLatest().incrementalPatch(pending);
		refuseNextSend(exists);
		// The question about `first`, before that send.
		http.post.mockRejectedValueOnce(refuse(403, 'rest_forbidden'));
		await drain();
		expect(statuses(rows)).toEqual(['superseded', 'pending']);
		return rows;
	}
	async function thirdIsAt185() {
		const [last] = await offline(third);
		expect(printed(last)).toEqual(at185);
		await drain();
		expect(statuses([last])).toEqual(['synced']);
		expect(sent().pop()).toEqual(at185);
		expect(await till()).toEqual(at185);
	}

	it("T37: a repeated closure's answer holds an old total", async () => {
		const rows = await filedBeforeAnother();
		await drainAgain(rows[1]);
		expect(statuses(rows)).toEqual(['superseded', 'synced']);
		expect(await till()).toEqual(at180);
		await thirdIsAt185();
		expect(logger.warn).not.toHaveBeenCalledWith(unchecked, expect.anything());
	});

	it.each([401, 403])(
		'T38: the store refuses the read after a repeated closure (%s)',
		async (status) => {
			const rows = await filedBeforeAnother();
			http.get.mockRejectedValue(refuse(status, 'unavailable'));
			await drainAgain(rows[1]);
			expect(statuses(rows)).toEqual(['superseded', 'synced']);
			expect(await till()).toEqual(at180);
			expect(logger.warn).toHaveBeenCalledWith(unchecked, { context: { closureId: rows[1].id } });
			await thirdIsAt185();
		}
	);

	it.each([new Error('Network Error'), refuse(503, 'unavailable')])(
		'T39: the store cannot be reached for the read after a repeated closure (%s)',
		async (error) => {
			const [row] = await offline(first);
			http.get.mockImplementationOnce(answers);
			loseAnswer();
			await drain();
			http.get.mockRejectedValueOnce(error).mockImplementation(answers);
			await drainAgain(row);
			expect(statuses([row])).toEqual(['pending']);
			expect(await till()).toEqual(at130);
			expect(logger.warn).not.toHaveBeenCalledWith(unchecked, expect.anything());
			await drainAgain(row);
			expect(statuses([row])).toEqual(['synced']);
			expect(await till()).toEqual(at130);
			expect(sent()).toEqual([at130]);
		}
	);

	it('T40: the total is marked before the read, and the mark is used up', async () => {
		const [row] = await offline(first);
		http.get.mockImplementation(answers);
		loseAnswer();
		await drain();
		let recorded: unknown[] = [];
		http.get.mockImplementationOnce(async () => {
			recorded = [(await register())?.retake_totals, row.getLatest().sync_status];
			return answers();
		});
		await drainAgain(row);
		expect(recorded).toEqual([true, 'pending']);
		expect(statuses([row])).toEqual(['synced']);
		expect(await till()).toEqual(at130);
		const lower = {
			last_closure_number: 0,
			perpetual_sales_total: '50',
			perpetual_refunds_total: '5',
		};
		await adoptCounters(userDB, 'site', 'register', lower, { storeDB: db });
		expect(await till()).toEqual(at130);
	});

	it('T27: both closures go unanswered through renumbering', async () => {
		const rows = await offline(first, second);
		http.get.mockImplementation(async () => ({ data: { counters: store() } }));
		http.post.mockRejectedValueOnce(refuse(409, 'wcpos_closure_number_invalid'));
		loseAnswer();
		// The store answers the question about the first; the second's own answer is lost too.
		http.post.mockImplementationOnce(async (_url, body) => file(body));
		loseAnswer();
		await drain();
		await drain();
		expect(rows.map((row) => row.getLatest().sync_attempts)).toEqual([0, 1]);
		await readStore();
		const [last] = await offline(third);
		expect(printed(last)).toEqual(at145);
		rows.push(last);
		for (let i = 0; i < 3; i++) {
			for (const row of rows) await row.getLatest().incrementalPatch({ sync_next_at: null });
			await drain();
		}
		expect(statuses(rows)).toEqual(['synced', 'synced', 'synced']);
		expect(rows.map((row) => totalsOf(filed.get(row.id)!))).toEqual([at130, at140, at145]);
		expect(await till()).toEqual(at145);
	});

	it('T28: the till was killed before the period was applied', async () => {
		await offline(first);
		const doc = await userDB.getLocal<RegisterDocument>('register');
		await doc!.incrementalModify((data) => {
			const local = data.sites.site.registers!.register;
			local.closure_reservation!.applied = false;
			local.perpetual_sales_total = '0.0000';
			local.perpetual_refunds_total = '0.0000';
			return data;
		});
		http.get.mockImplementation(async () => ({ data: { counters: store() } }));
		await drain();
		expect(sent()).toEqual([at130]);
		expect(await till()).toEqual(at130);
	});

	it('T29: the register document was lost and the store refuses the read', async () => {
		const rows = await offline(first);
		const doc = await userDB.getLocal<RegisterDocument>('register');
		await doc!.incrementalModify((data) => {
			delete data.sites.site.registers!.register;
			return data;
		});
		http.get.mockRejectedValue(refuse(403, 'unavailable'));
		await drain();
		expect(closurePosts()).toEqual([]);
		http.get.mockImplementation(answers);
		await drainAgain(rows[0]);
		expect(sent()).toEqual([at130]);
		expect(statuses(rows)).toEqual(['synced']);
		expect(await till()).toEqual(at130);
	});

	it('marks the row synced before the totals, and sends again when they cannot be saved', async () => {
		const [row] = await offline(first);
		await readStore();
		let atAdoption: string | undefined;
		http.post.mockImplementationOnce(async (_url, body) => {
			const answer = await file(body);
			jest.spyOn(userDB, 'getLocal').mockImplementationOnce(async () => {
				atAdoption = row.getLatest().sync_status;
				throw new Error('register not saved');
			});
			return answer;
		});
		await drain();
		expect(atAdoption).toBe('synced');
		expect(row.getLatest()).toMatchObject({ sync_status: 'pending', sync_attempts: 1 });
		await drainAgain(row);
		expect(sent()).toEqual([at130]);
		expect(statuses([row])).toEqual(['synced']);
		expect(await till()).toEqual(at130);
	});

	describe('#4401: the store is asked before a closure is sent again', () => {
		const at150 = ['150.0000', '14.0000'];
		const now160 = ['160.0000', '14.0000'];
		const now170 = ['170.0000', '14.0000'];
		const firstSend = ['read', 'read', 'send'];
		const repeat = ['question', 'read'];
		const resend = ['question', 'read', 'read', 'send'];
		/** Every request in the order it was made. */
		const requests = () =>
			[
				...http.get.mock.invocationCallOrder.map((at) => ({ at, kind: 'read' })),
				...http.post.mock.calls.map(([, body], i) => ({
					at: http.post.mock.invocationCallOrder[i],
					kind: body.session_id ? 'send' : 'question',
				})),
			]
				.sort((a, b) => a.at - b.at)
				.map(({ kind }) => kind);
		const neverArrives = () => http.post.mockRejectedValueOnce(new Error('Network Error'));
		const another = (period_sales_total: string) =>
			filed.set('another till', { number: 7, period_sales_total, period_refunds_total: '0' });
		/** A's first send gets no answer; B is closed after it. */
		async function unanswered(lose: () => unknown = neverArrives) {
			const [a] = await offline(first);
			lose();
			await drain();
			expect(a.getLatest()).toMatchObject({ sync_status: 'pending', sync_attempts: 1 });
			return [a, ...(await offline(second))];
		}
		/** Both filed and printed with these figures, and the till at the last one. */
		async function endsAt(rows: ClosureDocument[], ...figures: string[][]) {
			expect(statuses(rows)).toEqual(rows.map(() => 'synced'));
			expect(rows.map((row) => totalsOf(filed.get(row.id)!))).toEqual(figures);
			expect(rows.map(printed)).toEqual(figures);
			expect(await till()).toEqual(figures[figures.length - 1]);
		}
		beforeEach(() => {
			http.get.mockImplementation(answers);
		});

		it.each([
			['Q1: it arrived', '', at140],
			['Q2: it arrived, then another till closed', '20', now160],
		])('%s', async (_, sales, last) => {
			const rows = await unanswered(loseAnswer);
			if (sales) another(sales);
			await drainAgain(rows[0]);
			expect(questions()).toEqual([rows[0].id]);
			expect(requests()).toEqual([...firstSend, ...repeat, ...firstSend]);
			expect(sent()).toEqual([at130, last]);
			await endsAt(rows, at130, last);
		});

		it('Q3, known limit: it arrived after a closure of another till that the till could not know', async () => {
			await readStore();
			another('20');
			http.get.mockRejectedValueOnce(refuse(403, 'unavailable'));
			const rows = await unanswered(loseAnswer);
			expect(mismatches.splice(0)).toEqual([{ sent: at130, store: at150 }]);
			await drainAgain(rows[0]);
			expect(questions()).toEqual([rows[0].id]);
			expect(requests()).toEqual([...firstSend, ...repeat, ...firstSend]);
			expect(sent()).toEqual([at130, now160]);
			// This store files its own total whatever it is sent.
			await endsAt(rows, at150, now160);
		});

		it.each([
			['Q4: it never arrived', '', at130, at140],
			['Q5: it never arrived, and another till closed', '20', at150, now160],
			['Q6: it never arrived, and another till closed with equal sales', '30', now160, now170],
		])('%s', async (_, sales, again, last) => {
			const rows = await unanswered();
			if (sales) another(sales);
			await drainAgain(rows[0]);
			expect(questions()).toEqual([rows[0].id]);
			expect(requests()).toEqual([...firstSend, ...resend, ...firstSend]);
			expect(sent()).toEqual([at130, again, last]);
			await endsAt(rows, again, last);
		});

		it('Q7: no network for the question, twice', async () => {
			const rows = await unanswered();
			another('20');
			for (const sync_attempts of [2, 3]) {
				neverArrives();
				await drainAgain(rows[0]);
				expect(rows[0].getLatest()).toMatchObject({ sync_status: 'pending', sync_attempts });
			}
			expect(requests()).toEqual([...firstSend, 'question', 'question']);
			await drainAgain(rows[0]);
			expect(requests().slice(5)).toEqual([...resend, ...firstSend]);
			expect(sent()).toEqual([at130, at150, now160]);
			await endsAt(rows, at150, now160);
		});

		it('Q8: an app killed after the 404 finds the closure as unsent', async () => {
			const rows = await unanswered();
			another('20');
			let saved = rows[0].getLatest().toMutableJSON();
			http.get.mockImplementationOnce(async () => {
				saved = rows[0].getLatest().toMutableJSON();
				throw new Error('killed');
			});
			await drainAgain(rows[0]);
			expect(saved).toMatchObject({ sync_status: 'pending', sync_attempts: 0 });
			expect(requests()).toEqual([...firstSend, ...repeat]);
			// As the next start finds it: nothing of the failure was written.
			await rows[0]
				.getLatest()
				.incrementalPatch({ ...saved, sync_next_at: null, sync_error: null });
			await drain();
			expect(requests().slice(5)).toEqual([...firstSend, ...firstSend]);
			expect(sent()).toEqual([at130, at150, now160]);
			await endsAt(rows, at150, now160);
		});

		it.each([
			['before', at160],
			['after', at130],
		])('Q9: it arrives after the 404, %s the read', async (moment, again) => {
			let late!: Body & { id: string };
			const rows = await unanswered(() =>
				http.post.mockImplementationOnce(async (_url, body) => {
					late = body;
					throw new Error('Network Error');
				})
			);
			http.get.mockImplementationOnce(async () => {
				if (moment === 'before') await file(late);
				const answer = await answers();
				if (moment === 'after') await file(late);
				return answer;
			});
			await drainAgain(rows[0]);
			expect(requests()).toEqual([...firstSend, ...resend, 'read', ...firstSend]);
			expect(sent()).toEqual([at130, again, at140]);
			await endsAt(rows, at130, at140);
		});

		it.each([
			['Q10', 403, 'rest_forbidden'],
			['Q11', 404, 'rest_no_route'],
		])('%s: a question refused with %s %s fails the closure', async (_, status, code) => {
			const [row] = await offline(first);
			neverArrives();
			await drain();
			another('20');
			http.post.mockRejectedValueOnce(refuse(status, code));
			await drainAgain(row);
			expect(row.getLatest()).toMatchObject({ sync_status: 'failed', sync_error: code });
			expect(requests()).toEqual([...firstSend, 'question']);
			expect(sent()).toEqual([at130]);
			expect(filed.has(row.id)).toBe(false);
		});

		it('Q12: the store has the closure of the session under another id', async () => {
			const rows = await unanswered();
			filed.set(elsewhere.id, elsewhere);
			refuseNextSend(exists);
			await drainAgain(rows[0]);
			expect(requests()).toEqual([...firstSend, ...resend, 'read', ...firstSend]);
			expect(statuses(rows)).toEqual(['superseded', 'synced']);
			expect(sent()).toEqual([at130, at160, at140]);
			expect(await till()).toEqual(at140);
		});

		it('Q13: the waits grow while the store answers the question and not the send', async () => {
			http.post.mockImplementation(async (_url, body) => {
				if (body.session_id) throw refuse(503, 'unavailable');
				return file(body);
			});
			const rows = await unanswered(() => undefined);
			for (const sync_attempts of [2, 3]) {
				const before = Date.now();
				await drainAgain(rows[0]);
				const { sync_next_at, ...row } = rows[0].getLatest().toJSON();
				expect(row).toMatchObject({ sync_status: 'pending', sync_attempts });
				expect(sync_next_at).toBeGreaterThanOrEqual(before + backoffMs(sync_attempts));
			}
			expect(requests()).toEqual([...firstSend, ...resend, ...resend]);
			expect(rows[1].getLatest()).toMatchObject({ sync_status: 'pending', sync_attempts: 0 });
			expect(filed.size).toBe(0);
		});

		it('Q14: a closure held by a refused movement was never sent', async () => {
			const [row] = await offline(first);
			const movement = await recordMovement(db, {
				sessionId: row.session_id,
				type: 'paid_out',
				amount: '5',
				reason: 'Milk',
				actor: 7,
			});
			await movement.incrementalPatch({ sync_status: 'failed', sync_error: 'movement_refused' });
			await row.getLatest().incrementalPatch({ movement_ids: [movement.id] });
			await drain();
			expect(row.getLatest()).toMatchObject({ sync_status: 'pending', sync_attempts: 1 });
			expect(requests()).toEqual([]);
			another('20');
			await movement.getLatest().incrementalPatch({ sync_status: 'synced', sync_error: null });
			await drainAgain(row);
			expect(requests()).toEqual(resend);
			expect(sent()).toEqual([at150]);
			await endsAt([row], at150);
		});

		it('Q15: B waits for the answer about a renumbered A that never arrived (#4495)', async () => {
			const rows = await offline(first, second);
			http.get
				.mockImplementationOnce(answers)
				.mockResolvedValueOnce({ data: {} })
				.mockResolvedValueOnce({
					data: { counters: { ...store(), last_closure_number: 5 } },
				});
			http.post.mockRejectedValueOnce(refuse(409, 'wcpos_closure_number_invalid'));
			neverArrives();
			await drain();
			neverArrives();
			await drain();
			expect(rows.map((row) => row.getLatest().sync_attempts)).toEqual([1, 0]);
			expect(questions()).toEqual([rows[0].id]);
			expect(sent()).toEqual([at130, at130]);
			const made = requests().length;
			await rows[0].getLatest().incrementalPatch({ sync_next_at: null });
			await drainAgain(rows[1]);
			// A goes out after B, and is asked about once more in its own turn.
			expect(questions()).toEqual([rows[0].id, rows[0].id, rows[0].id]);
			expect(requests().slice(made)).toEqual(['read', 'read', 'question', 'send', ...resend]);
			expect(sent().slice(2)).toEqual([['110.0000', '10.0000'], at140]);
			expect(mismatches).toEqual([]);
			expect(statuses(rows)).toEqual(['synced', 'synced']);
			expect(await till()).toEqual(at140);
		});

		const page = '<html>login</html>';
		const foreign = {
			id: 'foreign',
			number: 9,
			period_sales_total: '1',
			period_refunds_total: '1',
			perpetual_sales_total: '999',
			perpetual_refunds_total: '99',
		};
		it.each<[string, unknown, 'fails' | 'works', 'it arrived' | 'another till' | '']>([
			['Q16 a: a login page', page, 'fails', ''],
			['Q16 b: an empty body', '', 'fails', ''],
			['Q16 c: an empty object', {}, 'fails', ''],
			['Q16 d: null', null, 'fails', ''],
			['Q16 e: another closure', foreign, 'fails', ''],
			['Q17 a: a login page', page, 'works', ''],
			['Q17 b: an empty body', '', 'works', ''],
			['Q17 c: an empty object', {}, 'works', ''],
			['Q17 d: null', null, 'works', ''],
			['Q17 e: another closure', foreign, 'works', ''],
			['Q18: an empty object, though it arrived', {}, 'works', 'it arrived'],
			['Q19: an empty object, then another till closed', {}, 'fails', 'another till'],
		])('%s is no answer about this closure', async (_, data, read, also) => {
			const arrived = also === 'it arrived';
			const [a, b] = await unanswered(arrived ? loseAnswer : neverArrives);
			const saved = a.getLatest().toJSON();
			const made = requests().length;
			http.post.mockImplementationOnce(async () => ({ status: 200, data }));
			if (read === 'fails') http.get.mockRejectedValue(new Error('Network Error'));
			const before = Date.now();
			await drainAgain(a);
			// Only the try is written: nothing of the false answer, and no period as delivered.
			expect(a.getLatest().toJSON()).toEqual({
				...saved,
				sync_status: 'pending',
				sync_attempts: 2,
				sync_next_at: expect.any(Number),
				sync_error: 'store_answer_unknown',
			});
			expect(a.getLatest().sync_next_at).toBeGreaterThanOrEqual(before + backoffMs(2));
			expect(printed(a)).toEqual(at130);
			expect(await till()).toEqual(at140);
			expect(requests().slice(made)).toEqual(['question']);
			expect(filed.has(a.id)).toBe(arrived);

			http.get.mockImplementation(answers);
			let figures = [at130, at140];
			if (also === 'another till') {
				const period = { period_sales_total: '20', period_refunds_total: '1' };
				filed.set('another till', { number: 7, ...period });
				figures = [
					['150.0000', '15.0000'],
					['160.0000', '15.0000'],
				];
			}
			await drainAgain(a);
			expect(questions()).toEqual([a.id, a.id]);
			expect(requests().slice(made + 1)).toEqual([...(arrived ? repeat : resend), ...firstSend]);
			expect(sent()).toEqual([at130, ...figures.slice(arrived ? 1 : 0)]);
			await endsAt([a, b], ...figures);
		});

		const whole = ['150.0000', '15.0000'];
		it.each<[string, unknown, 'another till' | '', string[]]>([
			['Q20 a: a login page', page, '', at130],
			['Q20 b: an empty body', '', '', at130],
			['Q20 c: an empty object', {}, '', at130],
			['Q20 d: null', null, '', at130],
			['Q20 e: another closure', foreign, '', at130],
			['Q20 f: an empty object, then another till closed', {}, 'another till', whole],
		])('%s with no later closure sends the whole figure', async (_, data, also, figure) => {
			const [a] = await offline(first);
			neverArrives();
			await drain();
			http.post.mockImplementationOnce(async () => ({ status: 200, data }));
			http.get.mockRejectedValue(new Error('Network Error'));
			await drainAgain(a);

			http.get.mockImplementation(answers);
			if (also) {
				const period = { period_sales_total: '20', period_refunds_total: '1' };
				filed.set(also, { number: 7, ...period });
			}
			await drainAgain(a);
			// Were the false answer believed, A's own period would be missing here.
			expect(sent()).toEqual([at130, figure]);
			await endsAt([a], figure);
		});
	});

	describe('#4420: a closure waits until the totals have been read once', () => {
		const refused = refuse(403, 'unavailable');

		it('U4: one closure of 62 / 2 is not sent before a working read', async () => {
			http.get.mockRejectedValue(refused);
			const [row] = await offline(['62', '2']);
			await drain();
			expect(sent()).toEqual([]);
			http.get.mockImplementation(answers);
			await drainAgain(row);
			expect(sent()).toEqual([['162.0000', '12.0000']]);
			expect(statuses([row])).toEqual(['synced']);
		});

		const local = ['30.0000', '4.0000'];
		const flagged = (closure: object) =>
			'totals_unread' in (closure as { breakdowns: object }).breakdowns;
		const rowFlagged = (row: ClosureDocument) => flagged(row.getLatest().toJSON());
		/** Closed again after a refused close, with the same 30 / 4. */
		async function closeAgain(row: ClosureDocument) {
			const session = (await db.register_sessions.findOne(row.session_id).exec())!;
			const payment = {
				id: 'cash',
				session_id: session.id,
				kind: 'cash',
				method_id: 'cash',
				status: 'captured',
				amount: '30',
				refunded_amount: '4',
			};
			const meta_data = [{ key: '_wcpos_payments', value: { schema: 1, payments: [payment] } }];
			return writeClosure({
				storeDB: db,
				userDB,
				siteUuid: 'site',
				session: session.toJSON(true),
				counted: '126',
				otherTenders: {},
				movements: [],
				orders: [{ uuid: 'order', payload: { meta_data } }],
				revise: true,
			});
		}
		beforeEach(() => {
			http.get.mockImplementation(answers);
		});

		it.each([
			['U2', [100, 10], at130],
			['U2b, the figure stays', [0, 0], local],
		])('%s: after a read it is sent checked, without flag or snapshot', async (_, at, figures) => {
			start = at;
			const [row] = await offline(first);
			await row.getLatest().incrementalPatch({ receipt_snapshot: 'old' });
			expect(rowFlagged(row)).toBe(true);
			http.get.mockRejectedValueOnce(new Error('Network Error'));
			await drain();
			expect(closurePosts()).toEqual([]);
			await drainAgain(row);
			expect(sent()).toEqual([figures]);
			expect(printed(row)).toEqual(figures);
			expect([...closurePosts().map(flagged), rowFlagged(row)]).toEqual([false, false]);
			expect(row.getLatest().receipt_snapshot).toBeUndefined();
		});

		it('U6: once read, a refused read holds nothing', async () => {
			await readStore();
			http.get.mockRejectedValue(refused);
			const [row] = await offline(first);
			await drain();
			expect(sent()).toEqual([at130]);
			expect(statuses([row])).toEqual(['synced']);
		});

		it('U7: a cashier counting blind gets no totals with the answer', async () => {
			http.post.mockImplementation(async (_url, body) => {
				await file(body);
				return { status: 201, data: { id: body.id, number: body.number } };
			});
			const [row] = await offline(first);
			await drain();
			expect(sent()).toEqual([at130]);
			expect(statuses([row])).toEqual(['synced']);
			expect(printed(row)).toEqual(at130);
			expect(rowFlagged(row)).toBe(false);
		});

		it('U8: totals kept by an older app are not checked until the next read', async () => {
			await readStore();
			const doc = await userDB.getLocal<RegisterDocument>('register');
			await doc!.incrementalModify((data) => {
				delete data.sites.site.registers!.register.totals_read;
				return data;
			});
			const [a] = await offline(first);
			await readStore();
			const [b] = await offline(second);
			expect([a, b].map(rowFlagged)).toEqual([true, false]);
		});

		it.each([
			['still unread', false, local],
			['read in between', true, at130],
		])('U9: closed again, %s', async (_, read, figures) => {
			const [row] = await offline(first);
			if (read) await readStore();
			const again = await closeAgain(row);
			expect(rowFlagged(again)).toBe(!read);
			expect(printed(again)).toEqual(figures);
		});

		it.each([true, false])(
			'U10: closed again behind a later closure, it keeps its flag (%s)',
			async (unread) => {
				if (!unread) await readStore();
				const [row] = await offline(first, second);
				if (unread) await readStore();
				expect(rowFlagged(await closeAgain(row))).toBe(unread);
			}
		);

		it('U11: the row written after a restart carries the flag', async () => {
			const [row] = await offline(first);
			await row.getLatest().remove();
			const reserved = (await register()).closure_reservation!.row;
			await recoverClosureReservation({ storeDB: db, userDB, siteUuid: 'site' }, reserved);
			expect(rowFlagged((await db.closures.findOne(row.id).exec())!)).toBe(true);
		});

		it('U12: refused for its number, it is sent again checked', async () => {
			const [row] = await offline(first);
			http.post.mockImplementationOnce(async () => {
				filed.set('other-till', {
					...elsewhere,
					period_sales_total: '20',
					period_refunds_total: '0',
				});
				throw refuse(409, 'wcpos_closure_number_invalid');
			});
			await drain();
			expect(sent()).toEqual([at130, ['150.0000', '14.0000']]);
			expect(row.getLatest()).toMatchObject({ sync_status: 'synced', number_retried: true });
			expect([...closurePosts().map(flagged), rowFlagged(row)]).toEqual([false, false, false]);
		});

		it('U13: a read the till cannot take yet still lets it go', async () => {
			const [a, b] = await offline(first, second);
			const unanswered = { sync_attempts: 1, sync_next_at: Date.now() + 60000 };
			await b.getLatest().incrementalPatch(unanswered);
			const [period_sales_total, period_refunds_total] = second;
			filed.set(b.id, { id: b.id, number: 2, period_sales_total, period_refunds_total });
			// The question about B, before A is sent.
			http.post.mockRejectedValueOnce(refuse(403, 'rest_forbidden'));
			await drain();
			expect((await register()).totals_read).toBeUndefined();
			expect(statuses([a, b])).toEqual(['synced', 'pending']);
			const sends = closurePosts().filter((body) => body.session_id);
			expect(sends.map(flagged)).toEqual([false]);
			// The store has B, this till does not know it yet: the 100 / 10 before both is not taken.
			expect(mismatches.splice(0)).toEqual([{ sent: ['40.0000', '4.0000'], store: at140 }]);
		});

		/** A read hangs while the store turns out to have A; the read after that is refused. */
		async function hangingRead(answer: () => unknown) {
			await readStore();
			const [counters, asked] = [store(), closuresDelivered('site', 'register')];
			const [a] = await offline(first);
			answer();
			await drain();
			if (a.getLatest().sync_status === 'pending') {
				http.get.mockRejectedValueOnce(refuse(401, 'unavailable'));
				await drainAgain(a);
			}
			const arrives = () =>
				adoptCounters(userDB, 'site', 'register', counters, { storeDB: db, asked });
			return { a, arrives };
		}

		it('U14: a read asked before the answer changes nothing when it arrives after it', async () => {
			const { a, arrives } = await hangingRead(loseAnswer);
			expect(statuses([a])).toEqual(['synced']);
			await arrives();
			const [b] = await offline(second);
			expect(printed(b)).toEqual(at140);
			await drain();
			expect(sent()).toEqual([at130, at140]);
		});

		it('U15: nor when the store has the closure under another id', async () => {
			const { a, arrives } = await hangingRead(() => {
				http.get.mockImplementationOnce(answers).mockRejectedValueOnce(refuse(401, 'unavailable'));
				http.post.mockImplementationOnce(async () => {
					filed.set(elsewhere.id, elsewhere);
					throw exists;
				});
			});
			expect(statuses([a])).toEqual(['superseded']);
			const before = await register();
			await arrives();
			expect(await register()).toEqual(before);
			expect(await till()).toEqual(at130);
		});

		it('U16: a read asked after the answer is taken', async () => {
			await hangingRead(loseAnswer);
			filed.set('another till', { number: 7, period_sales_total: '20', period_refunds_total: '0' });
			const asked = closuresDelivered('site', 'register');
			await adoptCounters(userDB, 'site', 'register', store(), { storeDB: db, asked });
			expect(await till()).toEqual(['150.0000', '14.0000']);
			expect(await register()).toMatchObject({ last_closure_number: 7, retake_totals: false });
		});

		it.each([
			['U17 a', 'site', 'other register'],
			['U17 b', 'other site', 'register'],
		])('%s: a closure delivered elsewhere voids no read of %s, %s', async (_, site, id) => {
			const asked = closuresDelivered(site, id);
			const { a } = await hangingRead(loseAnswer);
			expect(statuses([a])).toEqual(['synced']);
			const before = await register();
			const read = {
				last_closure_number: 5,
				perpetual_sales_total: '200.0000',
				perpetual_refunds_total: '20.0000',
			};
			await adoptCounters(userDB, site, id, read, { storeDB: db, asked });
			const { sites } = (await readRegister(userDB))!;
			expect(sites[site]?.registers?.[id]).toMatchObject({ ...read, totals_read: true });
			expect(await register()).toEqual(before);
		});

		const notFound = 'wcpos_register_not_found';
		const [own, own2]: Period[] = [
			['62', '2'],
			['8', '1'],
		];
		const [at62, at70] = [
			['62.0000', '2.0000'],
			['70.0000', '3.0000'],
		];
		const [at162, at170] = [
			['162.0000', '12.0000'],
			['170.0000', '13.0000'],
		];
		const flagOf = (row: ClosureDocument) => row.getLatest().breakdowns.totals_unread;
		const unsent = { sync_status: 'pending', sync_attempts: 0 };

		it('U18: a register removed at the store: the closure goes out with its own figures', async () => {
			http.get.mockRejectedValue(refuse(404, notFound));
			const [row] = await offline(own);
			await drain();
			expect(sent()).toEqual([at62]);
			expect(closurePosts().map(flagged)).toEqual([false]);
			expect(statuses([row])).toEqual(['synced']);
			expect(flagOf(row)).toBe(true);
			expect(mismatches.splice(0)).toEqual([{ sent: at62, store: at162 }]);
		});

		it.each([
			['U19 a: 404, another code', 404, { code: 'rest_no_route' }],
			['U19 b: 404, no code', 404, {}],
			['U19 c: 403, the same code', 403, { code: notFound }],
		])('%s: the closure still waits', async (_, status, data) => {
			http.get.mockRejectedValue({ response: { status, data } });
			const [row] = await offline(own);
			await drain();
			expect(closurePosts()).toEqual([]);
			expect(row.getLatest()).toMatchObject({ ...unsent, sync_error: 'register_totals_unread' });
		});

		it('U20: removed, two closures: the first answer brings the totals for the second', async () => {
			http.get.mockRejectedValue(refuse(404, notFound));
			const rows = await offline(own, own2);
			await drain();
			expect(sent()).toEqual([at62, at170]);
			expect(closurePosts().map(flagged)).toEqual([false, false]);
			expect(statuses(rows)).toEqual(['synced', 'synced']);
			expect((await register()).totals_read).toBe(true);
			expect(rows.map(flagOf)).toEqual([true, undefined]);
			expect(mismatches.splice(0)).toEqual([{ sent: at62, store: at162 }]);
		});

		it('U21: removed, two closures of a cashier counting blind', async () => {
			http.get.mockRejectedValue(refuse(404, notFound));
			http.post.mockImplementation(async (_url, body) => {
				await file(body);
				return { status: 201, data: { id: body.id, number: body.number } };
			});
			const rows = await offline(own, own2);
			await drain();
			expect(sent()).toEqual([at62, at70]);
			expect(closurePosts().map(flagged)).toEqual([false, false]);
			expect(statuses(rows)).toEqual(['synced', 'synced']);
			expect(rows.map(flagOf)).toEqual([true, true]);
			expect(mismatches.splice(0)).toEqual([
				{ sent: at62, store: at162 },
				{ sent: at70, store: at170 },
			]);
		});

		it('U22: removed, never arrived; the next pass reads the totals and sends it checked', async () => {
			http.get.mockRejectedValueOnce(refuse(404, notFound));
			http.post.mockRejectedValueOnce(new Error('Network Error'));
			const [row] = await offline(own);
			await drain();
			expect(row.getLatest()).toMatchObject({ sync_status: 'pending', sync_attempts: 1 });
			expect(flagOf(row)).toBe(true);
			await drainAgain(row);
			expect(questions()).toEqual([row.id]);
			expect(sent()).toEqual([at62, at162]);
			expect(
				closurePosts()
					.filter((body) => body.session_id)
					.map(flagged)
			).toEqual([false, false]);
			expect(statuses([row])).toEqual(['synced']);
			expect(rowFlagged(row)).toBe(false);
		});

		it('U23: read once, then removed: sent checked', async () => {
			await readStore();
			http.get.mockRejectedValue(refuse(404, notFound));
			const [row] = await offline(own);
			await drain();
			expect(sent()).toEqual([at162]);
			expect(statuses([row])).toEqual(['synced']);
			expect([...closurePosts().map(flagged), rowFlagged(row)]).toEqual([false, false]);
		});

		it('U24: a row of an older app, closed again behind a later closure, gets the flag', async () => {
			http.get.mockRejectedValue(refused);
			const rows = await offline(first, second);
			for (const row of rows)
				await row.getLatest().incrementalModify((data) => {
					delete data.breakdowns.totals_unread;
					return data;
				});
			await drain();
			expect(rows.map(rowFlagged)).toEqual([false, false]);
			expect(flagOf(await closeAgain(rows[0]))).toBe(true);
			expect(closurePosts()).toEqual([]);
		});

		/** A read asked now, with totals the register would take; `arrives` is its answer. */
		function askedRead() {
			const asked = closuresDelivered('site', 'register');
			const read = {
				last_closure_number: 5,
				perpetual_sales_total: '200.0000',
				perpetual_refunds_total: '20.0000',
			};
			return () => adoptCounters(userDB, 'site', 'register', read, { storeDB: db, asked });
		}
		/** The register with the closure's delivery written and nothing else. */
		const delivered = ({ closure_reservation, ...rest }: Awaited<ReturnType<typeof register>>) => ({
			...rest,
			retake_totals: true,
			closure_reservation: { ...closure_reservation, delivered: true },
		});

		it('U25: a read that answers while a delivery is being written changes nothing', async () => {
			const [row] = await offline(first);
			const before = await register();
			const arrives = askedRead();
			const getLocal = userDB.getLocal.bind(userDB);
			let release!: () => void;
			const held = new Promise<void>((resolve) => (release = resolve));
			const spy = jest.spyOn(userDB, 'getLocal').mockImplementationOnce(async (id) => {
				await held;
				return getLocal(id);
			});
			const writing = markReservationDelivered(userDB, 'site', 'register', row.id);
			await arrives();
			const during = await register();
			release();
			await writing;
			spy.mockRestore();
			expect(during).toEqual(before);
			expect(await register()).toEqual(delivered(before));
		});

		it('U26: nor does one whose write waits while a delivery is counted', async () => {
			const [row] = await offline(first);
			const before = await register();
			const arrives = askedRead();
			let release!: () => void;
			const held = new Promise<void>((resolve) => (release = resolve));
			const doc = await userDB.getLocal<RegisterDocument>('register');
			const blocking = doc!.incrementalModify(async (data) => {
				await held;
				return data;
			});
			const spy = jest.spyOn(userDB, 'getLocal');
			const arriving = arrives();
			// Resumes after the read has queued its own write.
			await spy.mock.results[0].value;
			const writing = markReservationDelivered(userDB, 'site', 'register', row.id);
			release();
			await Promise.all([blocking, arriving, writing]);
			spy.mockRestore();
			expect(await register()).toEqual(delivered(before));
		});

		it('U27: a closure put on hold while the register is read is left as it is', async () => {
			const [row] = await offline(first);
			http.get.mockImplementation(async () => {
				const { breakdowns } = row.getLatest().toMutableJSON();
				const incomplete = { final: false };
				await row.getLatest().incrementalPatch({ breakdowns: { ...breakdowns, incomplete } });
				throw refused;
			});
			await drain();
			expect(http.get.mock.calls.map(([url]) => url)).toEqual([
				'registers/register',
				`sessions/${row.session_id}`,
			]);
			expect(closurePosts()).toEqual([]);
			expect(row.getLatest()).toMatchObject({ ...unsent, sync_error: null, sync_next_at: null });
		});
	});

	describe('#4432: only an answer that names the row counts', () => {
		type Row = Record<string, unknown>;
		const foreign = {
			id: 'foreign',
			status: 'open',
			number: 9,
			period_sales_total: '1',
			period_refunds_total: '1',
			perpetual_sales_total: '999',
			perpetual_refunds_total: '99',
		};
		/** Each is given the row the store would have answered with. */
		const wrong: [string, (right: Row) => unknown][] = [
			['a login page', () => '<html>login</html>'],
			['an empty body', () => ''],
			['an empty object', () => ({})],
			['null', () => null],
			['another row', (right) => ({ ...right, ...foreign })],
			['an array holding the right row', (right) => [right]],
		];
		const rowsOf = (letter: string) =>
			wrong.map(([name, answer], i): [string, (right: Row) => unknown] => [
				`${letter}${i + 1}: ${name}`,
				answer,
			]);
		const nothing = () => ({});

		/** The sessions and the cash the store holds, by id. */
		let held: Map<string, Row>;
		/** What a cashier who counts blind is not shown. */
		let hidden: string[];
		const shown = (row: Row) =>
			Object.fromEntries(Object.entries(row).filter(([key]) => !hidden.includes(key)));
		/** The row as the store has it after this request. */
		const rowFor = (url: string, body: Row): Row => {
			if (url === 'closures') return body;
			if (url === 'sessions') {
				const { opened_at, ...rest } = body;
				const later = { counted: null, counting_by: null, closure_id: null };
				const times = { counting_started_at_gmt: null, closed_at_gmt: null };
				return { ...rest, ...later, ...times, opened_at_gmt: opened_at, status: 'open' };
			}
			if (url === 'movements') {
				const { created_at, ...rest } = body;
				return { ...rest, created_at_gmt: created_at, actor: 7, voids: null, voided_by: null };
			}
			const session = held.get(url.split('/')[1])!;
			const { status, at, counted } = body;
			return status === 'counting'
				? { ...session, status, counting_started_at_gmt: at }
				: { ...session, status, counted, closed_at_gmt: at };
		};
		const answer = async (url: string, body: Body & { id: string }) => {
			if (url === 'closures') {
				const { status, data } = await file(body);
				return { status, data: shown(data!) };
			}
			const row = rowFor(url, body);
			const status = held.has(row.id as string) ? 200 : 201;
			held.set(row.id as string, row);
			return { status, data: shown(row) };
		};
		/** The next request does not reach the store: something before it answers 200. */
		const answerWrongly = (data: (right: Row) => unknown) =>
			http.post.mockImplementationOnce(async (url, body) => ({
				status: 200,
				data: data(rowFor(url, body)),
			}));
		/** Every request in the order it was made. */
		const requests = () =>
			[
				...http.get.mock.calls.map(([url], i) => ({
					at: http.get.mock.invocationCallOrder[i],
					request: `read ${url}`,
				})),
				...http.post.mock.calls.map(([url, body], i) => ({
					at: http.post.mock.invocationCallOrder[i],
					request: `${url === 'closures' && !body.session_id ? 'ask' : 'send'} ${url}`,
				})),
			]
				.sort((a, b) => a.at - b.at)
				.map(({ request }) => request);
		const read = 'read registers/register';
		const firstSend = (sessionId: string) => [read, `read sessions/${sessionId}`, 'send closures'];
		const repeat = ['ask closures', read];
		const resend = (sessionId: string) => ['ask closures', ...firstSend(sessionId)];
		/** The row as it was, but for the try. */
		const tried = (saved: object) => ({
			...saved,
			sync_status: 'pending',
			sync_attempts: 1,
			sync_next_at: expect.any(Number),
			sync_error: 'store_answer_unknown',
		});
		const delivered = {
			sync_status: 'synced',
			sync_attempts: 0,
			sync_next_at: null,
			sync_error: null,
		};
		const json = (row: { getLatest(): { toJSON(): object } }) => row.getLatest().toJSON() as Row;
		/** The row as its first send leaves it: without the old print and the mark of #4420. */
		const asFirstSent = (row: ClosureDocument) => {
			const { receipt_snapshot: _snapshot, breakdowns, ...saved } = json(row);
			const { totals_unread, ...rest } = breakdowns as Row;
			expect(totals_unread).toBe(true);
			return { ...saved, breakdowns: rest };
		};
		const accepted = () =>
			logger.info.mock.calls
				.map(([, options]) => options?.context as Row | undefined)
				.filter((context) => context?.type === 'register.movement-accepted')
				.map((context) => context!.movementId);
		const again = async (row: {
			getLatest(): { incrementalPatch(patch: { sync_next_at: null }): Promise<unknown> };
		}) => {
			await row.getLatest().incrementalPatch({ sync_next_at: null });
			await drain();
		};
		/** Opened at the store, then closed at the till with its closure. */
		async function closing() {
			const session = await open();
			await drain();
			await closeSession(db, session.id, { counted: { cash: '100' } });
			await seedClosure(session.id);
			const row = (await db.closures.findOne(session.id).exec())!;
			http.post.mockClear();
			http.get.mockClear();
			return { session, row };
		}
		const cashIn = (sessionId: string) =>
			recordMovement(db, { sessionId, type: 'paid_in', amount: '5', reason: 'Float', actor: 7 });

		beforeEach(() => {
			held = new Map();
			hidden = [];
			http.get.mockImplementation(answers);
			http.post.mockImplementation(answer);
		});

		it.each(rowsOf('A'))('%s is no answer to a closure', async (_, data) => {
			const [row] = await offline(first);
			await readStore();
			const saved = asFirstSent(row);
			const before = Date.now();
			answerWrongly(data);
			await drain();
			const [perpetual_sales_total, perpetual_refunds_total] = at130;
			expect(json(row)).toEqual(
				tried({ ...saved, perpetual_sales_total, perpetual_refunds_total })
			);
			expect(row.getLatest().sync_next_at).toBeGreaterThanOrEqual(before + backoffMs(1));
			expect(await till()).toEqual(at130);
			await readStore();
			expect(await till()).toEqual(at130);
			expect(requests()).toEqual(firstSend(row.session_id));
			expect([...filed.keys()]).toEqual([]);

			await again(row);
			expect(requests()).toEqual([...firstSend(row.session_id), ...resend(row.session_id)]);
			expect(sent()).toEqual([at130, at130]);
			expect(statuses([row])).toEqual(['synced']);
			expect([...filed.keys()]).toEqual([row.id]);
			expect(printed(row)).toEqual(at130);
			expect(await till()).toEqual(at130);
		});

		it('A7: an empty object, though the closure arrived', async () => {
			const [row] = await offline(first);
			await readStore();
			const saved = asFirstSent(row);
			http.post.mockImplementationOnce(async (_url, body) => {
				await file(body);
				return { status: 200, data: {} };
			});
			await drain();
			const [perpetual_sales_total, perpetual_refunds_total] = at130;
			expect(json(row)).toEqual(
				tried({ ...saved, perpetual_sales_total, perpetual_refunds_total })
			);
			expect(await till()).toEqual(at130);

			await again(row);
			expect(requests()).toEqual([...firstSend(row.session_id), ...repeat]);
			expect(sent()).toEqual([at130]);
			expect(statuses([row])).toEqual(['synced']);
			expect([...filed.keys()]).toEqual([row.id]);
			expect(await till()).toEqual(at130);
		});

		it('A8: a second closure waits for the first', async () => {
			const [a, b] = await offline(first, second);
			await readStore();
			const waiting = json(b);
			answerWrongly(nothing);
			await drain();
			expect(requests()).toEqual(firstSend(a.session_id));
			expect(json(a)).toMatchObject(tried({}));
			expect(json(b)).toEqual(waiting);
			expect(await till()).toEqual(at140);

			await again(a);
			expect(requests()).toEqual([
				...firstSend(a.session_id),
				...resend(a.session_id),
				...firstSend(b.session_id),
			]);
			expect(sent()).toEqual([at130, at130, at140]);
			expect(statuses([a, b])).toEqual(['synced', 'synced']);
			expect([...filed.keys()]).toEqual([a.id, b.id]);
			expect([a, b].map(printed)).toEqual([at130, at140]);
			expect(await till()).toEqual(at140);
		});

		it.each(rowsOf('B'))('%s is no answer to an opening', async (_, data) => {
			const row = await open();
			const saved = json(row);
			const before = Date.now();
			answerWrongly(data);
			await drain();
			expect(json(row)).toEqual(tried(saved));
			expect(saved).toMatchObject({ status: 'open', counted_float: '100' });
			expect(row.getLatest().server_status ?? null).toBeNull();
			expect(row.getLatest().sync_next_at).toBeGreaterThanOrEqual(before + backoffMs(1));
			expect(requests()).toEqual(['send sessions']);
			expect([...held.keys()]).toEqual([]);

			await again(row);
			expect(requests()).toEqual(['send sessions', 'send sessions']);
			expect(http.post.mock.calls[1]).toEqual(http.post.mock.calls[0]);
			expect([...held.keys()]).toEqual([row.id]);
			expect(json(row)).toMatchObject({
				...delivered,
				status: 'open',
				server_status: 'open',
				counted_float: '100',
				opened_at_gmt: saved.opened_at_gmt,
			});
		});

		it('B7: an empty object is no answer to the counting step', async () => {
			const { session, row } = await closing();
			const [saved, waiting] = [json(session), json(row)];
			const url = `sessions/${session.id}/status`;
			const steps = () => http.post.mock.calls.map(([to, { status }]) => [to, status]);
			answerWrongly(nothing);
			await drain();
			expect(json(session)).toEqual(tried(saved));
			expect(saved.server_status).toBe('open');
			expect(steps()).toEqual([[url, 'counting']]);
			expect(held.get(session.id)).toMatchObject({ status: 'open' });
			expect(json(row)).toEqual(waiting);

			await again(session);
			expect(requests()).toEqual([
				`send ${url}`,
				`send ${url}`,
				`send ${url}`,
				...firstSend(session.id),
			]);
			expect(steps().slice(1, 3)).toEqual([
				[url, 'counting'],
				[url, 'closed'],
			]);
			expect(held.get(session.id)).toMatchObject({ status: 'closed', counted: { cash: '100' } });
			expect(json(session)).toMatchObject({ ...delivered, server_status: 'closed' });
			expect(statuses([row])).toEqual(['synced']);
		});

		it('B8: an empty object is no answer to the closed step', async () => {
			const { session, row } = await closing();
			const [saved, waiting] = [json(session), json(row)];
			const url = `sessions/${session.id}/status`;
			http.post.mockImplementationOnce(answer);
			answerWrongly(nothing);
			await drain();
			expect(json(session)).toEqual(tried({ ...saved, server_status: 'counting' }));
			expect(saved).toMatchObject({ pending_status: 'closed', counted: { cash: '100' } });
			expect(requests()).toEqual([`send ${url}`, `send ${url}`]);
			expect(held.get(session.id)).toMatchObject({ status: 'counting' });
			expect(json(row)).toEqual(waiting);

			await again(session);
			expect(requests().slice(2)).toEqual([`send ${url}`, ...firstSend(session.id)]);
			expect(http.post.mock.calls[2]).toEqual(http.post.mock.calls[1]);
			expect(held.get(session.id)).toMatchObject({ status: 'closed', counted: { cash: '100' } });
			expect(json(session)).toMatchObject({ ...delivered, server_status: 'closed' });
			expect(statuses([row])).toEqual(['synced']);
		});

		it.each(rowsOf('C'))('%s is no answer to a cash movement', async (_, data) => {
			const session = await open();
			await drain();
			const row = await cashIn(session.id);
			const saved = json(row);
			const before = Date.now();
			answerWrongly(data);
			await drain();
			expect(json(row)).toEqual(tried(saved));
			expect(row.getLatest().sync_next_at).toBeGreaterThanOrEqual(before + backoffMs(1));
			expect(accepted()).toEqual([]);
			expect(requests()).toEqual(['send sessions', 'send movements']);
			expect([...held.keys()]).toEqual([session.id]);

			await again(row);
			expect(requests()).toEqual(['send sessions', 'send movements', 'send movements']);
			expect(http.post.mock.calls[2]).toEqual(http.post.mock.calls[1]);
			expect([...held.keys()]).toEqual([session.id, row.id]);
			expect(json(row)).toEqual({ ...saved, ...delivered, voids: null, voided_by: null });
			expect(accepted()).toEqual([row.id]);
		});

		it('D1: every answer to a cashier who counts blind still counts', async () => {
			hidden = [
				...['expected_float', 'opening_variance', 'counted_float', 'amount', 'reason'],
				...['expected', 'variance', 'period_sales_total', 'period_refunds_total'],
				...['perpetual_sales_total', 'perpetual_refunds_total'],
			];
			const session = await open();
			await drain();
			const movement = await cashIn(session.id);
			await drain();
			await closeSession(db, session.id, { counted: { cash: '105' } });
			await seedClosure(session.id);
			const row = (await db.closures.findOne(session.id).exec())!;
			await drain();
			const step = `send sessions/${session.id}/status`;
			const opened = ['send sessions', 'send movements'];
			expect(requests()).toEqual([...opened, step, step, ...firstSend(session.id)]);
			expect(json(session)).toMatchObject({
				...delivered,
				server_status: 'closed',
				counted_float: '100',
			});
			expect(json(movement)).toMatchObject({ ...delivered, amount: '5', reason: 'Float' });
			expect(json(row)).toMatchObject({ ...delivered, server_closure_id: row.id });
			expect([...filed.keys()]).toEqual([row.id]);
		});

		it('D2: a repeat answered with 200 counts for a session and a movement', async () => {
			const loseThis = () =>
				http.post.mockImplementationOnce(async (url, body) => {
					await answer(url, body);
					throw new Error('Network Error');
				});
			const session = await open();
			loseThis();
			await drain();
			await again(session);
			const movement = await cashIn(session.id);
			loseThis();
			await drain();
			await again(movement);
			expect(requests()).toEqual([
				'send sessions',
				'send sessions',
				'send movements',
				'send movements',
			]);
			const { results } = http.post.mock;
			expect(await results[1].value).toMatchObject({ status: 200, data: { id: session.id } });
			expect(await results[3].value).toMatchObject({ status: 200, data: { id: movement.id } });
			expect(json(session)).toMatchObject({ ...delivered, server_status: 'open' });
			expect(json(movement)).toMatchObject({ ...delivered, amount: '5' });
			expect(accepted()).toEqual([movement.id]);
		});
	});
});

describe('#2016: a refused close keeps its count', () => {
	const kept = { cash: '105' };
	it.each([
		['null', null],
		['undefined', undefined],
		['{}', {}],
	])('the refresh never empties a local count with a %s server count', async (_, counted) => {
		for (const sync_status of ['synced', 'failed', 'pending'] as const) {
			const row = await open();
			await row.incrementalPatch({
				status: 'counting',
				server_status: 'counting',
				counted: kept,
				sync_status,
			});
			const server: Record<string, unknown> = {
				...serverListRow(row.getLatest().toJSON()),
				status: 'counting',
				counted,
			};
			if (counted === undefined) delete server.counted;
			await adoptSessionRow(db.register_sessions, server as never);
			expect(row.getLatest().counted).toEqual(kept);
		}
	});
	it('a server count still wins on the refresh', async () => {
		const row = await open();
		await row.incrementalPatch({ server_status: 'open', counted: kept, sync_status: 'synced' });
		await adoptSessionRow(db.register_sessions, {
			...serverListRow(row.getLatest().toJSON()),
			counted: { cash: '99' },
		} as never);
		expect(row.getLatest().counted).toEqual({ cash: '99' });
	});
	it.each([
		['null', null, kept],
		['{}', {}, kept],
		['a server count', { cash: '99' }, { cash: '99' }],
	])('the acknowledgement keeps the local count against %s', async (_, counted, result) => {
		const row = await open();
		await row.incrementalPatch({ server_status: 'open', counted: kept, sync_status: 'synced' });
		await startCounting(db, row.id);
		const server: Record<string, unknown> = serverListRow(row.getLatest().toJSON());
		delete server.created_at_gmt;
		http.post.mockResolvedValue({ data: { ...server, status: 'counting', counted } });
		await drain();
		expect(http.post).toHaveBeenCalledWith(`sessions/${row.id}/status`, expect.anything());
		expect(row.getLatest().toJSON()).toMatchObject({ status: 'counting', sync_status: 'synced' });
		expect(row.getLatest().counted).toEqual(result);
	});
	it('a refused close recovered from the server row keeps its count and its closure row', async () => {
		const { session, row } = await closure();
		await session.getLatest().incrementalPatch({ server_status: 'counting' });
		http.post.mockRejectedValue({
			response: { status: 403, data: { code: 'wcpos_session_transition_refused' } },
		});
		await drain();
		expect(session.getLatest().sync_status).toBe('failed');
		const server = serverListRow({
			...session.getLatest().toJSON(),
			status: 'counting',
			counted: null,
			closure_id: null,
		});
		http.get
			.mockResolvedValueOnce({ data: [server] })
			.mockResolvedValueOnce({ data: { ...server, movements: [] } });
		await refreshSessions({ registerId: 'register', http, storeDB: db });
		expect(session.getLatest().toJSON()).toMatchObject({
			status: 'counting',
			sync_status: 'synced',
			counted: { cash: '100' },
		});
		expect(row.getLatest().toJSON()).toMatchObject({ sync_status: 'pending', id: session.id });
	});
	it('requeueClose puts a refused close back in the outbox with the same count', async () => {
		const { session, row } = await closure();
		await session.getLatest().incrementalPatch({
			server_status: 'counting',
			sync_status: 'failed',
			sync_attempts: 1,
			sync_error: 'wcpos_session_transition_refused',
		});
		await row.getLatest().incrementalPatch({ sync_status: 'failed' });
		await requeueClose(db, session.id);
		expect(session.getLatest().toJSON()).toMatchObject({
			status: 'closed',
			pending_status: 'closed',
			sync_status: 'pending',
			sync_attempts: 0,
			sync_error: null,
		});
		expect(row.getLatest().sync_status).toBe('pending');
		expect(await db.closures.count().exec()).toBe(1);
		const server: Record<string, unknown> = serverListRow(session.getLatest().toJSON());
		delete server.created_at_gmt;
		http.post.mockResolvedValue({ data: { ...server, status: 'closed' } });
		await drain();
		expect(http.post).toHaveBeenCalledWith(
			`sessions/${session.id}/status`,
			expect.objectContaining({ status: 'closed', counted: { cash: '100' } })
		);
		await expect(requeueClose(db, 'missing')).rejects.toThrow('invalid_retry_target');
	});
	it('requeueClose sets the pending close again when the server row cleared it', async () => {
		const { session } = await closure();
		await session.getLatest().incrementalPatch({ pending_status: null, sync_status: 'failed' });
		await requeueClose(db, session.id);
		expect(session.getLatest().pending_status).toBe('closed');
	});
});

describe('#2016: retry and abandon keep the closure row', () => {
	/** (a) The close came back refused and no refresh reached the store. */
	async function refusedClose() {
		const { session, row } = await closure();
		await session.getLatest().incrementalPatch({
			server_status: 'counting',
			sync_status: 'failed',
			sync_error: 'wcpos_session_transition_refused',
		});
		return { session, row, before: row.getLatest().toJSON() };
	}
	/** (b) The store's row reopened the session at counting. */
	async function reopenedClose() {
		const refused = await refusedClose();
		await adoptSessionRow(
			db.register_sessions,
			serverListRow({
				...refused.session.getLatest().toJSON(),
				status: 'counting',
				counted: null,
				closure_id: null,
			}) as never
		);
		expect(refused.session.getLatest().toJSON()).toMatchObject({
			status: 'counting',
			sync_status: 'synced',
			pending_status: null,
		});
		return refused;
	}
	/** The hook's Retry (#3304): close again, held; rewrite the closure; then requeue the close. */
	async function retry(id: string, counted = '100') {
		const closed = await closeSession(db, id, { counted: { cash: counted } });
		expect(closed.sync_status).toBe('failed');
		const written = await writeClosure({
			storeDB: db,
			userDB,
			siteUuid: 'site',
			session: closed.toJSON(true),
			counted,
			otherTenders: {},
			movements: await db.cash_movements.find().exec(),
			orders: [],
			revise: true,
		});
		await requeueClose(db, id);
		return written;
	}
	const retried = { status: 'closed', pending_status: 'closed', sync_status: 'pending' };
	/** One closure row, under its number, rewritten for this close and back in the outbox. */
	const rewritten = (
		before: { id: string; number: number },
		closedAt: string | null | undefined
	) => ({
		id: before.id,
		number: before.number,
		closed_at: closedAt,
		counted: { cash: '100' },
		sync_status: 'pending',
	});

	it('Retry on a refused close rewrites the same closure row and requeues the close', async () => {
		const { session, row, before } = await refusedClose();
		const written = await retry(session.id);
		expect(session.getLatest().toJSON()).toMatchObject({ ...retried, counted: { cash: '100' } });
		expect(written.id).toBe(session.id);
		expect(await db.closures.count().exec()).toBe(1);
		expect(row.getLatest().toJSON()).toMatchObject(
			rewritten(before, session.getLatest().closed_at_gmt)
		);
	});
	it('Retry on a reopened refused close closes it again and rewrites the same closure row', async () => {
		const { session, row, before } = await reopenedClose();
		const written = await retry(session.id);
		expect(session.getLatest().toJSON()).toMatchObject({ ...retried, counted: { cash: '100' } });
		expect(written.id).toBe(session.id);
		expect(await db.closures.count().exec()).toBe(1);
		expect(row.getLatest().toJSON()).toMatchObject(
			rewritten(before, session.getLatest().closed_at_gmt)
		);
	});
	// Revert closeSession's hold or writeClosure's revise: the old closure goes to the store.
	it('a held retry sends nothing; once rewritten and requeued it sends the new figures', async () => {
		const { session } = await refusedClose();
		const paidIn = await recordMovement(db, {
			sessionId: session.id,
			type: 'paid_in',
			amount: '30',
			reason: '',
			actor: 7,
		});
		await paidIn.incrementalPatch({ sync_status: 'synced' });
		await closeSession(db, session.id, { counted: { cash: '120' } });
		await drain();
		expect(http.post).not.toHaveBeenCalled();
		await session.getLatest().incrementalPatch({ server_status: 'counting' });
		const written = await retry(session.id, '120');
		const server: Record<string, unknown> = serverListRow(session.getLatest().toJSON());
		delete server.created_at_gmt;
		http.post.mockImplementation(async (url: string, body: Record<string, unknown>) => ({
			data: url === 'closures' ? { ...written.toJSON(), ...body } : { ...server, status: 'closed' },
		}));
		await drain();
		expect(http.post).toHaveBeenCalledWith(
			`sessions/${session.id}/status`,
			expect.objectContaining({ status: 'closed', counted: { cash: '120' } })
		);
		expect(http.post).toHaveBeenCalledWith(
			'closures',
			expect.objectContaining({
				id: session.id,
				counted: { cash: '120' },
				till_expected: { cash: '130.0000' },
			})
		);
		expect(written.getLatest().sync_status).toBe('synced');
	});
	it.each([
		['a refused close', refusedClose],
		['a reopened refused close', reopenedClose],
	])('Back to selling abandons %s and keeps the closure row and its count', async (_, shape) => {
		const { session, row, before } = await shape();
		await backToSelling(db, session.id);
		expect(session.getLatest().toJSON()).toMatchObject({
			status: 'open',
			pending_status: 'open',
			sync_status: 'pending',
			counted: { cash: '100' },
		});
		expect(row.getLatest().toJSON()).toEqual(before);
		expect(before.counted).toEqual({ cash: '100' });
	});
	// Requeue from the latest row, or restore no field: the refresh's row goes out, or nothing does.
	it('a refresh during a retry does not lose the close', async () => {
		const { session } = await reopenedClose();
		const closed = await closeSession(db, session.id, { counted: { cash: '120' } });
		expect(closed.sync_status).toBe('failed');
		// A refresh lands mid-retry: the store still holds the session at counting, with the old count.
		await adoptSessionRow(
			db.register_sessions,
			serverListRow({
				...session.getLatest().toJSON(),
				status: 'counting',
				counted: { cash: '100' },
				closure_id: null,
			}) as never
		);
		expect(session.getLatest().toJSON()).toMatchObject({
			status: 'counting',
			sync_status: 'synced',
			counted: { cash: '100' },
		});
		const written = await writeClosure({
			storeDB: db,
			userDB,
			siteUuid: 'site',
			session: closed.toJSON(true),
			counted: '120',
			otherTenders: {},
			movements: [],
			orders: [],
			revise: true,
		});
		await requeueClose(db, session.id, closed.toMutableJSON());
		expect(session.getLatest().toJSON()).toMatchObject({
			...retried,
			counted: { cash: '120' },
			closure_id: session.id,
		});
		const server: Record<string, unknown> = serverListRow(session.getLatest().toJSON());
		delete server.created_at_gmt;
		http.post.mockImplementation(async (url: string, body: Record<string, unknown>) => ({
			data: url === 'closures' ? { ...written.toJSON(), ...body } : { ...server, status: 'closed' },
		}));
		await drain();
		expect(http.post).toHaveBeenCalledWith(
			`sessions/${session.id}/status`,
			expect.objectContaining({ status: 'closed', counted: { cash: '120' } })
		);
	});
	it('Retry after a refused abandon closes the same session with one closure row', async () => {
		const { session, row, before } = await reopenedClose();
		await backToSelling(db, session.id);
		http.post.mockRejectedValue({
			response: { status: 403, data: { code: 'wcpos_session_transition_refused' } },
		});
		await drain();
		expect(http.post).toHaveBeenCalledWith(
			`sessions/${session.id}/status`,
			expect.objectContaining({ status: 'open' })
		);
		expect(session.getLatest().toJSON()).toMatchObject({ status: 'open', sync_status: 'failed' });
		// The next refresh: the store still holds the session at counting.
		await adoptSessionRow(
			db.register_sessions,
			serverListRow({
				...session.getLatest().toJSON(),
				status: 'counting',
				counted: null,
				closure_id: null,
			}) as never
		);
		const written = await retry(session.id);
		expect(session.getLatest().toJSON()).toMatchObject({ ...retried, counted: { cash: '100' } });
		expect(written.id).toBe(session.id);
		expect(await db.closures.count().exec()).toBe(1);
		expect(row.getLatest().toJSON()).toMatchObject(
			rewritten(before, session.getLatest().closed_at_gmt)
		);
	});
	// #3753: the store no longer has the session, so a retry gets the same 404 for ever.
	it('a queued close the store answers 404 wcpos_session_not_found leaves the register usable', async () => {
		const { session, row } = await closure();
		const movement = await recordMovement(db, {
			sessionId: session.id,
			type: 'paid_in',
			amount: '30',
			reason: '',
			actor: 7,
		});
		await movement.incrementalPatch({ sync_status: 'failed' });
		http.post.mockRejectedValue({
			response: { status: 404, data: { code: 'wcpos_session_not_found' } },
		});
		await drain();
		expect(session.getLatest().toJSON()).toMatchObject({
			sync_status: 'failed',
			sync_next_at: null,
		});
		expect(sessionUnreachable(session.getLatest())).toBe(true);
		http.post.mockClear();
		await drain();
		expect(http.post).not.toHaveBeenCalled();
		const { counted, closed_at_gmt } = session.getLatest();
		await setAsideSession(db, session.id, { userDB, siteUuid: 'site' });
		const marked = { sync_status: 'failed', sync_next_at: null, sync_error: SESSION_SET_ASIDE };
		const kept = (await db.register_sessions.findOne(session.id).exec())!;
		expect(kept.toJSON()).toMatchObject({ ...marked, status: 'closed', counted, closed_at_gmt });
		expect(counted).toEqual({ cash: '100' });
		expect(sessionUnreachable(kept)).toBe(false);
		expect(row.getLatest().toJSON()).toMatchObject({ ...marked, counted: { cash: '100' } });
		expect(movement.getLatest().toJSON()).toMatchObject({ ...marked, amount: '30' });
		expect(await db.closures.count().exec()).toBe(1);
		expect(await readCurrentSession(db, 'register')).toBeNull();
		await drain();
		expect(http.post).not.toHaveBeenCalled();
		// A fresh session opens as on a register with no session, and its create leaves.
		const next = await open();
		expect((await readCurrentSession(db, 'register'))?.id).toBe(next.id);
		http.post.mockResolvedValue({ status: 201, data: { ...next.toJSON(), status: 'open' } });
		await drain();
		expect(http.post).toHaveBeenCalledTimes(1);
		expect(http.post).toHaveBeenCalledWith('sessions', expect.objectContaining({ id: next.id }));
		expect(next.getLatest().sync_status).toBe('synced');
	});
	it('an interrupted set aside is finished by setting it aside again', async () => {
		const { session, row } = await closure();
		const movement = await recordMovement(db, {
			sessionId: session.id,
			type: 'paid_in',
			amount: '30',
			reason: '',
			actor: 7,
		});
		await movement.incrementalPatch({
			sync_status: 'failed',
			sync_error: 'wcpos_session_not_found',
		});
		http.post.mockRejectedValue({
			response: { status: 404, data: { code: 'wcpos_session_not_found' } },
		});
		await drain();
		expect(sessionUnreachable(session.getLatest())).toBe(true);
		expect((await readCurrentSession(db, 'register'))?.id).toBe(session.id);
		// The write to the session row fails once, after the movements and closure are marked.
		const failing = {
			register_id: session.register_id,
			incrementalPatch: jest.fn().mockRejectedValue(new Error('disk')),
		};
		const findOne = jest
			.spyOn(db.register_sessions, 'findOne')
			.mockReturnValueOnce({ exec: async () => failing } as never);
		await expect(setAsideSession(db, session.id, { userDB, siteUuid: 'site' })).rejects.toThrow(
			'disk'
		);
		expect(failing.incrementalPatch).toHaveBeenCalledTimes(1);
		findOne.mockRestore();
		const marked = { sync_status: 'failed', sync_next_at: null, sync_error: SESSION_SET_ASIDE };
		expect(session.getLatest().sync_error).toBe('wcpos_session_not_found');
		expect((await readCurrentSession(db, 'register'))?.id).toBe(session.id);
		expect(movement.getLatest().toJSON()).toMatchObject(marked);
		await expect(setAsideSession(db, session.id, { userDB, siteUuid: 'site' })).resolves.toEqual({
			unsentMovements: 1,
		});
		expect(session.getLatest().toJSON()).toMatchObject({ ...marked, counted: { cash: '100' } });
		expect(row.getLatest().toJSON()).toMatchObject(marked);
		expect(movement.getLatest().toJSON()).toMatchObject({ ...marked, amount: '30' });
		expect(await readCurrentSession(db, 'register')).toBeNull();
		http.post.mockClear();
		await drain();
		expect(http.post).not.toHaveBeenCalled();
	});
	it.each([
		[404, { response: { status: 404, data: { code: 'wcpos_session_not_found' } } }],
		[503, { response: { status: 503, data: {} } }],
	])(
		'#3753: a set aside made while a request is in flight keeps its marker when the reply is %s',
		async (_status, reply) => {
			const { session, row } = await closure();
			const movement = await recordMovement(db, {
				sessionId: session.id,
				type: 'paid_in',
				amount: '30',
				reason: '',
				actor: 7,
			});
			http.post.mockImplementation(async () => {
				await setAsideSession(db, session.id, { userDB, siteUuid: 'site' });
				throw reply;
			});
			await drain();
			expect(http.post.mock.calls).toHaveLength(1);
			const marked = { sync_status: 'failed', sync_next_at: null, sync_error: SESSION_SET_ASIDE };
			expect(session.getLatest().toJSON()).toMatchObject(marked);
			expect(row.getLatest().toJSON()).toMatchObject(marked);
			expect(movement.getLatest().toJSON()).toMatchObject(marked);
			http.post.mockClear();
			await drain();
			expect(http.post).not.toHaveBeenCalled();
		}
	);
	describe('#3753: the store serves a set-aside session again', () => {
		type Latest = {
			toJSON(meta?: boolean): Record<string, any>;
			sync_status: string;
			voided_by?: string | null;
		};
		type Doc = { id: string; getLatest(): Latest };
		const notFound = { response: { status: 404, data: { code: 'wcpos_session_not_found' } } };
		const marked = {
			sync_status: 'failed',
			sync_next_at: null,
			sync_error: SESSION_SET_ASIDE,
		} as const;
		const refusedClosure = { sync_status: 'failed', sync_error: 'wcpos_session_not_found' };
		const json = (doc: Doc) => doc.getLatest().toJSON();
		const refresh = () => refreshSessions({ registerId: 'register', http, storeDB: db });
		const postedIds = () => http.post.mock.calls.map(([, body]) => body.id).sort();
		const add = (session: Doc, type: 'paid_in' | 'paid_out' = 'paid_in', amount = '30') =>
			recordMovement(db, { sessionId: session.id, type, amount, reason: 'Float', actor: 7 });
		let emitted: unknown[];
		let restoredEvents: Subscription;
		beforeEach(() => {
			emitted = [];
			restoredEvents = sessionRestored.subscribe((event) => emitted.push(event));
		});
		afterEach(() => restoredEvents.unsubscribe());
		/** A queued close the store answered 404, its paid-in 30 refused with it, set aside. */
		async function setAside(withVoid = false) {
			const { session, row } = await closure();
			const movement = await add(session);
			const unsent: Doc[] = [movement];
			const target = withVoid ? await add(session, 'paid_out', '5') : undefined;
			if (target) {
				await target.incrementalPatch({ sync_status: 'synced' });
				unsent.push(await voidMovement(db, target.id, 7));
			}
			for (const doc of unsent)
				await (doc as typeof movement).incrementalPatch({
					sync_status: 'failed',
					sync_error: 'wcpos_session_not_found',
				});
			http.post.mockRejectedValue(notFound);
			await drain();
			await setAsideSession(db, session.id, { userDB, siteUuid: 'site' });
			// The refresh after the reversal's refusal dropped its claim (`claimStands`).
			await target?.incrementalPatch({ voided_by: null });
			http.post.mockReset();
			const before = { movement: json(movement), row: json(row) };
			return { session, row, movement, reversal: unsent[1], target, before };
		}
		/** The store serves the session at `status` and answers a movement POST with what it stores. */
		function serve(session: Doc, status: string, detail: Record<string, unknown> = {}) {
			const listRow = serverListRow({ ...json(session), status, counted: null, closure_id: null });
			http.get.mockImplementation(async (url: string) => ({
				data: url === 'sessions' ? [listRow] : { ...listRow, movements: [], ...detail },
			}));
			http.post.mockReset().mockImplementation(async (url: string, body: Record<string, any>) => {
				if (url !== 'movements') throw new Error(`unexpected ${url}`);
				return { data: { ...body, actor: 7, voided_by: null, created_at_gmt: body.created_at } };
			});
		}
		async function drawerOf() {
			const engineDB = await createEngineDatabase(['orders', 'refunds']);
			const ctx = { storeDB: db, userDB, siteUuid: 'site', engine: createFakeEngine(engineDB) };
			try {
				return await firstValueFrom(
					observeRegisterDrawer(ctx, 'register').pipe(filter(Boolean), timeout(3000))
				);
			} finally {
				await engineDB.close();
			}
		}
		/** Current again, its cash back in the outbox and its close a refused one. */
		async function expectUndone(session: Doc, row: Doc, unsent: Doc[], status = 'open') {
			expect((await readCurrentSession(db, 'register'))?.id).toBe(session.id);
			expect(json(session)).toMatchObject({ status, sync_status: 'synced', sync_error: null });
			expect(sessionUnreachable(session.getLatest())).toBe(false);
			expect(json(row)).toMatchObject({ ...refusedClosure, sync_next_at: null });
			for (const doc of unsent)
				expect(json(doc)).toMatchObject({
					sync_status: 'pending',
					sync_attempts: 0,
					sync_error: null,
				});
			expect(await drawerOf()).toMatchObject({
				refusedClose: true,
				sessionUnreachable: false,
				refusedMovements: [],
			});
		}
		type Write = (next: Record<string, any>, prev: Record<string, any>) => boolean;
		/** Throw once from the first write `match` picks on `name`, as a crash at that point would. */
		function failOnce(name: 'cash_movements' | 'closures' | 'register_sessions', match: Write) {
			let failed = false;
			db[name].preSave((next, prev) => {
				if (failed || !match(next, prev as Record<string, any>)) return;
				failed = true;
				throw new Error('disk');
			}, false);
		}
		const secondRestored = (): Write => {
			let seen = 0;
			return (next, prev) =>
				next.sync_status === 'pending' && prev.sync_status !== 'pending' && ++seen === 2;
		};

		it.each(['open', 'counting'])(
			'(a) served %s, the whole set aside is undone',
			async (status) => {
				const { session, row, movement, before } = await setAside();
				serve(session, status);
				await refresh();
				await expectUndone(session, row, [movement], status);
				expect(json(movement)).toEqual({
					...before.movement,
					sync_status: 'pending',
					sync_error: null,
				});
				const { sync_status, sync_error, ...closureFigures } = before.row;
				expect(json(row)).toMatchObject(closureFigures);
				await drain();
				expect(http.post.mock.calls).toEqual([
					[
						'movements',
						expect.objectContaining({ id: movement.id, amount: '30', reason: 'Float' }),
					],
				]);
				expect(emitted).toEqual([{ sessionId: session.id, registerId: 'register' }]);
			}
		);

		it('(b) a movement the store already holds is replayed under its id and counted once', async () => {
			const { session, movement } = await setAside();
			serve(session, 'open', {
				movements: [serverMovementRow(json(movement) as CashMovementRow)],
				expected: { cash: '130.0000' },
				as_of_gmt: new Date().toISOString(),
			});
			await refresh();
			await drain();
			expect(postedIds()).toEqual([movement.id]);
			expect(await db.cash_movements.count().exec()).toBe(1);
			expect(movement.getLatest().sync_status).toBe('synced');
			expect((await drawerOf()).expected.cash).toBe('130.0000');
		});

		it('(c) later refreshes never flip it back; it is sent and announced once', async () => {
			const { session, row, movement } = await setAside();
			serve(session, 'open');
			const states = [];
			for (let round = 0; round < 3; round++) {
				await refresh();
				states.push([session, row, movement].map(json));
				await drain();
			}
			const sent = { ...states[0][2], sync_status: 'synced', voids: null, voided_by: null };
			expect(states[1]).toEqual([states[0][0], states[0][1], sent]);
			expect(states[2]).toEqual(states[1]);
			expect(emitted).toHaveLength(1);
			expect(postedIds()).toEqual([movement.id]);
		});

		it.each([
			['after the first of two movements', 'cash_movements' as const, secondRestored],
			[
				"after the movements, before a reversal's claim",
				'cash_movements' as const,
				(): Write => (next, prev) => !!next.voided_by && !prev.voided_by,
			],
			['after the claims, before the closure', 'closures' as const, (): Write => () => true],
			[
				'after the closure, before the session write',
				'register_sessions' as const,
				(): Write => () => true,
			],
		])(
			'(d) an undo interrupted %s is finished by the next refresh',
			async (_point, name, match) => {
				const { session, row, movement, reversal, target } = await setAside(true);
				serve(session, 'open');
				failOnce(name, match());
				await expect(refresh()).rejects.toThrow('disk');
				expect(json(session)).toMatchObject(marked);
				if (name !== 'register_sessions') expect(json(row)).toMatchObject(marked);
				expect(await readCurrentSession(db, 'register')).toBeNull();
				await drain();
				expect(http.post).not.toHaveBeenCalled();
				expect(emitted).toEqual([]);
				await refresh();
				await expectUndone(session, row, [movement, reversal]);
				expect(target!.getLatest().voided_by).toBe(reversal.id);
				expect(emitted).toHaveLength(1);
				await drain();
				expect(postedIds()).toEqual([movement.id, reversal.id].sort());
			}
		);

		it('(e) a movement already back in the outbox is not written again by the re-run', async () => {
			const { session, movement, reversal } = await setAside(true);
			serve(session, 'open');
			failOnce('cash_movements', secondRestored());
			await expect(refresh()).rejects.toThrow('disk');
			const back = [movement, reversal].find((doc) => json(doc).sync_status === 'pending')!;
			const { _rev, sync_attempts } = back.getLatest().toJSON(true);
			await refresh();
			expect(back.getLatest().toJSON(true)).toMatchObject({ _rev, sync_attempts });
			await drain();
			expect(postedIds().filter((id) => id === back.id)).toHaveLength(1);
		});

		it('(f) served closed, the set aside stands byte for byte, by list and by direct adopt', async () => {
			const { session, row, movement, reversal, target } = await setAside(true);
			const docs = [session, row, movement, reversal, target!];
			const before = docs.map((doc) => doc.getLatest().toJSON(true));
			serve(session, 'closed');
			await refresh();
			expect(docs.map((doc) => doc.getLatest().toJSON(true))).toEqual(before);
			// A read from before the set aside: the merge itself refuses it too.
			const stale = { exec: async () => null } as never;
			jest.spyOn(db.register_sessions, 'findOne').mockReturnValueOnce(stale);
			await adoptSessionRow(
				db.register_sessions,
				serverListRow({ ...json(session), status: 'closed' }) as never
			);
			expect(emitted).toEqual([]);
			serve(session, 'open');
			await refresh();
			await expectUndone(session, row, [movement, reversal]);
			expect(emitted).toHaveLength(1);
		});

		describe.each(['open', 'closed'])('(g) then served %s', (served) => {
			it.each(['status 2xx', 'override refused', '404', '503', 'movement 2xx'])(
				'a set aside made while the request is in flight, reply %s',
				async (reply) => {
					const { session, row } = await closure();
					const movements = [await add(session), await add(session)];
					if (reply !== 'movement 2xx')
						for (const doc of movements) await doc.incrementalPatch({ sync_status: 'failed' });
					http.post.mockImplementation(async (url: string, body: Record<string, any>) => {
						if (http.post.mock.calls.length === 1)
							await setAsideSession(db, session.id, { userDB, siteUuid: 'site' });
						if (reply === '404') throw notFound;
						if (reply === '503') throw { response: { status: 503, data: {} } };
						if (reply === 'override refused')
							throw { response: { status: 403, data: { code: 'wcpos_override_refused' } } };
						if (url !== 'movements') return { data: { ...json(session), status: body.status } };
						return {
							data: { ...body, actor: 7, voided_by: null, created_at_gmt: body.created_at },
						};
					});
					await drain();
					const sentId = reply === 'movement 2xx' ? http.post.mock.calls[0][1].id : null;
					const unsent = movements.filter((doc) => doc.id !== sentId);
					expect(unsent).toHaveLength(sentId ? 1 : 2);
					if (sentId)
						expect(json(movements.find((doc) => doc.id === sentId)!).sync_status).toBe('synced');
					if (reply === 'override refused')
						expect(logger.warn).toHaveBeenCalledWith(
							'Register session close approval refused',
							expect.anything()
						);
					for (const doc of [session, row, ...unsent]) expect(json(doc)).toMatchObject(marked);
					serve(session, served);
					await refresh();
					if (served === 'closed') {
						for (const doc of [session, row, ...unsent]) expect(json(doc)).toMatchObject(marked);
						expect(emitted).toEqual([]);
						return;
					}
					await expectUndone(session, row, unsent);
					await drain();
					expect(postedIds()).toEqual(unsent.map((doc) => doc.id).sort());
				}
			);
		});

		it('(h) an interrupted set aside, served open, is undone and its cash sent once', async () => {
			const { session, row } = await closure();
			const movement = await add(session);
			await movement.incrementalPatch({
				sync_status: 'failed',
				sync_error: 'wcpos_session_not_found',
			});
			http.post.mockRejectedValue(notFound);
			await drain();
			for (const doc of [movement, row]) await doc.incrementalPatch(marked);
			expect(json(session)).toMatchObject({
				sync_status: 'failed',
				sync_error: 'wcpos_session_not_found',
			});
			serve(session, 'open');
			await refresh();
			await expectUndone(session, row, [movement]);
			expect(emitted).toHaveLength(1);
			await drain();
			expect(postedIds()).toEqual([movement.id]);
		});

		it('(n) an interrupted set aside, served closed, stays set aside', async () => {
			const { session, row } = await closure();
			const movement = await add(session);
			await movement.incrementalPatch({
				sync_status: 'failed',
				sync_error: 'wcpos_session_not_found',
			});
			http.post.mockRejectedValue(notFound);
			await drain();
			for (const doc of [movement, row]) await doc.incrementalPatch(marked);
			expect(json(session)).toMatchObject({ sync_error: 'wcpos_session_not_found' });
			const before = [movement, row].map((doc) => doc.getLatest().toJSON(true));
			serve(session, 'closed');
			await refresh();
			await refresh();
			expect([movement, row].map((doc) => doc.getLatest().toJSON(true))).toEqual(before);
			expect(json(session)).toMatchObject({ status: 'closed' });
			expect(emitted).toEqual([]);
			await drain();
			expect(http.post).not.toHaveBeenCalled();
		});

		it('(i) after an undo the store answers 404 again: Set aside marks all three again', async () => {
			const { session, row, movement } = await setAside();
			serve(session, 'open');
			await refresh();
			http.post.mockReset().mockRejectedValue(notFound);
			await drain();
			expect((await drawerOf()).sessionUnreachable).toBe(true);
			await setAsideSession(db, session.id, { userDB, siteUuid: 'site' });
			for (const doc of [session, row, movement]) expect(json(doc)).toMatchObject(marked);
			expect(await readCurrentSession(db, 'register')).toBeNull();
		});

		it('(j) the 409 session_already_open adopt of a set-aside session undoes it, once', async () => {
			const { session, row } = await setAside();
			await open();
			serve(session, 'open');
			http.post.mockRejectedValueOnce({
				response: {
					status: 409,
					data: { code: 'wcpos_session_already_open', data: { session_id: session.id } },
				},
			});
			await drain();
			expect(json(session)).toMatchObject({
				status: 'open',
				sync_status: 'synced',
				sync_error: null,
			});
			expect(json(row)).toMatchObject(refusedClosure);
			expect(emitted).toEqual([{ sessionId: session.id, registerId: 'register' }]);
		});

		it("(k) a set-aside reversal claims its target again, through the refresh's detail adopt", async () => {
			const { session, reversal, target } = await setAside(true);
			expect(target!.getLatest().voided_by).toBeNull();
			serve(session, 'open', { movements: [serverMovementRow(json(target!) as CashMovementRow)] });
			await refresh();
			expect(target!.getLatest().voided_by).toBe(reversal.id);
			expect(json(reversal)).toMatchObject({ sync_status: 'pending', voids: target!.id });
		});

		it('(o) a restored reversal leaves a target another reversal already voided', async () => {
			const { session, movement, reversal, target } = await setAside(true);
			const other = '0a7c1e52-4b8d-4f3e-9d61-5c2b8e7f1a90';
			await target!.incrementalPatch({ voided_by: other });
			serve(session, 'open');
			await refresh();
			expect(target!.getLatest().voided_by).toBe(other);
			for (const doc of [movement, reversal])
				expect(json(doc)).toMatchObject({ sync_status: 'pending', sync_error: null });
		});

		it('(l) M12: a set aside clears the register live copy', async () => {
			const session = await open();
			await recordLiveSession(userDB, 'site', 'register', {
				session_id: session.id,
				status: 'open',
				opened_at_gmt: session.opened_at_gmt,
				opened_by: null,
				acknowledged: true,
				expected_float: null,
				counted_float: null,
				business_day: null,
			});
			expect(readLiveSession('site', 'register')?.session_id).toBe(session.id);
			await setAsideSession(db, session.id, { userDB, siteUuid: 'site' });
			expect(readLiveSession('site', 'register')).toBeNull();
		});

		it('a set aside undone and made again counts the movement the undo put back', async () => {
			const { session, movement } = await setAside();
			serve(session, 'open');
			await refresh();
			expect(json(movement).sync_status).toBe('pending');
			await expect(setAsideSession(db, session.id, { userDB, siteUuid: 'site' })).resolves.toEqual({
				unsentMovements: 1,
			});
		});
	});
});

describe('sessions closed offline on one register (#4397)', () => {
	type Request = { step: string; body: Record<string, unknown> };
	type ServerSession = Record<string, unknown> & { id: string; status: string };
	type ClosureNumbers = {
		registers: Record<string, RegisterCounters>;
		/** Reading this register answers 404; its closures are still filed. */
		removed?: string;
		/** Reads of a register get a 503 while this was the last step. */
		busyAfter?: string;
		/** These closure requests, counted from 1, get no answer and file nothing. */
		loses?: number[];
		/** These, counted or by name (`s1 9`), are filed, and only the answer is lost. */
		losesAnswer?: (number | string)[];
		/** This one, by name, gets no answer, and is filed right before the other, counted or by name. */
		late?: { request: string; before: number | string };
		/** These get this in place of the store's own answer, and file nothing. */
		answers?: Record<number, () => unknown>;
		refusesAll?: boolean;
	};

	/** A session opened offline under a readable id, so the expected lists read as they are sent. */
	const openedOffline = (id: string, openedAt: string, registerId = 'register') =>
		db.register_sessions.insert({
			id,
			register_id: registerId,
			store_id: null,
			status: 'open',
			opened_at_gmt: openedAt,
			opened_by: 7,
			business_day: openedAt.slice(0, 10),
			expected_float: null,
			counted_float: '100',
			sync_status: 'pending',
			sync_attempts: 0,
		});
	async function closedOffline(id: string, openedAt: string, registerId?: string) {
		await openedOffline(id, openedAt, registerId);
		await startCounting(db, id);
		await closeSession(db, id, { counted: { cash: '100' } });
		await seedClosure(id);
	}
	const refusal = (status: number, code: string, data = {}) => ({
		response: { status, data: { code, data } },
	});

	/**
	 * The store, back online. It keeps its own rows, holds one live session per register as the real
	 * one does, and records every POST in order, refused ones too.
	 */
	function storeIsBack({
		refuses,
		noAnswer,
		refusesClose,
		counters,
		numbers,
	}: {
		refuses?: string | string[];
		/** Only the first open of it, or with `always` every one. */
		noAnswer?: { id: string; lost: 'request' | 'answer'; always?: boolean };
		/** The close of this session is refused until `takeClose`; the session stays at counting. */
		refusesClose?: { id: string; status: number; code: string };
		/** Its totals for the register; without them that read is refused. */
		counters?: RegisterCounters;
		/** It keeps closure numbers as the plugin does (#4433). */
		numbers?: ClosureNumbers;
	} = {}) {
		const requests: Request[] = [];
		const filed = new Map<string, Record<string, unknown>>();
		const sessions = new Map<string, ServerSession>();
		const cash: ServerMovementRow[] = [];
		const closures = new Map<unknown, Record<string, unknown>>();
		let delayed: Record<string, unknown> | undefined;
		const steps = () => requests.map(({ step }) => step);
		const sessionById = (id: string) => {
			const session = sessions.get(id);
			if (!session) throw refusal(404, 'wcpos_session_not_found');
			return session;
		};
		const receive = (body: Record<string, unknown>) => {
			const session = {
				...serverListRow({ ...body, opened_at_gmt: body.opened_at }),
				id: String(body.id),
				status: 'open',
			};
			sessions.set(session.id, session);
			return session;
		};
		function openAtStore(body: Record<string, unknown>) {
			const id = String(body.id);
			if ([refuses].flat().includes(id)) throw refusal(400, 'rest_invalid_param');
			const silent =
				id === noAnswer?.id &&
				(noAnswer.always || steps().filter((step) => step === `open ${id}`).length === 1);
			if (silent && noAnswer?.lost === 'request') throw new Error('Network Error');
			const busy = [...sessions.values()].find(
				(other) =>
					other.id !== id && other.register_id === body.register_id && other.status !== 'closed'
			);
			if (busy) throw refusal(409, 'wcpos_session_already_open', { session_id: busy.id });
			const session = sessions.get(id) ?? receive(body);
			if (silent) throw new Error('Network Error');
			return session;
		}
		function move(id: string, { status, at, counted }: Record<string, unknown>) {
			const session = sessionById(id);
			if (status === 'closed' && id === refusesClose?.id)
				throw refusal(refusesClose.status, refusesClose.code);
			session.status = String(status);
			if (status === 'counting') session.counting_started_at_gmt = at;
			if (status === 'closed') Object.assign(session, { closed_at_gmt: at, counted });
			return session;
		}
		function fileClosure(kept: ClosureNumbers, body: Record<string, unknown>) {
			const count = steps().filter((step) => step.startsWith('closure ')).length;
			const name = `${body.id} ${body.number ?? '?'}`;
			if (delayed && [name, count].includes(kept.late?.before ?? '')) takeClosure(kept, delayed);
			if (!delayed && kept.late?.request === name) {
				delayed = body;
				throw new Error('Network Error');
			}
			if (kept.loses?.includes(count)) throw new Error('Network Error');
			if (kept.answers?.[count]) return kept.answers[count]();
			const answer = takeClosure(kept, body);
			const lost = kept.losesAnswer ?? [];
			if (lost.includes(count) || lost.includes(name)) throw new Error('Network Error');
			return answer;
		}
		function takeClosure(kept: ClosureNumbers, body: Record<string, unknown>) {
			const id = String(body.id);
			if (filed.has(id)) return { status: 200, data: filed.get(id) };
			// Only the id: has the store got it?
			if (!body.session_id) throw refusal(404, 'wcpos_closure_not_found');
			const registerId = String(sessionById(String(body.session_id)).register_id);
			const register = kept.registers[registerId];
			const sent = Number(body.number);
			const used = [...filed.values()].some(
				(row) => row.register_id === registerId && row.number === sent
			);
			if (kept.refusesAll || (sent <= register.last_closure_number && !used))
				throw refusal(409, 'wcpos_closure_number_invalid');
			const number = used ? register.last_closure_number + 1 : sent;
			const add = (total: string, period: unknown) => (Number(total) + Number(period)).toFixed(4);
			const totals = {
				perpetual_sales_total: add(register.perpetual_sales_total, body.period_sales_total),
				perpetual_refunds_total: add(register.perpetual_refunds_total, body.period_refunds_total),
			};
			Object.assign(register, { ...totals, last_closure_number: number });
			const printed_number = used ? sent : null;
			filed.set(id, { ...body, ...totals, number, printed_number, register_id: registerId });
			return { status: 201, data: filed.get(id) };
		}
		/** What the store holds for a register: its last closure number and its running totals. */
		function countersOf(registerId: string) {
			const held = [...closures.values()].filter(
				(row) => sessions.get(String(row.session_id))?.register_id === registerId
			);
			const sum = (key: string) =>
				held.reduce((total, row) => total + Number(row[key]), 0).toFixed(4);
			return {
				last_closure_number: Math.max(0, ...held.map((row) => Number(row.number))),
				perpetual_sales_total: sum('period_sales_total'),
				perpetual_refunds_total: sum('period_refunds_total'),
			};
		}
		http.get.mockImplementation(async (url: string, options) => {
			const [route, id] = url.split('/');
			if (counters && route === 'registers') return { data: { counters } };
			if (numbers && route === 'registers') {
				if (numbers.busyAfter && steps().at(-1) === numbers.busyAfter) throw refusal(503, 'busy');
				if (id === numbers.removed) throw refusal(404, 'wcpos_register_not_found');
				return { data: { counters: { ...numbers.registers[id] } } };
			}
			if (route === 'registers') return { data: { counters: countersOf(id) } };
			if (id) {
				const session = sessionById(id);
				return {
					data: { ...session, movements: cash.filter((row) => row.session_id === session.id) },
				};
			}
			const register = options.params.register_id;
			return { data: [...sessions.values()].filter((row) => row.register_id === register) };
		});
		http.post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
			const [route, id] = url.split('/');
			if (id) {
				requests.push({ step: `${body.status} ${id}`, body });
				return { data: { ...move(id, body) } };
			}
			if (route === 'sessions') {
				requests.push({ step: `open ${body.id}`, body });
				return { data: { ...openAtStore(body) } };
			}
			if (route === 'movements') {
				requests.push({ step: `movement ${body.session_id}`, body });
				if (sessionById(String(body.session_id)).status !== 'open')
					throw refusal(409, 'wcpos_session_not_open');
				const row = { ...body, created_at_gmt: body.created_at, created_by: 7 };
				cash.push(serverMovementRow(row as unknown as CashMovementRow));
				return { data: cash[cash.length - 1] };
			}
			requests.push({ step: `closure ${body.session_id}`, body });
			if (numbers) return fileClosure(numbers, body);
			closures.set(body.id, body);
			return { data: body };
		});
		const takeOpen = () => (refuses = undefined);
		const takeClose = () => (refusesClose = undefined);
		const forget = (id: string) => sessions.delete(id);
		return { requests, steps, receive, takeOpen, takeClose, forget, filed };
	}

	/** Rounds of sending and refreshing, each after the wait a failed request asked for. */
	async function settle(registers = ['register']) {
		for (let round = 0; round < 8; round++) {
			for (const row of await db.register_sessions.find().exec())
				if (row.sync_next_at) await row.incrementalPatch({ sync_next_at: null });
			await drain();
			for (const registerId of registers) await refreshSessions({ registerId, http, storeDB: db });
		}
	}
	/** Every row the store does not have, whatever the reason. */
	async function unsent() {
		const selector = { sync_status: { $ne: 'synced' } } as const;
		const [sessions, movements, closures] = await Promise.all([
			db.register_sessions.find({ selector }).exec(),
			db.cash_movements.find({ selector }).exec(),
			db.closures.find({ selector }).exec(),
		]);
		return [
			...sessions.map((row) => `session ${row.id} ${row.sync_status}`),
			...movements.map((row) => `movement ${row.id} ${row.sync_status}`),
			...closures.map((row) => `closure ${row.id} ${row.sync_status}`),
		];
	}
	const whole = (id: string) => [`open ${id}`, `counting ${id}`, `closed ${id}`, `closure ${id}`];
	const day = (date: number) => `2026-09-${date}T09:00:00.000Z`;

	it.each([
		['R4: one', ['s1']],
		['R1: two', ['s1', 's2']],
		['R2: three', ['s1', 's2', 's3']],
	])('%s closed offline: each is sent whole, oldest first', async (_, ids) => {
		for (const [index, id] of ids.entries()) await closedOffline(id, day(11 + index));
		const store = storeIsBack();
		await settle();
		expect(store.steps()).toEqual(ids.flatMap(whole));
		expect(await unsent()).toEqual([]);
	});

	it.each([
		['R4: one', ['s1']],
		['R3: two', ['s1', 's2']],
	])('%s closed offline and one open: the open one goes last and stays open', async (_, ids) => {
		for (const [index, id] of ids.entries()) await closedOffline(id, day(11 + index));
		const live = await openedOffline('live', day(19));
		const store = storeIsBack();
		await settle();
		expect(store.steps()).toEqual([...ids.flatMap(whole), 'open live']);
		expect(await unsent()).toEqual([]);
		expect(live.getLatest()).toMatchObject({ status: 'open', server_status: 'open' });
	});

	it('R5: a till the 2.0.x code left stuck sends everything once, and then nothing more', async () => {
		// `insert`, not `bulkInsert`: a row that does not fit the schema must throw here.
		for (const row of stuckTill.register_sessions)
			await db.register_sessions.insert(row as RegisterSessionRow);
		for (const row of stuckTill.cash_movements)
			await db.cash_movements.insert(row as CashMovementRow);
		for (const row of stuckTill.closures) await db.closures.insert(row as ClosureRow);
		await userDB.upsertLocal('register', stuckTill.register);
		const store = storeIsBack();
		await settle();
		const [first, second] = stuckTill.register_sessions.map(({ id }) => id);
		const everything = [first, second].flatMap((id) => [
			`open ${id}`,
			`movement ${id}`,
			`counting ${id}`,
			`closed ${id}`,
			`closure ${id}`,
		]);
		expect(store.steps()).toEqual(everything);
		// The figures of each shift leave as the till recorded them.
		const sent = (kind: string) =>
			store.requests.filter(({ step }) => step.startsWith(`${kind} `)).map(({ body }) => body);
		expect(sent('open').map((body) => body.opened_at)).toEqual([day(11), day(12)]);
		expect(sent('movement').map((body) => body.amount)).toEqual(['10', '5']);
		expect(sent('closed').map((body) => body.counted)).toEqual([{ cash: '110' }, { cash: '105' }]);
		expect(sent('closure')).toMatchObject([
			{ number: 1, counted: { cash: '110' }, till_expected: { cash: '110.0000' } },
			{ number: 2, counted: { cash: '105' }, till_expected: { cash: '105.0000' } },
		]);
		expect(await unsent()).toEqual([]);
		await settle();
		expect(store.steps()).toEqual(everything);
	});

	it.each(['request', 'answer'] as const)(
		'R6: the first open gets no answer (its %s is lost): the second session waits for the first',
		async (lost) => {
			await closedOffline('s1', day(11));
			await closedOffline('s2', day(12));
			const store = storeIsBack({ noAnswer: { id: 's1', lost } });
			await settle();
			expect(store.steps()).toEqual(['open s1', ...whole('s1'), ...whole('s2')]);
			expect(await unsent()).toEqual([]);
		}
	);

	it('R7: a later session the store already holds is closed there before the earlier one opens', async () => {
		await closedOffline('s1', day(11));
		await closedOffline('s2', day(12));
		const later = (await db.register_sessions.findOne('s2').exec())!;
		await later.incrementalPatch({ server_status: 'open' });
		const store = storeIsBack();
		const { register_id, business_day, counted_float } = later;
		store.receive({ id: 's2', register_id, business_day, counted_float, opened_at: day(12) });
		await settle();
		expect(store.steps()).toEqual([
			'counting s2',
			'closed s2',
			'open s1',
			'counting s1',
			'closed s1',
			// Closures leave by number, and s1 was closed first.
			'closure s1',
			'closure s2',
		]);
		expect(await unsent()).toEqual([]);
	});

	it('R8: an open session goes last, also when the clock was set back before it opened', async () => {
		await closedOffline('s1', day(12));
		await openedOffline('live', day(10));
		const store = storeIsBack();
		await settle();
		expect(store.steps()).toEqual([...whole('s1'), 'open live']);
		expect(await unsent()).toEqual([]);
	});

	it.each([
		['the lower id closed first', ['a', 'b'], [...whole('a'), ...whole('b')]],
		[
			'the lower id closed last',
			['b', 'a'],
			// The lower id still opens first; its closure has the higher number, so it waits.
			['open a', 'counting a', 'closed a', ...whole('b'), 'closure a'],
		],
	])('R9: two sessions opened at the same time, %s: both are sent', async (_, ids, expected) => {
		for (const id of ids) await closedOffline(id, day(11));
		const store = storeIsBack();
		await settle();
		expect(store.steps()).toEqual(expected);
		expect(await unsent()).toEqual([]);
	});

	it.each(['request', 'answer'] as const)(
		'R9b: two sessions opened at the same time, the first open gets no answer (its %s is lost): the second waits',
		async (lost) => {
			await closedOffline('a', day(11));
			await closedOffline('b', day(11));
			const store = storeIsBack({ noAnswer: { id: 'a', lost } });
			await settle();
			expect(store.steps()).toEqual(['open a', ...whole('a'), ...whole('b')]);
			expect(await unsent()).toEqual([]);
		}
	);

	it('R10: sessions of two registers do not wait for each other', async () => {
		await closedOffline('a', day(11), 'A');
		await closedOffline('b', day(12), 'B');
		const store = storeIsBack();
		const everything = [
			'open a',
			'open b',
			'counting a',
			'closed a',
			'counting b',
			'closed b',
			'closure a',
			'closure b',
		];
		// One pass sends both: neither waited.
		await drain();
		expect(store.steps()).toEqual(everything);
		await settle(['A', 'B']);
		expect(store.steps()).toEqual(everything);
		expect(await unsent()).toEqual([]);
	});

	it('R11: a first session the store refuses for good does not hold the second', async () => {
		await closedOffline('s1', day(11));
		await closedOffline('s2', day(12));
		const store = storeIsBack({ refuses: 's1' });
		await settle();
		expect(store.steps()).toEqual(['open s1', ...whole('s2')]);
		expect(await unsent()).toEqual(['session s1 failed', 'closure s1 pending']);
	});

	describe('the closure of a session the store refused to open (#4398)', () => {
		/** The mark a close made offline writes. */
		const incomplete = {
			reason: 'no_answer',
			order_ids: [],
			refund_ids: [],
			ledger_row_ids: [],
			tries: 0,
			next_try_at: null,
			final: false,
		};
		async function hold(id: string) {
			const closure = (await db.closures.findOne(id).exec())!;
			await closure.incrementalPatch({ breakdowns: { ...closure.breakdowns, incomplete } });
			return closure;
		}

		it('F2: held, as an offline close writes it: the second is sent, the first stays held', async () => {
			await closedOffline('s1', day(11));
			const first = await hold('s1');
			await closedOffline('s2', day(12));
			const store = storeIsBack({ refuses: 's1' });
			await settle();
			expect(store.steps()).toEqual(['open s1', ...whole('s2')]);
			expect(await unsent()).toEqual(['session s1 failed', 'closure s1 pending']);
			expect(first.getLatest().toJSON().breakdowns.incomplete).toEqual(incomplete);
		});

		it('F3: the second closure is held too: its own hold still counts', async () => {
			await closedOffline('s1', day(11));
			await hold('s1');
			await closedOffline('s2', day(12));
			await hold('s2');
			const store = storeIsBack({ refuses: 's1' });
			await settle();
			expect(store.steps()).toEqual(['open s1', 'open s2', 'counting s2', 'closed s2']);
			expect(await unsent()).toEqual([
				'session s1 failed',
				'closure s1 pending',
				'closure s2 pending',
			]);
		});

		it('F4: sent again once the store takes the first: it follows whole', async () => {
			await closedOffline('s1', day(11));
			await closedOffline('s2', day(12));
			const store = storeIsBack({ refuses: 's1' });
			await settle();
			expect(store.steps()).toEqual(['open s1', ...whole('s2')]);
			store.takeOpen();
			await requeueClose(db, 's1');
			await settle();
			expect(store.steps()).toEqual(['open s1', ...whole('s2'), ...whole('s1')]);
			expect(await unsent()).toEqual([]);
		});

		it('F5: the refused session has a cash movement: it fails, and the second is sent', async () => {
			await closedOffline('s1', day(11));
			const movement = await recordMovement(db, {
				sessionId: 's1',
				type: 'paid_in',
				amount: '10',
				reason: 'Change',
				actor: 7,
			});
			const closure = (await db.closures.findOne('s1').exec())!;
			await closure.incrementalPatch({ movement_ids: [movement.id] });
			await closedOffline('s2', day(12));
			const store = storeIsBack({ refuses: 's1' });
			await settle();
			expect(store.steps()).toEqual(['open s1', ...whole('s2')]);
			expect(await unsent()).toEqual([
				'session s1 failed',
				`movement ${movement.id} failed`,
				'closure s1 pending',
			]);
		});

		it('F6: two after it, the open of the second gets no answer: the third waits for the second', async () => {
			for (const [index, id] of ['s1', 's2', 's3'].entries())
				await closedOffline(id, day(11 + index));
			const store = storeIsBack({ refuses: 's1', noAnswer: { id: 's2', lost: 'request' } });
			await settle();
			expect(store.steps()).toEqual(['open s1', 'open s2', ...whole('s2'), ...whole('s3')]);
			expect(await unsent()).toEqual(['session s1 failed', 'closure s1 pending']);
		});

		it('F7: the store never answers the first: that is no refusal, and the second waits', async () => {
			await closedOffline('s1', day(11));
			await closedOffline('s2', day(12));
			const noAnswer = { id: 's1', lost: 'request', always: true } as const;
			const store = storeIsBack({ noAnswer });
			await settle();
			// One try in each round of `settle`.
			expect(store.steps()).toEqual(Array(8).fill('open s1'));
			expect(await unsent()).toEqual([
				'session s1 pending',
				'session s2 pending',
				'closure s1 pending',
				'closure s2 pending',
			]);
		});

		it('F9: the store joined the first to another session: its closure is withdrawn and the second is sent', async () => {
			await closedOffline('s1', day(11));
			const first = (await db.register_sessions.findOne('s1').exec())!;
			await first.incrementalPatch({ sync_status: 'failed', sync_error: SESSION_JOINED });
			await closedOffline('s2', day(12));
			const store = storeIsBack();
			await settle();
			expect(store.steps()).toEqual(whole('s2'));
			expect(await unsent()).toEqual(['session s1 failed', 'closure s1 superseded']);
		});

		it('F10: the second is sent without the period of the first, and the till keeps both', async () => {
			const totals = (sales: string, refunds: string) => ({
				perpetual_sales_total: sales,
				perpetual_refunds_total: refunds,
			});
			const first = { period_sales_total: '30', period_refunds_total: '4' };
			const second = { period_sales_total: '10', period_refunds_total: '1' };
			for (const [index, period] of [first, second].entries()) {
				const id = `s${index + 1}`;
				await closedOffline(id, day(11 + index));
				const row = (await db.closures.findOne(id).exec())!;
				const revised = { ...row.toJSON(), ...period };
				const reserved = await reviseClosureReservation(userDB, 'site', 'register', revised);
				const { perpetual_sales_total, perpetual_refunds_total } = reserved;
				await row.incrementalPatch({ ...period, perpetual_sales_total, perpetual_refunds_total });
			}
			const counters = { last_closure_number: 0, ...totals('100.0000', '10.0000') };
			const store = storeIsBack({ refuses: 's1', counters });
			await settle();
			expect(store.steps()).toEqual(['open s1', ...whole('s2')]);
			const { body } = store.requests.find(({ step }) => step === 'closure s2')!;
			expect(body).toMatchObject({ number: 2, ...totals('110.0000', '11.0000') });
			const unsentRow = await db.closures.findOne('s1').exec();
			expect(unsentRow).toMatchObject({ number: 1, sync_status: 'pending', ...first });
			const { register } = (await readRegister(userDB))!.sites.site.registers!;
			expect(register).toMatchObject(totals('140.0000', '15.0000'));
		});
	});

	describe('a closure number that is used up again (#4433)', () => {
		type Store = ReturnType<typeof storeIsBack>;
		const at = (last_closure_number: number): RegisterCounters => ({
			last_closure_number,
			perpetual_sales_total: '500.0000',
			perpetual_refunds_total: '20.0000',
		});
		const periods: Record<string, [sales: string, refunds: string]> = {
			s1: ['100', '10'],
			s2: ['40', '4'],
			s3: ['7', '0'],
			s4: ['60', '0'],
			a1: ['40', '4'],
			b2: ['100', '10'],
			c3: ['7', '0'],
			d4: ['25', '0'],
		};
		const totalsOf = (row: Partial<RegisterCounters>) => [
			row.perpetual_sales_total,
			row.perpetual_refunds_total,
		];
		/** The store and the till, both at number 5. */
		async function start(refuses: string[], options: Partial<ClosureNumbers> = {}) {
			await adoptCounters(userDB, 'site', 'register', at(5));
			const numbers: ClosureNumbers = { registers: { register: at(5) }, ...options };
			return { numbers, store: storeIsBack({ refuses, numbers }) };
		}
		/** Closed offline, each with its period. */
		async function closedWithPeriod(...ids: string[]) {
			for (const id of ids) {
				await closedOffline(id, day(10 + Number(id.slice(1))));
				const row = (await db.closures.findOne(id).exec())!;
				const [period_sales_total, period_refunds_total] = periods[id];
				const period = { period_sales_total, period_refunds_total };
				const revised = { ...row.toJSON(), ...period };
				const reserved = await reviseClosureReservation(userDB, 'site', 'register', revised);
				const { perpetual_sales_total, perpetual_refunds_total } = reserved;
				await row.incrementalPatch({ ...period, perpetual_sales_total, perpetual_refunds_total });
			}
		}
		/** Drains, each after the wait of every closure is over. */
		async function rounds(count = 8) {
			for (let round = 0; round < count; round++) {
				for (const row of await db.closures.find().exec())
					await row.incrementalPatch({ sync_next_at: null });
				await drain();
			}
		}
		async function retry(store: Store, ...ids: string[]) {
			store.takeOpen();
			for (const id of ids) await requeueClose(db, id);
		}
		/** Each closure request with its number, or `?` when it only asks for the closure. */
		const closureRequests = ({ requests }: Store) =>
			requests
				.filter(({ step }) => step.startsWith('closure '))
				.map(({ body }) => `${body.id} ${body.number ?? '?'}`);
		const filedAs = ({ filed }: Store) =>
			[...filed.values()].map(({ id, number }) => `${id} ${number}`);
		const closureRow = async (id: string) => (await db.closures.findOne(id).exec())!.toJSON();
		/** Everything is filed, and the store and the till hold the same totals. */
		async function endsAt(numbers: ClosureNumbers, totals: [string, string]) {
			expect(await unsent()).toEqual([]);
			expect(totalsOf(numbers.registers.register)).toEqual(totals);
			const till = (await readRegister(userDB))!.sites.site.registers!.register;
			expect(totalsOf(till)).toEqual(totals);
		}

		it('M1: the first is overtaken by the second after the request with its new number was lost', async () => {
			const { store, numbers } = await start(['s1', 's2'], { loses: [3] });
			await closedWithPeriod('s1', 's2', 's3');
			await rounds();
			expect(closureRequests(store)).toEqual(['s3 8']);
			await retry(store, 's1', 's2');
			await rounds();
			expect(closureRequests(store)).toEqual([
				's3 8',
				's1 6',
				's1 9',
				's1 ?',
				's2 7',
				's1 ?',
				's2 10',
				's1 ?',
				's1 9',
				's1 11',
			]);
			expect(filedAs(store)).toEqual(['s3 8', 's2 10', 's1 11']);
			await endsAt(numbers, ['647.0000', '34.0000']);
		});

		it('M2: a later good one waits at its number while the first overtakes it', async () => {
			const { store, numbers } = await start(['s1', 's2'], { loses: [3, 11] });
			await closedWithPeriod('s1', 's2', 's3');
			await rounds();
			await closedWithPeriod('s4');
			await retry(store, 's1', 's2');
			await rounds();
			expect(closureRequests(store)).toEqual([
				's3 8',
				's1 6',
				's1 10',
				's1 ?',
				's2 7',
				's1 ?',
				's2 11',
				's1 ?',
				's4 9',
				's1 ?',
				's4 12',
				's1 ?',
				's4 ?',
				's1 10',
				's4 ?',
				's1 13',
				's4 ?',
				's4 12',
				's4 14',
			]);
			expect(filedAs(store)).toEqual(['s3 8', 's2 11', 's1 13', 's4 14']);
			await endsAt(numbers, ['707.0000', '34.0000']);
		});

		it.each([
			{
				lost: 3,
				rest: [
					...['s1 ?', 's2 7', 's1 ?', 's2 11', 's1 ?', 's3 8', 's1 ?', 's3 12'],
					...['s1 ?', 's1 10', 's1 13'],
				],
				filed: ['s4 9', 's2 11', 's3 12', 's1 13'],
			},
			{
				lost: 5,
				rest: ['s2 7', 's2 11', 's2 ?', 's3 8', 's2 ?', 's3 12', 's2 ?', 's2 11', 's2 13'],
				filed: ['s4 9', 's1 10', 's3 12', 's2 13'],
			},
		])('M3: three refused, closure request $lost is lost', async ({ lost, rest, filed }) => {
			const { store, numbers } = await start(['s1', 's2', 's3'], { loses: [lost] });
			await closedWithPeriod('s1', 's2', 's3', 's4');
			await rounds();
			await retry(store, 's1', 's2', 's3');
			await rounds();
			expect(closureRequests(store)).toEqual(['s4 9', 's1 6', 's1 10', ...rest]);
			expect(filedAs(store)).toEqual(filed);
			await endsAt(numbers, ['707.0000', '34.0000']);
		});

		it('M4: the first printed number is kept through both new numbers', async () => {
			// The request after each new number of the first is lost, so its row is read before it is filed.
			const { store, numbers } = await start(['s1', 's2'], { loses: [3, 10] });
			await closedWithPeriod('s1', 's2', 's3');
			const first = (await db.closures.findOne('s1').exec())!;
			await first.incrementalPatch({ printed_at: day(11) });
			await rounds();
			await retry(store, 's1', 's2');
			const waiting = { sync_status: 'pending', printed_number: 6 };
			await rounds(1);
			expect(await closureRow('s1')).toMatchObject({ ...waiting, number: 9 });
			await rounds(1);
			expect(await closureRow('s1')).toMatchObject({ ...waiting, number: 11 });
			await rounds();
			expect(filedAs(store)).toEqual(['s3 8', 's2 10', 's1 11']);
			await endsAt(numbers, ['647.0000', '34.0000']);
		});

		/** `s1` will be refused with 6, since `s2` is filed as 7; `b` of another register comes after it. */
		async function registerRemoved() {
			const { store, numbers } = await start(['s1']);
			await adoptCounters(userDB, 'site', 'other', at(8));
			numbers.registers.other = at(8);
			await closedWithPeriod('s1', 's2');
			await rounds();
			expect(closureRequests(store)).toEqual(['s2 7']);
			await closedOffline('b', day(13), 'other');
			await retry(store, 's1');
			numbers.removed = 'register';
			return { store, numbers };
		}

		it("M5: the register cannot be read: the till's own next number, and the pass goes on (#4446)", async () => {
			const { store } = await registerRemoved();
			await drain();
			expect(closureRequests(store)).toEqual(['s2 7', 's1 6', 's1 8', 'b 9']);
			expect(filedAs(store)).toEqual(['s2 7', 's1 8', 'b 9']);
			expect(await unsent()).toEqual([]);
		});

		it('M6: that number is refused too: it waits, and is filed when the register is back', async () => {
			const { store, numbers } = await registerRemoved();
			// Another till went on to 20.
			numbers.registers.register.last_closure_number = 20;
			const before = Date.now();
			await drain();
			const requests = ['s2 7', 's1 6', 's1 8', 'b 9'];
			expect(closureRequests(store)).toEqual(requests);
			expect(filedAs(store)).toEqual(['s2 7', 'b 9']);
			const row = await closureRow('s1');
			expect(row).toMatchObject({ number: 8, sync_status: 'pending', sync_attempts: 0 });
			expect(row.sync_next_at).toBeGreaterThan(before);
			numbers.removed = undefined;
			await rounds();
			expect(closureRequests(store)).toEqual([...requests, 's1 8', 's1 21']);
			expect(filedAs(store)).toEqual(['s2 7', 'b 9', 's1 21']);
			expect(await unsent()).toEqual([]);
		});

		it('M7: a store that refuses numbers above its own last one gets one new number, then it fails', async () => {
			const { store } = await start([], { refusesAll: true });
			await closedWithPeriod('s1');
			await rounds();
			expect(closureRequests(store)).toEqual(['s1 6', 's1 7']);
			expect(await closureRow('s1')).toMatchObject({
				number: 7,
				sync_status: 'failed',
				sync_next_at: null,
				sync_error: 'wcpos_closure_number_invalid',
			});
		});

		it('M10: the register read after the refusal gets no answer: it waits with its number, and gets the new one later', async () => {
			const { store, numbers } = await start(['s1']);
			await closedWithPeriod('s1', 's2');
			await rounds();
			expect(closureRequests(store)).toEqual(['s2 7']);
			await retry(store, 's1');
			numbers.busyAfter = 'closure s1';
			await expect(drain()).rejects.toMatchObject({ response: { status: 503 } });
			expect(closureRequests(store)).toEqual(['s2 7', 's1 6']);
			expect(await closureRow('s1')).toMatchObject({
				number: 6,
				sync_status: 'pending',
				sync_attempts: 0,
				sync_next_at: null,
			});
			numbers.busyAfter = undefined;
			await rounds();
			expect(closureRequests(store)).toEqual(['s2 7', 's1 6', 's1 6', 's1 8']);
			expect(filedAs(store)).toEqual(['s2 7', 's1 8']);
			await endsAt(numbers, ['640.0000', '34.0000']);
		});

		// R8, a closure held by a refused cash movement, is F5: its list has no question.
		describe('an unanswered closure is asked about before the next total (#4495)', () => {
			/** Each accepted request had the store's total at that moment plus its own period. */
			function expectTotalsRight({ requests, filed }: Store) {
				const rows = [...filed.values()];
				const accepted = rows.map(({ id }) =>
					requests.filter(({ body }) => body.id === id && body.session_id).at(-1)
				);
				expect(accepted.map((request) => totalsOf(request!.body))).toEqual(rows.map(totalsOf));
			}
			/** Closure requests and register reads, in the order they were made. */
			const withReads = () =>
				[
					...http.get.mock.calls.map(([url], i) => ({
						at: http.get.mock.invocationCallOrder[i],
						step: url === 'registers/register' ? 'read' : '',
					})),
					...http.post.mock.calls.map(([url, body], i) => ({
						at: http.post.mock.invocationCallOrder[i],
						step: url === 'closures' ? `${body.id} ${body.number ?? '?'}` : '',
					})),
				]
					.filter(({ step }) => step)
					.sort((a, b) => a.at - b.at)
					.map(({ step }) => step);
			const before = ['s3 8', 's1 6', 's1 9'];
			/** M1's till, up to the third closure request: `s1 9`, which gets no answer. */
			async function overtaken(options: Partial<ClosureNumbers>, printed_at?: string) {
				const { store, numbers } = await start(['s1', 's2'], options);
				await closedWithPeriod('s1', 's2', 's3');
				const first = (await db.closures.findOne('s1').exec())!;
				if (printed_at) await first.incrementalPatch({ printed_at });
				await rounds();
				await retry(store, 's1', 's2');
				await rounds(1);
				expect(closureRequests(store)).toEqual(before);
				expect(await closureRow('s1')).toMatchObject({ number: 9, sync_attempts: 1 });
				return { store, numbers };
			}

			it('R1: it never arrived: asked about right before each send that would count it', async () => {
				const { store, numbers } = await overtaken({ loses: [3] });
				const made = withReads().length;
				await rounds();
				expect(withReads().slice(made)).toEqual([
					...['read', 's1 ?', 's2 7', 'read'],
					...['read', 's1 ?', 's2 10'],
					...['s1 ?', 'read', 's1 9', 'read'],
					...['read', 's1 11'],
				]);
				expect(filedAs(store)).toEqual(['s3 8', 's2 10', 's1 11']);
				expectTotalsRight(store);
				await endsAt(numbers, ['647.0000', '34.0000']);
			});

			it('R2: it arrived: the next total has its period, and it is not asked about again', async () => {
				const { store, numbers } = await overtaken({ losesAnswer: [3] });
				await rounds();
				const rest = ['s1 ?', 's2 7', 's2 10'];
				expect(closureRequests(store)).toEqual([...before, ...rest]);
				expect(filedAs(store)).toEqual(['s3 8', 's1 9', 's2 10']);
				expectTotalsRight(store);
				await endsAt(numbers, ['647.0000', '34.0000']);
			});

			const failsWith = (error: unknown) => () => {
				throw error;
			};
			it.each<[string, () => unknown]>([
				['R3: no answer', failsWith(new Error('Network Error'))],
				['R4: a 500', failsWith(refusal(500, 'busy'))],
				['R5: a login page', () => ({ status: 200, data: '<html>login</html>' })],
			])('%s to the question: the next closure waits for a later pass', async (_, answer) => {
				const { store, numbers } = await overtaken({ loses: [3], answers: { 4: answer } });
				await rounds(1);
				expect(closureRequests(store)).toEqual([...before, 's1 ?']);
				const waiting = { sync_status: 'pending' };
				expect(await closureRow('s1')).toMatchObject({ ...waiting, number: 9, sync_attempts: 1 });
				expect(await closureRow('s2')).toMatchObject({ ...waiting, number: 7, sync_attempts: 0 });
				await rounds();
				const rest = ['s1 ?', 's1 ?', 's2 7', 's1 ?', 's2 10', 's1 ?', 's1 9', 's1 11'];
				expect(closureRequests(store)).toEqual([...before, ...rest]);
				expect(filedAs(store)).toEqual(['s3 8', 's2 10', 's1 11']);
				expectTotalsRight(store);
				await endsAt(numbers, ['647.0000', '34.0000']);
			});

			it('R6: the question is refused: the next closure is sent in the same pass', async () => {
				const refused = failsWith(refusal(403, 'rest_forbidden'));
				const answers = { 4: refused, 6: refused };
				const { store, numbers } = await overtaken({ loses: [3], answers });
				await rounds(1);
				// Its own turn still asks before it sends: its attempts were kept.
				const rest = ['s1 ?', 's2 7', 's1 ?', 's2 10', 's1 ?', 's1 9', 's1 11'];
				expect(closureRequests(store)).toEqual([...before, ...rest]);
				expect(filedAs(store)).toEqual(['s3 8', 's2 10', 's1 11']);
				await endsAt(numbers, ['647.0000', '34.0000']);
			});

			it('R7: two of them, as in M2: each is asked about before the total that would count it', async () => {
				const { store, numbers } = await start(['s1', 's2'], { loses: [3, 11] });
				await closedWithPeriod('s1', 's2', 's3');
				await rounds();
				await closedWithPeriod('s4');
				await retry(store, 's1', 's2');
				await rounds();
				expect(closureRequests(store)).toEqual([
					...['s3 8', 's1 6', 's1 10'],
					...['s1 ?', 's2 7', 's1 ?', 's2 11', 's1 ?', 's4 9', 's1 ?', 's4 12'],
					...['s1 ?', 's4 ?', 's1 10', 's4 ?', 's1 13', 's4 ?', 's4 12', 's4 14'],
				]);
				expectTotalsRight(store);
				await endsAt(numbers, ['707.0000', '34.0000']);
			});

			it('R9: one of another register is not asked about', async () => {
				const { store, numbers } = await start([], { loses: [1] });
				await adoptCounters(userDB, 'site', 'other', at(8));
				numbers.registers.other = at(8);
				await closedOffline('b', day(10), 'other');
				await rounds(1);
				expect(await closureRow('b')).toMatchObject({ sync_status: 'pending', sync_attempts: 1 });
				await closedWithPeriod('s1');
				await rounds(1);
				// The question is its own, in its own turn.
				expect(closureRequests(store)).toEqual(['b 9', 's1 6', 'b ?', 'b 9']);
				expectTotalsRight(store);
				await endsAt(numbers, ['600.0000', '30.0000']);
			});

			it('R10: printed before it was renumbered, it keeps the number on the paper', async () => {
				// `s2 10` is lost too, so the row of the first is read before it is filed.
				const { store, numbers } = await overtaken({ loses: [3, 7] }, day(11));
				await rounds(1);
				const asked = [...before, 's1 ?', 's2 7', 's1 ?', 's2 10'];
				expect(closureRequests(store)).toEqual(asked);
				// R15: still sent without an answer, so its own turn asks once more before it sends.
				const unansweredRow = { number: 9, printed_number: 6, sync_attempts: 1 };
				expect(await closureRow('s1')).toMatchObject(unansweredRow);
				await rounds();
				const rest = ['s1 ?', 's2 ?', 's1 9', 's2 ?', 's2 10'];
				expect(closureRequests(store)).toEqual([...asked, ...rest]);
				expect(filedAs(store)).toEqual(['s3 8', 's1 9', 's2 10']);
				expectTotalsRight(store);
				await endsAt(numbers, ['647.0000', '34.0000']);
			});

			it('R11: it arrives after the 404, and the next answer is lost: the next paper has it once', async () => {
				const late = { request: 'a1 9', before: 'b2 7' };
				const { store, numbers } = await start(['a1', 'b2'], { late, losesAnswer: ['b2 10'] });
				await closedWithPeriod('a1', 'b2', 'c3');
				await rounds();
				await retry(store, 'a1', 'b2');
				await rounds(2);
				expect(await closureRow('b2')).toMatchObject({ number: 10, sync_attempts: 1 });
				await closedWithPeriod('d4');
				expect(totalsOf(await closureRow('d4'))).toEqual(['672.0000', '34.0000']);
				await rounds();
				expect(closureRequests(store)).toEqual([
					...['c3 8', 'a1 6', 'a1 9'],
					...['a1 ?', 'b2 7', 'a1 ?', 'b2 10'],
					...['b2 ?', 'd4 11'],
				]);
				expect(filedAs(store)).toEqual(['c3 8', 'a1 9', 'b2 10', 'd4 11']);
				expectTotalsRight(store);
				await endsAt(numbers, ['672.0000', '34.0000']);
			});

			it('R12: it arrives after the 404 while a third is unanswered: the next total has it', async () => {
				const late = { request: 'a1 9', before: 'b2 7' };
				// Every question about `c3` before another closure's send; its own turn is answered.
				const refused = failsWith(refusal(403, 'rest_forbidden'));
				const answers = { 4: refused, 6: refused, 9: refused, 12: refused };
				const options = { late, losesAnswer: [1], loses: [2, 3], answers };
				const { store, numbers } = await start(['a1', 'b2'], options);
				await closedWithPeriod('a1', 'b2', 'c3');
				await rounds(3);
				expect(closureRequests(store)).toEqual(['c3 8', 'c3 ?', 'c3 ?']);
				expect(await closureRow('c3')).toMatchObject({ sync_status: 'pending', sync_attempts: 3 });
				await retry(store, 'a1', 'b2');
				await rounds();
				const last = store.requests.find(({ body }) => body.id === 'b2' && body.number === 10)!;
				expect(totalsOf(last.body)).toEqual(['647.0000', '34.0000']);
				expect(closureRequests(store).slice(3)).toEqual([
					...['c3 ?', 'a1 6', 'c3 ?', 'a1 9'],
					...['a1 ?', 'c3 ?', 'b2 7', 'a1 ?', 'c3 ?', 'b2 10'],
					'c3 ?',
				]);
				expect(filedAs(store)).toEqual(['c3 8', 'a1 9', 'b2 10']);
				expectTotalsRight(store);
				await endsAt(numbers, ['647.0000', '34.0000']);
			});

			it('R13: two that never arrived: the next total has neither', async () => {
				const { store, numbers } = await start(['s1', 's2', 's3'], { loses: [3, 7] });
				await closedWithPeriod('s1', 's2', 's3', 's4');
				await rounds();
				await retry(store, 's1', 's2', 's3');
				await rounds(2);
				const waiting = { sync_status: 'pending', sync_attempts: 1 };
				for (const id of ['s1', 's2']) expect(await closureRow(id)).toMatchObject(waiting);
				await rounds();
				expect(closureRequests(store)).toEqual([
					...['s4 9', 's1 6', 's1 10', 's1 ?', 's2 7', 's1 ?', 's2 11'],
					...['s1 ?', 's2 ?', 's3 8', 's1 ?', 's2 ?', 's3 12'],
					...['s1 ?', 's2 ?', 's1 10', 's2 ?', 's1 13'],
					...['s2 ?', 's2 11', 's2 14'],
				]);
				expect(filedAs(store)).toEqual(['s4 9', 's3 12', 's1 13', 's2 14']);
				expect(totalsOf(store.filed.get('s3')!)).toEqual(['567.0000', '20.0000']);
				expectTotalsRight(store);
				await endsAt(numbers, ['707.0000', '34.0000']);
			});

			it('R14: a 404 that says something else: it counts as filed, and it is', async () => {
				const noRoute = failsWith(refusal(404, 'rest_no_route'));
				const answers = { 4: noRoute, 6: noRoute };
				const { store, numbers } = await overtaken({ losesAnswer: [3], answers });
				await rounds();
				const rest = ['s1 ?', 's2 7', 's1 ?', 's2 10', 's1 ?'];
				expect(closureRequests(store)).toEqual([...before, ...rest]);
				expect(filedAs(store)).toEqual(['s3 8', 's1 9', 's2 10']);
				expectTotalsRight(store);
				await endsAt(numbers, ['647.0000', '34.0000']);
			});

			it('R16: a closure set aside during the question stays unsent', async () => {
				const setAside = async () => {
					const second = (await db.closures.findOne('s2').exec())!;
					await second.incrementalPatch({ sync_status: 'failed' });
					throw refusal(404, 'wcpos_closure_not_found');
				};
				const { store } = await overtaken({ loses: [3], answers: { 4: setAside } });
				await rounds(1);
				// The second question is the first closure's own, in its own turn.
				expect(closureRequests(store)).toEqual([...before, 's1 ?', 's1 ?', 's1 9']);
				expect(await closureRow('s2')).toMatchObject({ sync_status: 'failed', sync_attempts: 0 });
				expect(filedAs(store)).toEqual(['s3 8', 's1 9']);
				expectTotalsRight(store);
			});

			it('R17: another till filed before the question was answered: the next total has its period', async () => {
				const busy = failsWith(refusal(503, 'busy'));
				const { store, numbers } = await overtaken({ losesAnswer: [3], answers: { 4: busy } });
				await rounds(1);
				expect(closureRequests(store)).toEqual([...before, 's1 ?']);
				expect(totalsOf(numbers.registers.register)).toEqual(['607.0000', '30.0000']);
				numbers.registers.register = {
					last_closure_number: 10,
					perpetual_sales_total: '639.0000',
					perpetual_refunds_total: '34.0000',
				};
				await rounds();
				const rest = ['s1 ?', 's1 ?', 's2 7', 's2 11'];
				expect(closureRequests(store)).toEqual([...before, ...rest]);
				expect(filedAs(store)).toEqual(['s3 8', 's1 9', 's2 11']);
				expectTotalsRight(store);
				await endsAt(numbers, ['679.0000', '38.0000']);
			});

			it('R18: the answer to the question is taken whole, before the next closure is sent', async () => {
				await overtaken({ losesAnswer: [3] });
				const first = (await db.closures.findOne('s1').exec())!;
				await first.incrementalPatch({ print_count: 3 });
				const made = withReads().length;
				await rounds(1);
				expect(withReads().slice(made)).toEqual([
					...['read', 's1 ?', 'read', 's2 7', 'read'],
					...['read', 's2 10'],
				]);
				expect(await closureRow('s1')).toMatchObject({
					sync_status: 'synced',
					sync_attempts: 0,
					server_number: 9,
					server_closure_id: 's1',
					print_count: 3,
				});
			});

			it('R19: the totals cannot be read after the answer: both wait for a later pass', async () => {
				const { store, numbers } = await overtaken({ losesAnswer: [3] });
				// The step of a question, which names no session.
				numbers.busyAfter = 'closure undefined';
				await rounds(1);
				numbers.busyAfter = undefined;
				expect(closureRequests(store)).toEqual([...before, 's1 ?']);
				const waiting = { sync_status: 'pending' };
				expect(await closureRow('s1')).toMatchObject({ ...waiting, sync_attempts: 1 });
				expect(await closureRow('s2')).toMatchObject({ ...waiting, sync_attempts: 0 });
				await rounds();
				expect(closureRequests(store)).toEqual([...before, 's1 ?', 's1 ?', 's2 7', 's2 10']);
				expect(filedAs(store)).toEqual(['s3 8', 's1 9', 's2 10']);
				expectTotalsRight(store);
				await endsAt(numbers, ['647.0000', '34.0000']);
			});

			const forbidden = failsWith(refusal(403, 'rest_forbidden'));
			it.each<[string, ClosureNumbers['answers'], string[]]>([
				['answered', {}, ['s3 12', 's1 ?', 's1 10', 's1 13']],
				[
					'refused',
					{ 9: forbidden, 12: forbidden },
					['s2 ?', 's3 12', 's1 ?', 's2 ?', 's1 10', 's1 13'],
				],
				[
					'refused once, then answered',
					{ 9: forbidden },
					['s2 ?', 's3 12', 's1 ?', 's1 10', 's1 13'],
				],
			])(
				'R20: one never arrived, the question about the one that did is %s: the next total has that one only',
				async (_, answers, rest) => {
					const options = { loses: [3], losesAnswer: [7], answers };
					const { store, numbers } = await start(['s1', 's2', 's3'], options);
					await closedWithPeriod('s1', 's2', 's3', 's4');
					await rounds();
					await retry(store, 's1', 's2', 's3');
					await rounds(2);
					const waiting = { sync_status: 'pending', sync_attempts: 1 };
					for (const id of ['s1', 's2']) expect(await closureRow(id)).toMatchObject(waiting);
					await rounds();
					expect(closureRequests(store)).toEqual([
						...['s4 9', 's1 6', 's1 10', 's1 ?', 's2 7', 's1 ?', 's2 11'],
						...['s1 ?', 's2 ?', 's3 8', 's1 ?', ...rest],
					]);
					const sent = store.requests.find(({ body }) => body.id === 's3' && body.number === 12)!;
					expect(totalsOf(sent.body)).toEqual(['607.0000', '24.0000']);
					expect(filedAs(store)).toEqual(['s4 9', 's2 11', 's3 12', 's1 13']);
					expectTotalsRight(store);
					await endsAt(numbers, ['707.0000', '34.0000']);
				}
			);

			it('R21: a closure put on hold during the question stays unsent', async () => {
				const hold = async () => {
					const second = (await db.closures.findOne('s2').exec())!;
					const incomplete = { ...waitingMark('sale', null), reason: 'no_answer' };
					const { breakdowns } = second.toMutableJSON();
					await second.incrementalPatch({ breakdowns: { ...breakdowns, incomplete } });
					throw refusal(404, 'wcpos_closure_not_found');
				};
				const { store } = await overtaken({ loses: [3], answers: { 4: hold } });
				await rounds(1);
				// The first has the later number, so it waits for the one on hold.
				expect(closureRequests(store)).toEqual([...before, 's1 ?']);
				expect(await closureRow('s2')).toMatchObject({ sync_status: 'pending', sync_attempts: 0 });
				expect(filedAs(store)).toEqual(['s3 8']);
			});

			// Reverts: take the store's printed number only (first row); take any answer as the till's own (second).
			it.each<[string, object, string, string[]]>([
				['its own', {}, 'synced', []],
				[
					"another device's count",
					{ counted: { cash: '80.0000' } },
					'superseded',
					['closure s1 superseded'],
				],
			])(
				"R22: it arrived, printed before it was renumbered, and the store has %s: the paper's number stays",
				async (_, theirs, sync_status, remaining) => {
					const { store, numbers } = await overtaken({ losesAnswer: [3] }, day(11));
					Object.assign(store.filed.get('s1')!, theirs);
					await rounds();
					expect(closureRequests(store)).toEqual([...before, 's1 ?', 's2 7', 's2 10']);
					expect(await closureRow('s1')).toMatchObject({
						sync_status,
						number: 9,
						server_number: 9,
						server_closure_id: 's1',
						printed_number: 6,
					});
					expectTotalsRight(store);
					expect(await unsent()).toEqual(remaining);
					const totals = ['647.0000', '34.0000'];
					expect(totalsOf(numbers.registers.register)).toEqual(totals);
					const till = (await readRegister(userDB))!.sites.site.registers!.register;
					expect(totalsOf(till)).toEqual(totals);
				}
			);

			// Reverts, for the closure asked about: compare the counts only; keep the till's print count; take the store's printed number on a superseded row.
			it("R23: it arrived unprinted, and the store has another device's closure with the same count: marked as not this till's, the higher print count stays", async () => {
				const { store, numbers } = await overtaken({ losesAnswer: [3] });
				Object.assign(store.filed.get('s1')!, {
					till_closed_at_gmt: day(20),
					printed_number: 4,
					print_count: 5,
				});
				await rounds();
				expect(closureRequests(store)).toEqual([...before, 's1 ?', 's2 7', 's2 10']);
				const s1 = await closureRow('s1');
				expect(s1).toMatchObject({
					sync_status: 'superseded',
					number: 9,
					server_number: 9,
					server_closure_id: 's1',
					print_count: 5,
				});
				expect(s1.printed_number ?? null).toBeNull();
				expectTotalsRight(store);
				expect(await unsent()).toEqual(['closure s1 superseded']);
				const totals = ['647.0000', '34.0000'];
				expect(totalsOf(numbers.registers.register)).toEqual(totals);
				const till = (await readRegister(userDB))!.sites.site.registers!.register;
				expect(totalsOf(till)).toEqual(totals);
			});

			it('LIMIT (seed 500492): A arrives after "not here" and before B: B is sent without A\'s sales, the next closure is right', async () => {
				const late = { request: 'a1 9', before: 'b2 10' };
				const { store, numbers } = await start(['a1', 'b2'], { late });
				await closedWithPeriod('a1', 'b2', 'c3');
				await rounds();
				await retry(store, 'a1', 'b2');
				await rounds();
				expect(closureRequests(store)).toEqual([
					...['c3 8', 'a1 6', 'a1 9'],
					...['a1 ?', 'b2 7', 'a1 ?', 'b2 10', 'a1 ?'],
				]);
				expect(filedAs(store)).toEqual(['c3 8', 'a1 9', 'b2 10']);
				const b2 = store.requests.find(({ body }) => body.id === 'b2' && body.number === 10)!;
				// The limit: low by the period of a1. A fix of it changes the first pair to the second.
				expect(totalsOf(b2.body)).toEqual(['607.0000', '30.0000']);
				expect(totalsOf(store.filed.get('b2')!)).toEqual(['647.0000', '34.0000']);
				expect(totalsOf(await closureRow('b2'))).toEqual(['647.0000', '34.0000']);
				await endsAt(numbers, ['647.0000', '34.0000']);
				await closedWithPeriod('d4');
				await rounds();
				const d4 = store.requests.find(({ body }) => body.id === 'd4' && body.number === 11)!;
				expect(totalsOf(d4.body)).toEqual(['672.0000', '34.0000']);
				expect(totalsOf(store.filed.get('d4')!)).toEqual(['672.0000', '34.0000']);
				await endsAt(numbers, ['672.0000', '34.0000']);
			});

			it('LIMIT (seed 810601): a newer closure is filed after "not here" and before A arrives: A is sent without its sales, the next closure is right', async () => {
				const late = { request: 'a1 9', before: 6 };
				const { store, numbers } = await start(['a1'], { late });
				await closedWithPeriod('a1', 'b2');
				await rounds();
				await closedWithPeriod('c3');
				await retry(store, 'a1');
				await rounds();
				expect(closureRequests(store)).toEqual(['b2 7', 'a1 6', 'a1 9', 'a1 ?', 'c3 8', 'a1 ?']);
				expect(filedAs(store)).toEqual(['b2 7', 'c3 8', 'a1 9']);
				const c3 = store.requests.find(({ body }) => body.id === 'c3' && body.number === 8)!;
				expect(totalsOf(c3.body)).toEqual(['607.0000', '30.0000']);
				expect(totalsOf(store.filed.get('c3')!)).toEqual(['607.0000', '30.0000']);
				const a1 = store.requests.find(({ body }) => body.id === 'a1' && body.number === 9)!;
				// The limit: low by the period of c3. A fix of it changes the first pair to the second.
				expect(totalsOf(a1.body)).toEqual(['640.0000', '34.0000']);
				expect(totalsOf(store.filed.get('a1')!)).toEqual(['647.0000', '34.0000']);
				expect(totalsOf(await closureRow('a1'))).toEqual(['647.0000', '34.0000']);
				await endsAt(numbers, ['647.0000', '34.0000']);
				await closedWithPeriod('d4');
				await rounds();
				const d4 = store.requests.find(({ body }) => body.id === 'd4' && body.number === 10)!;
				expect(totalsOf(d4.body)).toEqual(['672.0000', '34.0000']);
				expect(totalsOf(store.filed.get('d4')!)).toEqual(['672.0000', '34.0000']);
				await endsAt(numbers, ['672.0000', '34.0000']);
			});
		});
	});

	it.each([
		['R12: two', ['s2', 's1']],
		['R13: three', ['s3', 's2', 's1']],
	])('%s closed offline, the older with the higher id: the older goes first', async (_, ids) => {
		for (const [index, id] of ids.entries()) await closedOffline(id, day(11 + index));
		const store = storeIsBack();
		await settle();
		expect(store.steps()).toEqual(ids.flatMap(whole));
		expect(await unsent()).toEqual([]);
	});

	describe('a close the store refused holds the later sessions', () => {
		const overLimit = { id: 's1', status: 403, code: 'wcpos_override_refused' };
		const refusedFirst = ['open s1', 'counting s1', 'closed s1'];
		/** Closed again as `closeRegister` does it: held first, then sent. Its closure is written. */
		async function closedAgain(id: string) {
			const closed = await closeSession(db, id, { counted: { cash: '100' } });
			await requeueClose(db, id, closed.toMutableJSON());
		}
		async function approvedAndClosedAgain(id: string) {
			await recordApproval(db, id, { approvedBy: 1, approvedCounted: { cash: '100' } });
			await closedAgain(id);
		}

		it.each([
			['S1: two', ['s1', 's2']],
			['S2: three', ['s1', 's2', 's3']],
		])('%s closed offline, the first over the limit: the rest wait for it', async (_, ids) => {
			for (const [index, id] of ids.entries()) await closedOffline(id, day(11 + index));
			const store = storeIsBack({ refusesClose: overLimit });
			await settle();
			expect(store.steps()).toEqual(refusedFirst);
			store.takeClose();
			await approvedAndClosedAgain('s1');
			await settle();
			expect(store.steps()).toEqual([
				...refusedFirst,
				'closed s1',
				'closure s1',
				...ids.slice(1).flatMap(whole),
			]);
			expect(await unsent()).toEqual([]);
		});

		it('S3: the cashier may not close the first: the second waits until it is sent again', async () => {
			await closedOffline('s1', day(11));
			await closedOffline('s2', day(12));
			const store = storeIsBack({ refusesClose: { ...overLimit, code: 'rest_forbidden' } });
			// Two rounds with no refresh between them: the first session is still marked failed.
			await drain();
			await drain();
			expect(store.steps()).toEqual(refusedFirst);
			await settle();
			expect(store.steps()).toEqual(refusedFirst);
			store.takeClose();
			await closedAgain('s1');
			await settle();
			expect(store.steps()).toEqual([...refusedFirst, 'closed s1', 'closure s1', ...whole('s2')]);
			expect(await unsent()).toEqual([]);
		});

		it('S4: the first was opened online: the second waits for it too', async () => {
			await closedOffline('s1', day(11));
			await closedOffline('s2', day(12));
			const first = (await db.register_sessions.findOne('s1').exec())!;
			await first.incrementalPatch({ server_status: 'open' });
			const store = storeIsBack({ refusesClose: overLimit });
			const { register_id, business_day, counted_float } = first;
			store.receive({ id: 's1', register_id, business_day, counted_float, opened_at: day(11) });
			await settle();
			expect(store.steps()).toEqual(['counting s1', 'closed s1']);
			store.takeClose();
			await approvedAndClosedAgain('s1');
			await settle();
			expect(store.steps()).toEqual([
				'counting s1',
				'closed s1',
				'closed s1',
				'closure s1',
				...whole('s2'),
			]);
			expect(await unsent()).toEqual([]);
		});

		it('S5: the second is still open: it waits, then opens and stays open', async () => {
			await closedOffline('s1', day(11));
			const live = await openedOffline('live', day(12));
			const store = storeIsBack({ refusesClose: overLimit });
			await settle();
			expect(store.steps()).toEqual(refusedFirst);
			store.takeClose();
			await approvedAndClosedAgain('s1');
			await settle();
			expect(store.steps()).toEqual([...refusedFirst, 'closed s1', 'closure s1', 'open live']);
			expect(await unsent()).toEqual([]);
			expect(live.getLatest()).toMatchObject({ status: 'open', server_status: 'open' });
		});

		it('S6: the first is set aside after the refusal: the second goes', async () => {
			await closedOffline('s1', day(11));
			await closedOffline('s2', day(12));
			const store = storeIsBack({ refusesClose: overLimit });
			await drain();
			expect(store.steps()).toEqual(refusedFirst);
			store.forget('s1');
			await setAsideSession(db, 's1', { userDB, siteUuid: 'site' });
			await settle();
			expect(store.steps()).toEqual([...refusedFirst, ...whole('s2')]);
			// Kept on the device for good, as every set-aside session is.
			expect(await unsent()).toEqual(['session s1 failed', 'closure s1 failed']);
		});

		it('S7: the store no longer has the first at its close: the second goes', async () => {
			await closedOffline('s1', day(11));
			await closedOffline('s2', day(12));
			const gone = { id: 's1', status: 404, code: 'wcpos_session_not_found' };
			const store = storeIsBack({ refusesClose: gone });
			await drain();
			expect(store.steps()).toEqual(refusedFirst);
			store.forget('s1');
			await settle();
			expect(store.steps()).toEqual([...refusedFirst, 'open s2', 'counting s2', 'closed s2']);
			// Until the first is set aside its closure stays pending, and the next waits for its number.
			expect(await unsent()).toEqual([
				'session s1 failed',
				'closure s1 pending',
				'closure s2 pending',
			]);
		});

		it('S8: a session of another till, known only from a refresh, holds nothing', async () => {
			await closedOffline('s1', day(12));
			const store = storeIsBack();
			const held = { register_id: 'register', business_day: '2026-09-11', counted_float: '100' };
			store.receive({ id: 'other', ...held, opened_at: day(11) });
			await refreshSessions({ registerId: 'register', http, storeDB: db });
			const other = await db.register_sessions.findOne('other').exec();
			expect(other).toMatchObject({ server_status: 'open' });
			await settle();
			expect(store.steps()).toEqual(['open s1']);
		});

		it('S9: the closure of the first is marked failed on the device: the second still waits', async () => {
			await closedOffline('s1', day(11));
			// As it is when a cash movement it names was refused for good.
			const closure = (await db.closures.findOne('s1').exec())!;
			await closure.incrementalPatch({ sync_status: 'failed' });
			await closedOffline('s2', day(12));
			const store = storeIsBack({ refusesClose: overLimit });
			await settle();
			expect(store.steps()).toEqual(refusedFirst);
			store.takeClose();
			await approvedAndClosedAgain('s1');
			await settle();
			expect(store.steps()).toEqual([...refusedFirst, 'closed s1', 'closure s1', ...whole('s2')]);
			expect(await unsent()).toEqual([]);
		});

		it('S10: the first is closed with no closure written, and the clock was set back: the second still waits', async () => {
			const first = await openedOffline('s1', day(11));
			await startCounting(db, 's1');
			// No closure: the app stopped between the close and its closure.
			await closeSession(db, 's1', { counted: { cash: '100' } });
			await first.getLatest().incrementalPatch({ server_status: 'open' });
			await closedOffline('s2', day(10));
			const store = storeIsBack();
			const { register_id, business_day, counted_float } = first;
			store.receive({ id: 's1', register_id, business_day, counted_float, opened_at: day(11) });
			await settle();
			expect(store.steps()).toEqual([]);
			// The app writes the missing closure at its next start.
			await seedClosure('s1');
			await settle();
			// The missing closure was written last, so it has the later number and leaves last.
			expect(store.steps()).toEqual(['counting s1', 'closed s1', ...whole('s2'), 'closure s1']);
			expect(await unsent()).toEqual([]);
		});

		it('S11: the first is put back to selling after the refusal: the second still waits', async () => {
			await closedOffline('s1', day(11));
			await closedOffline('s2', day(12));
			const store = storeIsBack({ refusesClose: overLimit });
			await settle();
			expect(store.steps()).toEqual(refusedFirst);
			await backToSelling(db, 's1');
			await settle();
			// This `open s1` is the status change back to open, not a second opening.
			expect(store.steps()).toEqual([...refusedFirst, 'open s1']);
			store.takeClose();
			await startCounting(db, 's1');
			await closedAgain('s1');
			await settle();
			expect(store.steps()).toEqual([
				...refusedFirst,
				'open s1',
				'counting s1',
				'closed s1',
				'closure s1',
				...whole('s2'),
			]);
			expect(await unsent()).toEqual([]);
		});
	});
});
