/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';

import { useStoredValueBalances } from './use-stored-value-balances';

const mockStoreDB = {};
const mockRead = jest.fn();
const mockContract = jest.fn();
jest.mock('../../../../../../contexts/app-state', () => ({
	useStoreSession: () => ({ storeDB: mockStoreDB }),
}));
jest.mock('../../../../hooks/use-pos-contract', () => ({
	useStoredValueContract: () => mockContract(),
}));
jest.mock('@wcpos/query/store-local', () => ({
	readStoredValueSales: (...args: unknown[]) => mockRead(...args),
}));

const confirmed = {
	state: 'confirmed',
	lineId: '419',
	balanceAfter: '0.00',
	body: { instrument: { code: 'PRIVATE' } },
};
beforeEach(() => {
	mockContract.mockReturnValue({});
	mockRead.mockReset();
});

it('confirmed lines with a quote balance, keyed by line_id', async () => {
	mockRead.mockResolvedValue([confirmed, { ...confirmed, lineId: '420', balanceAfter: '4.20' }]);
	const { result } = renderHook(() => useStoredValueBalances('paid'));
	await act(async () => {});
	expect(mockRead).toHaveBeenCalledWith(mockStoreDB, 'paid');
	expect(result.current).toEqual({ '419': '0.00', '420': '4.20' });
});

it('no contract, no read and undefined', () => {
	mockContract.mockReturnValue(null);
	const { result } = renderHook(() => useStoredValueBalances('paid'));
	expect(mockRead).not.toHaveBeenCalled();
	expect(result.current).toBeUndefined();
});

it('sent or balance-less sales are left out', async () => {
	mockRead.mockResolvedValue([
		{ ...confirmed, state: 'sent' },
		{ ...confirmed, balanceAfter: null },
		{ ...confirmed, lineId: null },
	]);
	const { result } = renderHook(() => useStoredValueBalances('paid'));
	await act(async () => {});
	expect(mockRead).toHaveBeenCalledTimes(1);
	expect(result.current).toBeUndefined();
});
