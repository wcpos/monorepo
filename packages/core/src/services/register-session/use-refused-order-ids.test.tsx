/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import { Subject } from 'rxjs';

import { observeDescribedQueueRows } from '@wcpos/query';

import { useRefusedOrderIds } from './use-refused-order-ids';

const mockEngine = {};
let mockRows: Subject<{ recordId: string; status: string; residentRead: string }[]>;
jest.mock('@wcpos/query', () => ({
	useQueryRuntime: () => ({ engine: mockEngine }),
	TERMINAL_QUEUE_STATUSES: ['conflicted', 'needs-revision', 'rejected'],
	observeDescribedQueueRows: jest.fn(() => mockRows.asObservable()),
}));

beforeEach(() => {
	mockRows = new Subject();
});

it('Q1: follows the record ids of terminal order rows until they clear', () => {
	const { result } = renderHook(useRefusedOrderIds);
	expect(observeDescribedQueueRows).toHaveBeenCalledWith(mockEngine, {
		statuses: ['conflicted', 'needs-revision', 'rejected'],
		collectionName: 'orders',
	});
	expect(result.current.size).toBe(0);
	act(() =>
		mockRows.next([
			{ recordId: 'a', status: 'conflicted', residentRead: 'ok' },
			{ recordId: 'b', status: 'conflicted', residentRead: 'ok' },
		])
	);
	expect(result.current).toEqual(new Set(['a', 'b']));
	act(() => mockRows.next([]));
	expect(result.current.size).toBe(0);
});

it('Q2: a queue read error clears the ids without throwing', () => {
	const { result } = renderHook(useRefusedOrderIds);
	act(() => mockRows.next([{ recordId: 'a', status: 'conflicted', residentRead: 'ok' }]));
	expect(result.current.has('a')).toBe(true);
	act(() => mockRows.error(new Error('read failed')));
	expect(result.current.size).toBe(0);
});

it.each<[string, string, boolean]>([
	['conflicted', 'ok', true],
	['needs-revision', 'ok', true],
	['conflicted', 'missing', true],
	['rejected', 'ok', false],
	['rejected', 'failed', false],
	['rejected', 'missing', true],
])('Q3: a %s row whose order read is %s counts: %s', (status, residentRead, counts) => {
	const { result } = renderHook(useRefusedOrderIds);
	act(() => mockRows.next([{ recordId: 'a', status, residentRead }]));
	expect(result.current.has('a')).toBe(counts);
});
