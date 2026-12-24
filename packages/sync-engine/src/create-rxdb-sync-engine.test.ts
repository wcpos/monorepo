/**
 * Scope-lifecycle conformance: driven ENTIRELY through the public
 * handle against the /testing adapters (ADR 0018: the interface is the test
 * surface — no backdoor). A→B→A switch and reset semantics are the ticket's
 * done-criterion (#427).
 */

import { describe, expect, it, vi } from 'vitest';
// Premium stays host-side (ADR 0018) — and this TEST HARNESS is the host.
// Open-source RxDB caps open collections at 13 across all databases in the
// process; the engine recipe is 11 per scope, so any two-scope test needs
// the flag. devDependency only — the engine's runtime never imports premium.
import { setPremiumFlag } from 'rxdb-premium/plugins/shared';

import {
	normalizeCheckpoint,
	type OrderDocument,
	scopeDatabaseName,
	scopeKeyFor,
} from '@wcpos/sync-core';

import {
	type EngineEvent,
	type RxdbSyncEnginePorts,
	type StoreScopeIdentity,
} from './create-rxdb-sync-engine';
import { ordersAwaitingRepull, seedTargetedOrderSchedulerTask } from './scheduler';
import {
	SUPPORTED_TARGETED_ORDER_QUERY_KEY_PREFIX,
	WRITE_PATH_ORDER_REPULL_PRIORITY,
} from './scheduler/engine-scheduler-drain';
import { createEngineHarness, memoryStringStore, remoteId, scriptedConnectivity } from './testing';
import { EngineOrderRepository } from './write-path/engine-order-repository';
import { withOrderReadopt } from './write-path/order-revision';

import type { RxCollection } from 'rxdb';

setPremiumFlag();

const SITE = 'https://lab.example.test';

let uniqueStore = 0;

function identityFor(cashierId: string, storeId = 1): StoreScopeIdentity {
	return { site: SITE, storeId, cashierId };
}

/** Unique per test — memory storage persists per database name in-process. */
function freshIdentities(): { a: StoreScopeIdentity; b: StoreScopeIdentity } {
	uniqueStore += 1;
	return {
		a: identityFor(`cashier-a-${uniqueStore}`),
		b: identityFor(`cashier-b-${uniqueStore}`),
	};
}

function engineWith(overrides?: Partial<RxdbSyncEnginePorts>, initial?: StoreScopeIdentity) {
	const { now, diagnostics, connectivity, fetcher, ...ports } = overrides ?? {};
	return createEngineHarness({
		site: SITE,
		identity: initial ?? freshIdentities().a,
		mode: 'auto',
		now,
		diagnostics,
		connectivitySignal: connectivity,
		...(fetcher === undefined ? {} : { fetch: fetcher }),
		ports,
		awaitReady: false,
	}).engine;
}

async function insertOrder(
	db: { collections: Record<string, unknown> },
	id: string
): Promise<void> {
	const orders = db.collections.orders as {
		insert(doc: Record<string, unknown>): Promise<unknown>;
	};
	await orders.insert({
		posUserId: '',
		posStoreId: '',
		uuid: id,
		remoteId: remoteId(1),
		remoteKey: String(remoteId(1) ?? ''),
		number: '1001',
		dateCreatedGmt: '2026-07-09T00:00:00',
		status: 'processing',
		total: '10.00',
		customerId: 0,
		payload: { id: 1, status: 'processing' },
		sync: {},
		local: {},
	});
}

async function countOrders(db: { collections: Record<string, unknown> }): Promise<number> {
	const orders = db.collections.orders as { count(): { exec(): Promise<number> } };
	return orders.count().exec();
}

async function enqueueMutation(
	db: { collections: Record<string, unknown> },
	mutationId: string
): Promise<void> {
	const mutations = db.collections.recordMutations as {
		insert(doc: Record<string, unknown>): Promise<unknown>;
	};
	await mutations.insert({
		mutationId,
		seq: 1,
		status: 'pending',
		recordId: 'order:1',
		collectionName: 'orders',
		operation: 'create',
		payload: {},
		queuedAt: '2026-07-09T00:00:00.000Z',
	});
}

describe('createRxdbSyncEngine — scope lifecycle', () => {
	it('ready resolves the initial scope: ADR 0013 scope id and database name', async () => {
		const { a } = freshIdentities();
		const engine = engineWith(undefined, a);
		const scope = await engine.whenActive();
		expect(scope.scopeId).toBe(scopeKeyFor(a));
		expect(scope.identity).toEqual(a);
		expect(scope.database.name).toBe(scopeDatabaseName(a));
		expect(engine.active()?.scopeId).toBe(scope.scopeId);
		await engine.dispose();
	});

	it('A→B→A switch is pause/resume: every scope keeps its data and mutation queue', async () => {
		const { a, b } = freshIdentities();
		const engine = engineWith(undefined, a);
		const scopeA = await engine.whenActive();
		await insertOrder(scopeA.database, 'order-a');
		await enqueueMutation(scopeA.database, 'mutation-a');

		const scopeB = await engine.scope.switch(b);
		expect(scopeB.scopeId).toBe(scopeKeyFor(b));
		expect(scopeB.database).not.toBe(scopeA.database);
		expect(await countOrders(scopeB.database)).toBe(0);
		await insertOrder(scopeB.database, 'order-b');

		const scopeA2 = await engine.scope.switch(a);
		expect(scopeA2.database).toBe(scopeA.database); // pause/resume, never teardown
		expect(await countOrders(scopeA2.database)).toBe(1);
		const pending = scopeA2.database.collections.recordMutations as {
			count(): { exec(): Promise<number> };
		};
		expect(await pending.count().exec()).toBe(1);
		expect(engine.status().scopesOpen).toBe(2);
		await engine.dispose();
	});

	it('db$ emits the current database immediately, then on every switch', async () => {
		const { a, b } = freshIdentities();
		const engine = engineWith(undefined, a);
		await engine.ready;
		const seen: (string | null)[] = [];
		const unsubscribe = engine.db$((db) => seen.push(db ? db.name : null));
		expect(seen).toEqual([scopeDatabaseName(a)]);
		await engine.scope.switch(b);
		await engine.scope.switch(a);
		expect(seen).toEqual([scopeDatabaseName(a), scopeDatabaseName(b), scopeDatabaseName(a)]);
		unsubscribe();
		await engine.scope.switch(b);
		expect(seen).toHaveLength(3);
		await engine.dispose();
	});

	it('switching to the already-active scope is a no-op (no event, no re-emit)', async () => {
		const { a } = freshIdentities();
		const engine = engineWith(undefined, a);
		await engine.ready;
		const events: EngineEvent[] = [];
		engine.events((event) => events.push(event));
		await engine.scope.switch(a);
		expect(events).toHaveLength(0);
		await engine.dispose();
	});

	it('cross-site switch is an exception — multi-site is a new engine', async () => {
		const { a } = freshIdentities();
		const engine = engineWith(undefined, a);
		await engine.ready;
		await expect(
			engine.scope.switch({ site: 'https://other-site.example.test', storeId: 1, cashierId: 'x' })
		).rejects.toThrow(/cross-site/i);
		// Site spelling variants are the SAME site, not cross-site.
		const respelled = await engine.scope.switch({
			site: 'HTTP://lab.example.test/',
			storeId: 1,
			cashierId: a.cashierId,
		});
		expect(respelled.scopeId).toBe(scopeKeyFor(a));
		await engine.dispose();
	});

	it('resetCollection empties exactly the named collection and leaves the rest', async () => {
		const { a } = freshIdentities();
		const engine = engineWith(undefined, a);
		const scope = await engine.whenActive();
		await insertOrder(scope.database, 'order-1');
		await enqueueMutation(scope.database, 'mutation-1');
		const events: EngineEvent[] = [];
		engine.events((event) => events.push(event));

		const outcome = await engine.scope.resetCollection('orders');
		expect(outcome).toBe('reset');
		expect(await countOrders(scope.database)).toBe(0);
		const pending = scope.database.collections.recordMutations as {
			count(): { exec(): Promise<number> };
		};
		expect(await pending.count().exec()).toBe(1); // queue untouched by a data reset
		expect(events).toContainEqual({
			type: 'collection-reset',
			scopeId: scope.scopeId,
			collection: 'orders',
		});
		await engine.dispose();
	});

	it('resetCollection rejects after 30 seconds when collection re-add stalls', async () => {
		const engine = engineWith();
		const active = await engine.whenActive();
		const database = active.database;
		const originalAddCollections = database.addCollections.bind(database);
		let releaseReAdd!: () => void;
		let markReAddStarted!: () => void;
		const reAddStarted = new Promise<void>((resolve) => {
			markReAddStarted = resolve;
		});
		const stalled = new Promise<void>((resolve) => {
			releaseReAdd = resolve;
		});
		const addCollections = vi.spyOn(database, 'addCollections').mockImplementation((async (
			creators
		) => {
			if ('orders' in creators) {
				markReAddStarted();
				await stalled;
			}
			return originalAddCollections(creators);
		}) as typeof database.addCollections);
		const nativeSetTimeout = globalThis.setTimeout;
		const timers = vi
			.spyOn(globalThis, 'setTimeout')
			.mockImplementation(((callback: TimerHandler, milliseconds?: number) =>
				nativeSetTimeout(
					callback,
					milliseconds === 30_000 ? 0 : milliseconds
				)) as typeof setTimeout);
		const resetting = engine.scope.resetCollection('orders');
		const settled = resetting.then(
			() => 'resolved',
			(error: unknown) => error
		);
		await reAddStarted;

		const outcome = await Promise.race([
			settled,
			new Promise<'still-pending'>((resolve) =>
				nativeSetTimeout(() => resolve('still-pending'), 20)
			),
		]);

		timers.mockRestore();
		releaseReAdd();
		await resetting.catch(() => undefined);
		await vi.waitFor(() => expect(database.collections.orders).toBeDefined());
		addCollections.mockRestore();
		expect(outcome).toBeInstanceOf(Error);
		expect((outcome as Error).message).toMatch(/reset.*orders.*timed out.*30000ms/i);
		await engine.dispose();
	});

	it('resetCollection clears exactly the matching checkpoint in a host-provided store', async () => {
		const { a } = freshIdentities();
		const checkpoints = memoryStringStore();
		const engine = engineWith({ checkpoints }, a);
		const scope = await engine.whenActive();
		// The HOST owns the store — seeding it is host-side state, not a backdoor.
		await checkpoints.set(`${scope.scopeId}:checkpoint:orders`, '{"cursor":42}');
		await checkpoints.set(`${scope.scopeId}:checkpoint:products`, '{"cursor":7}');

		await engine.scope.resetCollection('orders');
		expect(await checkpoints.get(`${scope.scopeId}:checkpoint:orders`)).toBeNull();
		expect(await checkpoints.get(`${scope.scopeId}:checkpoint:products`)).toBe('{"cursor":7}');
		await engine.dispose();
	});

	it('resetCollection clears scheduler and coverage bookkeeping for only the reset collection', async () => {
		const engine = engineWith();
		const scope = await engine.whenActive();
		const collections = scope.database.collections;
		const task = (collectionName: 'products' | 'customers') => ({
			stateKey: `task-${collectionName}`,
			taskId: `task-${collectionName}`,
			requirementId: `requirement-${collectionName}`,
			collectionName,
			queryKey: `query-${collectionName}`,
			limit: 100,
			priority: 500,
			mode: 'windowed',
			status: 'completed',
			ownerId: null,
			claimedUntilMs: null,
			attempt: 1,
			retryAfterMs: null,
			updatedAtMs: 1,
			schemaVersion: 0,
		});
		for (const collectionName of ['products', 'customers'] as const) {
			await collections.schedulerTaskStates.insert(task(collectionName));
			await collections.coverageRecords.insert({
				coverageKey: `coverage-${collectionName}`,
				collectionName,
				documentId: '1',
				coveredQueryKeys: [`query-${collectionName}`],
				freshUntilMs: 10_000,
				updatedAtMs: 1,
				schemaVersion: 2,
			});
			await collections.coverageLanes.insert({
				laneKey: `lane-${collectionName}`,
				collectionName,
				queryKey: `query-${collectionName}`,
				complete: true,
				expectedRecordIds: ['1'],
				freshUntilMs: 10_000,
				updatedAtMs: 1,
				schemaVersion: 3,
			});
		}

		await engine.scope.resetCollection('products');

		for (const collection of [
			collections.schedulerTaskStates,
			collections.coverageRecords,
			collections.coverageLanes,
		]) {
			const docs = await collection
				.find({ selector: { collectionName: { $in: ['products', 'customers'] } } })
				.exec();
			expect(docs.map((doc) => doc.toJSON().collectionName)).toEqual(['customers']);
		}
		await engine.dispose();
	});

	it('keeps the owed order fetch when the orders drop fails', async () => {
		const engine = engineWith({ mode: 'manual' });
		const scope = await engine.whenActive();
		await seedTargetedOrderSchedulerTask({
			database: scope.database,
			remoteIds: [remoteId(42)],
			priority: WRITE_PATH_ORDER_REPULL_PRIORITY,
			raisePriority: true,
			completedDedupeForMs: 0,
		});
		const remove = vi
			.spyOn(scope.database.collections.orders, 'remove')
			.mockRejectedValueOnce(new Error('drop failed'));
		await expect(engine.scope.resetCollection('orders')).rejects.toThrow('drop failed');
		expect(await ordersAwaitingRepull(scope.database)).toContain(remoteId(42));
		remove.mockRestore();
		await engine.dispose();
	});

	it('keeps only the owed order fetch and the products task after an orders reset', async () => {
		const engine = engineWith({ mode: 'manual' });
		const scope = await engine.whenActive();
		const tasks = scope.database.collections.schedulerTaskStates;
		const { taskIds } = await seedTargetedOrderSchedulerTask({
			database: scope.database,
			remoteIds: [remoteId(42)],
			priority: WRITE_PATH_ORDER_REPULL_PRIORITY,
			raisePriority: true,
			completedDedupeForMs: 0,
		});
		for (const [collectionName, queryKey, priority, status] of [
			['orders', `${SUPPORTED_TARGETED_ORDER_QUERY_KEY_PREFIX}43`, 500, 'queued'],
			[
				'orders',
				`${SUPPORTED_TARGETED_ORDER_QUERY_KEY_PREFIX}44`,
				WRITE_PATH_ORDER_REPULL_PRIORITY,
				'completed',
			],
			['orders', 'orders:custom-pull', WRITE_PATH_ORDER_REPULL_PRIORITY, 'queued'],
			['products', 'products:ids:45', 500, 'queued'],
		] as const) {
			await tasks.insert({
				stateKey: queryKey,
				taskId: queryKey,
				requirementId: queryKey,
				collectionName,
				queryKey,
				limit: 100,
				priority,
				mode: 'windowed',
				status,
				ownerId: null,
				claimedUntilMs: null,
				attempt: 1,
				retryAfterMs: null,
				updatedAtMs: 1,
				schemaVersion: 0,
			});
		}

		await expect(engine.scope.resetCollection('orders')).resolves.toBe('reset');
		const remaining = await tasks
			.find({ selector: { collectionName: { $in: ['orders', 'products'] } } })
			.exec();
		expect(remaining.map((doc) => doc.toJSON().taskId).sort()).toEqual(
			[taskIds[0], 'products:ids:45'].sort()
		);
		expect(await ordersAwaitingRepull(scope.database)).toEqual(new Set([remoteId(42)]));
		await engine.dispose();
	});

	it('removes a high-priority products task and keeps the owed order fetch on a products reset', async () => {
		const engine = engineWith({ mode: 'manual' });
		const scope = await engine.whenActive();
		const tasks = scope.database.collections.schedulerTaskStates;
		const { taskIds } = await seedTargetedOrderSchedulerTask({
			database: scope.database,
			remoteIds: [remoteId(42)],
			priority: WRITE_PATH_ORDER_REPULL_PRIORITY,
			raisePriority: true,
			completedDedupeForMs: 0,
		});
		await tasks.insert({
			stateKey: 'task-products',
			taskId: 'task-products',
			requirementId: 'requirement-products',
			collectionName: 'products',
			queryKey: `${SUPPORTED_TARGETED_ORDER_QUERY_KEY_PREFIX}43`,
			limit: 100,
			priority: WRITE_PATH_ORDER_REPULL_PRIORITY,
			mode: 'windowed',
			status: 'queued',
			ownerId: null,
			claimedUntilMs: null,
			attempt: 1,
			retryAfterMs: null,
			updatedAtMs: 1,
			schemaVersion: 0,
		});

		await expect(engine.scope.resetCollection('products')).resolves.toBe('reset');
		const remaining = await tasks
			.find({ selector: { collectionName: { $in: ['orders', 'products'] } } })
			.exec();
		expect(remaining.map((doc) => doc.toJSON().taskId)).toEqual(taskIds);
		await engine.dispose();
	});

	it("resetCollection('orders') rewinds the syncCheckpoints custom-pull checkpoint — the persisted drain's cursor store (#430 phase 2)", async () => {
		const { a } = freshIdentities();
		const engine = engineWith(undefined, a);
		const scope = await engine.whenActive();
		const repository = new EngineOrderRepository(scope.database as never);
		const saved = normalizeCheckpoint({
			sequence: 42,
			orderId: 7,
			updatedAtGmt: '2026-07-01T00:00:00.000Z',
			revision: 'r42',
		});
		await repository.writeCustomPullCheckpoint(saved);

		await engine.scope.resetCollection('orders');

		// Resolved ⇒ the cursor already rewound (invariant 2): a stale non-zero
		// checkpoint over the emptied orders collection would silently skip rows.
		expect(await repository.readCustomPullCheckpoint()).toEqual(normalizeCheckpoint(null));

		// A PRODUCTS reset leaves the orders cursor alone.
		await repository.writeCustomPullCheckpoint(saved);
		await engine.scope.resetCollection('products');
		expect(await repository.readCustomPullCheckpoint()).toEqual(saved);
		await engine.dispose();
	});

	it.each([
		{
			name: "clean pull adopts the server's cashier and store",
			local: { dirty: false, pendingMutationIds: [] },
			expectedColumns: { posUserId: '999', posStoreId: '12' },
			expectedMeta: [
				{ key: '_pos_user', value: '999' },
				{ key: '_pos_store', value: '12' },
				{ key: '_woocommerce_pos_tax_based_on', value: 'shipping' },
				{ key: 'echo_meta', value: 'adopted' },
			],
		},
		{
			name: 'a pull at an equal revision stamp keeps the resident identity',
			local: { dirty: false, pendingMutationIds: [] },
			residentRevision: 'sha256:same',
			serverRevision: 'sha256:same',
			expectedColumns: { posUserId: '7', posStoreId: '11' },
			expectedMeta: [
				{ key: '_pos_user', value: '7' },
				{ key: '_pos_store', value: '11' },
				{ key: '_woocommerce_pos_tax_based_on', value: 'shipping' },
				{ key: 'echo_meta', value: 'adopted' },
			],
		},
		{
			name: 'a corrective readopt at an equal revision stamp adopts the server identity',
			local: { dirty: false, pendingMutationIds: [] },
			residentRevision: 'sha256:same',
			serverRevision: 'sha256:same',
			readopt: true,
			expectedColumns: { posUserId: '999', posStoreId: '12' },
			expectedMeta: [
				{ key: '_pos_user', value: '999' },
				{ key: '_pos_store', value: '12' },
				{ key: '_woocommerce_pos_tax_based_on', value: 'shipping' },
				{ key: 'echo_meta', value: 'adopted' },
			],
		},
		{
			name: 'an ack under a readopt keeps the resident identity',
			local: { dirty: false, pendingMutationIds: ['ack-1'] },
			residentRevision: 'sha256:same',
			serverRevision: 'sha256:same',
			readopt: true,
			ack: true,
			expectedColumns: { posUserId: '7', posStoreId: '11' },
			expectedMeta: [
				{ key: '_pos_user', value: '7' },
				{ key: '_pos_store', value: '11' },
				{ key: '_woocommerce_pos_tax_based_on', value: 'shipping' },
				{ key: 'echo_meta', value: 'adopted' },
			],
		},
		{
			name: 'a pull at a different revision stamp adopts the server identity',
			local: { dirty: false, pendingMutationIds: [] },
			residentRevision: 'sha256:old',
			serverRevision: 'sha256:new',
			expectedColumns: { posUserId: '999', posStoreId: '12' },
			expectedMeta: [
				{ key: '_pos_user', value: '999' },
				{ key: '_pos_store', value: '12' },
				{ key: '_woocommerce_pos_tax_based_on', value: 'shipping' },
				{ key: 'echo_meta', value: 'adopted' },
			],
		},
		{
			name: 'a pull keeps the resident identity when the local order is dirty',
			local: { dirty: true, pendingMutationIds: [] },
		},
		{
			name: 'a pull keeps the resident identity when the local order has a pending mutation',
			local: { dirty: false, pendingMutationIds: ['m1'] },
		},
		{
			name: 'a pull that omits the identity keys keeps the resident values',
			local: { dirty: false, pendingMutationIds: [] },
			omitIdentity: true,
			expectedColumns: { posUserId: '7', posStoreId: '11' },
			expectedMeta: [
				{ key: 'echo_meta', value: 'adopted' },
				{ key: '_pos_user', value: '7' },
				{ key: '_pos_store', value: '11' },
				{ key: '_woocommerce_pos_tax_based_on', value: 'shipping' },
			],
		},
		{
			name: 'a pull landing while a POS-side reassignment is queued keeps the reassignment',
			local: { dirty: true, pendingMutationIds: ['reassign-1'] },
			residentUser: '42',
			serverUser: '7',
		},
		{
			name: 'an ack keeps the resident identity (#936)',
			local: { dirty: false, pendingMutationIds: ['ack-1'] },
			ack: true,
			expectedColumns: { posUserId: '7', posStoreId: '11' },
			expectedMeta: [
				{ key: '_pos_user', value: '7' },
				{ key: '_pos_store', value: '11' },
				{ key: '_woocommerce_pos_tax_based_on', value: 'shipping' },
				{ key: 'echo_meta', value: 'adopted' },
			],
		},
	])('$name', async (testCase) => {
		const {
			local,
			residentUser = '7',
			serverUser = '999',
			residentRevision = 'r1',
			serverRevision = 'r2',
			omitIdentity,
			ack,
			readopt,
			expectedMeta,
			expectedColumns,
		} = testCase;
		const { a } = freshIdentities();
		const engine = engineWith(undefined, a);
		const scope = await engine.whenActive();
		const repository = new EngineOrderRepository(scope.database as never);
		const id = 'order-identity-pull';
		const checkpoint = normalizeCheckpoint({
			orderId: 1,
			updatedAtGmt: '2026-07-01T00:00:00.000Z',
			revision: 'r1',
		});
		const resident = {
			posUserId: '',
			posStoreId: '',
			uuid: id,
			remoteId: remoteId(1),
			remoteKey: String(remoteId(1) ?? ''),
			number: '1001',
			dateCreatedGmt: '2026-07-01T00:00:00',
			status: 'pos-open',
			total: '10.00',
			customerId: 0,
			payload: {
				id: 1,
				status: 'pos-open',
				meta_data: [
					{ key: '_pos_user', value: residentUser },
					{ key: '_pos_store', value: '11' },
					{ key: '_woocommerce_pos_tax_based_on', value: 'shipping' },
				],
			},
			sync: { revision: residentRevision, checkpoint, partial: false, source: 'woo-rest' },
			local,
		};
		await (scope.database.collections.orders as { insert(doc: unknown): Promise<unknown> }).insert(
			resident
		);

		const upsert = repository.upsertMany.bind(
			repository,
			[
				{
					uuid: id,
					remoteId: remoteId(1),
					payload: {
						id: 1,
						status: 'pos-open',
						meta_data: [
							...(omitIdentity
								? []
								: [
										{ key: '_pos_user', value: serverUser },
										{ key: '_pos_store', value: '12' },
										{ key: '_woocommerce_pos_tax_based_on', value: 'billing' },
									]),
							{ key: 'echo_meta', value: 'adopted' },
						],
					},
					sync: { revision: serverRevision, checkpoint, partial: false, source: 'woo-rest' },
					local: { dirty: false, pendingMutationIds: [] },
				} satisfies OrderDocument,
			],
			ack
				? { source: 'ack', mutationId: 'ack-1', recordId: id }
				: { source: 'pull', requestedAt: 0 }
		);
		await (readopt ? withOrderReadopt(scope.database, [String(remoteId(1))], upsert) : upsert());

		const stored = await (
			scope.database.collections.orders as {
				findOne(id: string): {
					exec(): Promise<{ toJSON(): { payload: { meta_data?: unknown[] } } } | null>;
				};
			}
		)
			.findOne(id)
			.exec();
		expect(stored?.toJSON().payload.meta_data).toEqual(expectedMeta ?? resident.payload.meta_data);
		if (expectedColumns) expect(stored?.toJSON()).toMatchObject(expectedColumns);
		if (!expectedMeta) expect(stored?.toJSON()).toMatchObject(resident);
		await engine.dispose();
	});

	it('a stamp between the early merge and re-merge keeps identity meta and columns equal', async () => {
		const engine = engineWith();
		const scope = await engine.whenActive();
		const repository = new EngineOrderRepository(scope.database as never);
		const orders = scope.database.collections.orders as RxCollection<OrderDocument>;
		const id = 'order-identity-stamp-race';
		await insertOrder(scope.database, id);
		const resident = await (await orders.findOne(id).exec())!.incrementalModify((current) => ({
			...current,
			sync: { ...current.sync, revision: 'sha256:old' },
			payload: { ...current.payload, meta_data: [{ key: '_pos_user', value: '7' }] },
		}));
		const incoming: OrderDocument = {
			...resident.toMutableJSON(),
			local: { dirty: false, pendingMutationIds: [] },
			sync: { ...resident.sync, revision: 'sha256:new' },
			payload: { ...resident.payload, meta_data: [{ key: '_pos_user', value: '999' }] },
		};
		const modify = resident.incrementalModify.bind(resident);
		const stamp = vi
			.spyOn(resident, 'incrementalModify')
			.mockImplementationOnce(async (modifier) => {
				await modify((current) => ({
					...current,
					sync: { ...current.sync, revision: 'sha256:new' },
				}));
				return modify(modifier);
			});
		await repository.upsertMany([incoming], { source: 'pull', requestedAt: 0 });
		expect(stamp).toHaveBeenCalledOnce();
		const stored = (await orders.findOne(id).exec())!.toJSON();
		expect(stored).toMatchObject({
			posUserId: '999',
			payload: { meta_data: [{ key: '_pos_user', value: '999' }] },
		});
		stamp.mockRestore();
		await engine.dispose();
	});

	it('plain switching never clears checkpoints — cursors survive pause/resume', async () => {
		const { a, b } = freshIdentities();
		const checkpoints = memoryStringStore();
		const engine = engineWith({ checkpoints }, a);
		const scope = await engine.whenActive();
		await checkpoints.set(`${scope.scopeId}:checkpoint:orders`, '{"cursor":42}');
		await engine.scope.switch(b);
		await engine.scope.switch(a);
		expect(await checkpoints.get(`${scope.scopeId}:checkpoint:orders`)).toBe('{"cursor":42}');
		await engine.dispose();
	});

	it("resetCollection('mutations') with pending mutations is a VALUE: needs-confirmation, queue intact", async () => {
		const { a } = freshIdentities();
		const engine = engineWith(undefined, a);
		const scope = await engine.whenActive();
		await enqueueMutation(scope.database, 'mutation-1');
		const events: EngineEvent[] = [];
		engine.events((event) => events.push(event));
		const refusedBeforeDrop = vi.fn(async () => undefined);

		const refused = await engine.scope.resetCollection('mutations', {
			beforeDrop: refusedBeforeDrop,
		});
		expect(refused).toBe('needs-confirmation');
		expect(refusedBeforeDrop).not.toHaveBeenCalled();
		const pending = scope.database.collections.recordMutations as {
			count(): { exec(): Promise<number> };
		};
		expect(await pending.count().exec()).toBe(1);
		expect(events.some((event) => event.type === 'reset-needs-confirmation')).toBe(true);

		const confirmedBeforeDrop = vi.fn(async (active: typeof scope) => {
			const live = active.database.collections.recordMutations as {
				count(): { exec(): Promise<number> };
			};
			expect(await live.count().exec()).toBe(1);
		});
		const confirmed = await engine.scope.resetCollection('mutations', {
			confirmDestroyQueue: true,
			beforeDrop: confirmedBeforeDrop,
		});
		expect(confirmed).toBe('reset');
		expect(confirmedBeforeDrop).toHaveBeenCalledOnce();
		// References captured before a reset are stale by contract — re-resolve.
		const recreated = scope.database.collections.recordMutations as {
			count(): { exec(): Promise<number> };
		};
		expect(await recreated.count().exec()).toBe(0);
		await engine.dispose();
	});

	it('unknown collection is an exception (caller misuse), not a value', async () => {
		const { a } = freshIdentities();
		const engine = engineWith(undefined, a);
		await engine.ready;
		await expect(engine.scope.resetCollection('engineKv' as never)).rejects.toThrow(
			/unknown collection/i
		);
		await engine.dispose();
	});

	it('dispose is terminal: scope dbs close, further calls reject, active() is null', async () => {
		const { a, b } = freshIdentities();
		const engine = engineWith(undefined, a);
		await engine.ready;
		await engine.scope.switch(b);
		const emitted: (string | null)[] = [];
		engine.db$((db) => emitted.push(db ? db.name : null));

		await engine.dispose();
		expect(emitted.at(-1)).toBeNull();
		expect(engine.active()).toBeNull();
		expect(engine.status().disposed).toBe(true);
		expect(engine.status().activeScopeId).toBeNull();
		await expect(engine.dispose()).rejects.toThrow(/disposed/);
		await expect(engine.scope.switch(a)).rejects.toThrow(/disposed/);
		await expect(engine.scope.resetCollection('orders')).rejects.toThrow(/disposed/);
		expect(() => engine.db$(() => undefined)).toThrow(/disposed/);
		expect(() => engine.events(() => undefined)).toThrow(/disposed/);
	});

	it('status() reports the scripted connectivity and zeroed guard counters', async () => {
		const { a } = freshIdentities();
		const connectivity = scriptedConnectivity('online');
		const engine = engineWith({ connectivity: connectivity.signal, mode: 'manual' }, a);
		await engine.ready;
		expect(engine.status()).toMatchObject({
			disposed: false,
			mode: 'manual',
			connectivity: 'online',
			guards: { wrongScopeWrites: 0, lateResponsesDropped: 0 },
		});
		connectivity.set('offline');
		expect(engine.status().connectivity).toBe('offline');
		await engine.dispose();
	});

	it('fails closed when the connectivity adapter throws', async () => {
		const diagnostics = vi.fn();
		const engine = engineWith({
			mode: 'manual',
			connectivity: () => {
				throw new Error('adapter boom');
			},
			diagnostics,
		});
		await engine.ready;
		expect(engine.status()).toMatchObject({ connectivity: 'offline', gatedBy: 'offline' });
		await expect(engine.sync('write-drain')).resolves.toMatchObject({
			status: 'skipped',
			reason: 'offline',
		});
		expect(diagnostics).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'engine.connectivity-error' })
		);
		await engine.dispose();
	});

	it('sync() without a lane ticks every registered lane in the documented order', async () => {
		let now = 1_000;
		const engine = createEngineHarness({
			site: SITE,
			identity: freshIdentities().a,
			mode: 'manual',
			now: () => ++now,
			fetch: async () => new Response('{}', { status: 500 }),
			protocolDefaults: false,
			awaitReady: false,
		}).engine;
		await engine.ready;

		await engine.sync();

		const laneStatus = engine.status().lanes;
		const ticks = Object.entries(laneStatus)
			.filter(
				([name]) =>
					name !== 'customer-trickle' && name !== 'product-trickle' && name !== 'variation-prefetch'
			)
			.map(([, lane]) => lane.lastTick?.atMs ?? 0);
		expect(Object.keys(laneStatus)).toHaveLength(13);
		expect(laneStatus['customer-trickle'].lastTick).toBeNull();
		expect(laneStatus['product-trickle'].lastTick).toBeNull();
		expect(laneStatus['variation-prefetch'].lastTick).toBeNull();
		expect(ticks).toHaveLength(10);
		expect(ticks.every((tick) => tick > 0)).toBe(true);
		expect(ticks).toEqual([...ticks].sort((a, b) => a - b));
		await engine.dispose();
	});

	it('gate2 #516 item 6: the seed lanes tick BEFORE the scheduler drain in a full sync() — no self-seeded work left pending', async () => {
		let now = 1_000;
		const engine = createEngineHarness({
			site: SITE,
			identity: freshIdentities().a,
			mode: 'manual',
			now: () => ++now,
			fetch: async () => new Response('{}', { status: 500 }),
			protocolDefaults: false,
			awaitReady: false,
		}).engine;
		await engine.ready;

		await engine.sync();

		// The seeds only ENQUEUE persisted tasks; running them after the drain
		// (the pre-fix order) meant a manual sync() returned 'ran' with its own
		// just-seeded work still pending until some later tick.
		const lanes = engine.status().lanes;
		expect(lanes['order-window-seed'].lastTick!.atMs).toBeLessThan(
			lanes['scheduler-drain'].lastTick!.atMs
		);
		expect(lanes['reference-seed'].lastTick!.atMs).toBeLessThan(
			lanes['scheduler-drain'].lastTick!.atMs
		);
		expect(lanes['write-drain'].lastTick!.atMs).toBeLessThan(
			lanes['order-window-seed'].lastTick!.atMs
		);
		await engine.dispose();
	});

	it('a throwing diagnostics observer or events listener never breaks the engine', async () => {
		const { a, b } = freshIdentities();
		const engine = engineWith(
			{
				diagnostics: () => {
					throw new Error('observer boom');
				},
			},
			a
		);
		await engine.ready;
		engine.events(() => {
			throw new Error('listener boom');
		});
		const scope = await engine.scope.switch(b);
		expect(scope.scopeId).toBe(scopeKeyFor(b));
		await engine.dispose();
	});

	it('a reset racing a pending switch resets the FIFO-settled scope, never the outgoing one', async () => {
		const { a, b } = freshIdentities();
		const engine = engineWith(undefined, a);
		const scopeA = await engine.whenActive();
		await insertOrder(scopeA.database, 'order-a');
		const events: EngineEvent[] = [];
		engine.events((event) => events.push(event));

		// Enqueue switch(b) and reset without awaiting between them: the reset's
		// FIFO turn comes after the switch, so it must target scope B.
		const switching = engine.scope.switch(b);
		const resetting = engine.scope.resetCollection('orders');
		const [scopeB, outcome] = await Promise.all([switching, resetting]);
		expect(outcome).toBe('reset');
		expect(events).toContainEqual({
			type: 'collection-reset',
			scopeId: scopeB.scopeId,
			collection: 'orders',
		});
		// Scope A — the scope that was active when reset was CALLED — is untouched.
		expect(await countOrders(scopeA.database)).toBe(1);
		await engine.dispose();
	});

	it('dispose racing a pending switch closes the scope that switch opened', async () => {
		const { a, b } = freshIdentities();
		const engine = engineWith(undefined, a);
		await engine.ready;
		const switching = engine.scope.switch(b);
		const disposing = engine.dispose();
		await Promise.all([switching, disposing]);
		expect(engine.status().scopesOpen).toBe(0);
		expect(engine.active()).toBeNull();
	});

	it('lifecycle ops serialize: interleaved switches settle FIFO with a coherent end state', async () => {
		const { a, b } = freshIdentities();
		const engine = engineWith(undefined, a);
		await engine.ready;
		const [toB, backToA] = await Promise.all([engine.scope.switch(b), engine.scope.switch(a)]);
		expect(toB.scopeId).toBe(scopeKeyFor(b));
		expect(backToA.scopeId).toBe(scopeKeyFor(a));
		expect(engine.active()?.scopeId).toBe(scopeKeyFor(a));
		await engine.dispose();
	});
});

describe('typed queue door', () => {
	it('emits the current non-internal rows, normalizes legacy status, follows changes and scope, and releases subscriptions', async () => {
		const { a, b } = freshIdentities();
		const engine = engineWith(undefined, a);
		const seen: unknown[] = [];
		try {
			const stop = engine.queueRows$((rows) => seen.push(rows));
			expect(seen).toEqual([null]);
			const { database } = await engine.whenActive();
			await enqueueMutation(database, 'visible');
			await vi.waitFor(() =>
				expect(seen.at(-1)).toMatchObject([{ mutationId: 'visible', status: 'pending' }])
			);
			const queue = database.collections.recordMutations;
			const row = await queue.findOne('visible').exec();
			await row.incrementalPatch({ status: 'rejected' });
			await vi.waitFor(() => expect(seen.at(-1)).toMatchObject([{ status: 'rejected' }]));
			await row.getLatest().incrementalPatch({ status: 'internal' });
			await vi.waitFor(() => expect(seen.at(-1)).toEqual([]));
			await row.getLatest().incrementalModify((value: { status?: string }) => {
				delete value.status;
				return value;
			});
			await vi.waitFor(() => expect(seen.at(-1)).toMatchObject([{ status: 'pending' }]));
			const current: unknown[] = [];
			const stopCurrent = engine.queueRows$((rows) => current.push(rows));
			await vi.waitFor(() => expect(current.at(-1)).toMatchObject([{ mutationId: 'visible' }]));
			stopCurrent();
			await engine.scope.switch(b);
			await vi.waitFor(() => expect(seen.at(-1)).toEqual([]));
			await engine.scope.switch(a);
			await vi.waitFor(() => expect(seen.at(-1)).toMatchObject([{ mutationId: 'visible' }]));
			const disposedRows: unknown[] = [];
			engine.queueRows$((rows) => disposedRows.push(rows));
			stop();
			const count = seen.length;
			await enqueueMutation(database, 'after-unsubscribe');
			await engine.dispose();
			expect(seen).toHaveLength(count);
			expect(disposedRows.at(-1)).toBeNull();
			const disposedCount = disposedRows.length;
			await Promise.resolve();
			expect(disposedRows).toHaveLength(disposedCount);
		} finally {
			if (!engine.status().disposed) await engine.dispose();
		}
	});
});

it('queueRows$ forwards a failed queue read rather than reporting no work', async () => {
	const engine = engineWith();
	try {
		const { database } = await engine.whenActive();
		const failure = new Error('queue storage unavailable');
		vi.spyOn(database.collections.recordMutations, 'find').mockImplementationOnce(() => {
			throw failure;
		});
		const next = vi.fn();
		const error = vi.fn();
		const stop = engine.queueRows$(next, error);
		expect(error).toHaveBeenCalledWith(failure);
		expect(next).not.toHaveBeenCalled();
		stop();
	} finally {
		await engine.dispose();
	}
});
