/**
 * @jest-environment jsdom
 */
import { renderHook } from '@testing-library/react';

import { getLogger } from '@wcpos/utils/logger';

import { expectSettledWrites } from '../../../../../jest/cart-write';
import { resetActionRegistry } from '../../../../extensions/actions';
import { useRemoveCoupon } from './use-remove-coupon';

const localPatch = jest.fn();
const recalculate = jest.fn();
const mockLoggerInfo = jest.fn();

jest.mock('@wcpos/utils/logger', () => {
	const logger = {
		get info() {
			return mockLoggerInfo;
		},
		with: () => logger,
	};
	return { getLogger: () => logger };
});

jest.mock('../../../../contexts/translations', () => ({
	useT: () =>
		jest
			.requireActual<typeof import('../../../../../jest/translate')>(
				'../../../../../jest/translate'
			)
			.createTestT(),
}));

jest.mock('../../hooks/mutations/use-local-mutation', () => ({
	useLocalMutation: () => ({
		localPatch: jest.requireActual('../../../../../jest/cart-write').resolveCartWrite(localPatch),
	}),
}));

jest.mock('./use-recalculate-coupons', () => ({
	useRecalculateCoupons: () => ({ recalculate }),
}));

type CouponLine = {
	id?: number;
	code: string | null;
	discount: string;
	discount_tax: string;
	meta_data: unknown[];
};

const lineItems = [{ product_id: 82, quantity: 1, subtotal: '18', total: '18' }];
let orderSnapshot: {
	uuid: string;
	id: number;
	number: string;
	line_items: typeof lineItems;
	coupon_lines: CouponLine[];
};

const currentOrderRecord = {
	uuid: 'order-uuid',
	get payload() {
		return orderSnapshot;
	},
	getLatest: () => currentOrderRecord,
};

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
	useCurrentOrderActions: () => ({ getCurrentOrderRecord: () => currentOrderRecord }),
}));

const couponLine = (code: string, id?: number): CouponLine => ({
	...(id === undefined ? {} : { id }),
	code,
	discount: '1.80',
	discount_tax: '0',
	meta_data: [],
});

describe('useRemoveCoupon', () => {
	beforeEach(() => {
		resetActionRegistry();
		localPatch.mockReset();
		recalculate.mockReset();
		mockLoggerInfo.mockReset();
		orderSnapshot = {
			uuid: 'order-uuid',
			id: 99,
			number: '99',
			line_items: lineItems,
			coupon_lines: [couponLine('save10')],
		};
	});

	it('presents the closed-order refusal instead of reporting coupon removal', async () => {
		orderSnapshot = { ...orderSnapshot, ...{ status: 'completed' } };
		recalculate.mockResolvedValue({ couponLines: [], lineItems });
		const { result } = renderHook(() => useRemoveCoupon());
		await result.current.removeCoupon('save10');
		expect(mockActionLog).toHaveBeenCalledWith(
			'warn',
			'pos_checkout.order_changed_retry',
			expect.objectContaining({ showToast: true })
		);
		expect(mockLoggerInfo).not.toHaveBeenCalled();
		expect(localPatch).not.toHaveBeenCalled();
	});

	it.each([undefined, 12])(
		'removes a virtual line with id %p without a catalog lookup',
		async (id) => {
			const virtual = {
				...couponLine('pos-discount', id),
				meta_data: [
					{ key: '_wcpos_quick_discount', value: { discount_type: 'percent', amount: '10' } },
				],
			};
			orderSnapshot.coupon_lines = [virtual];
			const remaining = id ? [{ ...virtual, code: null }] : [];
			recalculate.mockResolvedValue({ couponLines: remaining, lineItems });
			localPatch.mockResolvedValue({ uuid: 'order-uuid' });
			const { result } = renderHook(() => useRemoveCoupon());
			await result.current.removeCoupon('pos-discount');
			expect(recalculate).toHaveBeenCalledWith(
				expect.objectContaining({ line_items: lineItems }),
				remaining
			);
			expect(localPatch).toHaveBeenCalledWith({
				document: currentOrderRecord,
				data: expect.objectContaining({ coupon_lines: remaining, line_items: lineItems }),
			});
		}
	);

	it('matches coupon codes case-insensitively after trimming the requested code', async () => {
		recalculate.mockResolvedValue({ couponLines: [], lineItems });
		localPatch.mockResolvedValue({ uuid: 'order-uuid' });
		const { result } = renderHook(() => useRemoveCoupon());

		await result.current.removeCoupon('  SAVE10 ');

		expect(recalculate).toHaveBeenCalledTimes(1);
		expect(localPatch).toHaveBeenCalledTimes(1);
	});

	/**
	 * The case above only exercises the REQUESTED code's normalization, because every
	 * stored fixture code is already lowercase — dropping `.toLowerCase()` from the
	 * STORED side left all seven tests green. WooCommerce preserves the case a
	 * merchant typed when creating a coupon, so a stored `SaVe10` is ordinary.
	 */
	it('matches a stored coupon code whose case differs from the requested one', async () => {
		orderSnapshot.coupon_lines = [couponLine('SaVe10', 12)];
		recalculate.mockResolvedValue({ couponLines: [], lineItems });
		localPatch.mockResolvedValue({ uuid: 'order-uuid' });
		const { result } = renderHook(() => useRemoveCoupon());

		await result.current.removeCoupon('save10');

		expect(recalculate).toHaveBeenCalledWith(expect.objectContaining({ line_items: lineItems }), [
			{ id: 12, code: null, discount: '1.80', discount_tax: '0', meta_data: [] },
		]);
	});

	it('keeps a synced coupon as a code-null tombstone for recalculation', async () => {
		orderSnapshot.coupon_lines = [couponLine('save10', 12), couponLine('other', 13)];
		recalculate.mockResolvedValue({ couponLines: [], lineItems });
		localPatch.mockResolvedValue({ uuid: 'order-uuid' });
		const { result } = renderHook(() => useRemoveCoupon());

		await result.current.removeCoupon('save10');

		expect(recalculate).toHaveBeenCalledWith(expect.objectContaining({ line_items: lineItems }), [
			{ id: 12, code: null, discount: '1.80', discount_tax: '0', meta_data: [] },
			{ id: 13, code: 'other', discount: '1.80', discount_tax: '0', meta_data: [] },
		]);
	});

	it('drops a local-only coupon from the array before recalculation', async () => {
		orderSnapshot.coupon_lines = [couponLine('save10'), couponLine('other', 13)];
		recalculate.mockResolvedValue({ couponLines: [], lineItems });
		localPatch.mockResolvedValue({ uuid: 'order-uuid' });
		const { result } = renderHook(() => useRemoveCoupon());

		await result.current.removeCoupon('save10');

		expect(recalculate).toHaveBeenCalledWith(expect.objectContaining({ line_items: lineItems }), [
			{ id: 13, code: 'other', discount: '1.80', discount_tax: '0', meta_data: [] },
		]);
	});

	it('skips recalculation and the write when no coupon code matches', async () => {
		recalculate.mockResolvedValue({ couponLines: [], lineItems });
		localPatch.mockResolvedValue({ uuid: 'order-uuid' });
		const { result } = renderHook(() => useRemoveCoupon());

		await result.current.removeCoupon('missing');

		expect(recalculate).not.toHaveBeenCalled();
		expect(localPatch).not.toHaveBeenCalled();
	});

	it('skips the write when recalculation returns no result', async () => {
		recalculate.mockResolvedValue(undefined);
		const { result } = renderHook(() => useRemoveCoupon());

		await result.current.removeCoupon('save10');

		expect(localPatch).not.toHaveBeenCalled();
	});

	it('does not log a success toast when the local write returns no result', async () => {
		recalculate.mockResolvedValue({ couponLines: [], lineItems });
		localPatch.mockResolvedValue(undefined);
		const { result } = renderHook(() => useRemoveCoupon());

		await result.current.removeCoupon('save10');

		expect(localPatch).toHaveBeenCalledTimes(1);
		expect(getLogger([]).info).not.toHaveBeenCalled();
	});

	it('writes recalculated coupon and line items before logging the success toast', async () => {
		const recalculatedCouponLines = [couponLine('other', 13)];
		const recalculatedLineItems = [{ ...lineItems[0], total: '16.20' }];
		recalculate.mockResolvedValue({
			couponLines: recalculatedCouponLines,
			lineItems: recalculatedLineItems,
		});
		localPatch.mockResolvedValue({ uuid: 'order-uuid' });
		const { result } = renderHook(() => useRemoveCoupon());

		await result.current.removeCoupon('save10');

		expect(localPatch).toHaveBeenCalledWith({
			document: currentOrderRecord,
			data: expect.objectContaining({
				coupon_lines: recalculatedCouponLines,
				line_items: recalculatedLineItems,
			}),
		});
		expect(getLogger([]).info).toHaveBeenCalledWith('Coupon removed', {
			showToast: true,
			context: { couponCode: 'save10' },
		});
	});

	it('a cart that moved under the removal keeps the coupon and tells the cashier', async () => {
		const { CartChangedError } =
			jest.requireActual<typeof import('./coupon-line-actions')>('./coupon-line-actions');
		recalculate.mockImplementation(async () => {
			throw new CartChangedError();
		});
		const { result } = renderHook(() => useRemoveCoupon());
		await result.current.removeCoupon('save10');
		expect(localPatch).not.toHaveBeenCalled();
		// This suite's `t` returns the English sentence for the key.
		expect(getLogger([]).info).toHaveBeenCalledWith(
			'Cart changed during coupon application. Please try again.',
			expect.objectContaining({ showToast: true })
		);
	});
});

afterEach(() => expectSettledWrites(localPatch));

jest.mock('./use-cart-config', () => jest.requireActual('../../../../../jest/cart-write'));

jest.mock('../commands/use-boundary-commit', () => ({
	useBoundaryCommit: () => jest.fn(),
}));
jest.mock('../commands/use-unsettled-stored-value', () => ({
	useUnsettledSale: () => () => false,
}));
