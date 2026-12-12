/**
 * @jest-environment jsdom
 */
import { renderHook } from '@testing-library/react';

import type { PayloadChanges } from '@wcpos/query/mutations';
import { getLogger } from '@wcpos/utils/logger';
import { readStoredValueSales } from '@wcpos/query/store-local';

import { useOrderFieldsWrite } from './use-order-fields-write';
import { markStoredValuePaying } from '../checkout/payments/stored-value/order-stored-value';

const mockLocalPatch = jest.fn();
jest.mock('../../hooks/mutations/use-local-mutation', () => ({
	useLocalMutation: () => ({ localPatch: mockLocalPatch }),
}));
jest.mock('../../../../contexts/translations', () => ({
	useT: () => (key: string) =>
		jest.requireActual('../../../../contexts/translations/locales/en/core.json')[key],
}));

jest.mock('../../../../contexts/app-state', () => ({ useStoreSession: () => ({ storeDB: {} }) }));
jest.mock('../../hooks/use-pos-contract', () => ({ useStoredValueContract: () => ({}) }));
jest.mock('@wcpos/query/store-local', () => ({ readStoredValueSales: jest.fn() }));
let payload: Record<string, unknown>;
const order = { uuid: 'order-1', getLatest: () => ({ payload }) } as never;
const sentence = 'Remove the gift card or store credit before changing this order.';
const warn = jest.mocked(getLogger(['test']).warn);
let patch: Record<string, unknown>;
beforeEach(() => {
	warn.mockClear();
	jest.mocked(readStoredValueSales).mockResolvedValue([]);
	payload = {
		status: 'pos-open',
		currency: 'USD',
		stored_value: [
			{
				extension: 'pw',
				order_shape: 'reduces_total',
				kind: 'gift_card',
				line_id: '1',
				code: 'PW1',
				display: 'Gift card',
				amount: '30.00',
			},
		],
	};
	mockLocalPatch.mockImplementation(async ({ changes }: { changes: PayloadChanges }) => {
		patch = changes(payload);
		return { document: order, changes: patch };
	});
});

it('currency change is refused with the stored-value sentence', async () => {
	const { result } = renderHook(useOrderFieldsWrite);
	expect(await result.current.writeOrderFields(order, { currency: 'EUR' })).toBe(false);
	expect(patch).toEqual({});
	expect(warn).toHaveBeenCalledWith(sentence, { showToast: true, context: { orderId: 'order-1' } });
});

it('an unsettled sale refuses a currency change with the still-checking sentence', async () => {
	delete payload.stored_value;
	jest
		.mocked(readStoredValueSales)
		.mockResolvedValueOnce([{ state: 'confirmed', lineId: '1' }] as never);
	const { result } = renderHook(useOrderFieldsWrite);
	expect(await result.current.writeOrderFields(order, { currency: 'EUR' })).toBe(false);
	expect(patch).toEqual({});
	expect(warn).toHaveBeenCalledWith('Still checking this code with the store. Press Pay again.', {
		showToast: true,
		context: { orderId: 'order-1' },
	});
});

it('a pay that starts after the sales read refuses a currency change', async () => {
	delete payload.stored_value;
	const { result } = renderHook(useOrderFieldsWrite);
	let release: (() => void) | undefined;
	try {
		const written = await result.current.writeOrderFields(order, () => {
			release = markStoredValuePaying('order-1');
			return { currency: 'EUR' };
		});
		expect(written).toBe(false);
		expect(patch).toEqual({});
		expect(warn).toHaveBeenCalledWith('Still checking this code with the store. Press Pay again.', {
			showToast: true,
			context: { orderId: 'order-1' },
		});
	} finally {
		release?.();
	}
});

it('a completed order with stored value saves a currency change', async () => {
	payload.status = 'completed';
	const { result } = renderHook(useOrderFieldsWrite);
	expect(await result.current.writeOrderFields(order, { currency: 'EUR' })).toBe(true);
	expect(patch).toEqual({ currency: 'EUR' });
	expect(warn).not.toHaveBeenCalled();
});

it('tax-basis override change is refused', async () => {
	const { result } = renderHook(useOrderFieldsWrite);
	expect(
		await result.current.writeOrderFields(order, () => ({
			meta_data: [{ key: '_woocommerce_pos_tax_based_on', value: 'billing' }],
		}))
	).toBe(false);
	expect(patch).toEqual({});
	expect(warn).toHaveBeenCalledWith(sentence, expect.objectContaining({ showToast: true }));
});

it('customer note still saves', async () => {
	const { result } = renderHook(useOrderFieldsWrite);
	expect(await result.current.writeOrderFields(order, () => ({ customer_note: 'Collect' }))).toBe(
		true
	);
	expect(patch).toEqual({ customer_note: 'Collect' });
	expect(warn).not.toHaveBeenCalled();
});
