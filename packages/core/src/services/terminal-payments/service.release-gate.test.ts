/**
 * @jest-environment jsdom
 */
import { webcrypto } from 'node:crypto';
import { TextDecoder, TextEncoder } from 'node:util';

import { firstValueFrom } from 'rxjs';
import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';

import { moneyCommandPoster, resendOpenCommands, type useQueryRuntime } from '@wcpos/query';
import {
	createEngineDatabase,
	createFakeEngine,
	engineOrder,
	readOrderCommands,
} from '@wcpos/query/testing';
import { observeTenderGate, type StoreLocalDatabase } from '@wcpos/query/store-local';
import type { PaymentRow } from '@wcpos/order-math';

import { TerminalPaymentsService, type TerminalPaymentsServiceOptions } from './service';

import type { RxDatabase } from 'rxdb';

type QueryRuntime = ReturnType<typeof useQueryRuntime>;
Object.assign(globalThis, { TextDecoder, TextEncoder });
Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
jest.mock('@wcpos/database/live-tab', () => ({
	...jest.requireActual('@wcpos/database/live-tab'),
	holdLiveTab: jest.fn(() => jest.fn()),
}));
addRxPlugin(RxDBLocalDocumentsPlugin);

const row: PaymentRow = {
	id: 'leg',
	source: 'app',
	order_id: 42,
	method_id: 'terminal',
	provider: 'stripe',
	kind: 'card',
	capture_mode: 'server',
	transport: null,
	recorded_offline: false,
	amount: '10.00',
	currency: 'USD',
	tendered: null,
	change: null,
	tip: null,
	status: 'pending',
	failure_reason: null,
	refunded_amount: '0.00',
	refunds: [],
	provider_refs: {},
	receipt: {},
	cashier_id: 1,
	store_id: 1,
	created_at_gmt: '2026-01-01T00:00:00Z',
	captured_at_gmt: null,
	updated_at_gmt: '2026-01-01T00:00:00Z',
};

/** A store that answers the intent and every status read, and never answers a void until told. */
class Store {
	n = 1;
	leg: PaymentRow = row;
	dropVoids = true;
	get revision() {
		return `sha256:r${this.n}`;
	}
	summary() {
		return {
			status: 'pos-open',
			total: '10.00',
			paid: '0.00',
			balance: '10.00',
			payment_method: 'terminal',
			payment_method_title: 'Terminal',
		};
	}
	get = jest.fn(async (_url: string) => ({ data: { payment: this.leg, order: this.summary() } }));
	post = jest.fn(async (url: string, _sent: unknown) => {
		if (url.endsWith('/void')) {
			// The void reached nothing: a lost request, as in the soak.
			if (this.dropVoids) throw new Error('Network Error');
			this.leg = { ...this.leg, status: 'voided', updated_at_gmt: '2026-01-01T00:00:09Z' };
		}
		// The intent: the reader is collecting, nothing authorized yet.
		this.n += 1;
		return { data: { payment: this.leg, order: this.summary(), revision: this.revision } };
	});
}

let database: RxDatabase;
let storeDB: StoreLocalDatabase;
let runtime: QueryRuntime;
let store: Store;

beforeEach(async () => {
	store = new Store();
	database = await createEngineDatabase(['orders']);
	storeDB = (await createRxDatabase({
		name: `release${Math.random().toString(36).slice(2)}`,
		storage: getRxStorageMemory(),
		localDocuments: true,
		multiInstance: false,
	})) as unknown as StoreLocalDatabase;
	const engine = createFakeEngine(database);
	Object.assign(engine, {
		require: () => {
			const ready = database.orders
				.findOne('order')
				.exec()
				.then((doc) =>
					doc!.incrementalModify((data: any) => ({
						...data,
						sync: {
							...data.sync,
							revision: store.revision,
							adopted: { revision: store.revision, at: Date.now() },
						},
					}))
				)
				.then(() => ({ action: 'fetched', appliedRecordIds: ['42'] }));
			return { ready, release: () => undefined, queryKey: '' };
		},
	});
	runtime = { engine } as unknown as QueryRuntime;
	await database.orders.insert({
		...engineOrder({
			uuid: 'order',
			id: 42,
			status: 'pos-open',
			total: '10.00',
			currency: 'USD',
			meta_data: [],
		}),
		sync: {
			revision: store.revision,
			partial: false,
			source: 'woo-rest',
			adopted: { revision: store.revision, at: Date.now() },
		},
	});
});
afterEach(async () => {
	await database.close();
	await (storeDB as unknown as RxDatabase).remove();
});

function scheduler() {
	const queue: (() => void)[] = [];
	return {
		setTimeout: ((callback: () => void) => {
			queue.push(callback);
			return queue.length as unknown as ReturnType<typeof setTimeout>;
		}) as (callback: () => void, ms: number) => ReturnType<typeof setTimeout>,
		clearTimeout: () => undefined,
		async drain(until: () => boolean) {
			for (let i = 0; i < 400 && !until(); i++) {
				await new Promise((resolve) => setTimeout(resolve, 0));
				queue.shift()?.();
			}
		},
	};
}

const voidPosts = () => store.post.mock.calls.filter(([url]) => url.endsWith('/void')).length;
const capturePosts = () => store.post.mock.calls.filter(([url]) => url.endsWith('/capture')).length;

// #4026 soak: a cashier's void the store never answers is re-sent to the cap, Release is offered,
// and Release must leave the tender usable. The released leg's journaled void must not keep the
// tender gated (UnansweredGate, no tiles) behind a command the cashier just gave up on.
it('Release after an unanswered cashier void leaves no tender gate behind', async () => {
	const timers = scheduler();
	const terminal = new TerminalPaymentsService({
		http: { get: store.get, post: store.post },
		commandPoster: (orderUuid, { approval }) =>
			moneyCommandPoster({
				runtime,
				storeDB,
				orderUuid,
				post: store.post,
				approval: approval ?? { total: '10.00', currency: 'USD' },
			}),
		mirror: async (_orderUuid, { payment, order }, poster) => {
			await poster.mirror({ payment, order });
		},
		setTimeout: timers.setTimeout,
		clearTimeout: timers.clearTimeout,
		now: () => Date.parse('2026-01-01T00:00:02Z'),
	});
	terminal.begin({
		dp: 2,
		orderUuid: 'order',
		orderId: 42,
		orderNumber: '42',
		row,
		reader: 'reader',
		approval: { total: '10.00', currency: 'USD' },
	});
	await timers.drain(() => terminal.get('order')?.phase === 'polling');
	await terminal.leg('order')!.cancel('cashier');
	await timers.drain(() => terminal.get('order')?.releaseAvailable === true);
	expect(terminal.get('order')).toMatchObject({ releaseAvailable: true });
	expect(voidPosts()).toBe(6);

	await terminal.leg('order')!.release();
	await timers.drain(() => terminal.get('order')?.phase === 'final');
	expect(terminal.get('order')).toMatchObject({ phase: 'final', outcome: 'released' });
	terminal.dismiss('order');

	// What Try again (use-tender-flow runRetry) sends while the store still does not answer.
	const before = voidPosts();
	await resendOpenCommands(runtime, storeDB, 'order', { post: store.post }).catch(
		(error: Error) => error.message
	);
	const tryAgainPosts = voidPosts() - before;
	const journal = (await readOrderCommands(storeDB, 'order')).entries.map(({ kind, sentAt }) => ({
		kind,
		sent: sentAt !== null,
	}));
	expect(tryAgainPosts).toBe(1);
	expect(journal).toEqual([{ kind: 'void', sent: true }]);

	// The released leg is over: the tender is not gated on its void.
	expect(await firstValueFrom(observeTenderGate(storeDB, 'order'))).toBe(false);
	terminal.stop();
});

it('Release keeps the cashier cancel: a reload that finds the row authorized voids it, never captures', async () => {
	const timers = scheduler();
	const cancels = new Map<string, true>();
	const holds = new Map<string, { message: string | null }>();
	const options: TerminalPaymentsServiceOptions = {
		cancelRequests: {
			read: async (id) => cancels.get(id) ?? null,
			record: async (id) => {
				cancels.set(id, true);
			},
			clear: async (id) => {
				cancels.delete(id);
			},
		},
		vetoedHolds: {
			read: async (id) => holds.get(id) ?? null,
			record: async (id, message) => {
				holds.set(id, { message });
			},
			clear: async (id) => {
				holds.delete(id);
			},
		},
		http: { get: store.get, post: store.post },
		commandPoster: (orderUuid, { approval }) =>
			moneyCommandPoster({
				runtime,
				storeDB,
				orderUuid,
				post: store.post,
				approval: approval ?? { total: '10.00', currency: 'USD' },
			}),
		mirror: async (_orderUuid, { payment, order }, poster) => {
			await poster.mirror({ payment, order });
		},
		setTimeout: timers.setTimeout,
		clearTimeout: timers.clearTimeout,
		now: () => Date.parse('2026-01-01T00:00:02Z'),
	};
	const order = { orderUuid: 'order', orderId: 42, orderNumber: '42' };
	const terminal = new TerminalPaymentsService(options);
	terminal.begin({
		...order,
		dp: 2,
		row,
		reader: 'reader',
		approval: { total: '10.00', currency: 'USD' },
	});
	await timers.drain(() => terminal.get('order')?.phase === 'polling');
	await terminal.leg('order')!.cancel('cashier');
	await timers.drain(() => terminal.get('order')?.releaseAvailable === true);
	expect(voidPosts()).toBe(6);
	await terminal.leg('order')!.release();
	await timers.drain(() => terminal.get('order')?.phase === 'final');
	expect(terminal.get('order')).toMatchObject({ phase: 'final', outcome: 'released' });
	terminal.stop();

	store.leg = { ...store.leg, status: 'authorized' };
	const before = voidPosts();
	const reloaded = new TerminalPaymentsService(options);
	reloaded.resume({ ...order, row: store.leg });
	await timers.drain(() => voidPosts() > before);
	expect(capturePosts()).toBe(0);
	expect(voidPosts()).toBeGreaterThan(before);
	expect(reloaded.get('order')).toMatchObject({ cancelRequested: true });
	reloaded.stop();
});
