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
import { createEngineHarness, type EngineHarness } from '@wcpos/sync-engine/testing';

import { type CloseContext, closeRegister } from '../../src/register-session/close';
import { drainRegisterSessionQueue } from '../../src/register-session/queue';
import { remintRegister } from '../../src/register-session/register-document';
import {
	claimRoute,
	deferEntry,
	markSent,
	settleCommand,
} from '../../src/store-local/money-commands';
import { engineOrder } from '../../src/testing';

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
let answered: boolean;
let unavailable: boolean;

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
	answered = true;
	unavailable = false;
	server = createFakeWriteServer();
	harness = await createEngineHarness({
		connectivity: 'offline',
		fetch: async (url, init) =>
			unavailable && url.includes('/push/')
				? new Response('unavailable', { status: 503 })
				: server.fetch(url, init),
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
			get: async () => ({ data: {} }),
			post: async (url, body) => {
				if (url.startsWith('sessions/')) return { data: body };
				if (url !== 'closures') throw new Error(`Unexpected post to ${url}`);
				const row = body as ClosureRow;
				posts.push(row.session_id);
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
	const counted = { cash: id === 's1' ? '101.09' : '100.00' };
	const { closure } = await closeRegister(ctx, id, { counted });
	expect(closure.order_ids).toEqual(id === 's1' ? [uuid] : []);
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
	await drain();
	await drain();
	expect(posts).toEqual(['s1']);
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
}

async function claim(id = payment.id) {
	const route = { orderUuid: uuid, kind: 'record', target: null, rowId: id } as const;
	await claimRoute(storeDB, route, 'till', {
		orderUuid: uuid,
		kind: 'record',
		path: 'orders/500/payments',
		target: null,
		id,
		body: { payment: { ...payment, id } },
		approval: { total: '1.09', currency: 'USD' },
		sentAt: null,
		sentRevision: null,
		scope: ctx.engine.active()!.scopeId,
	});
}

async function unanswered(offline = false) {
	answered = false;
	await claim();
	if (offline) await deferEntry(storeDB, uuid, payment.id, 'till');
	else await markSent(storeDB, uuid, payment.id, 'r1', 'till');
}

async function waitingForPayment(offline = false) {
	await acceptedSale();
	await unanswered(offline);
	await close();
	await held();
}

async function answer(id = payment.id) {
	await settleCommand(storeDB, uuid, id);
	answered = true;
	await sent('right');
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
});

it('H6: a dispatched payment without an answer holds until it settles', async () => {
	await waitingForPayment();
	await answer();
});

it('H7: a payment deferred offline holds until it settles', async () => {
	await waitingForPayment(true);
	await answer();
});

it('H8: a definitive payment refusal releases the closure with the drawer over', async () => {
	await waitingForPayment();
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
	await sent('right');
});

it('H12: a later empty closure waits and both send once in register order', async () => {
	const id = await refused();
	await close('s2');
	await held('s2');
	await held();
	await resend(id);
	await drain();
	await drain();
	expect(posts).toEqual(['s1', 's2']);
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
});
