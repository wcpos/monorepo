/**
 * @jest-environment jsdom
 */
import { renderHook } from '@testing-library/react';

import type { PayloadChanges } from '@wcpos/query/mutations';
import { getLogger } from '@wcpos/utils/logger';

import { useOrderFieldsWrite } from './use-order-fields-write';

const mockLocalPatch = jest.fn();
jest.mock('../../hooks/mutations/use-local-mutation', () => ({
	useLocalMutation: () => ({ localPatch: mockLocalPatch }),
}));
jest.mock('../../../../contexts/translations', () => ({
	useT: () => (key: string) =>
		jest.requireActual('../../../../contexts/translations/locales/en/core.json')[key],
}));

const order = { uuid: 'order-1' } as never;
const sentence = 'Remove the gift card or store credit before changing this order.';
const warn = jest.mocked(getLogger(['test']).warn);
let patch: Record<string, unknown>;
beforeEach(() => {
	warn.mockClear();
	mockLocalPatch.mockImplementation(async ({ changes }: { changes: PayloadChanges }) => {
		patch = changes({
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
		});
		return { document: order, changes: patch };
	});
});

it('currency change is refused with the stored-value sentence', async () => {
	const { result } = renderHook(useOrderFieldsWrite);
	expect(await result.current.writeOrderFields(order, { currency: 'EUR' })).toBe(false);
	expect(patch).toEqual({});
	expect(warn).toHaveBeenCalledWith(sentence, { showToast: true, context: { orderId: 'order-1' } });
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
