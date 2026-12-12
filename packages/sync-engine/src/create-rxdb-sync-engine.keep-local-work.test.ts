import { setPremiumFlag } from 'rxdb-premium/plugins/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MUTATION_QUEUE_COLLECTION, type QueuedMutation } from '@wcpos/sync-core';

import { createEngineHarness, type EngineHarness } from './testing';
import { MUTATION_QUEUE_RXDB_COLLECTION } from './collections/engine-collections';
import { materializeTargeted } from './materialization/record-materialization';
import { RESYNC_RECEIPT_PRINT_COUNTS_ID } from './write-path/engine-order-repository';

setPremiumFlag();
const uuid = '11111111-1111-4111-8111-111111111111';
const second = '22222222-2222-4222-8222-222222222222';
const cost = 'cost_of_goods_sold';
const line = { name: 'Coffee', quantity: 2 };
const options = { keepLocalWork: { withheld: new Set([cost]) } };

function order(
	recordId = uuid,
	remoteId: string | null = '1',
	status = 'completed',
	dirty = false
) {
	return {
		uuid: recordId,
		remoteId,
		remoteKey: remoteId ?? '',
		posUserId: '',
		posStoreId: '',
		number: '',
		dateCreatedGmt: '2026-07-10T00:00:00',
		status,
		total: '10.00',
		customerId: 0,
		payload: {
			status,
			line_items: [{ ...line, [cost]: '3.00' }],
			meta_data: [{ key: '_woocommerce_pos_uuid', value: recordId }],
		},
		sync: { revision: '', partial: false, source: remoteId ? 'woo-rest' : 'skeleton' },
		local: { dirty, pendingMutationIds: [] },
	};
}

function product(id: number, recordId: string) {
	return materializeTargeted('products', {
		id,
		name: 'Coffee',
		[cost]: '3.00',
		meta_data: [{ key: '_woocommerce_pos_uuid', value: recordId }],
	}).storedDocument;
}

function queued(status?: QueuedMutation['status'], collectionName = 'orders') {
	return {
		mutationId: `${collectionName}-${status ?? 'legacy'}`,
		collectionName,
		recordId: uuid,
		operation: 'update',
		queuedAt: '2026-07-10T00:00:00Z',
		...(status && { status }),
		payload: { line_items: [{ ...line, [cost]: '3.00' }] },
		...(status === 'conflicted' && { conflictDocument: { lines: [{ ...line, [cost]: '4.00' }] } }),
	};
}

describe('cashier collection reset', () => {
	let harness: EngineHarness;
	beforeEach(async () => {
		harness = await createEngineHarness({ connectivity: 'offline' });
	});
	afterEach(async () => {
		await createEngineHarness.disposeTrackedEngines();
	});
	const collections = async () => (await harness.engine.whenActive()).database.collections;
	async function row(name: string, id: string) {
		return (await (await collections())[name].findOne(id).exec())?.toJSON();
	}
	const reset = (name: 'orders' | 'products') =>
		harness.engine.scope.resetCollection(name, options);

	it('keeps an open cart and strips its line cost', async () => {
		await harness.seed('orders', [order(uuid, null, 'pos-open', true)]);
		await reset('orders');
		expect(await row('orders', uuid)).toMatchObject({ status: 'pos-open', remoteId: null });
		expect((await row('orders', uuid)).payload.line_items).toEqual([line]);
	});

	it('keeps an unsent sale and sanitises its queued write', async () => {
		const sale = order(uuid, null);
		await harness.seed('orders', [sale]);
		const { mutationId } = await harness.engine.write({
			collection: 'orders',
			operation: 'create',
			recordId: uuid,
			payload: sale.payload,
		});
		const pending = await row(MUTATION_QUEUE_RXDB_COLLECTION, mutationId);
		expect(pending.payload.line_items).toEqual(sale.payload.line_items);
		await reset('orders');
		expect((await row('orders', uuid)).payload.line_items).toEqual([line]);
		expect(await row(MUTATION_QUEUE_RXDB_COLLECTION, mutationId)).toEqual({
			...pending,
			payload: { ...pending.payload, line_items: [line] },
		});
	});

	it('keeps a synced order with local edits', async () => {
		const edited = order(uuid, '1', 'completed', true);
		await harness.seed('orders', [edited]);
		await reset('orders');
		expect(await row('orders', uuid)).toEqual({
			...edited,
			payload: { ...edited.payload, line_items: [line] },
		});
	});

	it('drops clean synced rows', async () => {
		await harness.seed('orders', [order(), order(second, null)]);
		await reset('orders');
		expect(await row('orders', uuid)).toBeUndefined();
		expect(await row('orders', second)).toMatchObject({ remoteId: null });
	});

	it('re-stashes print counts of dropped and kept orders', async () => {
		const dropped = order();
		const kept = order(second, null);
		await harness.seed('orders', [
			{ ...dropped, local: { ...dropped.local, receiptPrintCount: 2 } },
			{ ...kept, local: { ...kept.local, receiptPrintCount: 4 } },
		]);
		await (
			await collections()
		).orders.insertLocal(RESYNC_RECEIPT_PRINT_COUNTS_ID, {
			counts: { [uuid]: 3, [second]: 1, absent: 5 },
		});
		await reset('orders');
		const stash = await (await collections()).orders.getLocal(RESYNC_RECEIPT_PRINT_COUNTS_ID);
		expect(stash?.get('counts')).toEqual({ [uuid]: 3, [second]: 4, absent: 5 });
		expect(await row('orders', uuid)).toBeUndefined();
		expect(await row('orders', second)).toMatchObject({ local: { receiptPrintCount: 4 } });
	});

	it('keeps a product with local work and drops clean products', async () => {
		await harness.seed('products', [product(1, uuid), product(2, second)]);
		await harness.seed(MUTATION_QUEUE_RXDB_COLLECTION, [queued(undefined, 'products')]);
		await reset('products');
		const kept = await row('products', uuid);
		expect(kept.payload.name).toBe('Coffee');
		expect(kept.payload).not.toHaveProperty(cost);
		expect(await row('products', second)).toBeUndefined();
	});

	it('sanitises conflicted, pending, needs-revision and rejected rows', async () => {
		const entries = (
			[undefined, 'pending', 'conflicted', 'needs-revision', 'rejected'] as const
		).map((status) => ({ ...queued(status), ...(status === 'pending' && { attempts: 0 }) }));
		await harness.seed(MUTATION_QUEUE_RXDB_COLLECTION, entries);
		await reset('orders');
		for (const entry of entries) {
			expect(await row(MUTATION_QUEUE_RXDB_COLLECTION, entry.mutationId)).toEqual({
				...entry,
				payload: { line_items: [line] },
				...(entry.conflictDocument && { conflictDocument: { lines: [line] } }),
			});
		}
	});

	it('keeps the payload of a pending row that was pushed before', async () => {
		const entry = { ...queued('pending'), mutationId: 'orders-attempted', attempts: 1 };
		await harness.seed(MUTATION_QUEUE_RXDB_COLLECTION, [entry]);
		await reset('orders');
		const kept = await row(MUTATION_QUEUE_RXDB_COLLECTION, entry.mutationId);
		expect(kept).toEqual(entry);
		expect(kept.payload.line_items).toEqual([{ ...line, [cost]: '3.00' }]);
	});

	it('strips the conflict document of a pushed-before conflicted row but keeps its payload', async () => {
		const entry = { ...queued('conflicted'), mutationId: 'orders-attempted-conflict', attempts: 2 };
		await harness.seed(MUTATION_QUEUE_RXDB_COLLECTION, [entry]);
		await reset('orders');
		expect(await row(MUTATION_QUEUE_RXDB_COLLECTION, entry.mutationId)).toEqual({
			...entry,
			conflictDocument: { lines: [line] },
		});
	});

	it('leaves claimed, internal and other-collection queue rows alone', async () => {
		const entries = [queued('claimed'), queued('internal'), queued('pending', 'products')];
		const pending = queued('pending');
		await harness.seed(MUTATION_QUEUE_RXDB_COLLECTION, [...entries, pending]);
		await reset('orders');
		for (const entry of entries)
			expect(await row(MUTATION_QUEUE_RXDB_COLLECTION, entry.mutationId)).toEqual(entry);
		expect(
			(await row(MUTATION_QUEUE_RXDB_COLLECTION, pending.mutationId)).payload.line_items
		).toEqual([line]);
	});

	it('with nothing withheld keeps local work unchanged', async () => {
		const cart = order(uuid, null, 'pos-open', true);
		const entry = queued('conflicted');
		await harness.seed('orders', [cart]);
		await harness.seed(MUTATION_QUEUE_RXDB_COLLECTION, [entry]);
		await harness.engine.scope.resetCollection('orders', {
			keepLocalWork: { withheld: new Set() },
		});
		expect(await row('orders', uuid)).toEqual(cart);
		expect(await row(MUTATION_QUEUE_RXDB_COLLECTION, entry.mutationId)).toEqual(entry);
	});

	it("leaves another cashier's scope untouched", async () => {
		const other = { ...harness.identity, cashierId: `${harness.identity.cashierId}-other` };
		const cart = order(uuid, null, 'pos-open', true);
		const item = product(1, uuid);
		await harness.seed('products', [item]);
		await harness.seed('orders', [cart]);
		await harness.engine.scope.switch(other);
		await harness.seed('products', [item]);
		await harness.seed('orders', [cart]);
		const active = await harness.engine.scope.switch(harness.identity);
		for (const name of ['products', 'orders'] as const)
			await harness.engine.scope.resetCollection(name, {
				...options,
				expectScopeId: active.scopeId,
			});
		expect(await row('products', uuid)).toBeUndefined();
		expect((await row('orders', uuid)).payload.line_items).toEqual([line]);
		await harness.engine.scope.switch(other);
		expect(await row('products', uuid)).toEqual(item);
		expect(await row('orders', uuid)).toEqual(cart);
	});

	it('refuses when the active scope is not the expected one', async () => {
		const original = await harness.engine.whenActive();
		await harness.engine.scope.switch({
			...harness.identity,
			cashierId: `${harness.identity.cashierId}-other`,
		});
		const item = product(1, uuid);
		await harness.seed('products', [item]);
		await expect(
			harness.engine.scope.resetCollection('products', {
				...options,
				expectScopeId: original.scopeId,
			})
		).rejects.toThrow(/active scope changed/);
		expect(await row('products', uuid)).toEqual(item);
	});

	it('keepLocalWork on the mutation queue throws', async () => {
		await expect(
			harness.engine.scope.resetCollection(MUTATION_QUEUE_COLLECTION, options)
		).rejects.toThrow('keepLocalWork cannot apply to the mutation queue');
	});
});
