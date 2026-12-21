/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import { Subject } from 'rxjs';

import { observeOrdersAwaitingAnswer } from '@wcpos/query/store-local';

import { useUnansweredOrderIds } from './use-unanswered-order-ids';

let mockStoreDB: object | null;
let mockIds: Subject<ReadonlySet<string>>;
jest.mock('../../contexts/app-state', () => ({
	useStoreSession: () => ({ storeDB: mockStoreDB }),
}));
jest.mock('@wcpos/query/store-local', () => ({
	observeOrdersAwaitingAnswer: jest.fn(() => mockIds.asObservable()),
}));

beforeEach(() => {
	mockStoreDB = {};
	mockIds = new Subject();
	jest.clearAllMocks();
});

it('follows unanswered orders until they clear', () => {
	const { result } = renderHook(useUnansweredOrderIds);
	expect(observeOrdersAwaitingAnswer).toHaveBeenCalledWith(mockStoreDB);
	expect(result.current.size).toBe(0);
	act(() => mockIds.next(new Set(['a', 'b'])));
	expect(result.current).toEqual(new Set(['a', 'b']));
	act(() => mockIds.next(new Set()));
	expect(result.current.size).toBe(0);
});

it('is empty without a store database', () => {
	mockStoreDB = null;
	const { result } = renderHook(useUnansweredOrderIds);
	expect(result.current.size).toBe(0);
	expect(observeOrdersAwaitingAnswer).not.toHaveBeenCalled();
});

it('clears the ids after a read error', () => {
	const { result } = renderHook(useUnansweredOrderIds);
	act(() => mockIds.next(new Set(['a'])));
	expect(result.current.has('a')).toBe(true);
	act(() => mockIds.error(new Error('read failed')));
	expect(result.current.size).toBe(0);
});
