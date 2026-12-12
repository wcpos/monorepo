/** @jest-environment jsdom */
import { renderHook } from '@testing-library/react';

import { createTestT } from '../../../../../../../jest/translate';
import { useStoredValueContract } from '../../../../hooks/use-pos-contract';
import { storedValueMethod, useWithStoredValue } from './method';

const mockT = createTestT();
jest.mock('../../../../../../contexts/translations', () => ({ useT: () => mockT }));
jest.mock('../../../../hooks/use-pos-contract', () => ({ useStoredValueContract: jest.fn() }));

const contract = {
	rev: '1',
	extensions: [{ id: 'pw', tax: null, types: [], order_shape: 'reduces_total' as const }],
};
const methods = [{ ...storedValueMethod('Cash'), id: 'cash', order: 0 }];
const byId = new Map(methods.map((method) => [method.id, method]));

it('contract null returns the same methods and map', () => {
	jest.mocked(useStoredValueContract).mockReturnValue(null);
	const { result } = renderHook(() => useWithStoredValue(methods, byId));
	expect(result.current.contract).toBeNull();
	expect(result.current.methods).toBe(methods);
	expect(result.current.byId).toBe(byId);
});

it("contract present appends the till's tile last", () => {
	jest.mocked(useStoredValueContract).mockReturnValue(contract);
	const { result, rerender } = renderHook(() => useWithStoredValue(methods, byId));
	const tile = result.current.byId.get('wcpos_stored_value');
	expect(tile).toMatchObject({
		title: 'Gift card or store credit',
		order: Number.MAX_SAFE_INTEGER,
	});
	expect(result.current.methods).toEqual([...methods, tile]);
	expect(byId.has('wcpos_stored_value')).toBe(false);
	const first = result.current;
	rerender();
	expect(result.current).toBe(first);
});

it('a store descriptor with the same id wins', () => {
	jest.mocked(useStoredValueContract).mockReturnValue(contract);
	const store = storedValueMethod('Store title');
	const { result } = renderHook(() => useWithStoredValue([store], new Map([[store.id, store]])));
	expect(result.current.methods).toEqual([store]);
	expect(result.current.byId.get(store.id)).toBe(store);
});
