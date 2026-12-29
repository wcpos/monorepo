/**
 * An order 409 recovery keeps the store's value for every field the till did not edit (owner's
 * word 2026-12-29, amending the 2026-08-14 ruling). Live: orders 392327 and 392303 on dev-pro,
 * a customer note set in wp-admin while the till held an unsent change was blanked by the
 * automatic re-push of the till's whole order.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';

import { createFakeWriteServer } from '@wcpos/sync-core/testing';

import { writeFacetFor } from '../collections/collection-descriptors';
import {
	createEngineHarness,
	memoryEngineStorage,
	remoteId,
	scriptedConnectivity,
} from '../testing';
import { fieldPrints, rebaseOnStore } from './order-conflict-rebase';

setPremiumFlag();
const UUID = '00000000-0000-4000-8000-000000392327';
const WOO_ID = 392327;
const uuidMeta = { key: '_woocommerce_pos_uuid', value: UUID };
type Order = Record<string, unknown> & {
	line_items: Record<string, unknown>[];
	billing: Record<string, unknown>;
};
const line = (id: number, quantity: number) => ({
	id,
	product_id: id * 10,
	name: `Item ${id}`,
	quantity,
	subtotal: `${quantity * 5}.00`,
	total: `${quantity * 5}.00`,
	meta_data: [],
});
/** The store's whole copy, as the till last adopted it. */
const acked = (): Order => ({
	id: WOO_ID,
	status: 'pos-open',
	currency: 'AUD',
	total: '5.00',
	date_paid: null,
	payment_method: '',
	customer_id: 0,
	customer_note: '',
	billing: { first_name: 'Ann', phone: '0400 000 000', email: '' },
	line_items: [line(11, 1)],
	meta_data: [uuidMeta, { key: 'gift_wrap', value: 'no' }],
});

afterEach(() => createEngineHarness.disposeTrackedEngines());

/** `held`: the resident before the ack, when the till held intent the store's copy lacks. */
async function tillWithAckedOrder(held: Order = acked()) {
	const server = createFakeWriteServer();
	// The store is at r2: the till's r1 push meets the scripted 409, its re-push lands.
	server.seed(UUID, { id: WOO_ID, revision: 'sha256:r2' });
	const connectivity = scriptedConnectivity('offline');
	const h = createEngineHarness({
		site: `https://rebase-${Math.random()}.test`,
		storage: memoryEngineStorage(),
		mode: 'manual',
		connectivitySignal: connectivity.signal,
		routes: { '/changes/config-fingerprint': { fingerprints: {} } },
		awaitReady: false,
		fetch: async (url, init) => server.fetch(url, init as never),
	});
	await h.engine.ready;
	const database = h.engine.active()!.database;
	const orders = database.collections.orders;
	await orders.insert({
		...{ posUserId: '', posStoreId: '', uuid: UUID, remoteId: remoteId(WOO_ID) },
		...{ remoteKey: String(remoteId(WOO_ID)), number: String(WOO_ID), status: 'pos-open' },
		...{ dateCreatedGmt: '2026-12-28T16:46:00', total: '5.00', customerId: 0 },
		payload: held,
		sync: { revision: 'sha256:r0', partial: false, source: 'woo-rest' },
		local: { dirty: false, pendingMutationIds: [] },
	});
	// The till's last acknowledged save: the store's whole order adopted at r1.
	await writeFacetFor('orders')!.reconcile(database, {
		mutation: { mutationId: 'save-0', operation: 'update', recordId: UUID },
		recordId: UUID,
		remoteId: remoteId(WOO_ID),
		currentRevision: 'sha256:r1',
		document: acked(),
	} as never);
	const stored = async () =>
		(await orders.findOne(UUID).exec())!.toJSON() as { payload: Order; customerId: number };
	const resident = async () => (await stored()).payload;
	/** Offline: the cashier edits locally, then Pay saves the whole order (enqueueRecordWrite). */
	const paySave = async (edit: (payload: Order) => void) => {
		const doc = (await orders.findOne(UUID).exec())!;
		await doc.incrementalModify((data: Record<string, unknown>) => {
			const payload = structuredClone(data.payload) as Order;
			edit(payload);
			return { ...data, payload };
		});
		const { status: _status, ...payload } = await resident();
		await h.engine.write({
			collection: 'orders',
			operation: 'update',
			recordId: UUID,
			payload,
			explicit: true,
		});
	};
	/** The store moved meanwhile: the first push meets a 409 carrying its copy. */
	const reconnect = async (store: Order, conflicts = 1) => {
		server.seed(UUID, { id: WOO_ID, revision: 'sha256:r2', payload: store });
		server.script(() =>
			server.received.length <= conflicts
				? { kind: 'conflict', current: store, currentRevision: 'sha256:r2' }
				: undefined
		);
		connectivity.set('online');
		await h.engine.sync('write-drain');
		expect(server.received).toHaveLength(2);
		expect(h.ofType('queue.write.conflict-transition')).toHaveLength(conflicts - 1);
		return server.received.map((envelope) => envelope.payload as Order);
	};
	return { h, stored, resident, paySave, reconnect };
}

describe('an order 409 recovery keeps what the till did not edit', () => {
	it("the store's note and billing survive the till's offline line edit and Pay save", async () => {
		const { resident, paySave, reconnect } = await tillWithAckedOrder();
		await paySave((order) => {
			order.line_items[0].quantity = 2;
		});
		const store = {
			...acked(),
			customer_note: 'Leave at door',
			billing: { ...acked().billing, phone: '0499 999 999' },
		};

		const [first, second] = await reconnect(store);

		expect(first).toMatchObject({ customer_note: '', billing: { phone: '0400 000 000' } });
		expect(second).not.toHaveProperty('customer_note');
		expect(second).not.toHaveProperty('billing');
		expect(second.line_items).toEqual([expect.objectContaining({ id: 11, quantity: 2 })]);
		const after = await resident();
		expect(after.customer_note).toBe('Leave at door');
		expect(after.billing).toMatchObject({ first_name: 'Ann', phone: '0499 999 999' });
		expect(after.line_items).toEqual([expect.objectContaining({ id: 11, quantity: 2 })]);
	});

	it('a line added on the store survives when the till did not touch the lines', async () => {
		const { resident, paySave, reconnect } = await tillWithAckedOrder();
		await paySave((order) => {
			order.customer_note = 'Till note';
		});
		const store = { ...acked(), line_items: [line(11, 1), line(12, 1)] };

		const [, second] = await reconnect(store);

		expect(second).not.toHaveProperty('line_items');
		expect(second.customer_note).toBe('Till note');
		const after = await resident();
		expect(after.line_items.map((item) => item.id)).toEqual([11, 12]);
		expect(after.customer_note).toBe('Till note');
	});

	it("a field both changed keeps the till's value, and the warning names only it", async () => {
		const { h, resident, paySave, reconnect } = await tillWithAckedOrder();
		await paySave((order) => {
			order.customer_note = 'Till note';
		});
		const store = {
			...acked(),
			customer_note: 'Leave at door',
			billing: { ...acked().billing, phone: '0499 999 999' },
			meta_data: [uuidMeta, { key: 'gift_wrap', value: 'yes' }],
		};

		const [, second] = await reconnect(store);

		expect(second.customer_note).toBe('Till note');
		expect(second.meta_data).toEqual([uuidMeta]);
		expect(h.ofType('queue.write.conflict-overwrote-server')).toEqual([
			expect.objectContaining({
				fields: expect.objectContaining({ overwrittenFields: ['customer_note'] }),
			}),
		]);
		expect((await resident()).customer_note).toBe('Till note');
	});
});

// Codex on #4424: the baseline is the store's document, never the merge the till layers on it.
it('a line Undo restored while its deletion ack was in flight survives the next 409', async () => {
	const { resident, paySave, reconnect } = await tillWithAckedOrder({
		...acked(),
		line_items: [line(11, 1), line(12, 1)],
	});
	// The ack without line 12 keeps the restored line, minus its retired id.
	expect((await resident()).line_items).toEqual([
		expect.objectContaining({ id: 11 }),
		expect.not.objectContaining({ id: 12 }),
	]);
	await paySave(() => {});

	const [, second] = await reconnect({ ...acked(), customer_note: 'Leave at door' });

	expect(second.line_items).toHaveLength(2);
	expect(second).not.toHaveProperty('customer_note');
	expect((await resident()).line_items).toHaveLength(2);
});

it("a customer the store set moves the order's promoted column, even when the re-push parks", async () => {
	const { stored, paySave, reconnect } = await tillWithAckedOrder();
	await paySave((order) => {
		order.line_items[0].quantity = 2;
	});

	await reconnect({ ...acked(), customer_id: 42 }, 2);

	expect(await stored()).toMatchObject({ customerId: 42, payload: { customer_id: 42 } });
});

describe('rebaseOnStore', () => {
	it('keeps the whole row when the resident holds no prints (adopted before this rule)', () => {
		expect(
			rebaseOnStore({ payload: acked(), resident: acked(), prints: undefined, store: acked() })
		).toBeNull();
	});

	it("keeps a row's field the resident does not hold (queued without a local patch)", () => {
		const rebased = rebaseOnStore({
			payload: { id: WOO_ID, customer_note: 'queued only' },
			resident: acked(),
			prints: fieldPrints(acked()),
			store: { ...acked(), customer_note: 'store' },
		});
		expect(rebased?.payload).toEqual({ id: WOO_ID, customer_note: 'queued only' });
	});

	it("takes the store's value of a meta key the till left alone; protected keys stay", () => {
		const store = { ...acked(), meta_data: [uuidMeta, { key: 'gift_wrap', value: 'yes' }] };
		const rebased = rebaseOnStore({
			payload: acked(),
			resident: acked(),
			prints: fieldPrints(acked()),
			store,
		});
		expect(rebased?.payload.meta_data).toEqual([uuidMeta]);
		expect(rebased?.resident.meta_data).toEqual(store.meta_data);
		expect(rebased?.prints).toEqual(fieldPrints(store));
	});
});
