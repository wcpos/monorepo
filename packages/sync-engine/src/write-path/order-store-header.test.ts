/**
 * A store-side edit to an order's note, customer or addresses survives the till's saves (owner's
 * word 2026-12-29, amending the 2026-08-14 ruling). Live: orders 392327 and 392303 on dev-pro,
 * a customer note set in wp-admin while the till held an offline payment was blanked by the
 * till's whole-order re-push after a 409.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';

import type { MetaDataEntry } from '@wcpos/sync-core';
import { createFakeWriteServer } from '@wcpos/sync-core/testing';

import { writeFacetFor } from '../collections/collection-descriptors';
import { materializeLocalOnly } from '../materialization/record-materialization';
import {
	createEngineHarness,
	memoryEngineStorage,
	remoteId,
	scriptedConnectivity,
} from '../testing';
import { EngineOrderRepository } from './engine-order-repository';
import { storeHeader, withoutStoreHeader } from './order-store-header';
import { tillAggregateFor } from './order-till-aggregate';

setPremiumFlag();
const UUID = '00000000-0000-4000-8000-000000392327';
const WOO_ID = 392327;
const uuidMeta = { key: '_woocommerce_pos_uuid', value: UUID };
const offlineCash = { id: 'cash-4', amount: '4.00', status: 'captured', recorded_offline: true };
type Order = Record<string, unknown> & {
	line_items: Record<string, unknown>[];
	billing: Record<string, unknown>;
	meta_data: MetaDataEntry[];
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
	billing: { first_name: 'Ann', phone: '0400 000 000', address_1: '1 Old St', email: '' },
	shipping: { first_name: 'Ann' },
	line_items: [line(11, 1)],
	meta_data: [uuidMeta],
});
const ledgerIds = (order: Order) =>
	(
		order.meta_data.find(({ key }) => key === '_wcpos_payments')?.value as
			{ payments: { id: string }[] } | undefined
	)?.payments.map(({ id }) => id) ?? [];

afterEach(() => createEngineHarness.disposeTrackedEngines());

async function tillWithAckedOrder() {
	const server = createFakeWriteServer();
	// The store is at r2: the till's r1 push meets the scripted 409, its re-push lands.
	server.seed(UUID, { id: WOO_ID, revision: 'sha256:r2' });
	const connectivity = scriptedConnectivity('offline');
	/** Runs once, while the first push is in flight (a save that queues behind it). */
	let duringPush: (() => Promise<void>) | undefined;
	let failPush: number | undefined;
	const atPush: Order[] = [];
	const h = createEngineHarness({
		site: `https://header-${Math.random()}.test`,
		storage: memoryEngineStorage(),
		mode: 'manual',
		connectivitySignal: connectivity.signal,
		routes: { '/changes/config-fingerprint': { fingerprints: {} } },
		ports: { unansweredOfflinePayments: (uuid) => (uuid === UUID ? new Set(['cash-4']) : null) },
		awaitReady: false,
		fetch: async (url, init) => {
			if (url.includes('/push/')) {
				atPush.push(await resident());
				const hook = duringPush;
				duringPush = undefined;
				await hook?.();
				if (atPush.length === failPush) throw new TypeError('Failed to fetch');
			}
			return server.fetch(url, init as never);
		},
	});
	await h.engine.ready;
	const database = h.engine.active()!.database;
	const orders = database.collections.orders;
	await orders.insert({
		...{ posUserId: '', posStoreId: '', uuid: UUID, remoteId: remoteId(WOO_ID) },
		...{ remoteKey: String(remoteId(WOO_ID)), number: String(WOO_ID), status: 'pos-open' },
		...{ dateCreatedGmt: '2026-12-28T16:46:00', total: '5.00', customerId: 0 },
		payload: acked(),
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
	const paySave = async (edit: (payload: Order) => void = () => {}) => {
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
	const reconnect = async (store: Order, options: { drains?: number; failPush?: number } = {}) => {
		server.seed(UUID, { id: WOO_ID, revision: 'sha256:r2', payload: store });
		server.script(() =>
			server.received.length === 1
				? { kind: 'conflict', current: store, currentRevision: 'sha256:r2' }
				: undefined
		);
		failPush = options.failPush;
		connectivity.set('online');
		for (let drain = 0; drain < (options.drains ?? 1); drain += 1) {
			await h.engine.sync('write-drain');
			h.clock.advance(5 * 60_000); // past a failed push's backoff
		}
		expect(h.ofType('queue.write.conflict-transition')).toEqual([]);
		return server.received.map((envelope) => envelope.payload as Order);
	};
	const whileFirstPushWaits = (save: () => Promise<void>) => {
		duringPush = save;
	};
	/** A checkout snapshot of the store's copy that withholds contact keys (adopted, r1b). */
	const adoptSnapshot = async (order: Order) => {
		const { storedDocument } = materializeLocalOnly({
			...order,
			_rxdb_revision: 'sha256:r1b',
		} as never);
		await new EngineOrderRepository(database.collections as never).upsertMany([storedDocument], {
			source: 'snapshot',
		});
	};
	return { h, stored, resident, paySave, reconnect, whileFirstPushWaits, atPush, adoptSnapshot };
}

describe("an order push leaves the store's note, customer and addresses alone", () => {
	it("the live case: the store's note survives the 409 re-push of an offline payment's save", async () => {
		const { resident, paySave, reconnect, atPush } = await tillWithAckedOrder();
		await paySave((order) => {
			order.line_items[0].quantity = 2;
			order.meta_data.push({
				key: '_wcpos_payments',
				value: { schema: 1, payments: [offlineCash] },
			});
		});
		const store = {
			...acked(),
			customer_note: 'Leave at door',
			billing: { ...acked().billing, phone: '0499 999 999' },
		};

		const pushes = await reconnect(store);

		expect(pushes).toHaveLength(2);
		for (const body of pushes) {
			expect(body).not.toHaveProperty('customer_note');
			expect(body).not.toHaveProperty('billing');
			expect(body.line_items).toEqual([expect.objectContaining({ id: 11, quantity: 2 })]);
		}
		expect(atPush.map(ledgerIds)).toEqual([['cash-4'], ['cash-4']]);
		const after = await resident();
		expect(after.customer_note).toBe('Leave at door');
		expect(after.billing).toMatchObject({ phone: '0499 999 999' });
		expect(ledgerIds(after)).toEqual(['cash-4']);
	});

	it('a second full-order save queued behind the first leaves the note alone too', async () => {
		const { resident, paySave, reconnect, whileFirstPushWaits } = await tillWithAckedOrder();
		await paySave((order) => {
			order.line_items[0].quantity = 2;
		});
		whileFirstPushWaits(() =>
			paySave((order) => {
				order.line_items[0].quantity = 3;
			})
		);

		const pushes = await reconnect({ ...acked(), customer_note: 'Leave at door' }, { drains: 2 });

		expect(pushes).toHaveLength(3);
		for (const body of pushes) expect(body).not.toHaveProperty('customer_note');
		expect(pushes[2].line_items).toEqual([expect.objectContaining({ id: 11, quantity: 3 })]);
		expect((await resident()).customer_note).toBe('Leave at door');
	});

	// CodeRabbit on #4427: a save queued behind an acknowledged one is compared with what that
	// one sent, so the cashier's revert to the old value still reaches the store.
	it('a later save that reverts the note, customer and phone to the adopted values sends them', async () => {
		const { paySave, reconnect, whileFirstPushWaits } = await tillWithAckedOrder();
		await paySave((order) => {
			order.customer_note = 'Till note';
			order.customer_id = 7;
			order.billing.phone = '0411 111 111';
		});
		whileFirstPushWaits(() =>
			paySave((order) => {
				order.customer_note = '';
				order.customer_id = 0;
				order.billing.phone = '0400 000 000';
			})
		);

		const pushes = await reconnect(acked(), { drains: 2 });

		expect(pushes).toHaveLength(3);
		expect(pushes[1]).toMatchObject({
			customer_note: 'Till note',
			customer_id: 7,
			billing: { phone: '0411 111 111' },
		});
		expect(pushes[2]).toMatchObject({
			customer_note: '',
			customer_id: 0,
			billing: { phone: '0400 000 000' },
		});
	});

	it('a note the till edited is sent, and the overwrite log names only it', async () => {
		const { h, paySave, reconnect } = await tillWithAckedOrder();
		await paySave((order) => {
			order.customer_note = 'Till note';
		});
		const store = {
			...acked(),
			customer_note: 'Leave at door',
			billing: { ...acked().billing, phone: '0499 999 999' },
		};

		const [, second] = await reconnect(store);

		expect(second.customer_note).toBe('Till note');
		expect(second).not.toHaveProperty('billing');
		expect(h.ofType('queue.write.conflict-overwrote-server')).toEqual([
			expect.objectContaining({
				fields: expect.objectContaining({ overwrittenFields: ['customer_note'] }),
			}),
		]);
	});

	it('a customer the store set is kept, and the promoted column follows after the ack', async () => {
		const { stored, paySave, reconnect } = await tillWithAckedOrder();
		await paySave((order) => {
			order.line_items[0].quantity = 2;
		});

		const [, second] = await reconnect({ ...acked(), customer_id: 42 });

		expect(second).not.toHaveProperty('customer_id');
		expect(await stored()).toMatchObject({ customerId: 42, payload: { customer_id: 42 } });
	});

	it('a re-push interrupted between drains is sent again without the untouched note', async () => {
		const { resident, paySave, reconnect } = await tillWithAckedOrder();
		await paySave((order) => {
			order.line_items[0].quantity = 2;
		});

		const pushes = await reconnect(
			{ ...acked(), customer_note: 'Leave at door' },
			{ drains: 2, failPush: 2 }
		);

		expect(pushes).toHaveLength(2); // the failed re-push never reached the store
		for (const body of pushes) expect(body).not.toHaveProperty('customer_note');
		expect((await resident()).customer_note).toBe('Leave at door');
	});

	// Greptile on #4427: a snapshot that withholds contact keys leaves the till's own values for
	// them; those keys go as before, and the keys the store did send are compared one by one.
	it("after a snapshot withholding contact keys, the store's newer phone survives", async () => {
		const { resident, paySave, reconnect, adoptSnapshot } = await tillWithAckedOrder();
		await adoptSnapshot({
			...acked(),
			total: '5.50',
			billing: { first_name: 'Ann', phone: '0400 000 000' },
		});
		expect((await resident()).billing).toMatchObject({ address_1: '1 Old St' });
		await paySave((order) => {
			order.line_items[0].quantity = 2;
		});

		const pushes = await reconnect({
			...acked(),
			billing: { ...acked().billing, phone: '0499 999 999' },
		});

		expect(pushes).toHaveLength(2);
		// Only the key the snapshot withheld is sent, as before; the phone is left to the store.
		for (const body of pushes) expect(body.billing).toEqual({ address_1: '1 Old St' });
	});

	it('pins current behaviour: line lists are sent as today, so a line added on the store is not kept', async () => {
		const { paySave, reconnect } = await tillWithAckedOrder();
		await paySave();

		const [, second] = await reconnect({ ...acked(), line_items: [line(11, 1), line(12, 1)] });

		expect(second.line_items).toEqual([expect.objectContaining({ id: 11, quantity: 1 })]);
	});
});

describe('withoutStoreHeader', () => {
	const header = storeHeader(acked());

	it("leaves line arrays alone, so the till's money expectation is the same", () => {
		const row = { ...acked(), line_items: [line(11, 2)] };
		const body = withoutStoreHeader(row, header);
		expect(body).not.toHaveProperty('customer_note');
		expect(body.line_items).toBe(row.line_items);
		expect(tillAggregateFor(body, row)).toEqual(tillAggregateFor(row, row));
		expect(tillAggregateFor(body, row)).not.toBeNull();
	});

	it('keeps an unchanged address when no line array is posted: the store recalculates as before', () => {
		const { line_items: _lines, ...row } = acked();
		const body = withoutStoreHeader(row, header);
		expect(body).toMatchObject({ billing: row.billing, shipping: row.shipping });
		expect(body).not.toHaveProperty('customer_note');
		expect(body).not.toHaveProperty('customer_id');
	});

	it('changes nothing for an order adopted before this build (no baseline)', () => {
		const row = acked();
		expect(withoutStoreHeader(row, undefined)).toBe(row);
	});
});
