import { createRxDatabase, type RxCollection } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { Subscription } from 'rxjs';

import type { StoreDatabase } from '@wcpos/database';
import { cashMovementsLiteral } from '@wcpos/database/collections/schemas/cash-movements';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';
import { registerSessionsLiteral } from '@wcpos/database/collections/schemas/register-sessions';
import { getLogger } from '@wcpos/utils/logger';

import { SESSION_SET_ASIDE } from '../../src/register-session/drawer-rules';
import { joinedSessions } from '../../src/register-session/joined';
import { type ServerMovementRow, sessionRestored, synced } from '../../src/register-session/queue';
import { refreshSessions } from '../../src/register-session/refresh';

let db: StoreDatabase;
let subscriptions: Subscription;
const writes: { collection: string; operation: string; id: string }[] = [];
const logger = jest.mocked(getLogger(['wcpos', 'registerSession']));

beforeEach(async () => {
	db = await createRxDatabase({
		name: `refreshwrites${Math.random().toString(36).slice(2)}`,
		storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }),
		multiInstance: false,
	});
	await db.addCollections({
		closures: { schema: closuresLiteral, autoMigrate: false },
		register_sessions: { schema: registerSessionsLiteral, autoMigrate: false },
		cash_movements: { schema: cashMovementsLiteral, autoMigrate: false },
	});
	logger.info.mockClear();
	writes.length = 0;
	subscriptions = new Subscription();
	const collections: RxCollection[] = [db.register_sessions, db.cash_movements, db.closures];
	for (const collection of collections) {
		subscriptions.add(
			collection.$.subscribe(({ operation, documentId }) => {
				writes.push({ collection: collection.name, operation, id: documentId });
			})
		);
	}
});

afterEach(async () => {
	subscriptions.unsubscribe();
	await db.remove();
});

const registerId = 'register';
const daysAgo = (days: number) =>
	new Date(Date.now() - days * 86400_000).toISOString().slice(0, 19).replace('T', ' ');
const open = {
	id: 'open',
	register_id: registerId,
	status: 'open',
	opened_at_gmt: '2026-01-01 09:00:00',
} as const;
const recent = { ...open, id: 'recent', status: 'closed', closed_at_gmt: daysAgo(1) } as const;
const expired = { ...recent, id: 'expired', closed_at_gmt: daysAgo(10) };
const payment: ServerMovementRow = {
	id: 'paid-in',
	session_id: open.id,
	type: 'paid_in',
	amount: '5.0000',
	reason: 'Float',
	actor: 7,
	created_at_gmt: '2026-01-01 09:01:00',
	voids: null,
	voided_by: 'void',
};
const reversal: ServerMovementRow = {
	...payment,
	id: 'void',
	type: 'void',
	created_at_gmt: '2026-01-01 09:02:00',
	voids: payment.id,
	voided_by: null,
};
const detail = {
	...open,
	as_of_gmt: '2026-01-01 09:05:00',
	expected: { cash: '110.0000' },
	terms: { float: '100.0000', cash_sales: { amount: '10.0000', count: 1 }, voids: 1 },
	sales_count: 1,
	order_ids: [101],
	ledger_row_ids: ['leg'],
	refund_ids: [201],
	movements: [payment, reversal],
};

function refresh(rows: unknown, answer: unknown = detail, register: string = registerId) {
	return refreshSessions({
		storeDB: db,
		registerId: register,
		http: {
			get: async (url) => ({ data: url === 'sessions' ? rows : answer }),
			post: async () => {
				throw new Error('Unexpected POST');
			},
		},
	});
}

const localMovement = {
	id: 'local',
	session_id: expired.id,
	type: 'paid_in',
	amount: '5.0000',
	created_at_gmt: expired.closed_at_gmt,
	...synced,
} as const;

function closure(sessionId: string) {
	return {
		id: sessionId,
		session_id: sessionId,
		register_id: registerId,
		number: 1,
		opened_at: open.opened_at_gmt,
		closed_at: expired.closed_at_gmt,
		till_expected: {},
		expected: {},
		counted: {},
		variance: {},
		period_sales_total: '0',
		period_refunds_total: '0',
		perpetual_sales_total: '0',
		perpetual_refunds_total: '0',
		unsynced_count: 0,
		unsynced_total: '0',
		software_version: '2.0.0',
		breakdowns: {},
		order_ids: [],
		movement_ids: [],
		print_count: 0,
		...synced,
		synced_rows_at: null,
	};
}

it('writes nothing on the second and third refresh of the same list and detail', async () => {
	const rows = [recent, expired, open];
	await refresh(rows);
	expect(await db.register_sessions.findOne(recent.id).exec()).toMatchObject({
		status: 'closed',
		closed_at_gmt: recent.closed_at_gmt,
	});
	expect(await db.register_sessions.findOne(expired.id).exec()).toBeNull();
	expect((await db.register_sessions.findOne(open.id).exec())?.toJSON()).toMatchObject({
		server_expected: detail.expected,
		server_terms: detail.terms,
		server_expected_at: '2026-01-01T09:05:00.000Z',
		server_order_ids: detail.order_ids,
		server_ledger_row_ids: detail.ledger_row_ids,
		server_refund_ids: detail.refund_ids,
		server_movement_ids: [payment.id, reversal.id],
		server_sales_count: detail.sales_count,
	});
	expect(await db.cash_movements.findOne(payment.id).exec()).toMatchObject({
		voided_by: reversal.id,
	});
	expect(await db.cash_movements.findOne(reversal.id).exec()).toMatchObject({ voids: payment.id });

	writes.length = 0;
	await refresh(rows);
	expect(writes).toEqual([]);
	await refresh(rows);
	expect(writes).toEqual([]);
});

it('updates the changed session and prunes the synced movement before its expired session', async () => {
	await refresh([recent]);
	await db.register_sessions.insert({
		...expired,
		opened_at_gmt: '2026-01-01T09:00:00.000Z',
		server_status: 'closed',
		...synced,
	});
	await db.cash_movements.insert(localMovement);
	writes.length = 0;

	await refresh([{ ...recent, count_note: 'Recounted' }, expired]);
	expect(writes).toEqual([
		{ collection: 'register_sessions', operation: 'UPDATE', id: recent.id },
		{ collection: 'cash_movements', operation: 'DELETE', id: localMovement.id },
		{ collection: 'register_sessions', operation: 'DELETE', id: expired.id },
	]);
	expect((await db.register_sessions.findOne(recent.id).exec())?.count_note).toBe('Recounted');
	expect(await db.register_sessions.findOne(expired.id).exec()).toBeNull();
	expect(await db.cash_movements.findOne(localMovement.id).exec()).toBeNull();
});

it('does not write or log a prune for an expired session never held here', async () => {
	await refresh([expired]);
	expect(writes).toEqual([]);
	expect(await db.register_sessions.findOne(expired.id).exec()).toBeNull();
	expect(logger.info).not.toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({
			context: expect.objectContaining({ type: 'register.session-pruned' }),
		})
	);
});

it('stores an expired session whose closure still awaits its rows', async () => {
	await db.closures.insert(closure(expired.id));
	await refresh([expired]);
	expect(await db.register_sessions.findOne(expired.id).exec()).toMatchObject({
		status: 'closed',
		closed_at_gmt: expired.closed_at_gmt,
	});
	expect((await db.closures.findOne(expired.id).exec())?.synced_rows_at).toBeNull();
});

it('stores an expired session and keeps its failed local movement', async () => {
	await db.cash_movements.insert({ ...localMovement, sync_status: 'failed' });
	await refresh([expired]);
	expect(await db.register_sessions.findOne(expired.id).exec()).toMatchObject({
		status: 'closed',
		closed_at_gmt: expired.closed_at_gmt,
	});
	expect((await db.cash_movements.findOne(localMovement.id).exec())?.sync_status).toBe('failed');
});

it('prunes an expired session and its only local trace, a synced movement', async () => {
	await db.cash_movements.insert(localMovement);
	await refresh([expired]);
	expect(await db.register_sessions.findOne(expired.id).exec()).toBeNull();
	expect(await db.cash_movements.findOne(localMovement.id).exec()).toBeNull();
});

it('recovers and prunes a refused local session served closed after expiry', async () => {
	await db.register_sessions.insert({
		...expired,
		opened_at_gmt: '2026-01-01T09:00:00.000Z',
		server_status: 'closed',
		...synced,
		sync_status: 'failed',
		sync_error: 'refused',
	});

	await refresh([expired]);
	expect(await db.register_sessions.findOne(expired.id).exec()).toBeNull();
	expect(logger.info).toHaveBeenCalledWith('Register session pruned', expect.anything());
});

it('stores an open session with an old closed_at_gmt', async () => {
	await refresh([{ ...open, closed_at_gmt: expired.closed_at_gmt }]);
	expect(await db.register_sessions.findOne(open.id).exec()).toMatchObject({ status: 'open' });
});

it('writes the new accounting boundary once when only as_of_gmt changes', async () => {
	await refresh([open]);
	writes.length = 0;
	await refresh([open], { ...detail, as_of_gmt: '2026-01-01 09:06:00' });
	expect(writes).toEqual([{ collection: 'register_sessions', operation: 'UPDATE', id: open.id }]);
	expect((await db.register_sessions.findOne(open.id).exec())?.server_expected_at).toBe(
		'2026-01-01T09:06:00.000Z'
	);
});

it('updates only the movement whose voided_by changed at the same boundary', async () => {
	await refresh([open], { ...detail, movements: [{ ...payment, voided_by: null }, reversal] });
	expect((await db.cash_movements.findOne(payment.id).exec())?.voided_by).toBeNull();
	writes.length = 0;
	await refresh([open]);
	expect(writes).toEqual([{ collection: 'cash_movements', operation: 'UPDATE', id: payment.id }]);
	expect((await db.cash_movements.findOne(payment.id).exec())?.voided_by).toBe(reversal.id);
});

it('emits sessionRestored once when only the closure is still set aside', async () => {
	await refresh([open]);
	const before = (await db.register_sessions.findOne(open.id).exec())!.toJSON();
	await db.closures.insert({
		...closure(open.id),
		sync_status: 'failed',
		sync_error: SESSION_SET_ASIDE,
	});
	const events: { sessionId: string; registerId: string }[] = [];
	subscriptions.add(sessionRestored.subscribe((event) => events.push(event)));
	writes.length = 0;

	await refresh([open]);
	expect(events).toEqual([{ sessionId: open.id, registerId }]);
	expect(writes).toEqual([
		{ collection: 'closures', operation: 'UPDATE', id: open.id },
		{ collection: 'register_sessions', operation: 'UPDATE', id: open.id },
	]);
	expect((await db.register_sessions.findOne(open.id).exec())?.toJSON()).toEqual(before);
	expect((await db.closures.findOne(open.id).exec())?.sync_error).toBe('wcpos_session_not_found');
});

it('T16: a malformed joined list on one session does not stop the rest of the refresh', async () => {
	const second = { ...open, id: 'second' };
	await db.register_sessions.insert({
		...expired,
		opened_at_gmt: '2026-01-01T09:00:00.000Z',
		server_status: 'closed',
		...synced,
	});
	const answers: Record<string, unknown> = {
		sessions: [open, second, expired],
		'sessions/open': { ...detail, joined_sessions: [null] },
		'sessions/second': { ...detail, ...second, expected: { cash: '50.0000' }, movements: [] },
	};
	const refreshed = refreshSessions({
		storeDB: db,
		registerId,
		http: {
			get: async (url) => ({ data: answers[url] }),
			post: async () => {
				throw new Error('Unexpected POST');
			},
		},
	});
	await expect(refreshed).rejects.toThrow('joined_sessions');
	expect((await db.register_sessions.findOne(open.id).exec())?.toJSON()).toMatchObject({
		server_expected: detail.expected,
		server_movement_ids: [payment.id, reversal.id],
	});
	expect(await db.cash_movements.findOne(payment.id).exec()).not.toBeNull();
	expect(await db.cash_movements.findOne(reversal.id).exec()).not.toBeNull();
	expect((await db.register_sessions.findOne(second.id).exec())?.toJSON()).toMatchObject({
		server_expected: { cash: '50.0000' },
	});
	expect(await db.register_sessions.findOne(expired.id).exec()).toBeNull();
});

it('announces a joined list only when it changes, no entry being an empty one', async () => {
	joinedSessions.next(new Map());
	const seen = jest.fn();
	subscriptions.add(joinedSessions.subscribe(seen));
	seen.mockClear();
	await refresh([open]);
	expect(seen).not.toHaveBeenCalled();

	const joined = [{ id: 'A', opened_at_gmt: open.opened_at_gmt }];
	const answer = { ...detail, joined_sessions: joined };
	await refresh([open], answer);
	await refresh([open], answer);
	expect(seen).toHaveBeenCalledTimes(1);
	expect(joinedSessions.value.get(open.id)).toEqual(joined);

	await refresh([open]);
	expect(seen).toHaveBeenCalledTimes(2);
	expect(joinedSessions.value.get(open.id)).toEqual([]);
});

describe('an answer that is not the store’s (#4473)', () => {
	const opened_at_gmt = '2026-01-01T09:00:00.000Z';
	const joined = [{ id: 'A', opened_at_gmt }];
	/** The store's own list row. Its note is news to the device, so taking the row is a write. */
	const listed = { ...open, count_note: 'Recounted' };
	const page = '<html>Sign in</html>';
	const { id: _id, ...nameless } = detail;
	const wrong: [string, unknown][] = [
		['a login page', page],
		['an empty object', {}],
		['an empty array', []],
		['a session without id', nameless],
		['a session with id null', { ...detail, id: null }],
		['null', null],
	];
	const foreign = { ...detail, id: 'foreign', joined_sessions: [{ id: 'B', opened_at_gmt }] };
	let before: Record<string, object>;

	const held = async () =>
		Object.fromEntries(
			(await db.register_sessions.find().exec()).map((row) => [row.id, row.toJSON()])
		);
	/** A write under `id: null` never settles: such a case fails here instead of hanging the file. */
	async function ends<T>(work: Promise<T>): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error('the refresh did not end in 2 seconds')), 2000);
		});
		return Promise.race([work, late]).finally(() => clearTimeout(timer));
	}

	beforeEach(async () => {
		const session = { ...open, opened_at_gmt, server_status: 'open', ...synced } as const;
		await db.register_sessions.bulkInsert([
			{ ...session, id: 'aaa', register_id: 'other', server_expected: { cash: '50.0000' } },
			{ ...session, server_expected: { cash: '70.0000' } },
		]);
		joinedSessions.next(new Map([[open.id, joined]]));
		before = await held();
		expect(Object.keys(before)).toEqual(['aaa', open.id]);
		writes.length = 0;
	});
	afterEach(() => joinedSessions.next(new Map()));

	it.each([...wrong, ['another session', foreign] as [string, unknown]])(
		'D1–D7: %s for the session asked for ends the refresh and is not written',
		async (_, answer) => {
			await expect(ends(refresh([listed], answer))).rejects.toThrow('store_answer_unknown');
			expect(await held()).toEqual({
				...before,
				[open.id]: { ...before[open.id], count_note: listed.count_note },
			});
			expect(await db.cash_movements.find().exec()).toEqual([]);
			expect(joinedSessions.value.get(open.id)).toEqual(joined);
		}
	);

	it.each([
		...wrong.map(([name, row]): [string, unknown] => [`${name} after a good row`, [listed, row]]),
		['a session with a number as id after a good row', [listed, { ...listed, id: 7 }]],
		['a session of another register', [listed, { ...listed, id: 'aaa', register_id: 'other' }]],
		['a login page', page],
		['an object', {}],
		['null', null],
	] as [string, unknown][])(
		'L1–L11: a list that is or holds %s writes nothing',
		async (_, list) => {
			await expect(ends(refresh(list))).rejects.toThrow('store_answer_unknown');
			expect(writes).toEqual([]);
			expect(await held()).toEqual(before);
		}
	);

	it('L12: an empty list is an answer, and writes nothing', async () => {
		await ends(refresh([]));
		expect(writes).toEqual([]);
	});

	it('R1: the next refresh takes the store’s figures', async () => {
		await expect(ends(refresh([listed], page))).rejects.toThrow('store_answer_unknown');
		await ends(refresh([listed]));
		expect((await held())[open.id]).toMatchObject({ server_expected: detail.expected });
	});

	it('C1: a register id held in capitals takes the store’s rows in lower case', async () => {
		await ends(refresh([listed], detail, registerId.toUpperCase()));
		expect((await held())[open.id]).toMatchObject({
			register_id: registerId,
			count_note: listed.count_note,
			server_expected: detail.expected,
		});
	});
});
