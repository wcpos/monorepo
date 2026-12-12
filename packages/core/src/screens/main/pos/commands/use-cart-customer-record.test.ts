/** @jest-environment jsdom */
import { renderHook } from '@testing-library/react';

import { useCartCustomerRecord } from './use-cart-customer-record';

const mockPatchRecord = jest.fn();
const mockCustomer = { uuid: 'customer-9' };
let mockCanViewCustomerDetails = true;

jest.mock('@wcpos/query', () => ({ useQueryRuntime: () => ({ engine: {} }) }));
jest.mock('@wcpos/query/record-readers', () => ({
	readCustomerByWooId: async () => mockCustomer,
}));
jest.mock('../../hooks/mutations/use-mutation', () => ({
	useMutation: () => ({ create: jest.fn(), patchRecord: mockPatchRecord }),
}));
jest.mock('../../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ caps: { canViewCustomerDetails: mockCanViewCustomerDetails } }),
}));

const billing = { first_name: 'Ada', email: '', phone: '', company: '', address_1: '', city: '' };
const shipping = { first_name: 'Ada', phone: '', address_2: '', country: 'AU' };

beforeEach(() => {
	mockPatchRecord.mockReset().mockResolvedValue({ uuid: 'customer-9' });
	mockCanViewCustomerDetails = true;
});

it('without contact details, Update customer too sends no blank withheld key', async () => {
	mockCanViewCustomerDetails = false;
	const { result } = renderHook(() => useCartCustomerRecord());
	await expect(
		result.current.saveCustomerAddresses(9, { billing, shipping } as never)
	).resolves.toEqual({ status: 'saved', customer: mockCustomer });
	expect(mockPatchRecord).toHaveBeenCalledWith({
		document: mockCustomer,
		data: {
			billing: { first_name: 'Ada', city: '' },
			shipping: { first_name: 'Ada', country: 'AU' },
			tax_ids: [],
		},
	});
});

it('a cashier with every permission sees no change', async () => {
	const { result } = renderHook(() => useCartCustomerRecord());
	await result.current.saveCustomerAddresses(9, { billing, shipping } as never);
	expect(mockPatchRecord).toHaveBeenCalledWith({
		document: mockCustomer,
		data: { billing, shipping, tax_ids: [] },
	});
});
