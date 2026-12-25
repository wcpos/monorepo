/** @jest-environment node */
import { addRxPlugin, createRxDatabase, type RxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { of } from 'rxjs';

import type { StoreDatabase, UserDatabase } from '@wcpos/database';
import { cashMovementsLiteral } from '@wcpos/database/collections/schemas/cash-movements';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';
import { registerSessionsLiteral } from '@wcpos/database/collections/schemas/register-sessions';
import { recordMutationQueueSchema } from '@wcpos/sync-core';
import { schedulerTaskStateSchema } from '@wcpos/sync-engine/testing';

import { type CloseContext, closeRegister, releaseClosure } from '../../src/register-session/close';
import { closureWait, readOrderWaits } from '../../src/register-session/closure-wait';
import { closureReleased } from '../../src/register-session/drawer-rules';
import { remintRegister } from '../../src/register-session/register-document';
import { readClosureRelease } from '../../src/register-session/release';
import {
	claimRoute,
	deferEntry,
	markSent,
	readMoneyJournal,
	refuseEntry,
	releaseClaim,
	settleCommand,
} from '../../src/store-local/money-commands';
import { createEngineDatabase, createFakeEngine, engineOrder } from '../../src/testing';

addRxPlugin(RxDBLocalDocumentsPlugin);
let storeDB: StoreDatabase;
let userDB: UserDatabase;
let engineDB: RxDatabase;
let ctx: CloseContext;
let answers: Record<string, unknown>;
const get = jest.fn();
const uuid = 'order-101';
const count = { counted: { cash: '101.09' } };
const payment = {
	id: 'cash-1',
	amount: '1.09',
	created_at_gmt: '2026-10-28T14:00:00',
	updated_at_gmt: '2026-10-28T14:00:00',
	session_id: 's1',
	kind: 'cash',
	method_id: 'cash',
	status: 'captured',
	refunded_amount: '0',
};
const half = { ...payment, amount: '0.50' };
const rest = { ...payment, id: 'cash-2', amount: '0.59' };
const route = { orderUuid: uuid, kind: 'record', target: null, rowId: 'cash-1' } as const;

beforeEach(async () => {
	storeDB = await createRxDatabase({
		name: `release${Math.random().toString(36).slice(2)}`,
		storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }),
		localDocuments: true,
		multiInstance: false,
	});
	userDB = await createRxDatabase({
		name: `releaseuser${Math.random().toString(36).slice(2)}`,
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
	answers = { 'sessions/s1': {}, 'sessions/s2': {}, orders: [] };
	get.mockReset().mockImplementation(async (url: string) => {
		const data = answers[url];
		if (data instanceof Error) throw data;
		return { data };
	});
	ctx = {
		storeDB,
		userDB,
		siteUuid: 'site',
		actor: { id: '7', name: 'Pat' },
		engine: createFakeEngine(engineDB),
		http: { get, post: jest.fn() },
		site: { get$: () => of([]) } as unknown as CloseContext['site'],
		credentials: { id: 7, display_name: 'Pat' },
		timezone: 'device',
		registerName: 'Front',
	};
});

afterEach(async () => {
	await engineDB.close();
	await storeDB.remove();
	await userDB.remove();
});

async function close(id = 's1') {
	await storeDB.register_sessions.insert({
		id,
		register_id: 'A',
		status: 'counting',
		server_status: 'counting',
		opened_at_gmt: '2026-10-28T13:05:00.000Z',
		opened_by: 7,
		expected_float: '100.0000',
		counted_float: '100.0000',
		business_day: '2026-10-28',
		sync_status: 'synced',
		sync_attempts: 0,
	});
	return (await closeRegister(ctx, id, count)).closure;
}

function seed(
	payments = [payment],
	session = 's1',
	id = 101,
	sessionMeta = [
		{ key: '_wcpos_session', value: session },
		{ key: '_wcpos_completions', value: [{ session }] },
	],
	modified = '2026-10-28T14:10:00'
) {
	return engineDB.collections.orders.insert(
		engineOrder({
			uuid,
			id,
			number: 'N',
			status: 'completed',
			total: '1.09',
			date_modified_gmt: modified,
			payment_method: 'cash',
			payment_method_title: 'Cash',
			line_items: [{ product_id: 7, quantity: 2, total: '1', taxes: [{ id: 1, total: '0.09' }] }],
			tax_lines: [{ rate_id: 1, rate_percent: 9, label: 'VAT', tax_total: '0.09' }],
			coupon_lines: [{ code: 'coupon' }],
			discount_total: '0.10',
			discount_tax: '0.01',
			meta_data: [
				{ key: '_woocommerce_pos_uuid', value: uuid },
				...sessionMeta,
				{ key: '_wcpos_payments', value: { schema: 1, payments } },
			],
		})
	);
}

async function journal(row = payment, kind: 'record' | 'void' | 'capture' = 'record') {
	const record = kind === 'record';
	const id = record ? row.id : `${kind}-1`;
	const target = record ? null : row.id;
	await claimRoute(storeDB, { ...route, kind, target, rowId: record ? id : null }, 'till', {
		orderUuid: uuid,
		id,
		kind,
		target,
		path: record ? 'orders/101/payments' : `orders/101/payments/${target}/${kind}`,
		body: record ? { payment: row } : { provenance: { session_id: row.session_id } },
		approval: { total: '1.09', currency: 'USD' },
		sentAt: null,
		sentRevision: null,
		scope: ctx.engine.active()!.scopeId,
	});
	await markSent(storeDB, uuid, id, 'r1', 'till');
	await releaseClaim(storeDB, uuid, id, 'till');
}

async function refused(id = 101) {
	await seed([payment], 's1', id);
	await claimRoute(storeDB, route, 'till', {
		orderUuid: uuid,
		kind: 'record',
		path: 'orders/101/payments',
		target: null,
		id: 'cash-1',
		body: { payment },
		approval: { total: '1.09', currency: 'USD' },
		sentAt: null,
		sentRevision: null,
		scope: ctx.engine.active()!.scopeId,
	});
	await deferEntry(storeDB, uuid, 'cash-1', 'till');
	await refuseEntry(storeDB, uuid, 'cash-1', null);
	await close();
}

async function held() {
	await seed();
	await journal();
	const closure = await close();
	expect(closure.breakdowns.incomplete).toMatchObject({ reason: 'payment' });
}

async function split() {
	await seed([half, { ...rest, session_id: 's2' }], 's2');
	await journal(half);
	answers['sessions/s1'] = { order_ids: [101], ledger_row_ids: ['cash-1'] };
	answers['sessions/s2'] = { order_ids: [101], ledger_row_ids: ['cash-2'] };
	await close('s2');
}

const stored = async (id = 's1') => (await storeDB.closures.findOne(id).exec())!;
const resident = async () => (await engineDB.collections.orders.findOne(uuid).exec())!;
async function release(id = 's1') {
	const shown = await readClosureRelease(ctx, id);
	await releaseClosure(ctx, id, shown);
	return stored(id);
}

async function unchanged(
	attempt: () => Promise<unknown>,
	code: 'changed' | 'busy' | 'no_answer',
	id = 's1'
) {
	const before = (await stored(id)).toJSON(true);
	const money = await readMoneyJournal(storeDB);
	await expect(attempt()).rejects.toMatchObject({ code });
	expect((await stored(id)).toJSON(true)).toEqual(before);
	expect(await readMoneyJournal(storeDB)).toEqual(money);
}

const leftOut = {
	command_id: 'cash-1',
	kind: 'payment',
	payment_id: 'cash-1',
	order_uuid: 'order-101',
	order_number: 'N',
	amount: '1.09',
	currency: 'USD',
	counted: false,
	released_by: 7,
	released_by_name: 'Pat',
	released_at: expect.any(String),
};
const noSale = {
	tax_rates: {},
	items_sold: '0',
	discounts: { count: 0, amount: '0.0000' },
	transaction_count: 0,
};
const sale = {
	tax_rates: { '1': { rate: 9, name: 'VAT 9%', net: '1.0000', tax: '0.0900', gross: '1.0900' } },
	items_sold: '2',
	discounts: { count: 1, amount: '0.1100' },
	transaction_count: 1,
};
const empty = {
	...noSale,
	payment_methods: {},
	period_sales_total: '0.0000',
	cash: '100.0000',
	released: [leftOut],
};
const paid = {
	...sale,
	payment_methods: { cash: { method: 'cash', name: 'Cash', sales: '1.0900', refunds: '0.0000' } },
	period_sales_total: '1.0900',
	cash: '101.0900',
};

function expectFigures(row: Awaited<ReturnType<typeof stored>>, figures: typeof empty) {
	const { breakdowns, period_sales_total, expected, till_expected } = row;
	const { payment_methods, tax_rates, items_sold, discounts, transaction_count, released } =
		breakdowns;
	expect({
		payment_methods,
		period_sales_total,
		cash: expected.cash,
		tax_rates,
		items_sold,
		discounts,
		transaction_count,
		released,
	}).toEqual(figures);
	expect(breakdowns.counted_sales).toHaveLength(figures.transaction_count);
	expect(till_expected.cash).toBe(figures.cash);
	expect(breakdowns).not.toHaveProperty('incomplete');
}

it('a closure waits for a sale completed again here without a payment', async () => {
	const earlier = { ...payment, session_id: 's0' };
	const first = { session: 's0', reopened_at_gmt: '2026-10-28T14:05:00' };
	const last = { session: 's1', reopened_at_gmt: null };
	await seed([earlier], 's0', 101, [
		{ key: '_wcpos_session', value: 's0' },
		{ key: '_wcpos_completions', value: [first, last] },
	]);
	await journal(earlier, 'void');
	const closure = await close('s1');
	expect(closure.breakdowns.incomplete).toMatchObject({ reason: 'payment' });
	expect(closure.order_ids).toEqual([uuid]);
});

it('1. Refused offline cash payment 1.09 on order N, order gone from the store listing', async () => {
	await refused();
	const order = (await resident()).toJSON(true);
	const money = await readMoneyJournal(storeDB);
	expectFigures(await release(), empty);
	expect((await resident()).toJSON(true)).toEqual(order);
	expect(await readMoneyJournal(storeDB)).toEqual(money);
});

it('2. Same, order in the store trashed listing without a payment row', async () => {
	await refused(0);
	answers['sessions/s1'] = { order_ids: [101] };
	answers.orders = [
		{
			id: 101,
			status: 'trash',
			total: '1.09',
			meta_data: [
				{ key: '_woocommerce_pos_uuid', value: uuid },
				{ key: '_wcpos_session', value: 's1' },
			],
		},
	];
	expectFigures(await release(), empty);
	expect(get).toHaveBeenCalledWith('orders', {
		params: { include: '101', per_page: 100, status: 'trash' },
	});
});

it('3. Part paid: 0.50 accepted, 0.59 unresolved, total 1.09', async () => {
	await seed([half, rest]);
	await journal(rest);
	answers['sessions/s1'] = { order_ids: [101], ledger_row_ids: ['cash-1'] };
	await close();
	expectFigures(await release(), {
		...noSale,
		payment_methods: { cash: { method: 'cash', name: 'Cash', sales: '0.5000', refunds: '0.0000' } },
		period_sales_total: '0.5000',
		cash: '100.5000',
		released: [{ ...leftOut, command_id: 'cash-2', payment_id: 'cash-2', amount: '0.59' }],
	});
});

it('4. Order fully paid by accepted rows plus one unresolved extra row', async () => {
	const extra = { ...payment, id: 'cash-3', amount: '0.20' };
	await seed([half, rest, extra]);
	await journal(extra);
	answers['sessions/s1'] = { order_ids: [101], ledger_row_ids: ['cash-1', 'cash-2'] };
	await close();
	expectFigures(await release(), {
		...paid,
		released: [{ ...leftOut, command_id: 'cash-3', payment_id: 'cash-3', amount: '0.20' }],
	});
});

it('5. Two orders, one unresolved', async () => {
	await seed();
	await journal();
	await engineDB.collections.orders.insert(
		engineOrder({
			uuid: 'order-102',
			id: 102,
			total: '2.20',
			date_modified_gmt: '2026-10-28T15:00:00',
			payment_method: 'cash',
			payment_method_title: 'Cash',
			line_items: [{ product_id: 8, quantity: 3, total: '2', taxes: [{ id: 2, total: '0.20' }] }],
			tax_lines: [{ rate_id: 2, rate_percent: 10, label: 'VAT', tax_total: '0.20' }],
			coupon_lines: [{ code: 'second' }],
			discount_total: '0.30',
			meta_data: [
				{
					key: '_wcpos_payments',
					value: { schema: 1, payments: [{ ...payment, id: 'cash-2', amount: '2.20' }] },
				},
			],
		})
	);
	answers['sessions/s1'] = { order_ids: [102], ledger_row_ids: ['cash-2'] };
	await close();
	const before = await stored();
	expect(before.breakdowns.counted_sales).toEqual([
		{ order_uuid: uuid, count: 1 },
		{ order_uuid: 'order-102', count: 1 },
	]);
	const after = await release();
	expect(after.breakdowns.counted_sales).toEqual([{ order_uuid: 'order-102', count: 1 }]);
	expectFigures(after, {
		payment_methods: { cash: { method: 'cash', name: 'Cash', sales: '2.2000', refunds: '0.0000' } },
		period_sales_total: '2.2000',
		cash: '102.2000',
		tax_rates: {
			'2': { rate: 10, name: 'VAT 10%', net: '2.0000', tax: '0.2000', gross: '2.2000' },
		},
		items_sold: '3',
		discounts: { count: 1, amount: '0.3000' },
		transaction_count: 1,
		released: [leftOut],
	});
});

it('N4: a joined till’s unanswered card payment leaves with the sale it completed', async () => {
	const card = { ...payment, id: 'card-1', session_id: 'A', kind: 'card', method_id: 'card' };
	const own = { ...payment, id: 'cash-2' };
	const order = await seed([card], 'A');
	await journal(card);
	const { payload } = order.toMutableJSON();
	await engineDB.collections.orders.insert(
		engineOrder({
			...payload,
			uuid: 'order-102',
			id: 102,
			meta_data: [
				{ key: '_woocommerce_pos_uuid', value: 'order-102' },
				{ key: '_wcpos_session', value: 's1' },
				{ key: '_wcpos_completions', value: [{ session: 's1' }] },
				{ key: '_wcpos_payments', value: { schema: 1, payments: [own] } },
			],
		})
	);
	answers['sessions/s1'] = {
		joined_sessions: [{ id: 'A', opened_at_gmt: '2026-10-28 13:00:00', opened_by: 7 }],
		order_ids: [102],
		ledger_row_ids: ['cash-2'],
	};
	const closure = await close();
	expect(closure.breakdowns).toMatchObject({
		incomplete: { reason: 'payment' },
		transaction_count: 2,
	});
	expect(closure.order_ids.sort()).toEqual([uuid, 'order-102']);
	const after = await release();
	expectFigures(after, {
		...paid,
		released: [{ ...leftOut, command_id: 'card-1', payment_id: 'card-1' }],
	});
	expect(after.breakdowns.counted_sales).toEqual([{ order_uuid: 'order-102', count: 1 }]);
	expect(get.mock.calls.map(([url]) => url)).not.toContain('sessions/A');
	expect((await resident()).toJSON(true)).toEqual(order.toJSON(true));
});

it('N13: a joined till’s payment the store holds stays counted when it predates this session', async () => {
	const joined = { ...payment, session_id: 'A' };
	await seed([joined], 'A', 101, undefined, '2026-10-28T12:30:00');
	await journal(joined);
	answers['sessions/s1'] = {
		joined_sessions: [{ id: 'A', opened_at_gmt: '2026-10-28 12:00:00', opened_by: 7 }],
		order_ids: [101],
		ledger_row_ids: ['cash-1'],
	};
	const closure = await close();
	expect(closure.breakdowns.incomplete).toMatchObject({ reason: 'payment' });
	expectFigures(await release(), { ...paid, released: [{ ...leftOut, counted: true }] });
});

it('6. The store session listing holds the payment', async () => {
	await held();
	answers['sessions/s1'] = { order_ids: [101], ledger_rows: [{ id: 'cash-1' }] };
	expectFigures(await release(), { ...paid, released: [{ ...leftOut, counted: true }] });
});

it('7. Unresolved void (a change)', async () => {
	await seed();
	await journal(payment, 'void');
	await close();
	expectFigures(await release(), {
		...paid,
		released: [{ ...leftOut, command_id: 'void-1', kind: 'change' }],
	});
});

it('8. Another command on the same order appears after release', async () => {
	await held();
	const row = await release();
	await journal(rest);
	expect(
		closureWait(
			row.order_ids,
			[await resident()],
			closureReleased(row),
			await readOrderWaits(engineDB, storeDB)
		)
	).toBe('payment');
});

it('9. The wait is sale', async () => {
	await held();
	const shown = await readClosureRelease(ctx, 's1');
	await (await resident()).incrementalPatch({ local: { dirty: true, pendingMutationIds: [] } });
	await closeRegister(ctx, 's1', count);
	expect((await stored()).breakdowns.incomplete).toMatchObject({ reason: 'sale' });
	await unchanged(() => readClosureRelease(ctx, 's1'), 'changed');
	await unchanged(() => releaseClosure(ctx, 's1', shown), 'changed');
});

it('10. Command settled, a new one added, or one in flight between the steps', async () => {
	await held();
	const shown = await readClosureRelease(ctx, 's1');
	const confirm = () => releaseClosure(ctx, 's1', shown);
	await journal(rest);
	await unchanged(confirm, 'changed');
	await settleCommand(storeDB, uuid, 'cash-2');
	await claimRoute(storeDB, route, 'poster', null);
	await unchanged(confirm, 'busy');
	await settleCommand(storeDB, uuid, 'cash-1');
	await unchanged(confirm, 'changed');
});

it('11. Store does not answer in step 1 or step 2', async () => {
	await split();
	const shown = await readClosureRelease(ctx, 's2');
	for (const url of ['sessions/s2', 'sessions/s1']) {
		const listing = answers[url];
		answers[url] = new Error('offline');
		await unchanged(() => readClosureRelease(ctx, 's2'), 'no_answer', 's2');
		await unchanged(() => releaseClosure(ctx, 's2', shown), 'no_answer', 's2');
		answers[url] = listing;
	}
});

it('12. Closure sent already', async () => {
	await held();
	const shown = await readClosureRelease(ctx, 's1');
	await (await stored()).incrementalPatch({ sync_status: 'synced' });
	await unchanged(() => readClosureRelease(ctx, 's1'), 'changed');
	await unchanged(() => releaseClosure(ctx, 's1', shown), 'changed');
});

it('13. Order paid 0.50 in session 1 (store holds it, answer lost) and 0.59 in session 2 (accepted), completed in session 2, closure 2 released', async () => {
	await split();
	expectFigures(await release('s2'), {
		...sale,
		payment_methods: { cash: { method: 'cash', name: 'Cash', sales: '0.5900', refunds: '0.0000' } },
		period_sales_total: '0.5900',
		cash: '100.5900',
		released: [{ ...leftOut, amount: '0.50', counted: true }],
	});
});

it('treats a 404 without the session-not-found code as no answer in either release step', async () => {
	await split();
	const shown = await readClosureRelease(ctx, 's2');
	for (const url of ['sessions/s2', 'sessions/s1']) {
		const listing = answers[url];
		for (const response of [{ status: 404, data: { code: 'rest_no_route' } }, { status: 404 }]) {
			answers[url] = Object.assign(new Error('404'), { response });
			await unchanged(() => readClosureRelease(ctx, 's2'), 'no_answer', 's2');
			await unchanged(() => releaseClosure(ctx, 's2', shown), 'no_answer', 's2');
		}
		answers[url] = listing;
	}
});

it('releases with an empty listing when the store confirms the session is missing', async () => {
	await refused();
	answers['sessions/s1'] = Object.assign(new Error('404'), {
		response: { status: 404, data: { code: 'wcpos_session_not_found' } },
	});
	expectFigures(await release(), empty);
});

it('shows and stores the balance for an unresolved submit without a ledger row', async () => {
	await seed([half, { ...rest, id: 'card-9', status: 'pending' }]);
	const submit = { orderUuid: uuid, kind: 'submit', target: 'stripe' } as const;
	await claimRoute(storeDB, { ...submit, rowId: null }, 'till', {
		...submit,
		id: 'submit-1',
		path: 'orders/101/payment-methods/stripe/submit',
		body: { attempt_id: 'att-1', values: {} },
		approval: { total: '1.09', currency: 'USD' },
		sentAt: null,
		sentRevision: null,
		scope: ctx.engine.active()!.scopeId,
	});
	await markSent(storeDB, uuid, 'submit-1', 'r1', 'till');
	await releaseClaim(storeDB, uuid, 'submit-1', 'till');
	answers['sessions/s1'] = { order_ids: [101], ledger_row_ids: ['cash-1'] };
	await close();
	const shown = await readClosureRelease(ctx, 's1');
	expect(shown).toMatchObject([{ kind: 'payment', payment_id: 'att-1', amount: '0.5900' }]);
	await releaseClosure(ctx, 's1', shown);
	expect(closureReleased(await stored())[0].amount).toBe('0.5900');
});

async function unresolvedChange(kind: 'close' | 'cancel') {
	const id = `${kind}-1`;
	const command = { orderUuid: uuid, kind, target: kind === 'close' ? null : 'stripe' };
	await claimRoute(storeDB, { ...command, rowId: null }, 'till', {
		...command,
		id,
		path: kind === 'close' ? 'orders/101/close' : 'orders/101/payment-methods/stripe/cancel',
		body: kind === 'close' ? {} : { attempt_id: 'att-1' },
		approval: { total: '1.09', currency: 'USD' },
		sentAt: null,
		sentRevision: null,
		scope: ctx.engine.active()!.scopeId,
	});
	await markSent(storeDB, uuid, id, 'r1', 'till');
	await releaseClaim(storeDB, uuid, id, 'till');
	await close();
}

it('an unresolved close command is released with no amount', async () => {
	await seed([half]);
	await unresolvedChange('close');
	const shown = await readClosureRelease(ctx, 's1');
	expect(shown).toMatchObject([{ kind: 'change', amount: null }]);
	await releaseClosure(ctx, 's1', shown);
	expect(closureReleased(await stored())[0].amount).toBeNull();
});

it('an unresolved cancel on a fully paid order is released with no amount', async () => {
	await seed([half, rest]);
	await unresolvedChange('cancel');
	const shown = await readClosureRelease(ctx, 's1');
	expect(shown).toMatchObject([{ kind: 'change', amount: null }]);
	await releaseClosure(ctx, 's1', shown);
	expect(closureReleased(await stored())[0].amount).toBeNull();
});

it('counts only the second payment and no sale when the store lacks the first payment', async () => {
	await split();
	answers['sessions/s1'] = { order_ids: [101], ledger_row_ids: [] };
	expectFigures(await release('s2'), {
		...noSale,
		payment_methods: { cash: { method: 'cash', name: 'Cash', sales: '0.5900', refunds: '0.0000' } },
		period_sales_total: '0.5900',
		cash: '100.5900',
		released: [{ ...leftOut, amount: '0.50', counted: false }],
	});
});

it('counts no sale for a part-paid order with a paid date', async () => {
	const order = await seed([half, rest]);
	await order.incrementalPatch({
		payload: { ...order.payload, date_paid_gmt: '2026-10-28T14:05:00' },
	});
	await journal(rest);
	answers['sessions/s1'] = { order_ids: [101], ledger_row_ids: ['cash-1'] };
	await close();
	expectFigures(await release(), {
		...noSale,
		payment_methods: { cash: { method: 'cash', name: 'Cash', sales: '0.5000', refunds: '0.0000' } },
		period_sales_total: '0.5000',
		cash: '100.5000',
		released: [{ ...leftOut, command_id: 'cash-2', payment_id: 'cash-2', amount: '0.59' }],
	});
});

it('keeps a sale completed before the released payment', async () => {
	const second = { ...rest, amount: '1.11' };
	const first = {
		session: 's1',
		total: '1.09',
		payment_ids: ['cash-1'],
		reopened_at_gmt: '2026-10-28T14:05:00',
	};
	const order = await seed([payment, second], 's1', 101, [
		{ key: '_wcpos_session', value: 's1' },
		{ key: '_wcpos_completions', value: [first] },
	]);
	await order.incrementalPatch({
		payload: {
			...order.payload,
			total: '2.20',
			line_items: [{ product_id: 7, quantity: 2, total: '2', taxes: [{ id: 1, total: '0.20' }] }],
			tax_lines: [{ rate_id: 1, rate_percent: 10, label: 'VAT', tax_total: '0.20' }],
		},
	});
	await journal(second);
	answers['sessions/s1'] = { order_ids: [101], ledger_row_ids: ['cash-1'] };
	await close();
	const after = await release();
	expectFigures(after, {
		...paid,
		tax_rates: {
			'1': { rate: 10, name: 'VAT 10%', net: '2.0000', tax: '0.2000', gross: '2.2000' },
		},
		released: [{ ...leftOut, command_id: 'cash-2', payment_id: 'cash-2', amount: '1.11' }],
	});
	expect(after.breakdowns.counted_sales).toEqual([
		{
			order_uuid: uuid,
			count: 1,
			counted_facts: {
				transaction_count: 1,
				items_sold: '2',
				discounts: { count: 1, amount: '0.1100' },
				tax_rates: {
					'1': { rate: 1, name: 'VAT', net: '2.0000', tax: '0.2000', gross: '2.2000' },
				},
			},
		},
	]);
});

it('keeps a completion that lists no payments', async () => {
	const second = { ...rest, amount: '1.11' };
	const first = {
		session: 's1',
		total: '1.09',
		payment_ids: [],
		reopened_at_gmt: '2026-10-28T14:05:00',
	};
	const order = await seed([payment, second], 's1', 101, [
		{ key: '_wcpos_session', value: 's1' },
		{ key: '_wcpos_completions', value: [first] },
	]);
	await order.incrementalPatch({
		payload: {
			...order.payload,
			total: '2.20',
			line_items: [{ product_id: 7, quantity: 2, total: '2', taxes: [{ id: 1, total: '0.20' }] }],
			tax_lines: [{ rate_id: 1, rate_percent: 10, label: 'VAT', tax_total: '0.20' }],
		},
	});
	await journal(second);
	answers['sessions/s1'] = { order_ids: [101], ledger_row_ids: ['cash-1'] };
	await close();
	const after = await release();
	expect(after.breakdowns.transaction_count).toBe(1);
	expect(after.breakdowns.items_sold).toBe('2');
});

it.each([
	['listed', { session: 's1', payment_ids: ['CASH-1'] }],
	['no payment_ids field', { session: 's1' }],
])('drops a sale the released payment completed (%s)', async (_, completion) => {
	await seed([payment], 's1', 101, [
		{ key: '_wcpos_session', value: 's1' },
		{ key: '_wcpos_completions', value: [completion] },
	]);
	await journal(payment);
	await close();
	expectFigures(await release(), empty);
});

it('counts a captured payment from a capture command without a listing row', async () => {
	await seed();
	await journal(payment, 'capture');
	await close();
	expectFigures(await release(), {
		...paid,
		released: [{ ...leftOut, command_id: 'capture-1', counted: true }],
	});
});

it('the store gets the payment between the steps', async () => {
	await held();
	const shown = await readClosureRelease(ctx, 's1');
	answers['sessions/s1'] = { order_ids: [101], ledger_rows: [{ id: 'cash-1' }] };
	await unchanged(() => releaseClosure(ctx, 's1', shown), 'changed');
	expectFigures(await release(), { ...paid, released: [{ ...leftOut, counted: true }] });
});

it('a payment that is not captured is left out', async () => {
	const row = { ...payment, status: 'authorized' };
	await seed([row]);
	await journal(row, 'capture');
	await close();
	expectFigures(await release(), {
		...empty,
		released: [{ ...leftOut, command_id: 'capture-1', counted: false }],
	});
});

it('a second release keeps the first', async () => {
	await held();
	answers['sessions/s1'] = { order_ids: [101, 102] };
	const first = await release();
	expect(first.breakdowns.incomplete).toMatchObject({ reason: 'missing', order_ids: [102] });
	const released_at = closureReleased(first)[0].released_at;
	const order = await resident();
	const meta_data = order.payload.meta_data.map((entry: { key: string }) =>
		entry.key === '_wcpos_payments'
			? { ...entry, value: { schema: 1, payments: [payment, rest] } }
			: entry
	);
	await order.incrementalPatch({ payload: { ...order.payload, meta_data } });
	await journal(rest);
	const { closure } = await closeRegister(ctx, 's1', count);
	expect(closure.breakdowns.incomplete).toMatchObject({ reason: 'payment' });
	expect((await release()).breakdowns.released).toEqual([
		{ ...leftOut, released_at },
		{ ...leftOut, command_id: 'cash-2', payment_id: 'cash-2', amount: '0.59' },
	]);
});

it('the released order stays in the closure after its command settles', async () => {
	await seed([], 's1', 101, []);
	await journal(payment, 'void');
	await close();
	answers['sessions/s1'] = { order_ids: [101, 102] };
	await release();
	await settleCommand(storeDB, uuid, 'void-1');
	const { closure } = await closeRegister(ctx, 's1', count);
	expect(closure.order_ids).toEqual([uuid]);
});

it('a sale completed again in a later session stays there', async () => {
	await seed([half, rest], 's2', 101, [
		{ key: '_wcpos_session', value: 's2' },
		{ key: '_wcpos_completions', value: [{ session: 's1' }, { session: 's2' }] },
	]);
	await journal(rest);
	answers['sessions/s1'] = { order_ids: [101], ledger_row_ids: ['cash-1'] };
	await close();
	const { tax_rates, items_sold, payment_methods, released } = (await release()).breakdowns;
	expect({ tax_rates, items_sold, payment_methods, released }).toEqual({
		tax_rates: {},
		items_sold: '0',
		payment_methods: { cash: { method: 'cash', name: 'Cash', sales: '0.5000', refunds: '0.0000' } },
		released: [{ ...leftOut, command_id: 'cash-2', payment_id: 'cash-2', amount: '0.59' }],
	});
});

it('releasing closure 1 corrects the running totals of unsent closure 2', async () => {
	await refused();
	await close('s2');
	expect(await stored('s2')).toMatchObject({
		sync_status: 'pending',
		perpetual_sales_total: '1.0900',
		perpetual_refunds_total: '0.0000',
	});
	await release();
	expect(await stored('s2')).toMatchObject({
		sync_status: 'pending',
		perpetual_sales_total: '0.0000',
		perpetual_refunds_total: '0.0000',
	});
});

it('keeps released through the next closeRegister when the store still lists a missing record', async () => {
	await split();
	answers['sessions/s2'] = { order_ids: [101, 102], ledger_row_ids: ['cash-2'] };
	const row = await release('s2');
	expect(row.breakdowns.incomplete).toMatchObject({
		reason: 'missing',
		order_ids: [102],
		tries: 1,
	});
	expect(row.breakdowns.released).toEqual([{ ...leftOut, amount: '0.50', counted: true }]);
	await closeRegister(ctx, 's2', count);
	const next = await stored('s2');
	expect(next.breakdowns.incomplete).toMatchObject({ reason: 'missing', tries: 2 });
	expect(next.breakdowns.released).toEqual(row.breakdowns.released);
	expect(next.breakdowns.transaction_count).toBe(1);
});

it('a running close that rejects does not reject the release', async () => {
	await held();
	const shown = await readClosureRelease(ctx, 's1');
	const running = closeRegister({ ...ctx, storeDB: null }, 's1', count);
	const releasing = releaseClosure(ctx, 's1', shown);
	await expect(running).rejects.toThrow('Store database is unavailable');
	await releasing;
	expectFigures(await stored(), empty);
});
