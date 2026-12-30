import { filter, firstValueFrom, type Observable, timeout } from 'rxjs';
import { addRxPlugin, createRxDatabase, type RxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';

import type {
	CashMovementRow,
	ClosureRow,
	RegisterSessionRow,
	StoreDatabase,
	UserDatabase,
} from '@wcpos/database';
import { cashMovementsLiteral } from '@wcpos/database/collections/schemas/cash-movements';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';
import { registerSessionsLiteral } from '@wcpos/database/collections/schemas/register-sessions';
import { fromMinor, toMinor } from '@wcpos/order-math';
import { remoteIdOrNull, remoteKeyFor } from '@wcpos/sync-core';

import {
	type DrawerContext,
	observeRegisterDrawer,
	observeRegisterStatus,
	type RegisterDrawer,
} from '../../src/register-session/drawer';
import {
	currentSession,
	isLiveMovement,
	saleCount,
	saleSession,
	SESSION_SET_ASIDE,
	unsyncedCount,
} from '../../src/register-session/drawer-rules';
import { joinedSessions } from '../../src/register-session/joined';
import { refreshSessions } from '../../src/register-session/refresh';
import {
	closeSession,
	setAsideSession,
	writeClosure,
} from '../../src/register-session/session-store';
import {
	markSeededIn,
	recordLiveSession,
	remintRegister,
} from '../../src/register-session/register-document';
import { createEngineDatabase, createFakeEngine, engineOrder } from '../../src/testing';

addRxPlugin(RxDBLocalDocumentsPlugin);
let storeDB: StoreDatabase;
let userDB: UserDatabase;
let engineDB: RxDatabase;
let ctx: DrawerContext;
const row = {
	id: 's1',
	register_id: 'A',
	status: 'open' as const,
	opened_at_gmt: '2026-10-28T13:05:00.000Z',
	counted_float: '100.0000',
	sync_status: 'synced' as const,
	sync_attempts: 0,
};
const movement = (patch: Record<string, unknown>): CashMovementRow => ({
	id: 'm1',
	session_id: 's1',
	type: 'paid_in',
	amount: '20',
	reason: '',
	created_by: 7,
	created_at_gmt: '2026-10-28T13:30:00.000Z',
	sync_status: 'synced',
	sync_attempts: 0,
	...(patch as Partial<CashMovementRow>),
});
const closure = (
	id: string,
	sync_status: ClosureRow['sync_status'],
	closed_at = '2026-10-28T18:00:00.000Z'
): ClosureRow => ({
	id,
	session_id: id,
	register_id: 'A',
	number: 1,
	opened_at: row.opened_at_gmt,
	closed_at,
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
	software_version: '1',
	breakdowns: {},
	order_ids: [],
	movement_ids: [],
	sync_status,
	sync_attempts: 0,
	print_count: 0,
	closed_by: 8,
});
const sale = (
	id: number,
	amount: string,
	local: { dirty: boolean; pendingMutationIds: string[] } = { dirty: false, pendingMutationIds: [] }
) => ({
	...engineOrder({
		uuid: `order-${id}`,
		id,
		status: 'completed',
		date_modified_gmt: '2026-10-28T14:00:00',
		meta_data: [
			{
				key: '_wcpos_payments',
				value: {
					schema: 1,
					payments: [
						{
							id: `leg-${id}`,
							created_at_gmt: '2026-10-28T14:00:00',
							updated_at_gmt: '2026-10-28T14:00:00',
							session_id: 's1',
							kind: 'cash',
							method_id: 'cash',
							status: 'captured',
							amount,
							refunded_amount: '0',
							refunds: [],
						},
					],
				},
			},
		],
	}),
	local,
});

beforeEach(async () => {
	storeDB = await createRxDatabase({
		name: `drawer${Math.random().toString(36).slice(2)}`,
		storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }),
		multiInstance: false,
	});
	userDB = await createRxDatabase({
		name: `draweruser${Math.random().toString(36).slice(2)}`,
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
	ctx = { storeDB, userDB, siteUuid: 'site', engine: createFakeEngine(engineDB) };
});
afterEach(async () => {
	await storeDB.remove();
	await userDB.remove();
	await engineDB.close();
});

const insert = (patch: Partial<RegisterSessionRow> = {}) =>
	storeDB.register_sessions.insert({ ...row, ...patch });
/** The first snapshot the predicate accepts. */
const drawer = (accept: (value: RegisterDrawer) => boolean = () => true) =>
	firstValueFrom(
		(observeRegisterDrawer(ctx, 'A') as Observable<RegisterDrawer | null>).pipe(
			filter((value): value is RegisterDrawer => value !== null && accept(value)),
			timeout(3000)
		)
	);

it('offers the first held payment closure and omits released orders outside a sale or payment wait', async () => {
	const payment = { incomplete: { reason: 'payment', final: false } };
	await storeDB.closures.bulkInsert([
		{
			...closure('s0', 'pending', '2026-10-25T18:00:00.000Z'),
			number: 0,
			order_ids: ['sale'],
			breakdowns: { incomplete: { reason: 'sale', final: false } },
		},
		{
			...closure('s2', 'pending'),
			number: 2,
			order_ids: ['c'],
			breakdowns: payment,
		},
		{
			...closure('s1', 'pending', '2026-10-27T18:00:00.000Z'),
			order_ids: ['b'],
			breakdowns: payment,
		},
		{
			...closure('s3', 'pending', '2026-10-29T18:00:00.000Z'),
			number: 3,
			order_ids: ['a'],
			breakdowns: { released: [{ order_uuid: 'a', command_id: 'p' }] },
		},
	]);
	const result = await drawer();
	expect(result.releasableClosure?.session_id).toBe('s1');
	expect(result.heldClosureOrderIds.sort()).toEqual(['b', 'c', 'sale']);
});

it('keeps all order ids and offers release when a released closure waits for payment again', async () => {
	await storeDB.closures.insert({
		...closure('s1', 'pending'),
		order_ids: ['a', 'b'],
		breakdowns: {
			incomplete: { reason: 'payment', final: false },
			released: [{ order_uuid: 'a', command_id: 'p' }],
		},
	});
	const result = await drawer();
	expect(result.heldClosureOrderIds).toEqual(['a', 'b']);
	expect(result.releasableClosure?.session_id).toBe('s1');
});

it('H1: a pending closure waits for its own orders and those of earlier pending closures', async () => {
	await storeDB.closures.bulkInsert([
		{ ...closure('s0', 'synced', '2026-10-26T18:00:00.000Z'), number: 0, order_ids: ['a'] },
		{ ...closure('s1', 'pending', '2026-10-27T18:00:00.000Z'), order_ids: ['b'] },
		{ ...closure('s2', 'pending'), number: 2, order_ids: ['c', 'd'] },
	]);
	expect((await drawer()).heldClosureOrderIds.sort()).toEqual(['b', 'c', 'd']);
	expect((await drawer()).releasableClosure).toBeNull();
});

it.each(['synced', 'failed'] as const)(
	'H2: a %s last closure waits for no orders',
	async (status) => {
		await storeDB.closures.bulkInsert([
			{ ...closure('s1', 'pending', '2026-10-27T18:00:00.000Z'), order_ids: ['a'] },
			{ ...closure('s2', status), number: 2, order_ids: ['b'] },
		]);
		expect((await drawer()).heldClosureOrderIds).toEqual([]);
	}
);

const unanswered = (final: boolean) => ({
	breakdowns: { incomplete: { reason: 'no_answer', final } },
});
it.each<[string, Partial<ClosureRow>, Partial<ClosureRow> | null, boolean]>([
	['pending, nothing else set', {}, null, false],
	['pending with a next try', { sync_next_at: 1 }, null, true],
	['pending and held', unanswered(false), null, true],
	['pending and out of tries', unanswered(true), null, false],
	['pending, an earlier one with a next try', {}, { sync_next_at: 1 }, true],
	['synced, an earlier one with a next try', { sync_status: 'synced' }, { sync_next_at: 1 }, false],
])('H3: last closure %s', async (_name, last, earlier, waits) => {
	await storeDB.closures.insert({ ...closure('s2', 'pending'), number: 2, ...last });
	if (earlier)
		await storeDB.closures.insert({
			...closure('s1', 'pending', '2026-10-27T18:00:00.000Z'),
			...earlier,
		});
	expect((await drawer()).closureWaitsForStore).toBe(waits);
});

describe('the current session', () => {
	// Moved from bridge.test.tsx with its assertions: the rule is query's now.
	it('recovers only an interrupted local close; imported history and written closures are never current', () => {
		const closed = {
			id: 'history',
			closure_id: 'history',
			status: 'closed',
			sync_status: 'synced',
		};
		const rows = { active: [] as (typeof closed)[], closed: [closed] };
		// Imported closed history: synced, no local closure row.
		expect(currentSession(rows, [])).toBeNull();
		// A close this till made whose closure write was interrupted: pending, no closure row.
		const interrupted = {
			id: 'mine',
			closure_id: 'mine',
			status: 'closed',
			sync_status: 'pending',
		};
		rows.closed = [closed, interrupted];
		expect(currentSession(rows, [])?.id).toBe('mine');
		// Once the closure row exists the closed session is history, whatever its sync state.
		const written = [{ id: 'mine', sync_status: 'pending' }];
		expect(currentSession(rows, written)).toBeNull();
		rows.active = [
			{ id: 'counting', closure_id: null as never, status: 'counting', sync_status: 'synced' },
		];
		expect(currentSession(rows, written)?.id).toBe('counting');
	});

	it('keeps a refused close current while its closure is unaccepted, from the database', async () => {
		await insert({ status: 'closed', sync_status: 'failed', closure_id: 's1' });
		await storeDB.closures.insert(closure('s1', 'pending'));
		const snapshot = await drawer((value) => value.session !== null);
		expect(snapshot.session?.id).toBe('s1');
		expect(snapshot.refusedClose).toBe(true);
		await (await storeDB.closures.findOne('s1').exec())!.incrementalPatch({
			sync_status: 'synced',
		});
		const settled = await drawer((value) => value.session === null);
		expect(settled.lastClosure?.id).toBe('s1');
	});

	it('#3753: flags an unreachable close; set aside, it is history and its refused cash is not offered', async () => {
		await insert({
			status: 'closed',
			sync_status: 'failed',
			sync_error: 'wcpos_session_not_found',
			closure_id: 's1',
		});
		await storeDB.closures.insert(closure('s1', 'pending'));
		await storeDB.cash_movements.insert(movement({ sync_status: 'failed' }));
		const snapshot = await drawer((value) => value.session !== null);
		expect(snapshot).toMatchObject({ refusedClose: true, sessionUnreachable: true });
		await expect(setAsideSession(storeDB, 's1', { userDB, siteUuid: 'site' })).resolves.toEqual({
			unsentMovements: 1,
		});
		const settled = await drawer((value) => value.session === null);
		expect(settled).toMatchObject({ refusedClose: false, sessionUnreachable: false });
		expect(settled.refusedMovements).toEqual([]);
		expect(settled.lastClosure).toMatchObject({ id: 's1', sync_error: SESSION_SET_ASIDE });
		expect(settled.closedElsewhere).toBeNull();
	});

	it.each([
		['wcpos_session_not_found', true],
		['rest_forbidden', false],
	])(
		'#3753: an open session whose movement failed with %s is unreachable: %s',
		async (sync_error, unreachable) => {
			await insert();
			await storeDB.cash_movements.insert(movement({ sync_status: 'failed', sync_error }));
			const snapshot = await drawer((value) => value.movements.length === 1);
			expect(snapshot.refusedClose).toBe(false);
			expect(snapshot.sessionUnreachable).toBe(unreachable);
		}
	);

	it.each([
		[SESSION_SET_ASIDE, true],
		['rest_forbidden', false],
	])(
		'#3753: a movement already set aside on a session that is not keeps it unreachable (%s: %s)',
		async (sync_error, unreachable) => {
			await insert();
			await storeDB.cash_movements.insert(movement({ sync_status: 'failed', sync_error }));
			const snapshot = await drawer((value) => value.movements.length === 1);
			expect(snapshot.session?.id).toBe('s1');
			expect(snapshot.sessionUnreachable).toBe(unreachable);
		}
	);

	it('#3753: an open session the store answered 404 for stays current until it is set aside', async () => {
		await insert({ sync_status: 'failed', sync_error: 'wcpos_session_not_found' });
		const snapshot = await drawer((value) => value.session !== null);
		expect(snapshot).toMatchObject({ session: { id: 's1' }, sessionUnreachable: true });
		expect(snapshot.refusedClose).toBe(false);
		await setAsideSession(storeDB, 's1', { userDB, siteUuid: 'site' });
		const settled = await drawer((value) => value.session === null);
		expect(settled.sessionUnreachable).toBe(false);
	});

	it('#3753: a newer session on the register that is not failed wins over an unreachable one', async () => {
		await insert({ sync_status: 'failed', sync_error: 'wcpos_session_not_found' });
		await insert({ id: 's2', opened_at_gmt: '2026-10-28T15:00:00.000Z' });
		const snapshot = await drawer((value) => value.session?.id === 's2');
		expect(snapshot.sessionUnreachable).toBe(false);
	});

	it('the status read applies the same rule', async () => {
		await insert({ status: 'closed', sync_status: 'pending', closure_id: 's1' });
		const status = await firstValueFrom(
			observeRegisterStatus(storeDB, 'A').pipe(filter(Boolean), timeout(3000))
		);
		expect(status.session?.id).toBe('s1');
		await storeDB.closures.insert(closure('s1', 'pending'));
		const written = await firstValueFrom(
			observeRegisterStatus(storeDB, 'A').pipe(
				filter((value) => value !== null && value.session === null),
				timeout(3000)
			)
		);
		expect(written?.session).toBeNull();
	});

	it('is one stream per register', () => {
		expect(observeRegisterDrawer(ctx, 'A')).toBe(observeRegisterDrawer(ctx, 'A'));
		expect(observeRegisterDrawer(ctx, 'A')).not.toBe(observeRegisterDrawer(ctx, 'B'));
		expect(observeRegisterStatus(storeDB, 'A')).toBe(observeRegisterStatus(storeDB, 'A'));
	});
});

it('derives expected from the float, the session’s cash sales and its live movements', async () => {
	await insert();
	await engineDB.collections.orders.insert(sale(2, '10'));
	await storeDB.cash_movements.bulkInsert([
		movement({ id: 'm1', amount: '20' }),
		movement({ id: 'm2', type: 'paid_out', amount: '5', voided_by: 'v2' }),
		movement({ id: 'v2', type: 'void', amount: '0', voids: 'm2' }),
		movement({ id: 'other', session_id: 'elsewhere', amount: '99' }),
	]);
	const snapshot = await drawer((value) => value.salesCount === 1);
	expect(snapshot.expected).toEqual({ cash: '130.0000' });
	expect(snapshot.terms?.expected).toBe('130.0000');
	expect(snapshot.movements.map(({ id }) => id).sort()).toEqual(['m1', 'm2', 'v2']);
	expect(snapshot.movements.filter((entry) => isLiveMovement(entry, snapshot.movements))).toEqual([
		expect.objectContaining({ id: 'm1' }),
	]);
});

// Each completion here counts. Without history, only the last captured payment's session
// counts the completed order. Tender corrections do not move the sale.
describe('counts sales by the store’s rule', () => {
	const leg = (id: number, status: string) => ({
		id: `leg-${id}`,
		created_at_gmt: '2026-10-28T14:00:00',
		updated_at_gmt: '2026-10-28T14:00:00',
		session_id: 's1',
		kind: 'cash',
		method_id: 'cash',
		status,
		amount: '18',
		refunded_amount: '0',
		refunds: [],
	});
	const order = (
		id: number,
		status: string,
		meta: { key: string; value: unknown }[],
		date_paid_gmt?: string,
		total?: string
	) =>
		engineOrder({
			uuid: `order-${id}`,
			id,
			status,
			date_paid_gmt,
			total,
			date_modified_gmt: '2026-10-28T14:00:00',
			meta_data: [{ key: '_wcpos_session', value: 's1' }, ...meta],
		});
	const payments = (...rows: unknown[]) => ({
		key: '_wcpos_payments',
		value: { schema: 1, payments: rows },
	});
	const completions = (...sessions: string[]) => ({
		key: '_wcpos_completions',
		value: sessions.map((session, n) => ({ id: `c${n}`, n: n + 1, session })),
	});
	const session = async () => {
		await engineDB.collections.orders.bulkInsert([
			order(1, 'completed', [payments(leg(1, 'captured')), completions('s1')]),
			order(2, 'completed', [payments(leg(2, 'captured')), completions('s1')]),
			// Offline, before the store stamped its completion: one sale by its captured leg.
			order(3, 'completed', [payments(leg(3, 'captured'))]),
			order(4, 'cancelled', [payments(leg(4, 'voided'))]),
			order(5, 'pos-open', [payments(leg(5, 'voided'))]),
			order(6, 'cancelled', [payments(leg(6, 'voided'))]),
			order(7, 'checkout-draft', []),
			// Reopened and completed again in this session: both completions count.
			order(8, 'completed', [payments(leg(8, 'captured')), completions('s1', 's1')]),
			// Only s2 captured payment, so the voided leg adds no sale to s1.
			order(9, 'completed', [
				payments(leg(9, 'voided'), { ...leg(10, 'captured'), session_id: 's2' }),
			]),
		]);
	};

	const early = { ...leg(1, 'captured'), amount: '0.30' };
	const late = { ...leg(2, 'captured'), amount: '0.30', created_at_gmt: '2026-10-28T15:00:00' };
	const correction = { ...late, entry: 'tender_correction' };
	it.each([
		{
			test: 'D1: s1 took the first payment',
			ledger: payments(early, { ...late, session_id: 's2' }),
			sales: 0,
			cash: '100.3000',
		},
		{
			test: 'D1: s1 took the last payment',
			ledger: payments({ ...early, session_id: 's2' }, late),
			sales: 1,
			cash: '100.3000',
		},
		{
			test: 'D2: s1 corrected the tender',
			ledger: payments(
				{ ...early, session_id: 's2', amount: '1.09' },
				{ ...correction, amount: '-1.09', reverses: early.id },
				{
					...correction,
					id: 'leg-3',
					kind: 'card',
					method_id: 'card',
					amount: '1.09',
					corrects: early.id,
				}
			),
			sales: 0,
			cash: '98.9100',
		},
	])('$test', async ({ ledger, sales, cash }) => {
		await insert();
		const saleOrder = {
			uuid: 'order-1',
			payload: {
				id: 1,
				status: 'completed',
				date_modified_gmt: late.created_at_gmt,
				total: '1.09',
				line_items: [{ quantity: 1, total: '0.99', taxes: [{ id: 1, total: '0.10' }] }],
				tax_lines: [{ rate_id: 1, label: 'VAT', rate_percent: 10, tax_total: '0.10' }],
				meta_data: [ledger],
			},
		};
		await engineDB.collections.orders.insert(
			engineOrder({ uuid: saleOrder.uuid, ...saleOrder.payload })
		);
		const snapshot = await drawer();
		const closed = await closeSession(storeDB, 's1', { counted: { cash } });
		const written = await writeClosure({
			...ctx,
			session: closed,
			counted: cash,
			otherTenders: {},
			movements: [],
			orders: [saleOrder],
		});
		expect(snapshot.expected.cash).toBe(cash);
		expect(snapshot.salesCount).toBe(sales);
		expect(written.breakdowns.transaction_count).toBe(snapshot.salesCount);
		expect(written.till_expected.cash).toBe(snapshot.expected.cash);
	});

	it('a partial payment adds no sale', async () => {
		await insert();
		await engineDB.collections.orders.insert(
			order(1, 'pos-partial', [payments(leg(1, 'captured'))])
		);
		const snapshot = await drawer((value) => value.expected.cash === '118.0000');
		expect(snapshot.salesCount).toBe(0);
	});

	it('a part-paid on-hold order adds no sale', async () => {
		await insert();
		await engineDB.collections.orders.insert(
			order(1, 'on-hold', [payments(leg(1, 'captured'))], undefined, '20')
		);
		const snapshot = await drawer((value) => value.expected.cash === '118.0000');
		expect(snapshot.salesCount).toBe(0);
	});

	it('a refunded order with a paid date and no completion history adds one sale', async () => {
		await insert();
		await engineDB.collections.orders.insert(
			order(1, 'refunded', [payments(leg(1, 'captured'))], '2026-10-28T14:00:00')
		);
		expect((await drawer()).salesCount).toBe(1);
	});

	it('with no store baseline: captured or completed here, never a void or a draft', async () => {
		await insert();
		await session();
		const snapshot = await drawer();
		expect(snapshot.salesCount).toBe(5);
	});

	it('beside the store baseline: what it counted plus the sales it has not seen', async () => {
		await insert({
			server_expected_at: '2026-10-28T15:00:00.000Z',
			server_sales_count: 3,
			server_order_ids: [1, 2, 3],
		});
		await session();
		const snapshot = await drawer();
		expect(snapshot.salesCount).toBe(5);
	});
});

describe('a sale completed again (#4262)', () => {
	const line = { quantity: 1, total: '0.99', taxes: [{ id: 1, total: '0.10' }] };
	const tax = { rate_id: 1, label: 'VAT', rate_percent: 10, tax_total: '0.10' };
	const goods = {
		id: 1,
		status: 'completed',
		date_modified_gmt: '2026-10-28T15:30:00',
		total: '1.09',
		line_items: [line],
		tax_lines: [tax],
	};
	const paidOther = {
		id: 'leg-1',
		created_at_gmt: '2026-10-28T13:00:00',
		updated_at_gmt: '2026-10-28T13:00:00',
		session_id: 'other',
		kind: 'cash',
		method_id: 'cash',
		status: 'captured',
		amount: '1.09',
		refunded_amount: '0',
		refunds: [],
	};
	const paidHere = {
		...paidOther,
		id: 'leg-2',
		session_id: 's1',
		created_at_gmt: '2026-10-28T14:00:00',
		updated_at_gmt: '2026-10-28T14:00:00',
	};
	const reopened = { session: 'other', reopened_at_gmt: '2026-10-28T14:10:00' };
	const reopenedHere = { ...reopened, session: 's1' };
	const last = { session: 's1', reopened_at_gmt: null, at_gmt: '2026-10-28T14:30:00' };
	const again = {
		stamp: 'other',
		payments: [paidOther],
		history: [reopened, last],
		payload: goods,
	};
	const here = { ...again, stamp: 's1', payments: [paidHere] };
	const noPayment = { cash: '100.0000', sales: '0.0000', methods: {} };
	const payment = {
		cash: '101.0900',
		sales: '1.0900',
		methods: { cash: { method: 'cash', name: '', sales: '1.0900', refunds: '0.0000' } },
	};
	const noFacts = { count: 1, items: '0', rates: {} };
	const facts = {
		count: 1,
		items: '1',
		rates: { '1': { rate: 10, name: 'VAT 10%', net: '0.9900', tax: '0.1000', gross: '1.0900' } },
	};
	it.each([
		{ test: 'A1: paid elsewhere and completed again here', ...again, ...noPayment, ...facts },
		{
			test: 'A2: more paid here before completing again',
			...again,
			payments: [paidOther, paidHere],
			payload: {
				...goods,
				total: '2.18',
				line_items: [line, line],
				tax_lines: [{ ...tax, tax_total: '0.20' }],
			},
			...payment,
			count: 1,
			items: '2',
			rates: { '1': { rate: 10, name: 'VAT 10%', net: '1.9800', tax: '0.2000', gross: '2.1800' } },
		},
		{
			test: 'A3: completed twice here',
			...here,
			history: [reopenedHere, last],
			...payment,
			...facts,
			count: 2,
		},
		{
			test: 'A4: completed again elsewhere before this session closed',
			...here,
			history: [reopenedHere, { ...last, session: 'other' }],
			...payment,
			...noFacts,
		},
		{
			test: 'A5: paid and reopened here without another completion',
			...here,
			payload: { ...goods, status: 'pos-open' },
			history: [reopenedHere],
			...payment,
			...facts,
		},
		{
			test: 'A6: paid elsewhere and reopened again here',
			...again,
			payload: { ...goods, status: 'pos-open' },
			history: [reopened, { ...last, reopened_at_gmt: '2026-10-28T15:00:00' }],
			...noPayment,
			...noFacts,
		},
		{
			test: 'A7: paid elsewhere, completed here, then completed again elsewhere',
			...again,
			history: [reopened, reopenedHere, { ...last, session: 'other' }],
			...noPayment,
			...noFacts,
		},
		{
			test: 'A8: completed here, then completed again without a session',
			...here,
			history: [reopenedHere, { ...last, session: null }],
			...payment,
			...facts,
		},
	])('$test', async (scenario) => {
		const { stamp, payments, history, payload, cash, sales, methods, count, items, rates } =
			scenario;
		await insert();
		const order = {
			uuid: 'order-1',
			payload: {
				...payload,
				meta_data: [
					{ key: '_wcpos_session', value: stamp },
					{ key: '_wcpos_payments', value: { schema: 1, payments } },
					{ key: '_wcpos_completions', value: history },
				],
			},
		};
		await engineDB.collections.orders.insert(engineOrder({ uuid: order.uuid, ...order.payload }));
		const snapshot = await drawer();
		const closed = await closeSession(storeDB, 's1', { counted: { cash } });
		const written = await writeClosure({
			...ctx,
			session: closed,
			counted: cash,
			otherTenders: {},
			movements: [],
			orders: [order],
		});
		expect(snapshot.salesCount).toBe(count);
		expect(written.breakdowns.transaction_count).toBe(snapshot.salesCount);
		expect(snapshot.expected.cash).toBe(cash);
		expect(written.till_expected.cash).toBe(snapshot.expected.cash);
		expect(written.period_sales_total).toBe(sales);
		expect(written.breakdowns.payment_methods).toEqual(methods);
		expect(written.breakdowns.tax_rates).toEqual(rates);
		expect(written.breakdowns.items_sold).toBe(items);
	});

	it.each([
		{ test: 'C1: listed by the snapshot', ids: [1], at_gmt: goods.date_modified_gmt, count: 1 },
		{
			test: 'C2: counted before the snapshot but unlisted',
			ids: [],
			at_gmt: last.at_gmt,
			count: 1,
		},
		{
			test: 'C3: completed after the snapshot',
			ids: [],
			at_gmt: goods.date_modified_gmt,
			count: 2,
		},
	])('$test', async ({ ids, at_gmt, count }) => {
		await insert({
			server_expected_at: '2026-10-28T15:00:00.000Z',
			server_sales_count: 1,
			server_order_ids: ids,
		});
		await engineDB.collections.orders.insert(
			engineOrder({
				uuid: 'order-1',
				...goods,
				meta_data: [
					{ key: '_wcpos_session', value: again.stamp },
					{ key: '_wcpos_payments', value: { schema: 1, payments: again.payments } },
					{ key: '_wcpos_completions', value: [reopened, { ...last, at_gmt }] },
				],
			})
		);
		expect((await drawer()).salesCount).toBe(count);
	});
});

describe('unsynced, by the closure row’s rule', () => {
	it.each([
		['synced', 0],
		['pending', 1],
		['failed', 1],
	])(
		'counts the session itself while %s, with its dirty sales and unaccepted movements',
		async (sync_status, own) => {
			// A counting session whose closure the store has not taken: a held retry (#3304) is `failed`.
			await insert({
				status: 'counting',
				sync_status: sync_status as RegisterSessionRow['sync_status'],
			});
			await storeDB.closures.insert(closure('s1', 'pending'));
			await engineDB.collections.orders.insert(
				sale(2, '10', { dirty: true, pendingMutationIds: ['w'] })
			);
			await engineDB.collections.orders.insert(sale(3, '10'));
			await storeDB.cash_movements.bulkInsert([
				movement({ id: 'm1', sync_status: 'pending' }),
				movement({ id: 'm2', sync_status: 'failed' }),
				movement({ id: 'm3', sync_status: 'synced' }),
			]);
			const snapshot = await drawer((value) => value.salesCount === 2);
			expect(snapshot.unsyncedCount).toBe(1 + 2 + own);
			expect(snapshot.unsyncedCount).toBe(
				unsyncedCount({ sync_status }, [{ local: { dirty: true } }, {}], snapshot.movements)
			);
		}
	);
});

it('scopes refused movements by register for the pane and by session for the closure row', async () => {
	await insert({ id: 'old', status: 'closed', closure_id: 'old' });
	await storeDB.closures.insert(closure('old', 'synced', '2026-10-27T18:00:00.000Z'));
	await insert();
	await storeDB.cash_movements.bulkInsert([
		movement({ id: 'earlier', session_id: 'old', sync_status: 'failed' }),
		movement({ id: 'here', sync_status: 'failed' }),
		movement({ id: 'no-sale', type: 'no_sale', amount: '0', sync_status: 'failed' }),
		movement({ id: 'other-register', session_id: 'elsewhere', sync_status: 'failed' }),
	]);
	const snapshot = await drawer((value) => value.movements.length === 2);
	expect(snapshot.refusedMovements.map(({ id }) => id).sort()).toEqual([
		'earlier',
		'here',
		'no-sale',
	]);
	expect(snapshot.refusedCash.map(({ id }) => id)).toEqual(['here']);
});

it('§ 4.9 invariant 1: a seeded session’s figures are pending until the server’s baseline', async () => {
	await insert({ server_expected_at: null });
	await recordLiveSession(userDB, 'site', 'A', {
		session_id: 's1',
		status: 'open',
		opened_at_gmt: row.opened_at_gmt,
		opened_by: { id: 7, name: 'Pat' },
		acknowledged: true,
		expected_float: null,
		counted_float: null,
		business_day: null,
	});
	expect((await drawer()).figuresPending).toBe(false);
	await markSeededIn(userDB, 'site', 'A', storeDB.name);
	await drawer((value) => value.figuresPending);
	await (await storeDB.register_sessions.findOne('s1').exec())!.incrementalPatch({
		server_expected_at: '2026-10-28T14:00:00.000Z',
		server_expected: { cash: '100' },
	});
	const settled = await drawer((value) => !value.figuresPending);
	expect(settled.expected.cash).toBe('100');
});

// F46: a stale server listing re-creates the live entry without this device's count mark.
it.each([
	['its own close, the session row closed here', true, null],
	['a session with no closed row here', false, { by: 8, at: '2026-10-28T18:00:00.000Z' }],
])('reads the closed-elsewhere marker for %s', async (_, closedHere, want) => {
	if (closedHere) await insert({ status: 'closed', closure_id: 's1' });
	await storeDB.closures.insert(closure('s1', 'pending'));
	await recordLiveSession(userDB, 'site', 'A', {
		session_id: 's1',
		status: 'open',
		opened_at_gmt: row.opened_at_gmt,
		opened_by: null,
		acknowledged: true,
		expected_float: null,
		counted_float: null,
		business_day: null,
	});
	await recordLiveSession(userDB, 'site', 'A', null);
	const snapshot = await drawer((value) => value.lastClosure !== null);
	expect(snapshot.session).toBeNull();
	expect(snapshot.closedElsewhere).toEqual(want);
});

// The store's sales count counts a $0 sale and a sale paid in an earlier session by their
// completion, but its `order_ids` lists only orders with a captured leg in this session: merged
// by those, the till counted both again. The detail's `sale_order_ids` names what it counted.
describe('merges the store’s sales count by the orders it counted', () => {
	const order = (id: number, meta: { key: string; value: unknown }[]) =>
		engineOrder({
			uuid: `order-${id}`,
			id,
			status: 'completed',
			date_modified_gmt: '2026-10-28T14:00:00',
			meta_data: [{ key: '_wcpos_session', value: 's1' }, ...meta],
		});
	const leg = (id: number, session: string) => ({
		key: '_wcpos_payments',
		value: {
			schema: 1,
			payments: [
				{
					id: `leg-${id}`,
					created_at_gmt: '2026-10-28T14:00:00',
					updated_at_gmt: '2026-10-28T14:00:00',
					session_id: session,
					kind: 'cash',
					method_id: 'cash',
					status: 'captured',
					amount: '18',
					refunded_amount: '0',
					refunds: [],
				},
			],
		},
	});
	const completed = { key: '_wcpos_completions', value: [{ id: 'c1', n: 1, session: 's1' }] };
	const refreshWith = (ids: Record<string, number[]>) =>
		refreshSessions({
			registerId: 'A',
			storeDB,
			http: {
				post: jest.fn(),
				get: async (url: string) => {
					const session = { ...row, business_day: '2026-10-28', store_id: null };
					if (url === 'sessions') return { data: [session] };
					const detail = { ...session, movements: [], sales_count: 3, ...ids };
					return { data: { ...detail, as_of_gmt: '2026-10-28 15:00:00' } };
				},
			},
		});

	it('a $0 sale and a sale paid in an earlier session count once; a sale after the snapshot adds', async () => {
		await engineDB.collections.orders.bulkInsert([
			order(1, [leg(1, 's1'), completed]),
			// $0: no payment at all.
			order(2, [completed]),
			// Paid in the session before, completed in this one.
			order(3, [leg(3, 's0'), completed]),
			// Taken after the store's snapshot.
			order(4, [leg(4, 's1')]),
		]);
		await refreshWith({ order_ids: [1], sale_order_ids: [1, 2, 3] });
		const snapshot = await drawer((value) => value.session?.server_sales_count === 3);
		expect(snapshot.salesCount).toBe(4);
	});

	it('an older plugin without the list: the leg orders decide, as before', async () => {
		await refreshWith({ order_ids: [1] });
		const snapshot = await drawer((value) => value.session?.server_sales_count === 3);
		expect(snapshot.session?.server_order_ids).toEqual([1]);
	});
});

describe('the last payment decides the sale: the case table shared with the plugin (#4271)', () => {
	const cash = { status: 'captured', kind: 'cash', method_id: 'cash' };
	const s1 = { ...cash, id: 'leg-1', session_id: 's1', amount: '0.50' };
	const s2 = { ...cash, id: 'leg-2', session_id: 's2', amount: '0.59' };
	const first = { ...s1, created_at_gmt: '2026-09-11T09:00:00Z' };
	const second = { ...s2, created_at_gmt: '2026-09-11T10:00:00Z' };
	const correction = { ...s1, entry: 'tender_correction', created_at_gmt: '2026-09-11T11:00:00Z' };

	// The plugin runs the same table, so change both or neither.
	// If a time without a zone is read as local, 8a fails west of UTC and 8b east of UTC.
	it.each([
		{
			id: '1',
			payments: [
				{ ...s1, created_at_gmt: '2026-09-11T09:00:00.900Z' },
				{ ...s2, created_at_gmt: '2026-09-11T09:00:00.100Z' },
			],
			session: 's1',
		},
		{
			id: '2',
			payments: [
				{ ...s1, created_at_gmt: '2026-09-11T09:00:00.500Z' },
				{ ...s2, created_at_gmt: '2026-09-11T09:00:00.500Z' },
			],
			session: 's2',
		},
		{ id: '3', payments: [first, s2], session: 's2' },
		{ id: '4', payments: [s1, s2], session: 's2' },
		{
			id: '5',
			payments: [
				first,
				second,
				{ ...correction, id: 'leg-3', amount: '-0.50', reverses: first.id },
				{ ...correction, id: 'leg-4', kind: 'card', method_id: 'card', corrects: first.id },
			],
			session: 's2',
		},
		{
			id: '6',
			payments: [
				{ ...first, amount: '0.30' },
				{ ...second, amount: '0.30' },
			],
			session: 's2',
		},
		{
			id: '7',
			payments: [
				{ ...s1, amount: '0.30', created_at_gmt: '2026-09-11T09:00:05Z' },
				{ ...s2, amount: '0.30' },
				{
					...cash,
					id: 'leg-3',
					session_id: 's3',
					amount: '0.49',
					created_at_gmt: '2026-09-11T09:00:03Z',
				},
			],
			session: 's3',
		},
		{
			id: '8a',
			payments: [{ ...s1, created_at_gmt: '2026-09-11T09:00:00' }, second],
			session: 's2',
		},
		{
			id: '8b',
			payments: [first, { ...s2, created_at_gmt: '2026-09-11T10:00:00' }],
			session: 's2',
		},
	])('case $id awards the sale to $session', ({ payments, session }) => {
		const payload = {
			status: 'completed' as const,
			total: '1.09',
			meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments } }],
		};
		expect({
			session: saleSession(payload),
			counts: {
				s1: saleCount(payload, 's1'),
				s2: saleCount(payload, 's2'),
				s3: saleCount(payload, 's3'),
			},
		}).toEqual({
			session,
			counts: { s1: 0, s2: 0, s3: 0, [session]: 1 },
		});
	});
});

describe('the last completion that names a session holds the sale: the case table shared with the plugin (F2)', () => {
	const cash = { status: 'captured', kind: 'cash', method_id: 'cash' };
	const paidB = { ...cash, id: 'b', session_id: 's2', amount: '1.09' };
	const unnamed = { ...cash, id: 'unnamed', session_id: null, amount: '1.00' };
	const paidC = { ...cash, id: 'c', session_id: 's3', amount: '1.00' };
	const b = { session: 's2' };
	const c = { session: 's3' };
	const none = { session: null };
	const onlyB = { s1: 0, s2: 1, s3: 0 };
	const both = { s1: 0, s2: 1, s3: 1 };
	const neither = { s1: 0, s2: 0, s3: 0 };

	it.each([
		{
			id: '1',
			history: [b],
			payments: [paidB],
			total: '1.09',
			session: 's2',
			counts: onlyB,
		},
		{
			id: '2',
			history: [b, none],
			payments: [paidB, unnamed],
			total: '2.09',
			session: 's2',
			counts: onlyB,
		},
		{
			id: '2b',
			history: [b, none, none],
			payments: [paidB, unnamed],
			total: '2.09',
			session: 's2',
			counts: onlyB,
		},
		{
			id: '3',
			history: [b, none, c],
			payments: [paidB, unnamed, paidC],
			total: '3.09',
			session: 's3',
			counts: both,
		},
		{
			id: '4',
			history: [b, c],
			payments: [paidB, paidC],
			total: '2.09',
			session: 's3',
			counts: both,
		},
		{
			id: '5',
			history: [none],
			// A is the latest capture so falling through to payments would award it the sale.
			payments: [
				{
					...cash,
					id: 'a',
					session_id: 's1',
					amount: '0.50',
					created_at_gmt: '2026-09-11T10:00:00Z',
				},
				{ ...unnamed, amount: '0.59', created_at_gmt: '2026-09-11T09:00:00Z' },
			],
			total: '1.09',
			session: null,
			counts: neither,
		},
		{
			id: '6',
			history: [none],
			payments: [
				{ ...unnamed, amount: '1.09' },
				{ ...paidB, amount: '0.50' },
			],
			total: '2.09',
			session: null,
			counts: neither,
		},
	])(
		'case $id awards the sale to $session',
		({ id, history, payments, total, session, counts }) => {
			const payload = {
				status: id === '6' ? 'pos-partial' : 'completed',
				total,
				meta_data: [
					{ key: '_wcpos_payments', value: { schema: 1, payments } },
					{ key: '_wcpos_completions', value: history },
				],
			};
			expect({
				session: saleSession(payload),
				counts: {
					s1: saleCount(payload, 's1'),
					s2: saleCount(payload, 's2'),
					s3: saleCount(payload, 's3'),
				},
			}).toEqual({ session, counts });
		}
	);
});

// Two tills opened the register offline: the store keeps s1 and joins the other till's session A.
describe('a till joined to the session', () => {
	const joinA = () =>
		joinedSessions.next(new Map([['s1', [{ id: 'A', opened_at_gmt: '2026-10-28 12:00:00' }]]]));
	afterEach(() => joinedSessions.next(new Map()));

	const leg = (session_id: string, patch: Record<string, unknown> = {}) => ({
		id: 'leg-1',
		created_at_gmt: '2026-10-28T12:30:00',
		updated_at_gmt: '2026-10-28T12:30:00',
		session_id,
		kind: 'cash',
		method_id: 'cash',
		status: 'captured',
		amount: '1.09',
		refunded_amount: '0',
		refunds: [],
		...patch,
	});
	/** A's sale; made before s1 opened unless told otherwise. */
	const joinedSale = (payments = [leg('A')], modified = '2026-10-28T12:30:00') =>
		engineDB.collections.orders.insert(
			engineOrder({
				uuid: 'order-1',
				id: 1,
				status: 'completed',
				date_modified_gmt: modified,
				meta_data: [
					{ key: '_wcpos_session', value: 'A' },
					{ key: '_wcpos_payments', value: { schema: 1, payments } },
					{ key: '_wcpos_completions', value: [{ id: 'c1', n: 1, session: 'A' }] },
				],
			})
		);
	const paidIn = (patch: Record<string, unknown> = {}) =>
		storeDB.cash_movements.insert(
			movement({ id: 'in', session_id: 'A', amount: '10', reason: 'Change', ...patch })
		);
	const snapshotOf = (cash: string, patch: Partial<RegisterSessionRow> = {}) => ({
		server_expected: { cash },
		server_expected_at: '2026-10-28T13:10:00.000Z',
		server_movement_ids: [],
		server_ledger_row_ids: [],
		server_refund_ids: [],
		server_order_ids: [],
		server_sales_count: 0,
		...patch,
	});
	const ids = ({ movements }: RegisterDrawer) => movements.map(({ id }) => id).sort();
	const partsOf = ({ terms }: RegisterDrawer) =>
		fromMinor(
			[
				terms!.float,
				terms!.cashSales.amount,
				...terms!.paidIn.map(({ amount }) => amount),
				terms!.cashCorrections,
			].reduce((sum, amount) => sum + toMinor(amount, 4), 0) -
				toMinor(terms!.paidOut.amount, 4) -
				toMinor(terms!.cashRefunds.amount, 4),
			4
		);

	it('T1: counts its sale made before this session opened', async () => {
		joinA();
		await insert();
		await joinedSale();
		const snapshot = await drawer();
		expect(snapshot.expected).toEqual({ cash: '101.0900' });
		expect(snapshot.salesCount).toBe(1);
		expect(ids(snapshot)).toEqual([]);
	});

	it('T2: counts and lists its paid-in', async () => {
		joinA();
		await insert();
		await joinedSale();
		await paidIn();
		const snapshot = await drawer();
		expect(snapshot.expected).toEqual({ cash: '111.0900' });
		expect(snapshot.salesCount).toBe(1);
		expect(ids(snapshot)).toEqual(['in']);
		expect(snapshot.terms).toMatchObject({
			cashSales: { amount: '1.0900', count: 1 },
			paidIn: [{ amount: '10.0000', note: 'Change' }],
		});
		expect(partsOf(snapshot)).toBe('111.0900');
	});

	it('T3: adds nothing the store’s snapshot already counts', async () => {
		joinA();
		await insert(
			snapshotOf('111.0900', {
				server_movement_ids: ['in'],
				server_ledger_row_ids: ['leg-1'],
				server_order_ids: [1],
				server_sales_count: 1,
				server_terms: {
					float: '100.0000',
					cash_sales: { amount: '1.0900', count: 1 },
					paid_in: [{ id: 'in', amount: '10.0000', reason: 'Change' }],
				},
			})
		);
		await joinedSale();
		await paidIn();
		const snapshot = await drawer();
		expect(snapshot.expected).toEqual({ cash: '111.0900' });
		expect(snapshot.salesCount).toBe(1);
		expect(ids(snapshot)).toEqual(['in']);
		expect(snapshot.terms).toMatchObject({
			cashSales: { amount: '1.0900', count: 1 },
			paidIn: [{ amount: '10.0000' }],
		});
		expect(partsOf(snapshot)).toBe('111.0900');
	});

	it('T4: adds its sale to an older snapshot', async () => {
		joinA();
		await insert(snapshotOf('100.0000'));
		const at = '2026-10-28T14:00:00';
		await joinedSale([leg('A', { created_at_gmt: at, updated_at_gmt: at })], at);
		const snapshot = await drawer();
		expect(snapshot.expected).toEqual({ cash: '101.0900' });
		expect(snapshot.salesCount).toBe(1);
	});

	it('T5: takes its cash refund out of the drawer once', async () => {
		joinA();
		await insert();
		const refunds = [{ id: 30, amount: '1.09', status: 'succeeded' }];
		await joinedSale([leg('A', { refunded_amount: '1.09', refunds })]);
		await engineDB.collections.refunds.insert({
			uuid: 'refund-30',
			remoteId: remoteIdOrNull(30),
			remoteKey: remoteKeyFor(remoteIdOrNull(30)),
			sessionId: 'A',
			payload: {
				id: 30,
				parent_id: 1,
				amount: '1.09',
				meta_data: [{ key: '_wcpos_session', value: 'A' }],
			},
			sync: { revision: '1', partial: false, source: 'woo-rest' },
			local: { dirty: false, pendingMutationIds: [] },
		});
		const snapshot = await drawer();
		expect(snapshot.expected).toEqual({ cash: '100.0000' });
		expect(snapshot.terms).toMatchObject({
			cashSales: { amount: '1.0900', count: 1 },
			cashRefunds: { amount: '1.0900', count: 1 },
		});
	});

	it('T6: its paid-in and the void of it cancel out, both listed', async () => {
		joinA();
		await insert();
		await paidIn({ voided_by: 'void' });
		await paidIn({ id: 'void', type: 'void', amount: '0', voids: 'in' });
		const snapshot = await drawer((value) => value.movements.length !== 1);
		expect(snapshot.expected).toEqual({ cash: '100.0000' });
		expect(ids(snapshot)).toEqual(['in', 'void']);
	});

	it('T7: moves the figures when the join is learned later, on the same subscription', async () => {
		await insert();
		await joinedSale();
		await paidIn({ id: 'look', type: 'no_sale', amount: '0' });
		const seen = jest.fn();
		const subscription = observeRegisterDrawer(ctx, 'A').subscribe(seen);
		const latest = (): RegisterDrawer => seen.mock.lastCall![0];
		await drawer();
		expect(latest().expected).toEqual({ cash: '100.0000' });
		expect(latest().salesCount).toBe(0);
		expect(ids(latest())).toEqual([]);
		joinA();
		await drawer((value) => value.salesCount === 1).catch(() => undefined);
		subscription.unsubscribe();
		expect(latest().expected).toEqual({ cash: '101.0900' });
		expect(latest().salesCount).toBe(1);
		expect(ids(latest())).toEqual(['look']);
	});

	it('T8: a sale split across the two tills counts each leg once and is one sale', async () => {
		joinA();
		await insert();
		await joinedSale(
			[
				leg('A', { amount: '1.00' }),
				leg('s1', { id: 'leg-2', kind: 'card', method_id: 'card', amount: '0.09' }),
			],
			'2026-10-28T14:00:00'
		);
		const snapshot = await drawer();
		expect(snapshot.expected).toEqual({ cash: '101.0000', card: '0.0900' });
		expect(snapshot.salesCount).toBe(1);
	});

	it.each([
		['A', 'wcpos_session_not_found', false],
		['A', SESSION_SET_ASIDE, false],
		['s1', 'wcpos_session_not_found', true],
	])(
		'T9: a movement of %s failed with %s: unreachable is %s',
		async (session_id, sync_error, is) => {
			joinA();
			await insert();
			await paidIn({ session_id, sync_status: 'failed', sync_error });
			const snapshot = await drawer();
			expect(ids(snapshot)).toEqual(['in']);
			expect(snapshot.sessionUnreachable).toBe(is);
		}
	);

	it('T10: its refused cash is offered and its unsent movements are counted', async () => {
		joinA();
		await insert();
		await paidIn({ sync_status: 'failed', sync_error: 'movement_refused' });
		await paidIn({ id: 'unsent', sync_status: 'pending' });
		const snapshot = await drawer();
		expect(snapshot.refusedCash.map(({ id }) => id)).toEqual(['in']);
		expect(snapshot.unsyncedCount).toBe(2);
	});

	it('T10: a refused and an unsent paid-in of it both stay in the figure', async () => {
		joinA();
		await insert();
		await paidIn({ sync_status: 'failed', sync_error: 'movement_refused' });
		await paidIn({ id: 'unsent', amount: '5', sync_status: 'pending' });
		expect((await drawer()).expected).toEqual({ cash: '115.0000' });
	});

	it('T11: without a join the other till’s records stay out and movements are the documents', async () => {
		await insert();
		await joinedSale();
		await paidIn();
		await engineDB.collections.orders.insert(sale(2, '10'));
		const own = await storeDB.cash_movements.insert(movement({}));
		const snapshot = await drawer();
		expect(snapshot.expected).toEqual({ cash: '130.0000' });
		expect(snapshot.salesCount).toBe(1);
		expect(ids(snapshot)).toEqual(['m1']);
		expect(snapshot.movements[0]).toBe(own.getLatest());
		expect('toJSON' in snapshot.movements[0]).toBe(true);
	});

	const known = { server_ledger_row_ids: ['leg-1'], server_order_ids: [1] };
	const refundKnown = { server_refund_ids: [30], server_terms: { float: '100.0000' } };

	it.each<{
		name: string;
		sold: [session: string, kind: string];
		refund: [session: string, amount: string];
		snapshot: Partial<RegisterSessionRow>;
		expected: Record<string, string>;
	}>([
		{
			name: 'R1: a card sale of A refunded here, snapshot from before the join',
			sold: ['A', 'card'],
			refund: ['s1', '20'],
			snapshot: snapshotOf('100.0000', {
				...refundKnown,
				server_expected: { cash: '100.0000', card: '-20.0000' },
			}),
			expected: { cash: '100.0000', card: '0.0000' },
		},
		{
			name: 'R2: the same, refunded in part',
			sold: ['A', 'card'],
			refund: ['s1', '5'],
			snapshot: snapshotOf('100.0000', {
				...refundKnown,
				server_expected: { cash: '100.0000', card: '-5.0000' },
			}),
			expected: { cash: '100.0000', card: '15.0000' },
		},
		{
			name: 'R3: a cash sale of A refunded here, snapshot from before the join',
			sold: ['A', 'cash'],
			refund: ['s1', '20'],
			snapshot: snapshotOf('80.0000', {
				server_refund_ids: [30],
				server_terms: { float: '100.0000', cash_refunds: { amount: '20.0000', count: 1 } },
			}),
			expected: { cash: '100.0000' },
		},
		{
			name: 'R4: as R1, snapshot from after the join',
			sold: ['A', 'card'],
			refund: ['s1', '20'],
			snapshot: snapshotOf('100.0000', {
				...known,
				...refundKnown,
				server_expected: { cash: '100.0000', card: '0.0000' },
			}),
			expected: { cash: '100.0000', card: '0.0000' },
		},
		{
			name: 'R5: as R1, no snapshot',
			sold: ['A', 'card'],
			refund: ['s1', '20'],
			snapshot: {},
			expected: { cash: '100.0000', card: '0.0000' },
		},
		{
			name: 'R6: a card sale of this session refunded in A since the snapshot',
			sold: ['s1', 'card'],
			refund: ['A', '20'],
			snapshot: snapshotOf('100.0000', {
				...known,
				server_expected: { cash: '100.0000', card: '20.0000' },
				server_terms: { float: '100.0000' },
			}),
			expected: { cash: '100.0000', card: '0.0000' },
		},
	])('$name', async ({ sold: [session, kind], refund: [refunder, amount], ...figures }) => {
		joinA();
		const refunds = [{ id: 30, amount, status: 'succeeded' }];
		const paid = { kind, method_id: kind, amount: '20', refunded_amount: amount, refunds };
		await joinedSale([leg(session, paid)]);
		await engineDB.collections.refunds.insert({
			uuid: 'refund-30',
			remoteId: remoteIdOrNull(30),
			remoteKey: remoteKeyFor(remoteIdOrNull(30)),
			sessionId: refunder,
			payload: {
				id: 30,
				parent_id: 1,
				amount,
				meta_data: [{ key: '_wcpos_session', value: refunder }],
			},
			sync: { revision: '1', partial: false, source: 'woo-rest' },
			local: { dirty: false, pendingMutationIds: [] },
		});
		await insert(figures.snapshot);
		const snapshot = await drawer();
		expect(snapshot.expected).toEqual(figures.expected);
		expect(partsOf(snapshot)).toBe(figures.expected.cash);
	});

	it('R7: adds its later paid-in to a snapshot that holds its sale', async () => {
		joinA();
		await joinedSale([
			leg('A', { amount: '20' }),
			leg('A', { id: 'leg-2', kind: 'card', method_id: 'card', amount: '5' }),
		]);
		await paidIn();
		await insert(
			snapshotOf('120.0000', {
				...known,
				server_terms: { float: '100.0000', cash_sales: { amount: '20.0000', count: 1 } },
			})
		);
		const snapshot = await drawer();
		expect(snapshot.expected).toEqual({ cash: '130.0000', card: '5.0000' });
		expect(partsOf(snapshot)).toBe('130.0000');
	});

	it('R8: counts this session’s own unsent sale beside a snapshot without order ids', async () => {
		joinA();
		const at = '2026-10-28T13:06:00';
		const order = engineOrder({
			uuid: 'order-2',
			id: 2,
			status: 'completed',
			date_modified_gmt: at,
			meta_data: [
				{ key: '_wcpos_session', value: 's1' },
				{ key: '_wcpos_payments', value: { schema: 1, payments: [leg('s1')] } },
				{ key: '_wcpos_completions', value: [{ id: 'c1', n: 1, session: 's1' }] },
			],
		});
		await engineDB.collections.orders.insert({
			...order,
			remoteId: null,
			// Made before the snapshot, so only the missing id says the store has not counted it.
			payload: { ...(order.payload as object), id: undefined, date_created_gmt: at },
		});
		await insert(snapshotOf('100.0000', { server_order_ids: null }));
		const snapshot = await drawer();
		expect(snapshot.salesCount).toBe(1);
		expect(snapshot.expected).toEqual({ cash: '101.0900' });
	});
});
