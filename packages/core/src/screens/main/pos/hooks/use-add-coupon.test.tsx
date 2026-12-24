/**
 * @jest-environment jsdom
 */
import * as React from 'react';

import { renderHook } from '@testing-library/react';
import { of } from 'rxjs';

import { getLogger } from '@wcpos/utils/logger';

import { expectSettledWrites } from '../../../../../jest/cart-write';
import { useAddCoupon } from './use-add-coupon';
import { ExtraDataContext } from '../../contexts/extra-data/context';

jest.mock('uuid', () => ({ v4: () => 'coupon-line-uuid' }));

let mockStatus = 'online-website-available';
jest.mock('@wcpos/hooks/use-online-status', () => ({
	useOnlineStatus: () => ({ status: mockStatus }),
}));

const mockWcVersion = jest.fn(() => '11.3.0');
jest.mock('../commands/use-tax-exempt', () => ({ useWcVersion: () => mockWcVersion }));

const engine = { active: jest.fn() };
const localPatch = jest.fn();
const recalculate = jest.fn();
const mockLoggerError = jest.fn();
const mockLoggerWarn = jest.fn();
const mockReportedErrors = new WeakSet<object>();
const mockLoggerInfo = jest.fn();
const mockLoggerSuccess = jest.fn();

jest.mock('@wcpos/utils/logger', () => {
	const logger = {
		get error() {
			return mockLoggerError;
		},
		get warn() {
			return mockLoggerWarn;
		},
		get info() {
			return mockLoggerInfo;
		},
		get success() {
			return mockLoggerSuccess;
		},
		with: () => logger,
	};
	return {
		getLogger: () => logger,
		getErrorMessage: (error: unknown) => {
			if (error instanceof Error) return error.message;
			return String(error);
		},
		isErrorReported: (error: unknown) =>
			typeof error === 'object' && error !== null && mockReportedErrors.has(error),
	};
});

jest.mock('@wcpos/utils/logger/generated/error-codes.generated', () => ({
	ERROR_CODES: { CART_UPDATE_FAILED: 'CART_UPDATE_FAILED' },
}));

jest.mock('@wcpos/query', () => ({
	...jest.requireActual('@wcpos/query'),
	useQueryRuntime: () => ({ engine }),
}));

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

// A rejection message that names an amount formats it in the store's currency,
// which reaches app state and, through it, expo modules this environment cannot
// transform. The symbol is fixed here so the assertions read as a cashier sees
// them; the real formatter is exercised by its own suite.
jest.mock('../../hooks/use-current-order-currency-format', () => ({
	useCurrentOrderCurrencyFormat: () => ({ format: (value: number) => `$${value.toFixed(2)}` }),
}));

const baseOrderSnapshot = {
	meta_data: [] as { key: string; value: string }[],
	uuid: 'order-uuid',
	id: 99,
	number: '99',
	line_items: [
		{
			product_id: 82,
			quantity: 1,
			subtotal: '18',
			total: '18',
			meta_data: [
				{
					key: '_woocommerce_pos_data',
					value: JSON.stringify({ price: '18', regular_price: '18' }),
				},
			],
		},
	],
	coupon_lines: [
		{
			code: 'solo',
			discount: '0',
			discount_tax: '0',
			meta_data: [] as { key: string; value: unknown }[],
		},
	],
	billing: { email: 'shopper@example.com' },
	customer_id: 7,
};

/** Mutable per-test copy — tests override customer_id, billing and coupon_lines. */
let orderSnapshot: typeof baseOrderSnapshot = { ...baseOrderSnapshot };

const currentOrderRecord = {
	uuid: baseOrderSnapshot.uuid,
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

function engineDocument(document: Record<string, unknown> & { uuid: string; payload: object }) {
	return {
		...document,
		$: of(document),
		collection: { name: 'engine' },
		getLatest: () => engineDocument(document),
		toJSON: () => document,
	};
}

function couponPayload(
	code: string,
	individualUse: boolean,
	overrides: Record<string, unknown> = {}
) {
	return {
		code,
		individual_use: individualUse,
		discount_type: 'percent',
		amount: '10',
		product_ids: [],
		excluded_product_ids: [],
		product_categories: [],
		excluded_product_categories: [],
		exclude_sale_items: false,
		usage_limit: null,
		usage_count: 0,
		usage_limit_per_user: null,
		used_by: [],
		minimum_amount: '',
		maximum_amount: '',
		email_restrictions: [],
		...overrides,
	};
}

function mockEngineData(
	coupons: ReturnType<typeof engineDocument>[],
	categories: ReturnType<typeof engineDocument>[] = []
) {
	const products = [
		engineDocument({
			uuid: 'product-82',
			remoteId: '82',
			remoteKey: '82',
			payload: { id: 82, categories: [{ id: 17 }] },
		}),
	];
	engine.active.mockReturnValue({
		database: {
			collections: {
				coupons: { find: jest.fn(() => ({ exec: async () => coupons })) },
				products: { find: jest.fn(() => ({ exec: async () => products })) },
				categories: { find: jest.fn(() => ({ exec: async () => categories })) },
			},
		},
	});
}

describe('useAddCoupon engine reads', () => {
	beforeEach(() => {
		mockWcVersion.mockReturnValue('11.3.0');
		localPatch.mockReset();
		recalculate.mockReset();
		orderSnapshot = { ...baseOrderSnapshot };
		mockEngineData([
			engineDocument({
				uuid: 'coupon-bonus',
				remoteId: '1',
				remoteKey: '1',
				payload: couponPayload('bonus', false),
			}),
			engineDocument({
				uuid: 'coupon-solo',
				remoteId: '2',
				remoteKey: '2',
				payload: couponPayload('solo', true),
			}),
		]);
	});

	it('shows the exempt coupon version refusal inline without writing', async () => {
		mockWcVersion.mockReturnValue('11.2.1');
		orderSnapshot = {
			...baseOrderSnapshot,
			coupon_lines: [],
			meta_data: [{ key: 'is_vat_exempt', value: 'yes' }],
		};
		const { result } = renderHook(() => useAddCoupon());
		await expect(result.current.addCoupon('bonus')).resolves.toEqual({
			success: false,
			error: 'pos_cart.tax_exempt_wc_version',
		});
		expect(localPatch).not.toHaveBeenCalled();
	});

	it('returns the closed-order refusal instead of coupon success', async () => {
		orderSnapshot = { ...baseOrderSnapshot, ...{ status: 'completed' }, coupon_lines: [] };
		recalculate.mockResolvedValue({
			couponLines: [{ code: 'bonus' }],
			lineItems: orderSnapshot.line_items,
		});
		const { result } = renderHook(() => useAddCoupon());
		await expect(result.current.addCoupon('bonus')).resolves.toEqual({
			success: false,
			error: 'pos_checkout.order_changed_retry',
		});
		expect(localPatch).not.toHaveBeenCalled();
	});

	it('rejects when an applied mixed-case code is individual_use', async () => {
		orderSnapshot = {
			...baseOrderSnapshot,
			coupon_lines: [{ ...baseOrderSnapshot.coupon_lines[0], code: 'SoLo' }],
		};
		recalculate.mockResolvedValue({ couponLines: [], lineItems: orderSnapshot.line_items });
		localPatch.mockResolvedValue({ uuid: 'order-uuid' });
		const { result } = renderHook(() => useAddCoupon());
		await expect(result.current.addCoupon('bonus')).resolves.toEqual({
			success: false,
			error: "SoLo is already on the order, and it can't be combined with other coupons.",
		});
		expect(recalculate).not.toHaveBeenCalled();
		expect(localPatch).not.toHaveBeenCalled();
	});

	it('validates a parent-category coupon against a child-category product', async () => {
		orderSnapshot = { ...baseOrderSnapshot, coupon_lines: [] };
		mockEngineData(
			[
				engineDocument({
					uuid: 'coupon-parent',
					remoteId: '3',
					payload: couponPayload('parent', false, { product_categories: [16] }),
				}),
			],
			[engineDocument({ uuid: 'category-child', remoteId: '17', payload: { id: 17, parent: 16 } })]
		);
		recalculate.mockResolvedValue({
			couponLines: [{ code: 'parent', discount: '1.8' }],
			lineItems: orderSnapshot.line_items,
		});
		localPatch.mockResolvedValue({ uuid: 'order-uuid' });
		const { result } = renderHook(() => useAddCoupon());
		await expect(result.current.addCoupon('parent')).resolves.toEqual({ success: true });
		expect(localPatch).toHaveBeenCalledTimes(1);
	});

	it('matches a mixed-case stored candidate code', async () => {
		orderSnapshot = { ...baseOrderSnapshot, coupon_lines: [] };
		mockEngineData([
			engineDocument({
				uuid: 'coupon-bonus',
				remoteId: '1',
				payload: couponPayload('BoNuS', false),
			}),
		]);
		recalculate.mockResolvedValue({ couponLines: [], lineItems: orderSnapshot.line_items });
		localPatch.mockResolvedValue({ uuid: 'order-uuid' });
		const { result } = renderHook(() => useAddCoupon());
		await expect(result.current.addCoupon('  BONUS ')).resolves.toEqual({ success: true });
		// The new line carries the lowercase code, not the catalog's case.
		expect(recalculate).toHaveBeenCalledWith(expect.anything(), [
			expect.objectContaining({ code: 'bonus' }),
		]);
	});

	it('names a coupon type from another plugin instead of saying not found, without dispatching', async () => {
		const appliedLines = [...baseOrderSnapshot.coupon_lines];
		orderSnapshot = { ...baseOrderSnapshot, coupon_lines: appliedLines };
		mockEngineData([
			engineDocument({
				uuid: 'coupon-credit',
				remoteId: '1',
				payload: couponPayload('credit20', false, { discount_type: 'pi_store_credit' }),
			}),
		]);
		const { result } = renderHook(() => useAddCoupon());
		await expect(result.current.addCoupon(' CREDIT20 ')).resolves.toEqual({
			success: false,
			error:
				"CREDIT20 can't be applied in the POS: its coupon type (pi_store_credit) comes from another plugin. Only percentage and fixed discount coupons are supported. Apply it on the payment page in the checkout's Store checkout tab instead.",
		});
		expect(orderSnapshot.coupon_lines).toEqual(baseOrderSnapshot.coupon_lines);
		expect(recalculate).not.toHaveBeenCalled();
		expect(localPatch).not.toHaveBeenCalled();
		expect(getLogger([]).info).toHaveBeenCalledWith('Coupon application rejected', {
			context: {
				event: 'coupon.rejected',
				couponCode: 'credit20',
				reason: 'unsupported_type',
				params: { type: 'pi_store_credit' },
			},
		});
	});

	describe('store-calculated coupons', () => {
		const data = {
			couponTypes: {
				schema: 1,
				coupon_types: [{ type: 'acme_credit', calc: 'store', offline: 'none' }],
			},
		};
		const extraData = { get: jest.fn(() => data), get$: jest.fn(), $: of(data) };
		const wrapper = ({ children }: { children: React.ReactNode }) => (
			<ExtraDataContext.Provider value={{ extraData }}>{children}</ExtraDataContext.Provider>
		);
		beforeEach(() => {
			orderSnapshot = { ...baseOrderSnapshot, coupon_lines: [] };
			mockEngineData([
				engineDocument({
					uuid: 'credit',
					remoteId: '1',
					payload: couponPayload('Credit', false, { discount_type: 'acme_credit', amount: '20' }),
				}),
			]);
		});
		afterEach(() => {
			mockStatus = 'online-website-available';
		});

		it('refuses a store-calculated type when the store declares none', async () => {
			const { result } = renderHook(() => useAddCoupon());
			await expect(result.current.addCoupon('credit')).resolves.toEqual({
				success: false,
				error: expect.stringContaining('its coupon type (acme_credit) comes from another plugin'),
			});
			expect(recalculate).not.toHaveBeenCalled();
			expect(localPatch).not.toHaveBeenCalled();
		});

		it('applies a declared store-calculated coupon as a 0 line when the store is reachable', async () => {
			recalculate.mockImplementation(async (order, couponLines) => ({
				couponLines,
				lineItems: order.line_items,
			}));
			localPatch.mockResolvedValue({ uuid: 'order-uuid' });
			const { result } = renderHook(() => useAddCoupon(), { wrapper });
			await expect(result.current.addCoupon(' CREDIT ')).resolves.toEqual({ success: true });
			expect(localPatch).toHaveBeenCalledWith(
				expect.objectContaining({
					data: expect.objectContaining({
						coupon_lines: [expect.objectContaining({ code: 'credit', discount: '0' })],
					}),
				})
			);
			expect(mockLoggerInfo).toHaveBeenCalledWith(expect.any(String), {
				context: { couponCode: 'Credit', discountType: 'acme_credit', discount: '0' },
			});
		});

		const refusalCase = 'refuses a declared store-calculated coupon when %s without dispatching';
		it.each(['offline', 'online-website-unavailable'] as const)(refusalCase, async (status) => {
			mockStatus = status;
			const { result } = renderHook(() => useAddCoupon(), { wrapper });
			await expect(result.current.addCoupon(' CREDIT ')).resolves.toEqual({
				success: false,
				error:
					'Store credit needs a connection to the store. Connect and try again, or take another payment.',
			});
			expect(recalculate).not.toHaveBeenCalled();
			expect(localPatch).not.toHaveBeenCalled();
			expect(mockLoggerInfo).toHaveBeenCalledWith('Coupon application rejected', {
				context: {
					event: 'coupon.rejected',
					couponCode: 'credit',
					reason: 'store_calculated_offline',
					params: { type: 'acme_credit' },
				},
			});
		});
	});

	it('still returns not found for a code absent from the catalog', async () => {
		orderSnapshot = { ...baseOrderSnapshot, coupon_lines: [] };
		const { result } = renderHook(() => useAddCoupon());
		await expect(result.current.addCoupon('absent')).resolves.toEqual({
			success: false,
			error: 'Coupon not found',
		});
		expect(recalculate).not.toHaveBeenCalled();
		expect(localPatch).not.toHaveBeenCalled();
	});

	it('does not inherit individual_use from a catalog collision with a virtual line', async () => {
		orderSnapshot = {
			...baseOrderSnapshot,
			coupon_lines: [
				{
					code: 'solo',
					discount: '0',
					discount_tax: '0',
					meta_data: [
						{ key: '_wcpos_quick_discount', value: { discount_type: 'percent', amount: '10' } },
					],
				},
			],
		};
		recalculate.mockResolvedValue({ couponLines: [], lineItems: orderSnapshot.line_items });
		localPatch.mockResolvedValue({ uuid: 'order-uuid' });
		const { result } = renderHook(() => useAddCoupon());
		await expect(result.current.addCoupon('bonus')).resolves.toEqual({ success: true });
		expect(localPatch).toHaveBeenCalledTimes(1);
	});

	it('preserves trimmed lowercase lookup and rejects against an applied individual-use coupon', async () => {
		const { result } = renderHook(() => useAddCoupon());

		// The message names the coupon ALREADY on the order, because that is the one
		// the cashier has to remove — `solo`, not the `bonus` they just tried.
		await expect(result.current.addCoupon('  BoNuS  ')).resolves.toEqual({
			success: false,
			error: "solo is already on the order, and it can't be combined with other coupons.",
		});
		expect(recalculate).not.toHaveBeenCalled();
		expect(localPatch).not.toHaveBeenCalled();
		// The LOG carries the code, not the sentence. Once the copy is translated a
		// message-valued `reason` would arrive at support in the till's language.
		// A store rule doing its job is lifecycle (info), not an amber warn row.
		expect(getLogger([]).warn).not.toHaveBeenCalled();
		expect(getLogger([]).info).toHaveBeenCalledWith(
			'Coupon application rejected',
			expect.objectContaining({
				context: expect.objectContaining({
					event: 'coupon.rejected',
					couponCode: 'bonus',
					reason: 'individual_use_conflict',
					params: { code: 'solo' },
				}),
			})
		);
	});

	it('returns and reports the message when a local dependency throws', async () => {
		engine.active.mockImplementationOnce(() => {
			throw new Error('kaboom');
		});
		const { result } = renderHook(() => useAddCoupon());

		await expect(result.current.addCoupon('bonus')).resolves.toEqual({
			success: false,
			error: 'Failed to apply coupon. Please try again.',
		});
		// Translated copy for the cashier; the raw message stays in the row's context.
		expect(mockLoggerError).toHaveBeenCalledWith('Coupon could not be applied', {
			showToast: true,
			code: 'CART_UPDATE_FAILED',
			toast: { title: 'Failed to apply coupon. Please try again.' },
			context: { error: 'kaboom' },
		});
	});

	it('does not report a failure that localPatch already reported', async () => {
		mockLoggerError.mockClear();
		const reported = new Error('Active engine scope changed twice');
		mockReportedErrors.add(reported);
		engine.active.mockImplementationOnce(() => {
			throw reported;
		});
		const { result } = renderHook(() => useAddCoupon());

		await expect(result.current.addCoupon('bonus')).resolves.toEqual({
			success: false,
			error: 'Failed to apply coupon. Please try again.',
		});
		expect(mockLoggerError).not.toHaveBeenCalled();
	});
});

/**
 * Guest orders carry `customer_id: 0`. WooCommerce records guest coupon usage by
 * billing email and never as customer `0`, so the hook must collapse `0 → null`
 * before validating — passing `0` straight through silently disables per-user
 * usage limits for every guest sale (#976).
 */
describe('useAddCoupon per-user usage limits', () => {
	const GUEST_EMAIL = 'shopper@example.com';

	beforeEach(() => {
		mockWcVersion.mockReturnValue('11.3.0');
		localPatch.mockReset();
		recalculate.mockReset();
		mockEngineData([
			engineDocument({
				uuid: 'coupon-once',
				remoteId: '3',
				remoteKey: '3',
				payload: couponPayload('once', false, {
					usage_limit_per_user: 1,
					used_by: [GUEST_EMAIL, '7'],
				}),
			}),
		]);
		// No applied coupons: the base fixture's individual-use coupon would reject
		// first and mask the per-user check under test.
		orderSnapshot = { ...baseOrderSnapshot, coupon_lines: [] };
	});

	const stubSuccessfulApply = () => {
		const couponLines = [{ code: 'once', discount: '1.8', discount_tax: '0', meta_data: [] }];
		recalculate.mockResolvedValue({ couponLines, lineItems: orderSnapshot.line_items });
		localPatch.mockResolvedValue({ uuid: 'order-uuid' });
		return couponLines;
	};

	it('rejects a guest order whose billing email has already used the coupon', async () => {
		orderSnapshot = { ...orderSnapshot, customer_id: 0, billing: { email: GUEST_EMAIL } };
		const { result } = renderHook(() => useAddCoupon());

		await expect(result.current.addCoupon('once')).resolves.toEqual({
			success: false,
			error: 'This customer has already used this coupon the maximum number of times.',
		});
		expect(recalculate).not.toHaveBeenCalled();
		expect(localPatch).not.toHaveBeenCalled();
	});

	it('applies the coupon to a guest order with a different billing email', async () => {
		orderSnapshot = {
			...orderSnapshot,
			customer_id: 0,
			billing: { email: 'someone-else@example.com' },
		};
		const couponLines = stubSuccessfulApply();
		const { result } = renderHook(() => useAddCoupon());

		await expect(result.current.addCoupon('once')).resolves.toEqual({ success: true });
		expect(localPatch).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ coupon_lines: couponLines }),
			})
		);
	});

	it('rejects a logged-in customer whose ID has already used the coupon', async () => {
		orderSnapshot = {
			...orderSnapshot,
			customer_id: 7,
			billing: { email: 'someone-else@example.com' },
		};
		const { result } = renderHook(() => useAddCoupon());

		await expect(result.current.addCoupon('once')).resolves.toEqual({
			success: false,
			error: 'This customer has already used this coupon the maximum number of times.',
		});
		expect(recalculate).not.toHaveBeenCalled();
		expect(localPatch).not.toHaveBeenCalled();
	});

	it('applies the coupon to a logged-in customer whose email — but not ID — is in used_by', async () => {
		// WooCommerce identifies an account holder by ID only, so guest usage
		// recorded against this email must not count against them.
		orderSnapshot = { ...orderSnapshot, customer_id: 8, billing: { email: GUEST_EMAIL } };
		stubSuccessfulApply();
		const { result } = renderHook(() => useAddCoupon());

		await expect(result.current.addCoupon('once')).resolves.toEqual({ success: true });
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
