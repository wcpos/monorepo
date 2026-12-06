/** @jest-environment jsdom */
import { renderHook } from '@testing-library/react';

import { readStoredValueSales } from '@wcpos/query/store-local';

import { useCartWrite } from './use-cart-write';
import { useStoredValueContract } from '../../hooks/use-pos-contract';
import { resolveCartWrite } from '../../../../../jest/cart-write';

const mockStoreDB = {};
const mockPatch = jest.fn();
const mockCommit = jest.fn();
jest.mock('../../hooks/use-pos-contract', () => ({ useStoredValueContract: jest.fn() }));
jest.mock('../../../../contexts/app-state', () => ({
	useStoreSession: () => ({ storeDB: mockStoreDB }),
}));
jest.mock('@wcpos/query/store-local', () => ({ readStoredValueSales: jest.fn() }));
jest.mock('../../hooks/mutations/use-local-mutation', () => ({
	useLocalMutation: () => ({ localPatch: resolveCartWrite(mockPatch) }),
}));
jest.mock('./use-boundary-commit', () => ({ useBoundaryCommit: () => mockCommit }));
jest.mock('../hooks/use-cart-config', () => jest.requireActual('../../../../../jest/cart-write'));
jest.mock('../contexts/order-money-divergence', () => ({
	useServerOwnsMoneyReader: () => () => false,
}));

const document = { uuid: 'cart', payload: { status: 'pos-open' }, getLatest: () => document };
const input = { document, data: { currency: 'EUR' }, queue: {} } as Parameters<
	ReturnType<typeof useCartWrite>['settledWrite']
>[0];
beforeEach(() => {
	jest.clearAllMocks();
	jest.mocked(useStoredValueContract).mockReturnValue({ rev: '1', extensions: [] });
	jest.mocked(readStoredValueSales).mockResolvedValue([]);
	mockPatch.mockResolvedValue('written');
});

it('an unsettled stored-value sale refuses the cart write with the still-checking refusal and writes nothing', async () => {
	jest
		.mocked(readStoredValueSales)
		.mockResolvedValueOnce([{ state: 'confirmed', lineId: '1' }] as never);
	const { result } = renderHook(useCartWrite);
	expect(await result.current.settledWrite(input)).toEqual({
		deny: { reasonKey: 'pos_checkout.stored_value_still_checking' },
	});
	expect(readStoredValueSales).toHaveBeenCalledWith(mockStoreDB, 'cart');
	expect(mockPatch).not.toHaveBeenCalled();
	expect(mockCommit).not.toHaveBeenCalled();
});

it('a settled order writes as before', async () => {
	const { result } = renderHook(useCartWrite);
	expect(await result.current.settledWrite(input)).toBe('written');
	expect(mockPatch).toHaveBeenCalledWith({
		document,
		data: expect.objectContaining({ currency: 'EUR' }),
	});
});

it('with the contract off the sales doc is never read', async () => {
	jest.mocked(useStoredValueContract).mockReturnValue(null);
	const { result } = renderHook(useCartWrite);
	expect(await result.current.settledWrite(input)).toBe('written');
	expect(readStoredValueSales).not.toHaveBeenCalled();
});
