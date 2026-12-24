import { resetCashierCollections, scopeHoldsField } from '../src/cashier-reset';
import { createEngineDatabase, createFakeEngine, engineProduct } from '../src/testing';

import type { RxDatabase } from 'rxdb';

describe('cashier reset', () => {
	let database: RxDatabase;
	let engine: ReturnType<typeof createFakeEngine>;
	const options = { scopeId: 'test-scope', withheld: new Set(['cost_of_goods_sold']) };
	beforeEach(async () => {
		database = await createEngineDatabase();
		engine = createFakeEngine(database);
	});
	afterEach(async () => {
		await database.close();
	});

	it('pushes, resets in order, seeds orders, then refills', async () => {
		const reset = jest.spyOn(engine.scope, 'resetCollection').mockResolvedValue('reset');
		const sync = jest.spyOn(engine, 'sync');
		await resetCashierCollections(engine, ['orders', 'products', 'orders'], options);
		expect(reset.mock.calls).toEqual(
			['variations', 'products', 'orders'].map((name) => [
				name,
				{ expectScopeId: options.scopeId, keepLocalWork: { withheld: options.withheld } },
			])
		);
		expect(engine.syncCalls).toEqual([
			'write-drain',
			'order-window-seed',
			'product-browse-window-seed',
			'scheduler-drain',
		]);
		expect(sync.mock.invocationCallOrder[0]).toBeLessThan(reset.mock.invocationCallOrder[0]);
		expect(reset.mock.invocationCallOrder[2]).toBeLessThan(sync.mock.invocationCallOrder[1]);
	});

	it('an orders-only reset (#632 shape) resets orders alone and seeds orders', async () => {
		await resetCashierCollections(engine, ['orders'], options);
		expect(engine.resetCalls).toEqual(['orders']);
		expect(engine.syncCalls).toEqual(['write-drain', 'order-window-seed', 'scheduler-drain']);
	});

	it('a failed reset stops the run', async () => {
		const error = new Error('reset failed');
		const reset = jest
			.spyOn(engine.scope, 'resetCollection')
			.mockResolvedValueOnce('reset')
			.mockRejectedValueOnce(error);
		await expect(resetCashierCollections(engine, ['orders', 'products'], options)).rejects.toBe(
			error
		);
		expect(reset.mock.calls.map(([name]) => name)).toEqual(['variations', 'products']);
		expect(engine.syncCalls).toEqual(['write-drain']);
		expect(engine.requireCalls).toEqual([]);
	});

	it('an empty list does nothing', async () => {
		await resetCashierCollections(engine, [], options);
		expect(engine.syncCalls).toEqual([]);
		expect(engine.resetCalls).toEqual([]);
		expect(engine.requireCalls).toEqual([]);
	});

	it('scopeHoldsField finds a resident carrying the field and not one without it', async () => {
		const field = 'cost_of_goods_sold';
		await database.collections.products.insert(engineProduct({ uuid: 'clean', id: 1 }));
		expect(await scopeHoldsField(engine, 'products', field, options.scopeId)).toBe(false);
		await database.collections.products.insert(
			engineProduct({ uuid: 'with-cost', id: 2, [field]: 0 })
		);
		expect(await scopeHoldsField(engine, 'products', field, options.scopeId)).toBe(true);
		await expect(scopeHoldsField(engine, 'products', field, 'another-scope')).rejects.toThrow(
			/active scope changed/
		);
	});
});
