/** @jest-environment jsdom */
import { renderHook } from '@testing-library/react';

import { expectSettledWrites } from '../../../../../jest/cart-write';
import { registerActionHook, resetActionRegistry } from '../../../../extensions/actions';
import { useAddQuickDiscount } from './use-add-quick-discount';

jest.mock('../commands/use-tax-exempt', () => ({ useWcVersion: () => () => '11.3.0' }));

const localPatch = jest.fn();
const recalculate = jest.fn();
const mockInfo = jest.fn();
const mockFailure = jest.fn();
const lineItems = [{ product_id: 1, total: '100', subtotal: '100', quantity: 1 }];
let couponLines: { code: string }[] = [];
const currentOrderRecord = {
	uuid: 'order',
	get payload() {
		return { line_items: lineItems, coupon_lines: couponLines };
	},
	getLatest: jest.fn(),
};
jest.mock('uuid', () => ({ v4: () => 'discount-uuid' }));
jest.mock('@wcpos/utils/logger', () => ({
	getLogger: () => ({ with: () => ({ info: mockInfo }) }),
	getErrorMessage: (error: Error) => error.message,
}));
jest.mock('./cart-failure', () => ({
	reportCartFailure: (...args: unknown[]) => mockFailure(...args),
}));
jest.mock('../../../../contexts/translations', () => ({ useT: () => (key: string) => key }));
jest.mock('../../hooks/mutations/use-local-mutation', () => ({
	useLocalMutation: () => ({
		localPatch: jest.requireActual('../../../../../jest/cart-write').resolveCartWrite(localPatch),
	}),
}));
jest.mock('./use-recalculate-coupons', () => ({ useRecalculateCoupons: () => ({ recalculate }) }));
const mockActionLog = jest.fn();
jest.mock('./use-action-context', () => ({
	useActionContext: () => ({
		ctx: {
			log: mockActionLog,
			t: (key: string, params?: Record<string, unknown>) =>
				params ? `${key} ${JSON.stringify(params)}` : key,
			now: Date.now,
			read: { catalog: async () => null, paymentMethod: () => null },
			register: { resolveSession: async () => ({ registerId: null, sessionId: null }) },
			store: { preventOverselling: false, priceDecimals: 2 },
		},
		actor: { userId: 7, registerId: 'till', sessionId: null },
	}),
}));

jest.mock('../contexts/current-order', () => ({
	useCurrentOrder: () => ({ currentOrderRecord }),
	useCurrentOrderActions: () => ({ getCurrentOrderRecord: () => currentOrderRecord }),
}));
const getCouponContext = jest.fn();
const whenSettled = jest.fn(async () => true);
const demandDeclared = jest.fn();
jest.mock('@wcpos/query', () => ({
	OPEN_ORDER_STATUSES: jest.requireActual('@wcpos/query').OPEN_ORDER_STATUSES,
	useRecordField: (record: { payload: unknown }, select: (r: { payload: unknown }) => unknown) =>
		select(record),
}));
jest.mock('../../../../query', () => ({
	useAppliedCouponReferenceDemand: (enabled: boolean) => {
		demandDeclared(enabled);
		return { whenSettled };
	},
}));
jest.mock('./use-coupon-context', () => ({
	useCouponContext: () => ({ getCouponContext }),
}));
jest.mock('./coupon-rejection-message', () => ({
	useCouponRejectionMessage:
		() =>
		(rejection: { code: string; params?: { code: string } }): string =>
			`${rejection.code}:${rejection.params?.code}`,
}));

beforeEach(() => {
	jest.clearAllMocks();
	resetActionRegistry();
	couponLines = [];
	getCouponContext.mockResolvedValue({ coupons: new Map() });
	currentOrderRecord.getLatest.mockImplementation(() => ({ payload: currentOrderRecord.payload }));
	localPatch.mockResolvedValue({ uuid: 'order' });
	recalculate.mockImplementation(async (_lines, coupons) => ({
		lineItems: [{ ...lineItems[0], total: '90' }],
		couponLines: coupons,
	}));
});
it('returns the closed-order refusal instead of quick-discount success', async () => {
	currentOrderRecord.getLatest.mockImplementation(() => ({
		payload: { ...currentOrderRecord.payload, status: 'completed' },
	}));
	const { result } = renderHook(() => useAddQuickDiscount());
	await expect(
		result.current.addQuickDiscount({ discount_type: 'percent', amount: '10' })
	).resolves.toEqual({ success: false, error: 'pos_checkout.order_changed_retry' });
	expect(localPatch).not.toHaveBeenCalled();
});

it.each(['percent', 'fixed_cart'] as const)(
	'persists %s intent and UUID with both recalculated arrays',
	async (discount_type) => {
		const { result } = renderHook(() => useAddQuickDiscount());
		await expect(result.current.addQuickDiscount({ discount_type, amount: '10' })).resolves.toEqual(
			{ success: true }
		);
		const line = {
			code: 'pos-discount',
			discount: '0',
			discount_tax: '0',
			meta_data: [
				{ key: '_wcpos_quick_discount', value: { discount_type, amount: '10' } },
				{ key: '_woocommerce_pos_uuid', value: 'discount-uuid' },
			],
		};
		expect(recalculate).toHaveBeenCalledWith(expect.objectContaining({ line_items: lineItems }), [
			line,
		]);
		expect(localPatch).toHaveBeenCalledWith({
			document: expect.anything(),
			data: expect.objectContaining({
				coupon_lines: [line],
				line_items: [{ ...lineItems[0], total: '90' }],
			}),
		});
		expect(mockInfo).toHaveBeenCalledWith(expect.any(String), {
			context: {
				event: 'quick_discount.added',
				discountType: discount_type,
				amount: '10',
				code: 'pos-discount',
			},
		});
	}
);
it('appends a second discount without replacing the first', async () => {
	couponLines = [
		{
			code: 'pos-discount',
			meta_data: [
				{ key: '_wcpos_quick_discount', value: { discount_type: 'percent', amount: '10' } },
			],
		} as never,
	];
	const { result } = renderHook(() => useAddQuickDiscount());
	await result.current.addQuickDiscount({ discount_type: 'percent', amount: '10' });
	expect(recalculate.mock.calls[0][1].map((line: { code: string }) => line.code)).toEqual([
		'pos-discount',
		'pos-discount-2',
	]);
});
it('rejects a cart changed before recalculation', async () => {
	currentOrderRecord.getLatest.mockReturnValueOnce({ payload: currentOrderRecord.payload });
	couponLines = [{ code: 'changed' }];
	const { result } = renderHook(() => useAddQuickDiscount());
	await expect(
		result.current.addQuickDiscount({ discount_type: 'percent', amount: '10' })
	).resolves.toEqual({ success: false, error: 'pos_cart.cart_changed' });
	expect(recalculate).not.toHaveBeenCalled();
	expect(localPatch).not.toHaveBeenCalled();
});
it('rejects a cart changed during recalculation without patching', async () => {
	recalculate.mockImplementationOnce(async () => {
		couponLines = [{ code: 'changed' }];
		return { lineItems, couponLines: [] };
	});
	const { result } = renderHook(() => useAddQuickDiscount());
	await expect(
		result.current.addQuickDiscount({ discount_type: 'percent', amount: '10' })
	).resolves.toEqual({ success: false, error: 'pos_cart.cart_changed' });
	expect(localPatch).not.toHaveBeenCalled();
});
it('reports failures and does not log success for a rejected write', async () => {
	const { result } = renderHook(() => useAddQuickDiscount());
	localPatch.mockResolvedValueOnce(undefined);
	await expect(
		result.current.addQuickDiscount({ discount_type: 'fixed_cart', amount: '10' })
	).resolves.toEqual({ success: false, error: 'pos_cart.coupon_apply_failed' });
	expect(mockInfo).not.toHaveBeenCalled();
	recalculate.mockRejectedValueOnce(new Error('failed'));
	await expect(
		result.current.addQuickDiscount({ discount_type: 'fixed_cart', amount: '10' })
	).resolves.toEqual({ success: false, error: 'failed' });
	expect(mockFailure).toHaveBeenCalledWith(
		expect.anything(),
		'Local mutation failed',
		expect.objectContaining({ error: expect.any(Error) })
	);
});
it('refuses to stack onto an applied individual-use catalog coupon, like useAddCoupon', async () => {
	couponLines = [{ code: 'exclusive' }];
	getCouponContext.mockResolvedValueOnce({
		coupons: new Map([['exclusive', { code: 'exclusive', individual_use: true }]]),
	});
	const { result } = renderHook(() => useAddQuickDiscount());
	await expect(
		result.current.addQuickDiscount({ discount_type: 'percent', amount: '10' })
	).resolves.toEqual({ success: false, error: 'individual_use_conflict:exclusive' });
	expect(demandDeclared).toHaveBeenLastCalledWith(true);
	expect(whenSettled).toHaveBeenCalledTimes(1);
	expect(getCouponContext).toHaveBeenCalledWith(lineItems, couponLines);
	expect(whenSettled.mock.invocationCallOrder[0]).toBeLessThan(
		getCouponContext.mock.invocationCallOrder[0]
	);
	expect(recalculate).not.toHaveBeenCalled();
	expect(localPatch).not.toHaveBeenCalled();
});
it('refuses when an applied catalog coupon is still not resident after the reference wait', async () => {
	couponLines = [{ code: 'not-yet-pulled' }];
	getCouponContext.mockResolvedValueOnce({ coupons: new Map(), unsupportedTypes: new Map() });
	const { result } = renderHook(() => useAddQuickDiscount());
	await expect(
		result.current.addQuickDiscount({ discount_type: 'percent', amount: '10' })
	).resolves.toEqual({ success: false, error: 'pos_cart.coupon_not_found' });
	expect(whenSettled).toHaveBeenCalledTimes(1);
	expect(getCouponContext).toHaveBeenCalledWith(lineItems, couponLines);
	expect(whenSettled.mock.invocationCallOrder[0]).toBeLessThan(
		getCouponContext.mock.invocationCallOrder[0]
	);
	expect(recalculate).not.toHaveBeenCalled();
});
it('names the coupon type when an applied catalog coupon is of a type the POS cannot apply', async () => {
	couponLines = [{ code: 'credit20' }];
	getCouponContext.mockResolvedValueOnce({
		coupons: new Map(),
		unsupportedTypes: new Map([['credit20', 'pi_store_credit']]),
	});
	const { result } = renderHook(() => useAddQuickDiscount());
	await expect(
		result.current.addQuickDiscount({ discount_type: 'percent', amount: '10' })
	).resolves.toEqual({ success: false, error: 'pos_cart.coupon_type_unsupported_store_checkout' });
	expect(recalculate).not.toHaveBeenCalled();
	expect(localPatch).not.toHaveBeenCalled();
});
it('stacks onto a resident, non-exclusive catalog coupon, matching the code case-insensitively', async () => {
	couponLines = [{ code: 'PLAIN' }];
	getCouponContext.mockResolvedValueOnce({
		coupons: new Map([['plain', { code: 'plain', individual_use: false }]]),
	});
	const { result } = renderHook(() => useAddQuickDiscount());
	await expect(
		result.current.addQuickDiscount({ discount_type: 'percent', amount: '10' })
	).resolves.toEqual({ success: true });
});
it('does not read the catalog when the only applied coupons are quick discounts', async () => {
	couponLines = [
		{
			code: 'pos-discount',
			meta_data: [
				{ key: '_wcpos_quick_discount', value: { discount_type: 'percent', amount: '5' } },
			],
		} as never,
	];
	const { result } = renderHook(() => useAddQuickDiscount());
	await expect(
		result.current.addQuickDiscount({ discount_type: 'fixed_cart', amount: '2' })
	).resolves.toEqual({ success: true });
	expect(getCouponContext).not.toHaveBeenCalled();
	expect(whenSettled).not.toHaveBeenCalled();
	expect(demandDeclared).toHaveBeenLastCalledWith(false);
	expect(recalculate).toHaveBeenCalledWith(
		expect.objectContaining({ line_items: lineItems }),
		expect.arrayContaining([expect.objectContaining({ code: 'pos-discount-2' })])
	);
});
it('a hook refusing cart.coupon.apply becomes the discount field error, and nothing is written', async () => {
	registerActionHook(
		'cart.coupon.apply',
		async () => ({ deny: { reasonKey: 'loyalty.no_stacking', params: { code: 'VIP' } } }),
		{ id: 'test.loyalty', tier: 'guard' }
	);
	const { result } = renderHook(() => useAddQuickDiscount());
	await expect(
		result.current.addQuickDiscount({ discount_type: 'percent', amount: '10' })
	).resolves.toEqual({ success: false, error: 'loyalty.no_stacking {"code":"VIP"}' });
	expect(recalculate).not.toHaveBeenCalled();
	expect(localPatch).not.toHaveBeenCalled();
});
it('a refusal the hook already presented is not echoed into the field', async () => {
	registerActionHook(
		'cart.coupon.apply',
		async () => ({ deny: { reasonKey: 'loyalty.no_stacking', presented: true } }),
		{ id: 'test.loyalty', tier: 'guard' }
	);
	const { result } = renderHook(() => useAddQuickDiscount());
	await expect(
		result.current.addQuickDiscount({ discount_type: 'percent', amount: '10' })
	).resolves.toEqual({ success: false, error: undefined });
	expect(localPatch).not.toHaveBeenCalled();
});

afterEach(() => expectSettledWrites(localPatch));

jest.mock('./use-cart-config', () => jest.requireActual('../../../../../jest/cart-write'));

jest.mock('../commands/use-boundary-commit', () => ({
	useBoundaryCommit: () => jest.fn(),
}));
jest.mock('../commands/use-unsettled-stored-value', () => ({
	useUnsettledSale: () => () => false,
}));
