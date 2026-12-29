/** @jest-environment jsdom */
import { renderHook } from '@testing-library/react';

import { useTaxIdMeta } from './use-tax-id-meta';

let mockSite: { uuid: string } | undefined;
let mockKeys: string[];
jest.mock('../../../contexts/app-state', () => ({ useAppState: () => ({ site: mockSite }) }));
jest.mock('@wcpos/query/user-db', () => ({
	taxIdMetaKeys: (uuid?: string) => (uuid === 'site-1' ? mockKeys : []),
}));

const number = '_billing_vat_number';
beforeEach(() => {
	mockSite = { uuid: 'site-1' };
	mockKeys = [number];
});

it('leaves a key learned after opening unlocked until the next mount', () => {
	mockKeys = [];
	const { result, rerender, unmount } = renderHook(() => useTaxIdMeta('orders'));
	expect(result.current(number)).toBe(false);
	mockKeys = [number];
	rerender();
	expect(result.current(number)).toBe(false);
	unmount();
	const next = renderHook(() => useTaxIdMeta('orders')).result.current;
	expect(next(number)).toBe(true);
});

it('matches orders exactly and ignores leading underscores on both sides for customers', () => {
	mockKeys = [number, 'billing_cpf'];
	const order = renderHook(() => useTaxIdMeta('orders')).result.current;
	const customer = renderHook(() => useTaxIdMeta('customers')).result.current;
	expect(order('billing_vat_number')).toBe(false);
	expect(customer('billing_vat_number')).toBe(true);
	expect(customer('__billing_cpf')).toBe(true);
	expect(customer('billingcpf')).toBe(false);
});

it('locks nothing without a site', () => {
	mockSite = undefined;
	const { result } = renderHook(() => useTaxIdMeta('customers'));
	expect(result.current(number)).toBe(false);
});
