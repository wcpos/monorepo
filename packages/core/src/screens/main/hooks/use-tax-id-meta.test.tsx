/** @jest-environment jsdom */
import { renderHook } from '@testing-library/react';

import { useTaxIdMeta } from './use-tax-id-meta';

let mockSite: { uuid: string } | undefined;
let mockKeys: string[];
jest.mock('../../../contexts/app-state', () => ({ useAppState: () => ({ site: mockSite }) }));
jest.mock('@wcpos/query/user-db', () => ({
	taxIdMetaKeys: (uuid?: string) => (uuid === 'site-1' ? mockKeys : []),
}));

const number = { id: 9, key: '_billing_vat_number', value: 'old' };
const note = { key: 'note', value: 'edited' };
beforeEach(() => {
	mockSite = { uuid: 'site-1' };
	mockKeys = [number.key];
});

it('keeps sending a key learned after opening until the next mount', () => {
	mockKeys = [];
	const { result, rerender, unmount } = renderHook(() => useTaxIdMeta('order'));
	expect(result.current.isTaxIdKey(number.key)).toBe(false);
	mockKeys = [number.key];
	rerender();
	expect(result.current.isTaxIdKey(number.key)).toBe(false);
	expect(result.current.withoutTaxIds([number, note])).toEqual([number, note]);
	unmount();
	const next = renderHook(() => useTaxIdMeta('order')).result.current;
	expect(next.isTaxIdKey(number.key)).toBe(true);
	expect(next.withoutTaxIds([number, note])).toEqual([note]);
});

it('matches orders exactly and ignores leading underscores on both sides for customers', () => {
	mockKeys = [number.key, 'billing_cpf'];
	const order = renderHook(() => useTaxIdMeta('order')).result.current;
	const customer = renderHook(() => useTaxIdMeta('customer')).result.current;
	expect(order.isTaxIdKey('billing_vat_number')).toBe(false);
	expect(customer.isTaxIdKey('billing_vat_number')).toBe(true);
	expect(customer.isTaxIdKey('__billing_cpf')).toBe(true);
	expect(customer.isTaxIdKey('billingcpf')).toBe(false);
});

it('locks nothing without a site', () => {
	mockSite = undefined;
	const { result } = renderHook(() => useTaxIdMeta('customer'));
	expect(result.current.withoutTaxIds([number])).toEqual([number]);
});
