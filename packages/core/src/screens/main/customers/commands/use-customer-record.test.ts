/** @jest-environment jsdom */
import { renderHook } from '@testing-library/react';

import type { ReadonlyEngineRecord } from '@wcpos/query';
import { CreateScopeChangedTwiceError } from '@wcpos/query/mutations';

import { useCustomerRecord } from './use-customer-record';

const mockCreate = jest.fn();
const mockMutationOptions = jest.fn();
const mockLocalPatch = jest.fn();

jest.mock('../../hooks/mutations/use-mutation', () => ({
	useMutation: (options: unknown) => {
		mockMutationOptions(options);
		return { create: mockCreate };
	},
}));
jest.mock('../../hooks/mutations/use-local-mutation', () => ({
	useLocalMutation: () => ({ localPatch: mockLocalPatch }),
}));
let mockCanViewCustomerDetails = true;
jest.mock('../../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ caps: { canViewCustomerDetails: mockCanViewCustomerDetails } }),
}));

const customer = {
	uuid: 'customer-1',
	payload: { first_name: 'Ada' },
} as unknown as ReadonlyEngineRecord<'customers'>;

describe('useCustomerRecord', () => {
	beforeEach(() => jest.resetAllMocks());

	it('catches the already-toasted scope-changed-twice create rejection', async () => {
		mockCreate.mockRejectedValue(new CreateScopeChangedTwiceError('customers'));
		const { result } = renderHook(() => useCustomerRecord());
		await expect(result.current.createCustomer({ first_name: 'Ada' })).resolves.toBeUndefined();
	});

	it('returns the created customer for the screen to navigate back', async () => {
		mockCreate.mockResolvedValue(customer);
		const { result } = renderHook(() => useCustomerRecord());
		await expect(result.current.createCustomer({ first_name: 'Ada' })).resolves.toBe(customer);
		expect(mockCreate).toHaveBeenCalledWith({ data: { first_name: 'Ada' } });
		expect(mockMutationOptions).toHaveBeenCalledWith({
			collectionName: 'customers',
			showSuccessToast: false,
		});
	});

	it.each([undefined, {}])('does not report a save without a document (%p)', async (saved) => {
		mockLocalPatch.mockResolvedValue(saved);
		const { result } = renderHook(() => useCustomerRecord());
		await expect(
			result.current.saveCustomerFields(customer, { first_name: 'Updated' })
		).resolves.toBe(false);
	});

	it('reports a saved document so the form can push and toast', async () => {
		mockLocalPatch.mockResolvedValue({ document: customer });
		const { result } = renderHook(() => useCustomerRecord());
		await expect(
			result.current.saveCustomerFields(customer, { first_name: 'Updated' })
		).resolves.toBe(true);
		expect(mockLocalPatch).toHaveBeenCalledWith({
			document: customer,
			data: { first_name: 'Updated' },
		});
	});

	it('forwards local write rejection to the form error handler', async () => {
		const error = new Error('write failed');
		mockLocalPatch.mockRejectedValue(error);
		const { result } = renderHook(() => useCustomerRecord());
		await expect(
			result.current.saveCustomerFields(customer, { first_name: 'Updated' })
		).rejects.toBe(error);
	});
});

describe('useCustomerRecord without contact details (roadmap#633)', () => {
	afterEach(() => {
		mockCanViewCustomerDetails = true;
	});

	it('without contact details, a create sends no blank withheld key and keeps the typed email', async () => {
		mockCanViewCustomerDetails = false;
		mockCreate.mockResolvedValue(customer);
		const { result } = renderHook(() => useCustomerRecord());
		await result.current.createCustomer({
			first_name: 'Ada',
			email: 'ada@example.com',
			billing: { first_name: 'Ada', email: 'ada@example.com', phone: '', company: '', city: '' },
			shipping: { first_name: 'Ada', address_1: '', city: '' },
		});
		expect(mockCreate).toHaveBeenCalledWith({
			data: {
				first_name: 'Ada',
				email: 'ada@example.com',
				billing: { first_name: 'Ada', email: 'ada@example.com', city: '' },
				shipping: { first_name: 'Ada', city: '' },
			},
		});
	});

	it('without contact details, clearing the company and street writes no blank withheld key', async () => {
		mockCanViewCustomerDetails = false;
		mockLocalPatch.mockResolvedValue({ document: customer });
		const { result } = renderHook(() => useCustomerRecord());
		await result.current.saveCustomerFields(customer, {
			billing: { first_name: 'Ada', company: '', address_1: '', city: 'Perth' },
		} as never);
		expect(mockLocalPatch).toHaveBeenCalledWith({
			document: customer,
			data: { billing: { first_name: 'Ada', city: 'Perth' } },
		});
	});

	it('a cashier with every permission sees no change: blanks are written as before', async () => {
		mockLocalPatch.mockResolvedValue({ document: customer });
		mockCreate.mockResolvedValue(customer);
		const { result } = renderHook(() => useCustomerRecord());
		const data = { email: '', billing: { company: '', address_1: '', phone: '' } };
		await result.current.createCustomer(data);
		await result.current.saveCustomerFields(customer, data as never);
		expect(mockCreate).toHaveBeenCalledWith({ data });
		expect(mockLocalPatch).toHaveBeenCalledWith({ document: customer, data });
	});
});
