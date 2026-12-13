/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';

import { restoreVoidedOrder, voidOrder } from '@wcpos/query/mutations';
import { getLogger } from '@wcpos/utils/logger';

import { useVoidOrder } from './use-void-order';
import { withoutReturnedLines } from '../checkout/payments/stored-value/use-return-stored-value-sales';

const mockReturnSales = jest.fn();
jest.mock('../checkout/payments/stored-value/use-return-stored-value-sales', () => ({
	...jest.requireActual('../checkout/payments/stored-value/use-return-stored-value-sales'),
	useReturnStoredValueSales: () => mockReturnSales,
}));
jest.mock('../checkout/payments/stored-value/return-sale', () => ({}));
jest.mock('../../../../contexts/app-state', () => ({}));
jest.mock('../../hooks/use-rest-http-client', () => ({}));
jest.mock('../../hooks/use-pos-contract', () => ({}));
jest.mock('@wcpos/hooks/use-online-status', () => ({}));
jest.mock('@wcpos/query/mutations', () => ({
	voidOrder: jest.fn(),
	restoreVoidedOrder: jest.fn(),
}));
jest.mock('@wcpos/query', () => ({ useQueryRuntime: () => ({}) }));
jest.mock('../../../../contexts/translations', () => ({ useT: () => (key: string) => key }));
jest.mock('../../hooks/use-storage-health', () => ({
	useStorageMoneyPathGuard: () => ({ blockIfDegraded: () => false, storageDegraded: false }),
}));
jest.mock('../../../../services/register/use-register-binding', () => ({
	useBoundRegisterReader: () => () => 'till',
}));
jest.mock('../../../../services/terminal-payments', () => ({
	getTerminalPaymentsService: () => null,
}));
jest.mock('./use-action-context', () => ({
	useActionContext: () => ({
		ctx: { register: { resolveSession: async () => ({ sessionId: null }) } },
	}),
}));
jest.mock('../../../../extensions/actions', () => ({
	...jest.requireActual('../../../../extensions/actions'),
	dispatchAction: ({ bottom }: { bottom: () => Promise<unknown> }) => bottom(),
}));

const mockPayload = { id: 1842, coupon_lines: [{ id: 418 }, { id: 419 }] };
const mockOrder = {
	uuid: 'order',
	getLatest: () => ({ toMutableJSON: () => ({ payload: mockPayload }) }),
};
jest.mock('../contexts/current-order', () => ({
	useCurrentOrderRecord: () => mockOrder,
	useCurrentOrderActions: () => ({
		getCurrentOrderRecord: () => mockOrder,
		setCurrentOrderID: jest.fn(),
	}),
}));

const logger = getLogger(['wcpos', 'pos', 'cart', 'void']) as unknown as Record<
	'success' | 'warn' | 'error',
	jest.Mock
>;
beforeEach(() => {
	jest.clearAllMocks();
	jest.mocked(voidOrder).mockResolvedValue({ kind: 'removed', confirmed: true, late: null });
});

it('withoutReturnedLines drops only the returned coupon lines', () => {
	const payload = { id: 1842, coupon_lines: [{ id: 418 }, { id: '419' }, { id: 420 }] };
	expect(withoutReturnedLines(payload, ['418', '419'])).toEqual({
		id: 1842,
		coupon_lines: [{ id: 420 }],
	});
	expect(withoutReturnedLines(payload, [])).toEqual({
		id: 1842,
		coupon_lines: [{ id: 418 }, { id: '419' }, { id: 420 }],
	});
});

it('withoutReturnedLines drops the returned stored_value entries too', () => {
	const gift = { extension: 'pimwick/pw-gift-cards', line_id: '418' };
	const credit = { extension: 'storeapps/smart-coupons', line_id: 419 };
	const payload = { id: 1842, stored_value: [gift, credit] };
	expect(withoutReturnedLines(payload, ['419'])).toEqual({ id: 1842, stored_value: [gift] });
	expect(withoutReturnedLines(payload, ['418', '419'])).toEqual({ id: 1842 });
	expect(withoutReturnedLines({ id: 1842 }, ['418'])).toEqual({ id: 1842 });
});

it('a stored-value refusal stops the void with its sentence', async () => {
	mockReturnSales.mockResolvedValue({ kind: 'refused', sentence: 'Refused' });
	const { result } = renderHook(() => useVoidOrder());
	await act(() => result.current.voidOrder());
	expect(mockReturnSales).toHaveBeenCalledWith('order', 1842);
	expect(voidOrder).not.toHaveBeenCalled();
	expect(logger.warn).toHaveBeenCalledWith('Refused', {
		showToast: true,
		context: { orderId: 'order' },
	});
	expect(logger.error).not.toHaveBeenCalled();
	expect(logger.success).not.toHaveBeenCalled();
});

it('the void returns sales first and Undo drops the returned line', async () => {
	mockReturnSales.mockResolvedValue({ kind: 'clear', lineIds: ['418'] });
	const { result } = renderHook(() => useVoidOrder());
	await act(() => result.current.voidOrder());
	expect(voidOrder).toHaveBeenCalledTimes(1);
	expect(mockReturnSales.mock.invocationCallOrder[0]).toBeLessThan(
		jest.mocked(voidOrder).mock.invocationCallOrder[0]
	);
	logger.success.mock.calls[0][1].toast.action.onClick();
	expect(restoreVoidedOrder).toHaveBeenCalledWith(expect.anything(), 'order', {
		id: 1842,
		coupon_lines: [{ id: 419 }],
	});
});

it('a void with nothing held is unchanged', async () => {
	mockReturnSales.mockResolvedValue({ kind: 'clear', lineIds: [] });
	const { result } = renderHook(() => useVoidOrder());
	await act(() => result.current.voidOrder());
	expect(voidOrder).toHaveBeenCalledTimes(1);
	logger.success.mock.calls[0][1].toast.action.onClick();
	expect(restoreVoidedOrder).toHaveBeenCalledWith(expect.anything(), 'order', mockPayload);
});
