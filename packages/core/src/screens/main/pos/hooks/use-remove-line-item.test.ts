/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react';

import { expectSettledWrites } from '../../../../../jest/cart-write';
import { resetOrderMutationQueues } from './order-mutation-queue';
import {
	type ActionEventInput,
	registerActionHook,
	resetActionRegistry,
} from '../../../../extensions/actions';
import { useRemoveLineItem } from './use-remove-line-item';

const mockLocalPatch = jest.fn();
const mockLoggerError = jest.fn();
const mockLoggerWarn = jest.fn();
const mockLoggerInfo = jest.fn();
const mockLoggerSuccess = jest.fn();

let mockLines: object[] = [];
// The order a press resolves; `undefined` means `mockOrder`.
let mockCurrent: object | undefined;
let mockVatExempt = false;
const mockOrderLists: Partial<Record<'fee_lines' | 'shipping_lines' | 'coupon_lines', object[]>> =
	{};
const mockOrder = {
	uuid: 'order-uuid',
	get payload() {
		return {
			id: 17,
			line_items: mockLines,
			meta_data: [{ key: 'is_vat_exempt', value: mockVatExempt ? 'yes' : 'no' }],
			...mockOrderLists,
		};
	},
	getLatest: () => mockOrder,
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
	useCurrentOrderActions: () => ({ getCurrentOrderRecord: () => mockCurrent ?? mockOrder }),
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

describe('useRemoveLineItem', () => {
	beforeEach(() => {
		resetOrderMutationQueues();
		jest.clearAllMocks();
		resetActionRegistry();
		mockLocalPatch.mockResolvedValue(true);
		mockLines = [];
		mockVatExempt = false;
		mockCurrent = undefined;
	});
	const coffee = {
		id: 11,
		name: 'Coffee',
		product_id: 82,
		quantity: 1,
		subtotal: '10',
		total: '10',
		meta_data: [{ key: '_woocommerce_pos_uuid', value: 'line-1' }],
	};

	it('undo recomputes the saved line using the latest exemption', async () => {
		mockLines = [
			{
				...coffee,
				quantity: 1,
				total: '10',
				subtotal: '10',
				total_tax: '1',
				subtotal_tax: '1',
				taxes: [{ id: 1, total: '1', subtotal: '1' }],
				meta_data: [
					...coffee.meta_data,
					{ key: '_woocommerce_pos_data', value: { price: 10, tax_status: 'taxable' } },
				],
			},
		];
		const { result } = renderHook(() => useRemoveLineItem());
		await act(async () => {
			await result.current.removeLineItem('line-1', 'line_items');
		});
		mockVatExempt = true;
		mockLines = [];
		await act(async () => mockLoggerSuccess.mock.calls[0][1].toast.action.onClick());
		expect(mockLocalPatch.mock.calls.at(-1)[0].data.line_items).toEqual([
			expect.objectContaining({ total: '10', total_tax: '0', taxes: [] }),
		]);
	});
	it.each([false, true])(
		'undo preserves web money and only zeroes tax when exempt=%s',
		async (exempt) => {
			const { id: _id, ...local } = coffee;
			const web = {
				...local,
				subtotal: '10',
				total: '9',
				total_tax: '0.9',
				subtotal_tax: '1',
				taxes: [{ id: 1, total: '0.9', subtotal: '1' }],
			};
			mockLines = [web];
			const { result } = renderHook(() => useRemoveLineItem());
			await act(async () => result.current.removeLineItem('line-1', 'line_items'));
			mockVatExempt = exempt;
			mockLines = [];
			await act(async () => mockLoggerSuccess.mock.calls[0][1].toast.action.onClick());
			expect(mockLocalPatch.mock.calls.at(-1)[0].data.line_items).toEqual([
				exempt ? { ...web, taxes: [], total_tax: '0', subtotal_tax: '0' } : web,
			]);
		}
	);
	it('undo restores POS taxes after un-exempting without rebuilding discounted money', async () => {
		const { id: _id, ...local } = coffee;
		const line = {
			...local,
			subtotal: '10',
			total: '9',
			total_tax: '0',
			subtotal_tax: '0',
			taxes: [],
			meta_data: [
				...local.meta_data,
				{ key: '_woocommerce_pos_data', value: { price: 10, tax_status: 'taxable' } },
			],
		};
		mockVatExempt = true;
		mockLines = [line];
		const { result } = renderHook(() => useRemoveLineItem());
		await act(async () => result.current.removeLineItem('line-1', 'line_items'));
		mockVatExempt = false;
		mockLines = [];
		await act(async () => mockLoggerSuccess.mock.calls[0][1].toast.action.onClick());
		expect(mockLocalPatch.mock.calls.at(-1)[0].data.line_items).toEqual([
			{
				...line,
				total_tax: '0.9',
				subtotal_tax: '1',
				taxes: [{ id: 1, total: '0.900000', subtotal: '1.000000' }],
			},
		]);
	});
	it('dispatches cart.line.remove with the leaving line, then writes', async () => {
		mockLines = [coffee];
		const seen: ActionEventInput<'cart.line.remove'>[] = [];
		registerActionHook(
			'cart.line.remove',
			async (_ctx, e, next) => {
				seen.push(e);
				expect(mockLocalPatch).not.toHaveBeenCalled();
				return next(e);
			},
			{ id: 'test.observer', tier: 'extension' }
		);
		const { result } = renderHook(() => useRemoveLineItem());
		await act(async () => result.current.removeLineItem('line-1', 'line_items'));
		expect(seen).toEqual([
			expect.objectContaining({
				event: 'cart.line.remove',
				orderId: 'order-uuid',
				source: 'user',
				actor: { userId: 7, registerId: 'till', sessionId: null },
				payload: { type: 'line_items', lineUuid: 'line-1', line: coffee, lineItems: [coffee] },
			}),
		]);
		expect(mockLocalPatch).toHaveBeenCalledTimes(1);
	});

	it('drops a local line (no Woo id) instead of tombstoning it', async () => {
		const { id: _id, ...local } = coffee;
		mockLines = [
			local,
			{ ...coffee, id: 12, meta_data: [{ key: '_woocommerce_pos_uuid', value: 'line-2' }] },
		];
		const { result } = renderHook(() => useRemoveLineItem());
		await act(async () => result.current.removeLineItem('line-1', 'line_items'));
		expect(mockLocalPatch.mock.calls[0][0].data.line_items).toEqual([
			expect.objectContaining({ id: 12 }),
		]);
	});

	it.each([
		['fee_lines', { id: 21, name: 'Handling' }, 'name'],
		['shipping_lines', { id: 22, method_id: 'flat_rate', method_title: 'Flat' }, 'method_id'],
		['coupon_lines', { id: 23, code: 'save10' }, 'code'],
	] as const)('retires a synced %s line by nulling its key field', async (type, line, key) => {
		mockOrderLists[type] = [
			{ ...line, meta_data: [{ key: '_woocommerce_pos_uuid', value: 'x-1' }] },
		];
		const { result } = renderHook(() => useRemoveLineItem());
		await act(async () => result.current.removeLineItem('x-1', type));
		expect(mockLocalPatch.mock.calls[0][0].data[type]).toEqual([
			expect.objectContaining({ id: line.id, [key]: null }),
		]);
		mockOrderLists[type] = undefined;
	});

	it('lands on the saved order a first add left on the slot', async () => {
		const { enqueueOrderMutation } =
			jest.requireActual<typeof import('./order-mutation-queue')>('./order-mutation-queue');
		const saved = {
			uuid: 'order-uuid',
			payload: { id: 18, line_items: [coffee] },
			getLatest: () => saved,
		} as never;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		void enqueueOrderMutation('order-uuid', async (queue) => {
			await gate;
			queue.order = saved;
		});
		const { result } = renderHook(() => useRemoveLineItem());
		const pending = act(async () => result.current.removeLineItem('line-1', 'line_items'));
		release();
		await pending;
		expect(mockLocalPatch).toHaveBeenCalledWith(expect.objectContaining({ document: saved }));
	});

	it('Undo lands on the saved order the queue remembers for this order', async () => {
		const { enqueueOrderMutation } =
			jest.requireActual<typeof import('./order-mutation-queue')>('./order-mutation-queue');
		mockLines = [coffee];
		const { result } = renderHook(() => useRemoveLineItem());
		await act(async () => result.current.removeLineItem('line-1', 'line_items'));
		const saved = {
			uuid: 'order-uuid',
			payload: { id: 18, line_items: [] },
			getLatest: () => saved,
		} as never;
		// A birth that ran and drained: the queue keeps the saved record for this uuid.
		await enqueueOrderMutation('order-uuid', async (queue) => {
			queue.order = saved;
		});
		await act(async () => mockLoggerSuccess.mock.calls[0][1].toast.action.onClick());
		expect(mockLocalPatch).toHaveBeenLastCalledWith(expect.objectContaining({ document: saved }));
	});

	it('Undo restores to the order the line left, not the order selected when Undo is pressed', async () => {
		mockLines = [coffee];
		const { result } = renderHook(() => useRemoveLineItem());
		await act(async () => result.current.removeLineItem('line-1', 'line_items'));
		const other = {
			uuid: 'other-uuid',
			payload: { id: 99, line_items: [] },
			getLatest: () => other,
		};
		mockCurrent = other; // the cashier switched tabs before pressing Undo
		mockLocalPatch.mockClear();
		await act(async () => mockLoggerSuccess.mock.calls[0][1].toast.action.onClick());
		expect(mockLocalPatch).toHaveBeenCalledTimes(1);
		expect(mockLocalPatch).toHaveBeenCalledWith(expect.objectContaining({ document: mockOrder }));
		expect(mockLocalPatch).not.toHaveBeenCalledWith(expect.objectContaining({ document: other }));
	});

	it('a guard refusal leaves the line in the cart and presents the reason', async () => {
		mockLines = [coffee];
		registerActionHook(
			'cart.line.remove',
			async () => ({ deny: { reasonKey: 'test.no_removals' } }),
			{ id: 'test.guard', tier: 'guard' }
		);
		const { result } = renderHook(() => useRemoveLineItem());
		await act(async () => result.current.removeLineItem('line-1', 'line_items'));
		expect(mockLocalPatch).not.toHaveBeenCalled();
		expect(mockLoggerSuccess).not.toHaveBeenCalled();
		expect(mockActionLog).toHaveBeenCalledWith(
			'warn',
			'test.no_removals',
			expect.objectContaining({ showToast: true })
		);
	});

	it('Undo re-enters through cart.line.add, so a guard can refuse the restore', async () => {
		mockLines = [coffee];
		const adds: ActionEventInput<'cart.line.add'>[] = [];
		registerActionHook(
			'cart.line.add',
			async (_ctx, e, next) => {
				adds.push(e);
				return e.payload.line.name === 'Coffee'
					? { deny: { reasonKey: 'pos_products.out_of_stock', params: { name: 'Coffee' } } }
					: next(e);
			},
			{ id: 'test.stock', tier: 'guard' }
		);
		const { result } = renderHook(() => useRemoveLineItem());
		await act(async () => result.current.removeLineItem('line-1', 'line_items'));
		mockLines = [];
		await act(async () => mockLoggerSuccess.mock.calls[0][1].toast.action.onClick());
		expect(adds).toEqual([
			expect.objectContaining({
				event: 'cart.line.add',
				payload: expect.objectContaining({
					type: 'line_items',
					line: expect.objectContaining({ name: 'Coffee' }),
				}),
			}),
		]);
		// The remove wrote once; the refused restore did not.
		expect(mockLocalPatch).toHaveBeenCalledTimes(1);
		expect(mockActionLog).toHaveBeenCalledWith(
			'warn',
			'pos_products.out_of_stock',
			expect.objectContaining({ showToast: true })
		);
	});

	it('patches a matching line and logs success with an undo action', async () => {
		mockLines = [
			{
				id: 11,
				name: 'Coffee',
				product_id: 82,
				meta_data: [{ key: '_woocommerce_pos_uuid', value: 'line-1' }],
			},
		];
		const { result } = renderHook(() => useRemoveLineItem());

		await act(async () => {
			await result.current.removeLineItem('line-1', 'line_items');
		});

		expect(mockLocalPatch).toHaveBeenCalledWith({
			document: expect.objectContaining({ payload: expect.objectContaining({ id: 17 }) }),
			data: expect.objectContaining({
				line_items: [expect.objectContaining({ id: 11, product_id: null })],
			}),
		});
		expect(mockLoggerSuccess).toHaveBeenCalledWith(
			'pos.removed_from_cart',
			expect.objectContaining({
				toast: expect.objectContaining({
					action: expect.objectContaining({ label: 'common.undo', onClick: expect.any(Function) }),
				}),
			})
		);
		expect(mockLoggerWarn).not.toHaveBeenCalled();
	});

	it.each([true, false])(
		'Undo after deletion confirmed=%s restores only valid identity',
		async (confirmed) => {
			const original = { ...coffee };
			mockLines = [original];
			const { result } = renderHook(() => useRemoveLineItem());
			await act(async () => result.current.removeLineItem('line-1', 'line_items'));
			mockLines = confirmed ? [] : [{ ...original, product_id: null }];
			await act(async () => mockLoggerSuccess.mock.calls[0][1].toast.action.onClick());
			const restored = mockLocalPatch.mock.calls.at(-1)[0].data.line_items;
			const { id, ...content } = original;
			expect(restored).toEqual([expect.objectContaining(confirmed ? content : original)]);
			if (confirmed) expect(restored[0]).not.toHaveProperty('id');
			expect(restored[0]).toMatchObject({ total: '10' });
			expect(restored[0]).not.toHaveProperty('total_tax');
			expect(original.id).toBe(id);
		}
	);

	it('warns when the line is no longer in the current order', async () => {
		const { result } = renderHook(() => useRemoveLineItem());

		await act(async () => {
			await result.current.removeLineItem('missing', 'line_items');
		});

		expect(mockLoggerWarn).not.toHaveBeenCalled();
		expect(mockLoggerInfo).toHaveBeenCalledTimes(1);
		expect(mockLoggerInfo).toHaveBeenCalledWith(
			'Remove tapped for a line that is no longer in the cart',
			{
				showToast: true,
				toast: { title: 'pos_cart.remove_line_not_found' },
				context: { uuid: 'missing', itemType: 'line_items', orderId: 17 },
			}
		);
	});
});

afterEach(() => expectSettledWrites(mockLocalPatch));

jest.mock('./use-cart-config', () => ({
	useCartConfigReader: () => (payload: import('@wcpos/query').OrderPayload) =>
		jest.requireActual('@wcpos/order-math').createCartConfig({
			...jest.requireActual('../../../../../jest/cart-write').config,
			calcTaxes: true,
			rates: [{ id: 1, rate: '10', class: 'standard' }],
			vatExempt: jest.requireActual('@wcpos/sync-core').wooMetaCarrier.vatExempt(payload.meta_data),
		}),
}));

jest.mock('../commands/use-boundary-commit', () => ({
	useBoundaryCommit: () => jest.fn(),
}));
jest.mock('../commands/use-unsettled-stored-value', () => ({
	useUnsettledSale: () => () => false,
}));
