/**
 * The till's ledger keeps its own rows for offline payments the store has not answered (live,
 * dev-pro 2026-12-28): a reconnect's order push answer adopted the store's copy, which lacks the
 * $4 cash leg until its own command is answered; for ~0.5 s Remaining read $10.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';

import { type MetaDataEntry, withOrderColumns } from '@wcpos/sync-core';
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
import { mergeProtectedOrderMeta, readUnansweredOfflineWith } from './merge-protected-order-meta';

import type { RxdbSyncEngine } from '../create-rxdb-sync-engine';

setPremiumFlag();
const UUID = '00000000-0000-4000-8000-000000391159';
const row = (id: string, amount: string, offline = false) => ({
	id,
	amount,
	status: 'captured',
	recorded_offline: offline,
});
const ledger = (...rows: ReturnType<typeof row>[]): MetaDataEntry[] => [
	{ key: '_woocommerce_pos_uuid', value: UUID },
	{ key: '_wcpos_payments', value: { schema: 1, payments: rows } },
];
const ids = (meta: MetaDataEntry[]) =>
	(
		meta.find(({ key }) => key === '_wcpos_payments')?.value as { payments: { id: string }[] }
	).payments.map(({ id }) => id);
const offline = row('cash-4', '4.00', true);
const unanswered = (...paymentIds: string[]) =>
	readUnansweredOfflineWith((uuid) => (uuid === UUID ? new Set(paymentIds) : null));

afterEach(() => readUnansweredOfflineWith(undefined));

describe('the store copy replaces the ledger (pull, ack adoption)', () => {
	it.each(['server', 'read'] as const)('%s: an unanswered offline row stays', (source) => {
		unanswered('cash-4');
		expect(ids(mergeProtectedOrderMeta(ledger(offline), ledger(), source, UUID))).toEqual([
			'cash-4',
		]);
	});

	it('its answer arrives: the store row, once', () => {
		unanswered('cash-4');
		const answered = { ...offline, events: [] };
		const merged = mergeProtectedOrderMeta(ledger(offline), ledger(answered), 'read', UUID);
		expect(ids(merged)).toEqual(['cash-4']);
		expect(merged[1].value).toEqual({ schema: 1, payments: [answered] });
	});

	it('a refused payment (no longer unanswered in the journal) goes at the adoption', () => {
		unanswered();
		expect(ids(mergeProtectedOrderMeta(ledger(offline), ledger(), 'read', UUID))).toEqual([]);
	});

	it('keeps its original position, around another till payment that landed meanwhile', () => {
		unanswered('cash-4');
		const card = row('card-3', '3.00');
		const other = row('other-till', '2.00');
		const merged = mergeProtectedOrderMeta(
			ledger(card, offline),
			ledger(card, other),
			'read',
			UUID
		);
		expect(ids(merged)).toEqual(['card-3', 'cash-4', 'other-till']);
	});

	it('nothing is kept without the journal reader (session not started): as before', () => {
		expect(ids(mergeProtectedOrderMeta(ledger(offline), ledger(), 'read', UUID))).toEqual([]);
	});

	it('a mutation keeps the till ledger as it always did: this rule never runs for one', () => {
		const other = row('other-till', '2.00');
		expect(ids(mergeProtectedOrderMeta(ledger(offline), ledger(other), 'mutation', UUID))).toEqual([
			'cash-4',
		]);
	});
});

it('the 409 re-anchor and an ack that does not adopt (graftAckIdentity) keep it too', () => {
	unanswered('cash-4');
	const graft = writeFacetFor('orders')!.graftAckIdentity!;
	const source = { id: 391159, meta_data: ledger(), line_items: [] };
	const grafted = graft({ meta_data: ledger(offline) }, source, { orderUuid: UUID });
	expect(ids(grafted.meta_data as MetaDataEntry[])).toEqual(['cash-4']);
});

describe('through the engine writes', () => {
	let sequence = 0;
	afterEach(() => createEngineHarness.disposeTrackedEngines());
	const order = (meta: MetaDataEntry[]) =>
		materializeLocalOnly({
			id: 391159,
			status: 'pos-open',
			total: '10.00',
			meta_data: meta,
		} as never).storedDocument;
	async function resident() {
		const h = await createEngineHarness({
			site: 'https://ledger.test',
			identity: { site: 'https://ledger.test', storeId: 1, cashierId: `c-${++sequence}` },
			// The host's journal reader, through the engine port (create-app-engine wires the query's).
			ports: { unansweredOfflinePayments: (uuid) => (uuid === UUID ? new Set(['cash-4']) : null) },
		});
		const scope = await h.engine.whenActive();
		const orders = h.collection<ReturnType<typeof order>>('orders');
		await orders.insert(withOrderColumns(order(ledger(offline))));
		const read = async () =>
			(await orders.findOne(UUID).exec())!.toJSON().payload.meta_data as MetaDataEntry[];
		return { scope, read };
	}

	it('a pull with no pending mutation keeps the unanswered offline row', async () => {
		const { scope, read } = await resident();
		await new EngineOrderRepository(scope.database.collections as never).upsertMany(
			[order(ledger())],
			{ source: 'pull', requestedAt: Date.now() }
		);
		expect(ids(await read())).toEqual(['cash-4']);
	});

	it("the order push's ack adopting the store copy keeps it", async () => {
		const { scope, read } = await resident();
		await writeFacetFor('orders')!.reconcile(scope.database, {
			mutation: { mutationId: 'push-1', operation: 'update', recordId: UUID },
			recordId: UUID,
			remoteId: '391159' as never,
			currentRevision: 'sha256:r2',
			document: { id: 391159, status: 'pos-open', total: '10.00', meta_data: ledger() },
		} as never);
		expect(ids(await read())).toEqual(['cash-4']);
	});
});

// Codex on #4414: the drain's AUTOMATIC 409 recovery re-anchors the resident on the conflict
// document (`reconcileConflict`), then re-pushes; the row must survive every step.
it('an auto-recovered 409 and its re-push keep the unanswered offline row at every step', async () => {
	const server = createFakeWriteServer();
	server.seed(UUID, { id: 391159, revision: 'sha256:r1' });
	const connectivity = scriptedConnectivity('offline');
	const atPush: string[][] = [];
	let pushes = 0;
	let engine!: RxdbSyncEngine;
	const orders = () =>
		engine.active()!.database.collections.orders as unknown as {
			insert(doc: unknown): Promise<unknown>;
			findOne(id: string): {
				exec(): Promise<{ toJSON(): { payload: { meta_data: MetaDataEntry[] } } }>;
			};
		};
	const ledgerNow = async () =>
		ids((await orders().findOne(UUID).exec()).toJSON().payload.meta_data);
	engine = createEngineHarness({
		site: 'https://ledger-drain.test',
		identity: { site: 'https://ledger-drain.test', storeId: 1, cashierId: 'drain' },
		storage: memoryEngineStorage(),
		mode: 'manual',
		connectivitySignal: connectivity.signal,
		routes: { '/changes/config-fingerprint': { fingerprints: {} } },
		ports: { unansweredOfflinePayments: (uuid) => (uuid === UUID ? new Set(['cash-4']) : null) },
		awaitReady: false,
		fetch: async (url, init) => {
			if (url.includes('/push/')) {
				pushes += 1;
				atPush.push(await ledgerNow());
			}
			return server.fetch(url, init as never);
		},
	}).engine;
	await engine.ready;
	try {
		await orders().insert({
			...{ posUserId: '', posStoreId: '', uuid: UUID, remoteId: remoteId(391159) },
			...{ remoteKey: String(remoteId(391159)), number: '391159', status: 'pos-open' },
			...{ dateCreatedGmt: '2026-12-28T16:46:00', total: '10.00', customerId: 0 },
			payload: { id: 391159, status: 'pos-open', total: '10.00', meta_data: ledger(offline) },
			sync: { revision: 'sha256:r1', partial: false, source: 'woo-rest' },
			local: { dirty: false, pendingMutationIds: [] },
		});
		// The store's copy: the order, not the offline payment its own command has not delivered.
		const current = { id: 391159, status: 'pos-open', total: '10.00', meta_data: ledger() };
		server.script(() =>
			pushes === 1 ? { kind: 'conflict', current, currentRevision: 'sha256:r1' } : undefined
		);
		await engine.write({
			collection: 'orders',
			operation: 'update',
			recordId: UUID,
			payload: { id: 391159, customer_note: 'reconnect' },
			explicit: true,
		});
		connectivity.set('online');
		await engine.sync('write-drain');
		expect(pushes).toBe(2);
		expect(atPush).toEqual([['cash-4'], ['cash-4']]);
		expect(await ledgerNow()).toEqual(['cash-4']);
	} finally {
		await engine.dispose();
	}
});
