/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react';

import { enqueueOrderMutation, resetOrderMutationQueues } from './order-mutation-queue';
import {
	type ActionEventInput,
	registerActionHook,
	resetActionRegistry,
} from '../../../../extensions/actions';
import { useUpdateCartLine } from './use-update-cart-line';

// #4136: the writer reads the catalog only for a line item; a fee edit never queries it.
const mockObserveCatalog = jest.fn();
jest.mock('@wcpos/query', () => ({
	...jest.requireActual('@wcpos/query'),
	useQueryRuntime: () => ({ engine: {} }),
	observeCatalogByWooIds: (...args: unknown[]) => mockObserveCatalog(...args),
}));

const mockLocalPatch = jest.fn();
const mockLoggerError = jest.fn();
const mockLoggerWarn = jest.fn();
const mockLoggerInfo = jest.fn();
const mockLoggerSuccess = jest.fn();

let mockTaxedConfig = false;
let mockFeeLines: object[] = [];
let mockLineItems: object[] = [];
const mockOrder = {
	uuid: 'order-uuid',
	payload: { id: 17 },
	getLatest: () => ({
		getLatest() {
			return this;
		},
		uuid: 'order-uuid',
		payload: { id: 17, fee_lines: mockFeeLines, line_items: mockLineItems },
		toMutableJSON: () => ({
			payload: { fee_lines: mockFeeLines, line_items: mockLineItems },
		}),
	}),
};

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
	};
});

jest.mock('@wcpos/utils/logger/generated/error-codes.generated', () => ({
	ERROR_CODES: { CART_UPDATE_FAILED: 'CART_UPDATE_FAILED' },
}));

jest.mock('../../../../contexts/translations', () => ({
	useT: () => (key: string) => key,
}));

jest.mock('../../hooks/mutations/use-local-mutation', () => ({
	useLocalMutation: () => ({
		localPatch: jest
			.requireActual('../../../../../jest/cart-write')
			.resolveCartWrite(mockLocalPatch),
	}),
}));

jest.mock('../contexts/current-order', () => ({
	useCurrentOrder: () => ({ currentOrderRecord: mockOrder }),
	useCurrentOrderActions: () => ({ getCurrentOrderRecord: () => mockOrder }),
}));

const mockActionLog = jest.fn();
jest.mock('./use-action-context', () => ({
	useActionContext: () => ({
		ctx: {
			log: mockActionLog,
			t: (key: string) => key,
			now: Date.now,
			read: { catalog: async () => null, paymentMethod: () => null },
			register: { resolveSession: async () => ({ registerId: null, sessionId: null }) },
			store: { preventOverselling: false, priceDecimals: 2 },
		},
		actor: { userId: 7, registerId: 'till', sessionId: null },
	}),
}));

// Only the store settings are stubbed; the tax maths, the changes-merge and the
// percent basis all run for real, so this suite fails if the engine port stops
// behaving like the hook it replaced.
jest.mock('./use-cart-config', () => {
	const { createCartConfig } = jest.requireActual('@wcpos/order-math');
	const config = createCartConfig({
		rates: [],
		allRates: [],
		calcTaxes: true,
		pricesIncludeTax: false,
		taxRoundAtSubtotal: false,
		dp: 2,
		shippingTaxClass: '',
		taxClassSlugs: ['standard', 'reduced-rate', 'zero-rate'],
		calcDiscountsSequentially: false,
	});
	return {
		useCartConfig: () =>
			mockTaxedConfig
				? createCartConfig({
						...config,
						rates: [{ id: 1, rate: '10', compound: false, order: 1, class: 'standard' }],
					})
				: config,
		useCartConfigReader: () => (payload: { meta_data?: { key?: string; value?: unknown }[] }) =>
			createCartConfig({
				...config,
				rates: payload.meta_data
					? [{ id: 1, rate: '10', compound: false, order: 1, class: 'standard' }]
					: [],
				vatExempt: jest
					.requireActual('@wcpos/sync-core')
					.wooMetaCarrier.vatExempt(payload.meta_data),
			}),
	};
});

describe('useUpdateCartLine — fee_lines', () => {
	beforeEach(() => {
		resetOrderMutationQueues();
		jest.clearAllMocks();
		resetActionRegistry();
		mockTaxedConfig = false;
		mockFeeLines = [];
		mockLineItems = [];
		mockLocalPatch.mockResolvedValue(true);
	});

	describe('a blank fee name', () => {
		beforeEach(() => {
			mockFeeLines = [
				{ name: 'Surcharge', meta_data: [{ key: '_woocommerce_pos_uuid', value: 'fee-1' }] },
			];
		});

		it.each([
			['N1: empty name', { name: '' }, 'pos_cart.fee'],
			['N2: whitespace-only name', { name: '   ' }, 'pos_cart.fee'],
			['N3: zero string', { name: '0' }, 'pos_cart.fee'],
			['N4: real name', { name: 'Tip' }, 'Tip'],
			['N5: null tombstone', { name: null }, null],
			['N6: amount-only edit', { amount: '5' }, 'Surcharge'],
		] as const)('%s', async (_label, changes, expected) => {
			const { result } = renderHook(() => useUpdateCartLine());
			await act(async () => result.current.updateCartLine('fee_lines', 'fee-1', changes));
			expect(mockLocalPatch.mock.calls[0][0].data.fee_lines[0].name).toBe(expected);
		});

		it('N7: hook rewrites a real name to blank', async () => {
			registerActionHook(
				'cart.line.update',
				async (_ctx, event, next) =>
					next({ ...event, payload: { ...event.payload, changes: { name: '' } } }),
				{ id: 'test.blank-fee-name', tier: 'extension' }
			);
			const { result } = renderHook(() => useUpdateCartLine());
			await act(async () => result.current.updateCartLine('fee_lines', 'fee-1', { name: 'Tip' }));
			expect(mockLocalPatch.mock.calls[0][0].data.fee_lines[0].name).toBe('pos_cart.fee');
		});
	});

	it('dispatches cart.line.update typed fee_lines, and a rewritten change reaches the write', async () => {
		mockFeeLines = [
			{ name: 'Handling', meta_data: [{ key: '_woocommerce_pos_uuid', value: 'fee-1' }] },
		];
		mockLineItems = [{ product_id: 1, total: '80', total_tax: '8' }];
		const seen: ActionEventInput<'cart.line.update'>[] = [];
		registerActionHook(
			'cart.line.update',
			async (_ctx, e, next) => {
				seen.push(e);
				return next({
					...e,
					payload: { ...e.payload, changes: { ...e.payload.changes, amount: '5' } },
				});
			},
			{ id: 'test.rewriter', tier: 'extension' }
		);
		const { result } = renderHook(() => useUpdateCartLine());
		await act(async () => result.current.updateCartLine('fee_lines', 'fee-1', { amount: '3' }));
		expect(seen).toEqual([
			expect.objectContaining({
				event: 'cart.line.update',
				orderId: 'order-uuid',
				payload: expect.objectContaining({
					type: 'fee_lines',
					lineUuid: 'fee-1',
					changes: { amount: '3' },
					line: expect.objectContaining({ name: 'Handling' }),
					lineItems: mockLineItems,
				}),
			}),
		]);
		expect(mockLocalPatch).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ fee_lines: [expect.objectContaining({ total: '5' })] }),
			})
		);
	});

	it('lands on the saved order a first add left on the slot', async () => {
		const { enqueueOrderMutation } =
			jest.requireActual<typeof import('./order-mutation-queue')>('./order-mutation-queue');
		const saved = {
			uuid: 'order-uuid',
			payload: { id: 18 },
			getLatest: () => saved,
			toMutableJSON: () => ({
				payload: {
					fee_lines: [
						{ name: 'Handling', meta_data: [{ key: '_woocommerce_pos_uuid', value: 'fee-1' }] },
					],
					line_items: [],
				},
			}),
		} as never;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		void enqueueOrderMutation('order-uuid', async (queue) => {
			await gate;
			queue.order = saved;
		});
		const { result } = renderHook(() => useUpdateCartLine());
		const pending = act(async () =>
			result.current.updateCartLine('fee_lines', 'fee-1', { amount: '3' })
		);
		release();
		await pending;
		expect(mockLocalPatch).toHaveBeenCalledWith(expect.objectContaining({ document: saved }));
	});

	it('a guard refusal writes nothing and presents the reason', async () => {
		mockFeeLines = [
			{ name: 'Handling', meta_data: [{ key: '_woocommerce_pos_uuid', value: 'fee-1' }] },
		];
		registerActionHook('cart.line.update', async () => ({ deny: { reasonKey: 'test.locked' } }), {
			id: 'test.guard',
			tier: 'guard',
		});
		const { result } = renderHook(() => useUpdateCartLine());
		await act(async () => result.current.updateCartLine('fee_lines', 'fee-1', { amount: '3' }));
		expect(mockLocalPatch).not.toHaveBeenCalled();
		expect(mockActionLog).toHaveBeenCalledWith(
			'warn',
			'test.locked',
			expect.objectContaining({ showToast: true })
		);
	});

	it('patches a recalculated matching fee line', async () => {
		mockFeeLines = [
			{
				name: 'Handling',
				meta_data: [{ key: '_woocommerce_pos_uuid', value: 'fee-1' }],
			},
		];
		const { result } = renderHook(() => useUpdateCartLine());

		await act(async () => {
			await result.current.updateCartLine('fee_lines', 'fee-1', { amount: '3' });
		});

		expect(mockLocalPatch).toHaveBeenCalledWith({
			document: expect.objectContaining({ payload: expect.objectContaining({ id: 17 }) }),
			data: expect.objectContaining({
				fee_lines: [expect.objectContaining({ total: '3', total_tax: '0' })],
			}),
		});
		// The changes-merge is the engine's now: `amount` has to land in pos_data, not
		// top-level, or the next recalculation reads the pre-edit amount back.
		const [{ data }] = mockLocalPatch.mock.calls[0];
		const posData = data.fee_lines[0].meta_data.find(
			(meta: { key: string }) => meta.key === '_woocommerce_pos_data'
		);
		expect(posData.value).toEqual(expect.objectContaining({ amount: '3', percent: false }));
		expect(mockLoggerWarn).not.toHaveBeenCalled();
	});

	it('computes a percentage fee from the SAME snapshot it patches', async () => {
		// The retired hook re-read the order with getLatest() in the middle of its own
		// arithmetic, so the basis could come from a newer cart than the one being written.
		// The basis is an explicit input now, taken from this snapshot's line items.
		mockLineItems = [
			{ product_id: 1, total: '80', total_tax: '8' },
			// Tombstoned: excluded from the basis, exactly as `product_id !== null` did.
			{ product_id: null, total: '999', total_tax: '99' },
		];
		mockFeeLines = [
			{
				name: '10% service charge',
				meta_data: [
					{ key: '_woocommerce_pos_uuid', value: 'fee-1' },
					{
						key: '_woocommerce_pos_data',
						value: { amount: '10', percent: true, percent_of_cart_total_with_tax: false },
					},
				],
			},
		];
		const { result } = renderHook(() => useUpdateCartLine());

		await act(async () => {
			await result.current.updateCartLine('fee_lines', 'fee-1', {
				percent_of_cart_total_with_tax: true,
			});
		});

		// 10% of (80 + 8), the tombstoned line contributing nothing.
		const [{ data }] = mockLocalPatch.mock.calls[0];
		expect(data.fee_lines[0].total).toBe('8.8');
	});

	it('notes (info, not a warning) without patching when the fee line is absent', async () => {
		const { result } = renderHook(() => useUpdateCartLine());

		await act(async () => {
			await result.current.updateCartLine('fee_lines', 'missing', { amount: '3' });
		});

		expect(mockLocalPatch).not.toHaveBeenCalled();
		expect(mockLoggerWarn).not.toHaveBeenCalled();
		expect(mockLoggerInfo).toHaveBeenCalledWith(
			'Fee line update targeted a line that is no longer in the cart',
			{
				showToast: true,
				toast: { title: 'pos_cart.update_fee_not_found' },
				context: { uuid: 'missing', orderId: 17 },
			}
		);
	});
});

jest.mock('../commands/use-boundary-commit', () => ({
	useBoundaryCommit: () => jest.fn(),
}));
jest.mock('../commands/use-unsettled-stored-value', () => ({
	useUnsettledSale: () => () => false,
}));

// A captured render config would reintroduce tax after the queued flag write.
it.each([false, true])(
	'reads exemption after the preceding slot, background=%s',
	async (background) => {
		resetOrderMutationQueues();
		jest.clearAllMocks();
		mockLocalPatch.mockResolvedValue(true);
		mockTaxedConfig = true;
		const payload = {
			status: 'pos-open',
			meta_data: [{ key: 'is_vat_exempt', value: 'no' }],
			fee_lines: [
				{
					name: 'Handling',
					total: '10',
					tax_status: 'taxable',
					tax_class: '',
					meta_data: [{ key: '_woocommerce_pos_uuid', value: 'target-line' }],
				},
			],
		};
		const target = {
			uuid: background ? 'background-order' : 'order-uuid',
			payload,
			getLatest() {
				return this;
			},
			toMutableJSON: () => ({ payload }),
		} as unknown as import('../contexts/current-order').CurrentOrderRecord;
		let release!: () => void;
		const held = enqueueOrderMutation(
			target.uuid,
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				})
		);
		await Promise.resolve();
		const { result } = renderHook(() => useUpdateCartLine());
		let edit!: Promise<unknown>;
		await act(async () => {
			edit = result.current.updateCartLine(
				'fee_lines',
				'target-line',
				{ amount: '10' },
				{ record: target, skipStockGuard: true }
			);
			payload.meta_data[0].value = 'yes';
			release();
			await held;
			await edit;
		});
		expect(mockLocalPatch).toHaveBeenCalledTimes(1);
		expect(mockLocalPatch.mock.calls[0][0].document.uuid).toBe(target.uuid);
		expect(mockLocalPatch.mock.calls[0][0].data.fee_lines[0]).toMatchObject({
			total: '10',
			taxes: [],
			total_tax: '0',
		});
	}
);
