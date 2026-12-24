/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import { Subject } from 'rxjs';

import { observeOrdersAwaitingAnswer } from '@wcpos/query/store-local';

import { useUnansweredOrderIds } from './use-unanswered-order-ids';

let mockStoreDB: object | null;
let mockIds: Subject<ReadonlyMap<string, 'unanswered' | 'refused'>>;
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
	const waits = new Map<string, 'unanswered' | 'refused'>([
		['a', 'unanswered'],
		['b', 'refused'],
	]);
	act(() => mockIds.next(waits));
	expect(result.current).toEqual(waits);
	act(() => mockIds.next(new Map()));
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
	act(() => mockIds.next(new Map([['a', 'unanswered']])));
	expect(result.current.has('a')).toBe(true);
	act(() => mockIds.error(new Error('read failed')));
	expect(result.current.size).toBe(0);
});
