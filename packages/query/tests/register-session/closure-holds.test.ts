/** @jest-environment node */
import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';
import { of } from 'rxjs';

import type { ClosureRow, StoreDatabase, UserDatabase } from '@wcpos/database';
import { cashMovementsLiteral } from '@wcpos/database/collections/schemas/cash-movements';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';
import { registerSessionsLiteral } from '@wcpos/database/collections/schemas/register-sessions';
import { createFakeWriteServer } from '@wcpos/sync-core/testing';
import { hasPendingLocalWork } from '@wcpos/sync-engine';
import {
	createEngineHarness,
	type EngineHarness,
	schedulerTaskStateKey,
} from '@wcpos/sync-engine/testing';

import { recoverMoneyCommands } from '../../src/commands/money-command';
import { type CloseContext, closeRegister } from '../../src/register-session/close';
import { readOrderWaits } from '../../src/register-session/closure-wait';
import { closureIncomplete } from '../../src/register-session/drawer-rules';
import { findHeldCloses } from '../../src/register-session/session-store';
import { drainRegisterSessionQueue } from '../../src/register-session/queue';
import { remintRegister } from '../../src/register-session/register-document';
import {
	claimRoute,
	deferEntry,
	markSent,
	settleCommand,
} from '../../src/store-local/money-commands';
import { engineOrder } from '../../src/testing';

import type { QueryRuntime } from '../../src/provider';

addRxPlugin(RxDBLocalDocumentsPlugin);
setPremiumFlag();

const uuid = '11111111-1111-4111-8111-111111111111';
const payment = {
	id: 'cash-1',
	amount: '1.09',
	created_at_gmt: '2026-10-28T14:00:00+00:00',
	updated_at_gmt: '2026-10-28T14:00:00+00:00',
	session_id: 's1',
	kind: 'cash',
	method_id: 'cash',
	status: 'captured',
	refunded_amount: '0',
};
const payload = {
	status: 'processing',
	total: '1.09',
	tax_lines: [{ rate_id: 1, label: 'Tax', tax_total: '0.10' }],
	date_modified_gmt: '2026-10-28T14:00:00',
	meta_data: [
		{ key: '_woocommerce_pos_uuid', value: uuid },
		{ key: '_wcpos_session', value: 's1' },
		{ key: '_wcpos_payments', value: { schema: 1, payments: [payment] } },
	],
};

let storeDB: StoreDatabase;
let userDB: UserDatabase;
let harness: EngineHarness;
let server: ReturnType<typeof createFakeWriteServer>;
let ctx: CloseContext;
let posts: string[];
let bodies: ClosureRow[];
let answered: boolean;
let unavailable: boolean;
let pullFails: boolean;
const counters = {
	last_closure_number: 0,
	perpetual_sales_total: '0',
	perpetual_refunds_total: '0',
};

beforeEach(async () => {
	storeDB = await createRxDatabase({
		name: `holds${Math.random().toString(36).slice(2)}`,
		storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }),
		localDocuments: true,
		multiInstance: false,
	});
	userDB = await createRxDatabase({
		name: `holdsuser${Math.random().toString(36).slice(2)}`,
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
	posts = [];
	bodies = [];
	answered = true;
	unavailable = false;
	pullFails = false;
	server = createFakeWriteServer();
	harness = await createEngineHarness({
		connectivity: 'offline',
		fetch: async (url, init) => {
			const request = new URL(url);
			if (request.pathname.endsWith('/orders') && request.searchParams.get('include') === '42') {
				if (pullFails) return new Response('unavailable', { status: 503 });
				const order = {
					id: 42,
					number: '42',
					date_created_gmt: '2026-10-28T14:00:00',
					customer_id: 0,
					...payload,
				};
				return new Response(JSON.stringify([order]), {
					headers: { 'content-type': 'application/json' },
				});
			}
			return unavailable && url.includes('/push/')
				? new Response('unavailable', { status: 503 })
				: server.fetch(url, init);
		},
	});
	ctx = {
		storeDB,
		userDB,
		siteUuid: 'site',
		engine: harness.engine,
		actor: { id: '7', name: 'Pat' },
		site: { get$: () => of([]) } as unknown as CloseContext['site'],
		credentials: { id: 7, display_name: 'Pat' },
		timezone: 'device',
		registerName: 'Front',
		http: {
			get: async () => ({ data: { counters } }),
			post: async (url, body) => {
				if (url.startsWith('sessions/')) {
					const status = body as { at: string };
					return { data: { ...status, id: url.split('/')[1], closed_at_gmt: status.at } };
				}
				if (url !== 'closures') throw new Error(`Unexpected post to ${url}`);
				const row = body as ClosureRow;
				posts.push(row.session_id);
				bodies.push(row);
				const paid = row.session_id === 's1' && server.applied.has(uuid) && answered;
				const sales = paid ? 1.09 : 0;
				const cash = 100 + sales;
				return {
					data: {
						...row,
						period_sales_total: sales.toFixed(4),
						expected: { cash: cash.toFixed(4) },
						variance: { cash: (Number(row.counted.cash) - cash).toFixed(4) },
					},
				};
			},
		},
	};
});

afterEach(async () => {
	await harness.dispose();
	await storeDB.remove();
	await userDB.remove();
});

const resident = () =>
	harness.collection<{ payload: Record<string, unknown> }>('orders').findOne(uuid).exec();
const drain = () => drainRegisterSessionQueue({ ...ctx, scopeId: ctx.engine.active()!.scopeId });

async function push(operation: 'create' | 'update' = 'create') {
	const id = operation === 'update' ? 42 : undefined;
	if (id) server.seed(uuid, { id, revision: '1', payload });
	await harness.seed('orders', [engineOrder({ uuid, id, ...payload })]);
	const receipt = await ctx.engine.write({
		collection: 'orders',
		operation,
		recordId: uuid,
		payload,
	});
	harness.connectivity.set('online');
	await ctx.engine.sync('write-drain');
	return receipt.mutationId;
}

async function acceptedSale() {
	await push();
	expect(server.applied.has(uuid)).toBe(true);
	// The fake write acknowledgement carries only the UUID meta. Take the cash on the till after it.
	const order = (await resident())!;
	await order.incrementalPatch({ payload: { ...order.payload, ...payload } });
}

async function copy(paid: boolean, stamped = true) {
	const order = (await resident())!;
	const meta_data = payload.meta_data.filter(
		({ key }) => (paid || key !== '_wcpos_payments') && (stamped || key !== '_wcpos_session')
	);
	await order.incrementalPatch({ payload: { ...order.payload, ...payload, meta_data } });
}

async function cycle(now?: number) {
	await drain();
	for (const session of await findHeldCloses(storeDB, now)) {
		await closeRegister(ctx, session.id, { counted: { ...session.counted } as { cash: string } });
	}
	await drain();
}

async function close(id = 's1', listed = id === 's1') {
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
	const counted = { cash: id === 's1' ? '101.09' : '100.00' };
	const { closure } = await closeRegister(ctx, id, {
		counted,
		note: 'Drawer count',
		denominations: [{ value: '100', pieces: 1 }],
	});
	expect(closure.order_ids).toEqual(listed ? [uuid] : []);
	return closure;
}

async function held(id = 's1') {
	await drain();
	expect(posts).toEqual([]);
	expect(await storeDB.closures.findOne(id).exec()).toMatchObject({
		sync_status: 'pending',
		synced_rows_at: null,
	});
}

async function sent(outcome: 'right' | 'over') {
	await cycle();
	expect(posts).toEqual(['s1']);
	expect(bodies[0].till_expected.cash).toBe(outcome === 'right' ? '101.0900' : '100.0000');
	expect(bodies[0].breakdowns.transaction_count).toBe(outcome === 'right' ? 1 : 0);
	expect(await storeDB.closures.findOne('s1').exec()).toMatchObject({
		sync_status: 'synced',
		period_sales_total: outcome === 'right' ? '1.0900' : '0.0000',
		expected: { cash: outcome === 'right' ? '101.0900' : '100.0000' },
		variance: { cash: outcome === 'right' ? '0.0000' : '1.0900' },
	});
}

async function refused(operation: 'create' | 'update' = 'create') {
	server.script(() => ({ kind: 'invalid_param' }));
	const mutationId = await push(operation);
	expect(await ctx.engine.conflicts()).toMatchObject([{ mutationId, status: 'rejected' }]);
	const order = await resident();
	expect(order).not.toBeNull();
	expect(hasPendingLocalWork(order)).toBe(false);
	await close();
	await held();
	return mutationId;
}

async function resend(id: string) {
	server.script(() => undefined);
	await ctx.engine.resolveConflict(id, 'requeue-rebuilt');
	await ctx.engine.sync('write-drain');
	expect(server.applied.has(uuid)).toBe(true);
	await copy(answered);
}

async function claim(id = payment.id, sessionId: string | null = 's1') {
	const route = { orderUuid: uuid, kind: 'record', target: null, rowId: id } as const;
	await claimRoute(storeDB, route, 'till', {
		orderUuid: uuid,
		kind: 'record',
		path: 'orders/500/payments',
		target: null,
		id,
		body: { payment: { ...payment, id, session_id: sessionId } },
		approval: { total: '1.09', currency: 'USD' },
		sentAt: null,
		sentRevision: null,
		scope: ctx.engine.active()!.scopeId,
	});
}

async function unanswered(offline = false, sessionId: string | null = 's1') {
	answered = false;
	await claim(payment.id, sessionId);
	if (offline) await deferEntry(storeDB, uuid, payment.id, 'till');
	else await markSent(storeDB, uuid, payment.id, 'r1', 'till');
}

async function waitingForPayment(offline = false) {
	await acceptedSale();
	await unanswered(offline);
	await close();
	await held();
}

async function answer(id = payment.id, stamped = true) {
	await copy(true, stamped);
	await settleCommand(storeDB, uuid, id);
	answered = true;
}

it('H1: a refused create still on the till holds across drains', async () => {
	await refused();
	await held();
});

it('H2: sending the refused sale again releases the closure', async () => {
	await resend(await refused());
	await sent('right');
});

it('H3: discarding a refused create removes the sale and leaves the drawer over', async () => {
	const id = await refused();
	await ctx.engine.resolveConflict(id, 'discard');
	expect(await resident()).toBeNull();
	await sent('over');
});

it('H4: discarding a refused edit keeps the sale the store already has', async () => {
	const id = await refused('update');
	await ctx.engine.resolveConflict(id, 'discard');
	expect(await resident()).not.toBeNull();
	await sent('right');
});

it('H5: accepting the rebuilt order still leaves its payment to answer', async () => {
	const id = await refused();
	await unanswered();
	await resend(id);
	await held();
	await answer();
	await sent('right');
});

it('H6: a dispatched payment without an answer holds until it settles', async () => {
	await waitingForPayment();
	await answer();
	await sent('right');
});

it('H7: a payment deferred offline holds until it settles', async () => {
	await waitingForPayment(true);
	await answer();
	await sent('right');
});

it('D1: the held closure includes cash taken offline before the store answers', async () => {
	await waitingForPayment(true);
	const closure = (await storeDB.closures.findOne('s1').exec())!;
	expect(closure.till_expected).toEqual({ cash: '101.0900' });
	expect(closure.variance).toEqual({ cash: '0.0000' });
	await answer();
	await sent('right');
});

it('D2: the held closure excludes online cash until the store answers', async () => {
	await acceptedSale();
	await copy(false);
	await unanswered(false);
	await close();
	await held();
	const closure = (await storeDB.closures.findOne('s1').exec())!;
	expect(closure.till_expected).toEqual({ cash: '100.0000' });
	expect(closure.variance).toEqual({ cash: '1.0900' });
	await answer();
	await sent('right');
});

it('H8: a definitive payment refusal releases the closure with the drawer over', async () => {
	await waitingForPayment();
	await copy(false);
	await settleCommand(storeDB, uuid, payment.id);
	await sent('over');
});

it('H9: removing the order from the till releases its unanswered payment hold', async () => {
	await waitingForPayment();
	await (await resident())!.remove();
	await sent('over');
});

it('H10: a claimed payment that never left the till does not hold', async () => {
	await acceptedSale();
	await claim();
	await close();
	await sent('right');
});

it('H11: a 503 leaves the write pending and the order marked until retry succeeds', async () => {
	unavailable = true;
	const mutationId = await push();
	expect(await harness.collection('recordMutations').findOne(mutationId).exec()).toMatchObject({
		status: 'pending',
		attempts: 1,
	});
	expect(hasPendingLocalWork(await resident())).toBe(true);
	expect(server.applied.has(uuid)).toBe(false);
	await close();
	await held();
	unavailable = false;
	harness.clock.advance(120_000);
	await ctx.engine.sync('write-drain');
	expect(server.applied.has(uuid)).toBe(true);
	await copy(true);
	await sent('right');
});

it('H12: a later empty closure waits and both send once in register order', async () => {
	const id = await refused();
	await close('s2');
	await held('s2');
	await held();
	await resend(id);
	await cycle();
	expect(posts).toEqual(['s1', 's2']);
	expect(bodies[0].till_expected.cash).toBe('101.0900');
	expect(bodies[1].till_expected.cash).toBe('100.0000');
});

it('H13: settling just one of two payments on the same order leaves a hold', async () => {
	await acceptedSale();
	await unanswered();
	await claim('cash-2');
	await markSent(storeDB, uuid, 'cash-2', 'r1', 'till');
	await settleCommand(storeDB, uuid, payment.id);
	await close();
	await held();
	await answer('cash-2');
	await sent('right');
});

const taskId42 = 'orders:ids:42:on-demand';
const order42Task = {
	stateKey: schedulerTaskStateKey(taskId42),
	taskId: taskId42,
	requirementId: 'orders.targeted.42',
	collectionName: 'orders',
	queryKey: 'orders:ids:42',
	documentIds: ['woo-order:42'],
	remoteIds: ['42'],
	limit: 100,
	priority: 1000,
	mode: 'on-demand',
	status: 'queued',
	ownerId: null,
	claimedUntilMs: null,
	attempt: 0,
	retryAfterMs: null,
	schemaVersion: 0,
};

it.each([
	{ id: 'H14', waiting: null },
	{ id: 'H17', waiting: 'queued' },
	{ id: 'H17', waiting: 'failed' },
])(
	'$id: discard holds until the store copy arrives (fetch already waiting at 500: $waiting)',
	async ({ waiting }) => {
		if (waiting) {
			const now = harness.clock.now();
			await harness.collection('schedulerTaskStates').insert({
				...order42Task,
				status: waiting,
				priority: 500,
				attempt: waiting === 'failed' ? 1 : 0,
				retryAfterMs: waiting === 'failed' ? now + 30_000 : null,
				updatedAtMs: now,
			});
		}
		const id = await refused('update');
		await copy(false);
		pullFails = true;
		await ctx.engine.resolveConflict(id, 'discard');
		const order = await resident();
		expect(order).not.toBeNull();
		expect(hasPendingLocalWork(order)).toBe(false);
		expect(await ctx.engine.conflicts()).toEqual([]);
		await cycle();
		expect(posts).toEqual([]);
		const closure = await storeDB.closures.findOne('s1').exec();
		expect(closureIncomplete(closure)).toMatchObject({ reason: 'sale', tries: 0 });
		pullFails = false;
		harness.clock.advance(60_000);
		await ctx.engine.sync('scheduler-drain');
		await sent('right');
		postedSale();
	}
);

it.each(['recordMutations', 'schedulerTaskStates'])(
	'H15: an unreadable %s holds the closure until it can be read',
	async (name) => {
		await acceptedSale();
		const find = jest.spyOn(harness.collection(name), 'find').mockImplementation(() => {
			throw new Error('unreadable');
		});
		const closure = await close();
		await cycle();
		expect(posts).toEqual([]);
		expect(closureIncomplete(closure.getLatest())?.reason).toBe('sale');
		find.mockRestore();
		await sent('right');
	}
);

it('H16: a pending fetch for another order does not hold this closure', async () => {
	await acceptedSale();
	const taskId = 'orders:ids:99';
	await harness.collection('schedulerTaskStates').insert({
		stateKey: schedulerTaskStateKey(taskId),
		taskId,
		requirementId: taskId,
		collectionName: 'orders',
		queryKey: taskId,
		remoteIds: ['99'],
		limit: 1,
		priority: 1000,
		mode: 'on-demand',
		status: 'queued',
		ownerId: null,
		claimedUntilMs: null,
		attempt: 0,
		retryAfterMs: null,
		updatedAtMs: harness.clock.now(),
		schemaVersion: 0,
	});
	await close();
	await sent('right');
});

it('H18: a discard finishing during the queue read leaves a visible repull', async () => {
	await acceptedSale();
	const queue = harness.collection('recordMutations');
	const query = queue.find();
	jest.spyOn(query, 'exec').mockImplementationOnce(async () => {
		// Let any parallel ledger read finish before the discard seeds its task.
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await harness.collection('schedulerTaskStates').insert({
			...order42Task,
			updatedAtMs: harness.clock.now(),
		});
		return [];
	});
	jest.spyOn(queue, 'find').mockReturnValueOnce(query);

	const { queued, repulls } = await readOrderWaits(ctx.engine.active()!.database, storeDB);
	expect(queued).toEqual(new Set());
	expect(repulls).toContain('42');
});

async function lostPayment(stamped = true) {
	await acceptedSale();
	await unanswered();
	await copy(false, stamped);
	const closure = await close();
	expect(closureIncomplete(closure)).toMatchObject({ reason: 'payment', final: false, tries: 0 });
	await held();
	return closure;
}

function postedSale() {
	expect(bodies).toHaveLength(1);
	expect(bodies[0]).toMatchObject({
		till_expected: { cash: '101.0900' },
		breakdowns: {
			transaction_count: 1,
			payment_methods: { cash: { sales: '1.0900' } },
			tax_rates: { 1: { tax: '0.1000' } },
		},
	});
	expect(bodies[0].breakdowns).not.toHaveProperty('incomplete');
}

it('R1: restores the cash and tax before sending a closure that lost its payment', async () => {
	await lostPayment();
	await answer();
	await sent('right');
	postedSale();
});

it('R2: a definitive refusal leaves no payment in the posted figures', async () => {
	await lostPayment();
	await settleCommand(storeDB, uuid, payment.id);
	await sent('over');
	expect(bodies[0].till_expected.cash).toBe('100.0000');
	expect(bodies[0].breakdowns.transaction_count).toBe(0);
	expect(bodies[0].breakdowns.payment_methods).toEqual({});
});

it('R3: eight cycles cannot spend a try or change the waiting closure', async () => {
	const closure = await lostPayment();
	const before = closure.toJSON();
	const get = jest.spyOn(ctx.http, 'get');
	for (let i = 0; i < 8; i++) {
		await cycle();
		expect(posts).toEqual([]);
		expect(closure.getLatest().toJSON()).toEqual(before);
		expect(closureIncomplete(closure.getLatest())?.tries).toBe(0);
	}
	expect(get).not.toHaveBeenCalled();
});

it('R4: recomputing again after a restart counts the sale only once', async () => {
	await lostPayment();
	await answer();
	const count = { counted: { cash: '101.09' } };
	const first = (await closeRegister(ctx, 's1', count)).closure;
	const second = (await closeRegister({ ...ctx }, 's1', count)).closure;
	expect(second).toMatchObject({
		till_expected: first.till_expected,
		breakdowns: first.breakdowns,
		period_sales_total: first.period_sales_total,
		perpetual_sales_total: first.perpetual_sales_total,
		perpetual_refunds_total: first.perpetual_refunds_total,
	});
	await sent('right');
	postedSale();
	expect(bodies[0].perpetual_sales_total).toBe(first.perpetual_sales_total);
});

it('R5: release preserves the identity, times, print history, float and recorded count', async () => {
	const closure = await lostPayment();
	const before = await closure.incrementalPatch({
		printed_at: new Date().toISOString(),
		print_count: 2,
	});
	const session = (await storeDB.register_sessions.findOne('s1').exec())!;
	await answer();
	await sent('right');
	const after = before.getLatest();
	for (const key of [
		'id',
		'number',
		'counted',
		'opened_at',
		'closed_at',
		'print_count',
		'printed_at',
	] as const)
		expect(after[key]).toEqual(before[key]);
	for (const key of ['opening_float', 'variance_note', 'denominations'])
		expect(after.breakdowns[key]).toEqual(before.breakdowns[key]);
	expect(session.getLatest().count_note).toBe(session.count_note);
	expect(session.getLatest().count_denominations).toEqual(session.count_denominations);
});

it('R6: sending a refused create again recomputes the sale', async () => {
	const id = await refused();
	const closure = (await storeDB.closures.findOne('s1').exec())!;
	expect(closureIncomplete(closure)?.reason).toBe('sale');
	await resend(id);
	await sent('right');
	postedSale();
});

it.each(['payment', 'sale'])(
	'R7: a late %s wait invalidates the receipt before sending',
	async (reason) => {
		await acceptedSale();
		const closure = await close();
		expect(closureIncomplete(closure)).toBeNull();
		await closure.incrementalPatch({ receipt_snapshot: 'old' });
		if (reason === 'payment') {
			await unanswered();
			await copy(false);
		} else {
			server.script(() => ({ kind: 'invalid_param' }));
			await ctx.engine.write({
				collection: 'orders',
				operation: 'update',
				recordId: uuid,
				payload,
			});
			await ctx.engine.sync('write-drain');
			expect(await ctx.engine.conflicts()).toMatchObject([{ status: 'rejected' }]);
		}
		await held();
		expect(closureIncomplete(closure.getLatest())?.reason).toBe(reason);
		expect(closure.getLatest().receipt_snapshot).toBeUndefined();
		if (reason === 'payment') {
			await answer();
			await sent('right');
			postedSale();
		}
	}
);

it('R8: a sale wait changes to a payment wait before release', async () => {
	const id = await refused();
	const closure = (await storeDB.closures.findOne('s1').exec())!;
	expect(closureIncomplete(closure)?.reason).toBe('sale');
	await unanswered();
	await resend(id);
	await cycle();
	expect(posts).toEqual([]);
	expect(closureIncomplete(closure.getLatest())).toMatchObject({ reason: 'payment', tries: 0 });
	await answer();
	await sent('right');
	postedSale();
});

it('R9: release corrects the later closure before either post', async () => {
	await lostPayment();
	const later = await close('s2');
	await cycle();
	expect(posts).toEqual([]);
	await answer();
	await cycle();
	await cycle();
	expect(posts).toEqual(['s1', 's2']);
	expect(Number(bodies[1].perpetual_sales_total)).toBeCloseTo(
		Number(later.perpetual_sales_total) + 1.09,
		4
	);
});

it('R10: an answer during the session read leaves a wait for one more cycle', async () => {
	await acceptedSale();
	await unanswered();
	await copy(false);
	jest.spyOn(ctx.http, 'get').mockImplementationOnce(async () => {
		await answer();
		return { data: {} };
	});
	const closure = await close();
	expect(closureIncomplete(closure)?.reason).toBe('payment');
	await sent('right');
	postedSale();
});

it('R11: the journal lists an unstamped order paid here until its row returns', async () => {
	const closure = await lostPayment(false);
	expect(closure.order_ids).toEqual([uuid]);
	await answer(payment.id, false);
	await sent('right');
	postedSale();
});

it('R12: an unstamped order drops out after a definitive refusal', async () => {
	const closure = await lostPayment(false);
	await settleCommand(storeDB, uuid, payment.id);
	await sent('over');
	expect(closure.getLatest().order_ids).toEqual([]);
	expect(bodies[0].breakdowns.transaction_count).toBe(0);
});

it('R13: the stamp, row and journal list the same order once', async () => {
	await acceptedSale();
	await unanswered();
	expect((await close()).order_ids).toEqual([uuid]);
});

it.each([null, 's0'])(
	'R14: a journal row for %s does not list an unstamped order',
	async (sessionId) => {
		await acceptedSale();
		await unanswered(false, sessionId);
		await copy(false, false);
		const closure = await close('s1', false);
		expect(closure.order_ids).toEqual([]);
		expect(closureIncomplete(closure)).toBeNull();
	}
);

it('R15: a listing failure on release spends the first try and keeps the closure held', async () => {
	const closure = await lostPayment();
	await answer();
	jest.spyOn(ctx.http, 'get').mockRejectedValueOnce(new Error('offline'));
	await cycle();
	expect(posts).toEqual([]);
	const mark = closureIncomplete(closure.getLatest());
	expect(mark).toMatchObject({ reason: 'no_answer', tries: 1 });
	await cycle(Date.parse(mark!.next_try_at!));
	await sent('right');
	postedSale();
});

it.each(['intent', 'submit'] as const)(
	'R16: an unanswered %s holds an unstamped order until its payment returns',
	async (kind) => {
		await acceptedSale();
		await copy(false, false);
		answered = false;
		const target = kind === 'intent' ? payment.id : 'cod';
		const route = { orderUuid: uuid, kind, target, rowId: null };
		await claimRoute(storeDB, route, 'till', {
			orderUuid: uuid,
			kind,
			target,
			path:
				kind === 'intent'
					? `orders/500/payments/${target}/intent`
					: `orders/500/payment-methods/${target}/submit`,
			id: 'command-1',
			body: kind === 'intent' ? { payment } : { provenance: { session_id: 's1' } },
			approval: { total: '1.09', currency: 'USD' },
			sentAt: null,
			sentRevision: null,
			scope: ctx.engine.active()!.scopeId,
		});
		await markSent(storeDB, uuid, 'command-1', 'r1', 'till');
		const closure = await close();
		expect(closure.order_ids).toEqual([uuid]);
		expect(closureIncomplete(closure)?.reason).toBe('payment');
		await held();
		await answer('command-1', false);
		await sent('right');
		postedSale();
	}
);

it('R17: changing the wait from sale to payment drops the earlier receipt', async () => {
	const id = await refused();
	const closure = (await storeDB.closures.findOne('s1').exec())!;
	expect(closureIncomplete(closure)?.reason).toBe('sale');
	await closure.incrementalPatch({ receipt_snapshot: 'old' });
	await unanswered();
	await resend(id);
	const result = await closeRegister(ctx, 's1', { counted: { cash: closure.counted.cash } });
	expect(closureIncomplete(result.closure)?.reason).toBe('payment');
	expect(result.closure.receipt_snapshot).toBeUndefined();
});

it.each([true, false])(
	'R18: a payment becomes unanswered during the session read (stamped %s)',
	async (stamped) => {
		await acceptedSale();
		await copy(false, stamped);
		jest.spyOn(ctx.http, 'get').mockImplementationOnce(async () => {
			await unanswered();
			return { data: {} };
		});
		const closure = await close();
		expect(closure.order_ids).toEqual([uuid]);
		expect(closureIncomplete(closure)?.reason).toBe('payment');
		await held();
		await answer(payment.id, stamped);
		await sent('right');
		postedSale();
	}
);

it('R19: an answer during the session read keeps an unstamped order listed', async () => {
	await acceptedSale();
	await unanswered();
	await copy(false, false);
	jest.spyOn(ctx.http, 'get').mockImplementationOnce(async () => {
		await answer(payment.id, false);
		return { data: {} };
	});
	const closure = await close();
	expect(closure.order_ids).toEqual([uuid]);
	expect(closureIncomplete(closure)?.reason).toBe('payment');
	await sent('right');
	postedSale();
});

it('R20: an unanswered payment on an order removed before close does not hold', async () => {
	await acceptedSale();
	await unanswered();
	await (await resident())!.remove();
	const closure = await close('s1', false);
	expect(closure.order_ids).toEqual([]);
	expect(closureIncomplete(closure)).toBeNull();
});

function refusal() {
	return Object.assign(new Error('refused'), {
		response: { status: 409, data: { code: 'wcpos_invalid_transition', data: { status: 409 } } },
	});
}

it('R21: a refused payment holds until the refresh takes its row off the till', async () => {
	await acceptedSale();
	await unanswered(true);
	const closure = await close();
	await held();
	const readopt = jest.spyOn(ctx.engine.orderRevision, 'readopt').mockResolvedValue(false);
	const post = jest.fn().mockRejectedValue(refusal());
	const runtime = { engine: ctx.engine } as unknown as QueryRuntime;
	const recovered = await recoverMoneyCommands(runtime, storeDB, { post });
	expect(post).toHaveBeenCalledTimes(1);
	expect(recovered).toMatchObject([{ refused: { code: 'wcpos_invalid_transition' } }]);
	for (let i = 0; i < 3; i++) {
		await recoverMoneyCommands(runtime, storeDB, { post });
		await cycle();
		expect({
			posts,
			sales: bodies[0]?.breakdowns.transaction_count,
			till: bodies[0]?.till_expected,
		}).toEqual({ posts: [], sales: undefined, till: undefined });
		expect(post).toHaveBeenCalledTimes(1);
		expect(closureIncomplete(closure.getLatest())?.tries).toBe(0);
	}
	readopt.mockImplementation(async () => {
		await copy(false);
		return true;
	});
	expect(await recoverMoneyCommands(runtime, storeDB, { post })).toEqual([]);
	expect(post).toHaveBeenCalledTimes(1);
	await sent('over');
	expect(bodies[0].till_expected.cash).toBe('100.0000');
	expect(bodies[0].breakdowns.transaction_count).toBe(0);
});
