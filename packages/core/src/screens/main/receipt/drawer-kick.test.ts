/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';

import {
	markSaleReceiptPrinted,
	resetSaleReceiptPrints,
	useSaleReceiptPrinted,
} from './drawer-kick';

// A receipt view already open on a sale must hear the sale's mark by itself, with no rerender
// from its host: that is what keeps a second view from opening the drawer again (#4094, #4105).
describe('useSaleReceiptPrinted', () => {
	beforeEach(() => resetSaleReceiptPrints());

	it('a mounted view turns true when its sale is marked', () => {
		const { result } = renderHook(() => useSaleReceiptPrinted('a'));
		expect(result.current).toBe(false);
		act(() => markSaleReceiptPrinted('a'));
		expect(result.current).toBe(true);
	});

	it("another sale's mark leaves it false", () => {
		const { result } = renderHook(() => useSaleReceiptPrinted('a'));
		act(() => markSaleReceiptPrinted('b'));
		expect(result.current).toBe(false);
	});

	it('a reset turns a mounted true view back to false', () => {
		markSaleReceiptPrinted('a');
		const { result } = renderHook(() => useSaleReceiptPrinted('a'));
		expect(result.current).toBe(true);
		act(() => resetSaleReceiptPrints());
		expect(result.current).toBe(false);
	});
});
