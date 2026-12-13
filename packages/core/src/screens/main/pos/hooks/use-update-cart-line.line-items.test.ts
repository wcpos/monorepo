/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react';

import { getLogger } from '@wcpos/utils/logger';

import { enqueueOrderMutation, resetOrderMutationQueues } from './order-mutation-queue';
import { resetIncrementFolds, useUpdateCartLine } from './use-update-cart-line';

// Mock uuid ESM module
jest.mock('uuid', () => ({
	v4: jest.fn(() => 'mock-uuid-v4'),
}));

// Logger mocks are provided by moduleNameMapper in jest.config.js

// #4136: a line with no pos_data makes the writer read the catalog; here it knows no product.
const mockObserveCatalog = jest.fn();
jest.mock('@wcpos/query', () => ({
	...jest.requireActual('@wcpos/query'),
	useQueryRuntime: () => ({ engine: {} }),
	observeCatalogByWooIds: (...args: unknown[]) => {
		mockObserveCatalog(...args);
		return jest.requireActual('rxjs').of({ available: true, products: [], variations: [] });
	},
}));

// Mock the localPatch function
const mockLocalPatch = jest.fn();
const mockReadCatalog = jest.fn();
const mockLoggerError = jest.fn();
const mockLoggerWarn = jest.fn();
const mockLoggerInfo = jest.fn();
const mockLoggerSuccess = jest.fn();
let mockLineItemQuantity = 1;
let mockReducedStock: unknown;
let mockDisplayedPayload: import('@wcpos/query').OrderPayload = {};
const mockConfigReads: import('@wcpos/query').OrderPayload[] = [];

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
	ERROR_CODES: { UNEXPECTED_ERROR: 'UNEXPECTED_ERROR' },
}));

jest.mock('./use-action-context', () => ({
	useActionContext: () => ({
		ctx: {
			log: (_level: string, message: string, options: unknown) => mockLoggerWarn(message, options),
			t: (key: string) => key,
			now: Date.now,
			read: { catalog: mockReadCatalog, paymentMethod: () => null },
			register: { resolveSession: async () => ({ registerId: null, sessionId: null }) },
			store: { preventOverselling: true, priceDecimals: 2 },
		},
		actor: { userId: 7, registerId: 'till', sessionId: null },
	}),
}));

// Lets a test simulate the cashier switching order tabs between event-time record reads.
// Named `mock*` so jest allows the factory below to close over it.
let mockSwitchedOrder: { uuid: string; getLatest: () => unknown } | null = null;
let mockGetCurrentOrderCalls = 0;

// Mock useCurrentOrder / useCurrentOrderActions.
// The hook resolves the record at event time rather than
// subscribing during render, so the mock exposes both against the same fixture.
jest.mock('../contexts/current-order', () => ({
	useCurrentOrderActions: () => ({
		getCurrentOrderRecord: () => {
			// The FIRST read is the capture at press time and must see the real order. Any
			// later read models the cashier having switched tabs in the meantime — which the
			// hook must not consume.
			mockGetCurrentOrderCalls += 1;
			if (mockSwitchedOrder && mockGetCurrentOrderCalls > 1) {
				return mockSwitchedOrder;
			}
			return jest.requireMock('../contexts/current-order').useCurrentOrder().currentOrderRecord;
		},
		setCurrentOrderID: jest.fn(),
	}),
	useCurrentOrder: () => ({
		currentOrderRecord: {
			uuid: 'order-uuid',
			getLatest: () => {
				const lineItems = [
					{
						meta_data: [
							{
								key: '_woocommerce_pos_uuid',
								value: '5aa605ce-325e-47c8-96a9-fef1c55ea5b7',
							},
						],
					},
					{
						name: 'Item 1',
						product_id: 1,
						variation_id: 0,
						quantity: mockLineItemQuantity,
						price: 10,
						subtotal: '10',
						total: '10',
						meta_data: [
							{
								key: '_woocommerce_pos_uuid',
								value: '23e108ca-63a7-469a-ad12-ed72e0d04be3',
							},
							{
								key: '_woocommerce_pos_data',
								value: JSON.stringify({
									price: 10,
									regular_price: 10,
									tax_status: 'taxable',
								}),
							},
							...(mockReducedStock === undefined
								? []
								: [{ key: '_reduced_stock', value: mockReducedStock }]),
						],
					},
					{
						meta_data: [
							{
								key: '_woocommerce_pos_uuid',
								value: 'f5e3c8d3-7d6d-4a3b-8c1d-0c2a0d1b3c8d',
							},
						],
					},
				];
				return {
					getLatest() {
						return this;
					},
					uuid: 'order-uuid',
					payload: { id: 17, line_items: lineItems },
					toMutableJSON: () => ({ payload: { line_items: lineItems } }),
				};
			},
		},
	}),
}));

// Mock useLocalMutation
jest.mock('../../hooks/mutations/use-local-mutation', () => ({
	documentRecordId: () => 'order-uuid',
	useLocalMutation: () => ({
		localPatch: jest
			.requireActual('../../../../../jest/cart-write')
			.resolveCartWrite(mockLocalPatch),
	}),
}));

// Only the store settings are stubbed; the changes-merge and the tax maths run for real
// against a single 10% rate, so this suite fails if the engine port stops behaving like
// the hook it replaced.
jest.mock('./use-cart-config', () => {
	const { createCartConfig } = jest.requireActual('@wcpos/order-math');
	const config = createCartConfig({
		rates: [{ id: 1, rate: '10.0000', compound: false, order: 1, class: 'standard' }],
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
			createCartConfig({
				...config,
				vatExempt: jest
					.requireActual('@wcpos/sync-core')
					.wooMetaCarrier.vatExempt(mockDisplayedPayload.meta_data),
			}),
		useCartConfigReader: () => (payload: import('@wcpos/query').OrderPayload) => {
			mockConfigReads.push(payload);
			return createCartConfig({
				...config,
				rates: [{ id: 1, rate: '10', compound: false, order: 1, class: 'standard' }],
				vatExempt: jest
					.requireActual('@wcpos/sync-core')
					.wooMetaCarrier.vatExempt(payload.meta_data),
			});
		},
	};
});

// Mock useLineItemData
jest.mock('./use-line-item-data', () => ({
	useLineItemData: () => ({
		getLineItemData: jest.fn().mockImplementation((lineItem) => {
			const posDataMeta = lineItem.meta_data?.find((m: any) => m.key === '_woocommerce_pos_data');
			if (posDataMeta) {
				return JSON.parse(posDataMeta.value);
			}
			return { price: 10, regular_price: 10, tax_status: 'taxable' };
		}),
	}),
}));

describe('useUpdateCartLine — line_items', () => {
	beforeEach(() => {
		resetOrderMutationQueues();
		resetIncrementFolds();
		jest.clearAllMocks();
		mockSwitchedOrder = null;
		mockGetCurrentOrderCalls = 0;
		mockLocalPatch.mockResolvedValue({ changes: {} });
		mockLineItemQuantity = 1;
		mockReducedStock = undefined;
		mockReadCatalog.mockResolvedValue({
			manage_stock: true,
			stock_quantity: 10,
			backorders: 'no',
			name: 'Item 1',
		});
	});

	it('lands on the saved order a first add left on the slot', async () => {
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		const lineItems = [
			{ meta_data: [{ key: '_woocommerce_pos_uuid', value: uuid }], product_id: 1, quantity: 2 },
		];
		const saved = {
			uuid: 'order-uuid',
			payload: { id: 18, line_items: lineItems },
			getLatest: () => saved,
			toMutableJSON: () => ({ payload: { line_items: lineItems } }),
		} as never;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		void enqueueOrderMutation('order-uuid', async (queue) => {
			await gate;
			queue.order = saved;
		});
		const { result } = renderHook(() => useUpdateCartLine());
		const pending = act(async () => {
			await result.current.updateCartLine('line_items', uuid, { quantity: 1 });
		});
		release();
		await pending;
		expect(mockLocalPatch).toHaveBeenCalledWith(expect.objectContaining({ document: saved }));
	});

	it('allows a quantity decrease without evaluating stock', async () => {
		const { result } = renderHook(() => useUpdateCartLine());
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';

		await act(async () => {
			await result.current.updateCartLine('line_items', uuid, { quantity: 0.5 });
		});

		expect(mockReadCatalog).not.toHaveBeenCalled();
		expect(mockLocalPatch).toHaveBeenCalled();
	});

	it('presents a dispatcher refusal when the stock read throws on a quantity increase', async () => {
		mockReadCatalog.mockRejectedValueOnce(new Error('database closed'));
		const { result } = renderHook(() => useUpdateCartLine());
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		let outcome: unknown;
		await act(async () => {
			outcome = await result.current.updateCartLine('line_items', uuid, { quantity: 2 });
		});
		expect(outcome).toBe(false);
		expect(mockLocalPatch).not.toHaveBeenCalled();
		expect(mockLoggerWarn).toHaveBeenCalledWith(
			'actions.hook_failed',
			expect.objectContaining({ showToast: true })
		);
	});

	it('does not mutate a blocked quantity increase', async () => {
		mockReadCatalog.mockResolvedValue({
			manage_stock: true,
			stock_quantity: 1,
			backorders: 'no',
			name: 'Item 1',
		});
		const { result } = renderHook(() => useUpdateCartLine());
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';

		await act(async () => {
			await result.current.updateCartLine('line_items', uuid, { quantity: 2 });
		});

		expect(mockLocalPatch).not.toHaveBeenCalled();
	});

	it('warns about a backorder after mutating an allowed increase', async () => {
		mockReadCatalog.mockResolvedValue({
			manage_stock: true,
			stock_quantity: 1,
			backorders: 'notify',
			name: 'Item 1',
		});
		const { result } = renderHook(() => useUpdateCartLine());
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';

		await act(async () => {
			await result.current.updateCartLine('line_items', uuid, { quantity: 2 });
		});

		expect(mockLocalPatch).toHaveBeenCalled();
		expect(mockLoggerWarn).toHaveBeenCalledWith('Product will be backordered', {
			category: ['wcpos', 'pos', 'cart', 'stock'],
			toast: { title: 'pos_cart.will_be_backordered', type: 'warning' },
			showToast: true,
		});
		expect(mockLoggerWarn.mock.invocationCallOrder[0]).toBeGreaterThan(
			mockLocalPatch.mock.invocationCallOrder[0]
		);
	});

	it('atomically increments overlapping additions against the latest quantity', async () => {
		mockLocalPatch.mockImplementation(
			async ({ data }: { data: { line_items: { quantity?: number }[] } }) => {
				mockLineItemQuantity = data.line_items[1]?.quantity ?? mockLineItemQuantity;
				return { changes: data };
			}
		);
		const { result } = renderHook(() => useUpdateCartLine());
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';

		await act(async () => {
			await Promise.all([
				result.current.incrementLineItem(uuid, 1),
				result.current.incrementLineItem(uuid, 1),
			]);
		});

		// The two same-tick presses fold into one write.
		expect(mockLocalPatch.mock.calls.map(([args]) => args.data.line_items[1].quantity)).toEqual([
			3,
		]);
	});

	it('folds increments pressed while the slot is queued into one settled write', async () => {
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		void enqueueOrderMutation('order-uuid', () => gate);
		const { result } = renderHook(() => useUpdateCartLine());
		await act(async () => {
			const presses = Array.from({ length: 6 }, () => result.current.incrementLineItem(uuid, 1));
			expect(mockLocalPatch).not.toHaveBeenCalled();
			release();
			expect((await Promise.all(presses)).every(Boolean)).toBe(true);
		});
		expect(mockLocalPatch).toHaveBeenCalledTimes(1);
		expect(mockLocalPatch.mock.calls[0][0].data.line_items[1].quantity).toBe(7);
		expect(mockGetCurrentOrderCalls).toBe(6);
		expect(mockLoggerInfo).toHaveBeenCalledTimes(1);
	});

	it("a write enqueued on another order leaves this order's fold open", async () => {
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		void enqueueOrderMutation('order-uuid', () => gate);
		const { result } = renderHook(() => useUpdateCartLine());
		await act(async () => {
			const first = result.current.incrementLineItem(uuid, 1);
			const other = enqueueOrderMutation('other-order', async () => {});
			const second = result.current.incrementLineItem(uuid, 1);
			release();
			const outcomes = await Promise.all([first, other, second]);
			expect(outcomes[0]).toBeTruthy();
			expect(outcomes[2]).toBeTruthy();
		});
		expect(mockLocalPatch.mock.calls.map(([args]) => args.data.line_items[1].quantity)).toEqual([
			3,
		]);
	});

	it('a press after a typed quantity queued behind an open fold lands after it', async () => {
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		mockLocalPatch.mockImplementation(async ({ data }) => {
			mockLineItemQuantity = data.line_items[1].quantity;
			return { changes: data };
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		void enqueueOrderMutation('order-uuid', () => gate);
		const { result } = renderHook(() => useUpdateCartLine());
		await act(async () => {
			const presses = [
				result.current.incrementLineItem(uuid, 1),
				result.current.updateCartLine('line_items', uuid, { quantity: 5 }),
				result.current.incrementLineItem(uuid, 1),
			];
			release();
			expect((await Promise.all(presses)).every(Boolean)).toBe(true);
		});
		expect(mockLocalPatch.mock.calls.map(([args]) => args.data.line_items[1].quantity)).toEqual([
			2, 5, 6,
		]);
		expect(mockLineItemQuantity).toBe(6);
	});

	it('a press after a line removal queued behind an open fold finds no line', async () => {
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		const record = jest
			.requireMock('../contexts/current-order')
			.useCurrentOrder()
			.currentOrderRecord.getLatest();
		record.toMutableJSON = () => ({ payload: record.payload });
		mockLocalPatch.mockImplementation(async ({ data }) => {
			record.payload = { ...record.payload, line_items: data.line_items };
			return { changes: data };
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		void enqueueOrderMutation('order-uuid', async (queue) => {
			await gate;
			queue.order = record;
		});
		const { result } = renderHook(() => useUpdateCartLine());
		await act(async () => {
			const first = result.current.incrementLineItem(uuid, 1);
			const removal = enqueueOrderMutation('order-uuid', async () => {
				record.payload = { ...record.payload, line_items: [] };
			});
			const second = result.current.incrementLineItem(uuid, 1);
			release();
			const outcomes = await Promise.all([first, removal, second]);
			expect(outcomes[0]).toBeTruthy();
			expect(outcomes[2]).toBeUndefined();
		});
		expect(record.payload.line_items).toEqual([]);
	});

	it('a fold clamp counts the same product on another line', async () => {
		mockLineItemQuantity = 0;
		mockReadCatalog.mockResolvedValue({ manage_stock: true, stock_quantity: 5, backorders: 'no' });
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		const record = jest
			.requireMock('../contexts/current-order')
			.useCurrentOrder()
			.currentOrderRecord.getLatest();
		record.payload.line_items[0] = {
			...record.payload.line_items[0],
			product_id: 1,
			variation_id: 0,
			quantity: 2,
		};
		record.toMutableJSON = () => ({ payload: record.payload });
		mockLocalPatch.mockImplementation(async ({ data }) => {
			record.payload = { ...record.payload, line_items: data.line_items };
			return { changes: data };
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		void enqueueOrderMutation('order-uuid', async (queue) => {
			await gate;
			queue.order = record;
		});
		const { result } = renderHook(() => useUpdateCartLine());
		await act(async () => {
			const presses = Array.from({ length: 20 }, () => result.current.incrementLineItem(uuid, 1));
			release();
			const outcomes = await Promise.all(presses);
			expect(outcomes.slice(0, 3).every(Boolean)).toBe(true);
			expect(outcomes.slice(3)).toEqual(Array(17).fill(false));
		});
		expect(record.payload.line_items[1].quantity).toBe(3);
		expect(mockLoggerWarn.mock.calls.filter(([, options]) => options?.showToast)).toHaveLength(1);
	});

	it('an increment pressed after its slot started opens a new slot', async () => {
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		let release!: () => void;
		let started!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const writing = new Promise<void>((resolve) => (started = resolve));
		mockLocalPatch.mockImplementation(async ({ data }) => {
			started();
			await gate;
			mockLineItemQuantity = data.line_items[1].quantity;
			return { changes: data };
		});
		const { result } = renderHook(() => useUpdateCartLine());
		await act(async () => {
			const first = result.current.incrementLineItem(uuid, 1);
			await writing;
			const second = result.current.incrementLineItem(uuid, 1);
			release();
			expect((await Promise.all([first, second])).every(Boolean)).toBe(true);
		});
		expect(mockLocalPatch.mock.calls.map(([args]) => args.data.line_items[1].quantity)).toEqual([
			2, 3,
		]);
	});

	it('folding never crosses orders or lines', async () => {
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		const other = {
			uuid: 'other-order',
			payload: {
				line_items: [
					{
						product_id: 1,
						quantity: 4,
						meta_data: [{ key: '_woocommerce_pos_uuid', value: uuid }],
					},
				],
			},
			getLatest() {
				return this;
			},
			toMutableJSON() {
				return { payload: this.payload };
			},
		};
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		void enqueueOrderMutation('order-uuid', () => gate);
		void enqueueOrderMutation(other.uuid, () => gate);
		mockLocalPatch.mockImplementation(async ({ document, data }) => {
			if (document.uuid === 'order-uuid') mockLineItemQuantity = data.line_items[1].quantity;
			return { changes: data };
		});
		const { result } = renderHook(() => useUpdateCartLine());
		await act(async () => {
			const presses = [
				result.current.incrementLineItem(uuid, 1),
				result.current.incrementLineItem('5aa605ce-325e-47c8-96a9-fef1c55ea5b7', 1),
			];
			mockSwitchedOrder = other;
			presses.push(result.current.incrementLineItem(uuid, 1));
			release();
			expect((await Promise.all(presses)).every(Boolean)).toBe(true);
		});
		expect(mockLocalPatch).toHaveBeenCalledTimes(3);
		expect(
			mockLocalPatch.mock.calls.map(([args]) => [
				args.document.uuid,
				...args.data.line_items.map((line: { quantity?: number }) => line.quantity),
			])
		).toEqual(
			expect.arrayContaining([
				['order-uuid', undefined, 2, undefined],
				['order-uuid', 1, 2, undefined],
				['other-order', 5],
			])
		);
		expect(mockGetCurrentOrderCalls).toBe(3);
	});

	it('a refused fold refuses every press and presents once', async () => {
		mockReadCatalog.mockResolvedValue({ manage_stock: true, stock_quantity: 1, backorders: 'no' });
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		void enqueueOrderMutation('order-uuid', () => gate);
		const { result } = renderHook(() => useUpdateCartLine());
		await act(async () => {
			const presses = Array.from({ length: 6 }, () => result.current.incrementLineItem(uuid, 1));
			release();
			expect(await Promise.all(presses)).toEqual(Array(6).fill(false));
		});
		expect(mockLocalPatch).not.toHaveBeenCalled();
		expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
		expect(mockLoggerWarn.mock.calls[0][1].toast.type).toBe('warning');
	});

	it('a fold clamps to stock: 3 in stock, 20 presses add 3 and refuse the rest', async () => {
		mockLineItemQuantity = 0;
		mockReadCatalog.mockResolvedValue({ manage_stock: true, stock_quantity: 3, backorders: 'no' });
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		void enqueueOrderMutation('order-uuid', () => gate);
		const { result } = renderHook(() => useUpdateCartLine());
		await act(async () => {
			const presses = Array.from({ length: 20 }, () => result.current.incrementLineItem(uuid, 1));
			release();
			const outcomes = await Promise.all(presses);
			expect(outcomes.slice(0, 3).every(Boolean)).toBe(true);
			expect(outcomes.slice(3)).toEqual(Array(17).fill(false));
		});
		expect(mockLocalPatch).toHaveBeenCalledTimes(1);
		expect(mockLocalPatch.mock.calls[0][0].data.line_items[1].quantity).toBe(3);
		expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
		expect(mockLoggerWarn.mock.calls[0][1].toast).toEqual({
			title: 'pos_cart.only_n_available',
			type: 'warning',
		});
	});

	it('a fold clamp never writes more than the presses asked for when stock rises before the retry', async () => {
		mockLineItemQuantity = 0;
		// With variation_id 0, the first dispatch's stock guard reads only the product.
		mockReadCatalog
			.mockResolvedValueOnce({ manage_stock: true, stock_quantity: 3, backorders: 'no' })
			.mockResolvedValue({ manage_stock: true, stock_quantity: 100, backorders: 'no' });
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		void enqueueOrderMutation('order-uuid', () => gate);
		const { result } = renderHook(() => useUpdateCartLine());
		await act(async () => {
			const presses = Array.from({ length: 20 }, () => result.current.incrementLineItem(uuid, 1));
			release();
			expect((await Promise.all(presses)).every(Boolean)).toBe(true);
		});
		const quantities = mockLocalPatch.mock.calls.map(([args]) => args.data.line_items[1].quantity);
		expect(quantities[quantities.length - 1]).toBe(20);
		expect(quantities.every((quantity) => quantity <= 20)).toBe(true);
	});

	it('a fold whose line was removed resolves every press undefined', async () => {
		const removed = jest
			.requireMock('../contexts/current-order')
			.useCurrentOrder()
			.currentOrderRecord.getLatest();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		void enqueueOrderMutation('order-uuid', async (queue) => {
			await gate;
			removed.toMutableJSON = () => ({ payload: { line_items: [] } });
			queue.order = removed;
		});
		const { result } = renderHook(() => useUpdateCartLine());
		await act(async () => {
			const presses = Array.from({ length: 6 }, () =>
				result.current.incrementLineItem('23e108ca-63a7-469a-ad12-ed72e0d04be3', 1)
			);
			release();
			expect(await Promise.all(presses)).toEqual(Array(6).fill(undefined));
		});
		expect(mockLocalPatch).not.toHaveBeenCalled();
		expect(mockLoggerWarn).not.toHaveBeenCalled();
	});

	it('a fold on an order paid while it was queued writes nothing and presents once', async () => {
		const paid = jest
			.requireMock('../contexts/current-order')
			.useCurrentOrder()
			.currentOrderRecord.getLatest();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		void enqueueOrderMutation('order-uuid', async (queue) => {
			await gate;
			paid.payload.status = 'completed';
			queue.order = paid;
		});
		const { result } = renderHook(() => useUpdateCartLine());
		await act(async () => {
			const presses = Array.from({ length: 6 }, () =>
				result.current.incrementLineItem('23e108ca-63a7-469a-ad12-ed72e0d04be3', 1)
			);
			release();
			expect(await Promise.all(presses)).toEqual(Array(6).fill(false));
		});
		expect(mockLocalPatch).not.toHaveBeenCalled();
		expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
		expect(mockLoggerWarn.mock.calls[0][1]).toEqual(
			expect.objectContaining({
				showToast: true,
				context: expect.objectContaining({ reasonKey: 'pos_checkout.order_changed_retry' }),
			})
		);
	});

	it('decrements and typed quantity edits are never folded', async () => {
		mockLineItemQuantity = 5;
		mockLocalPatch.mockImplementation(async ({ data }) => {
			mockLineItemQuantity = data.line_items[1].quantity;
			return { changes: data };
		});
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		void enqueueOrderMutation('order-uuid', () => gate);
		const { result } = renderHook(() => useUpdateCartLine());
		await act(async () => {
			const presses = [
				result.current.incrementLineItem(uuid, -1),
				result.current.incrementLineItem(uuid, -1),
				result.current.updateCartLine('line_items', uuid, { quantity: 6 }),
				result.current.updateCartLine('line_items', uuid, { quantity: 4 }),
			];
			release();
			expect((await Promise.all(presses)).every(Boolean)).toBe(true);
		});
		expect(mockLocalPatch.mock.calls.map(([args]) => args.data.line_items[1].quantity)).toEqual([
			4, 3, 6, 4,
		]);
	});

	it('with the stock check on, folds allowed in full keep the quantity exact over 50 presses across three folds', async () => {
		mockReadCatalog.mockResolvedValue({
			manage_stock: true,
			stock_quantity: 500,
			backorders: 'no',
		});
		mockLocalPatch.mockImplementation(async ({ data }) => {
			mockLineItemQuantity = data.line_items[1].quantity;
			return { changes: data };
		});
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		const { result } = renderHook(() => useUpdateCartLine());
		const outcomes: unknown[] = [];
		for (const count of [1, 24, 25]) {
			let release!: () => void;
			const gate = new Promise<void>((resolve) => (release = resolve));
			void enqueueOrderMutation('order-uuid', () => gate);
			await act(async () => {
				const presses = Array.from({ length: count }, () =>
					result.current.incrementLineItem(uuid, 1)
				);
				release();
				outcomes.push(...(await Promise.all(presses)));
			});
		}
		expect(mockLocalPatch.mock.calls.map(([args]) => args.data.line_items[1].quantity)).toEqual([
			2, 26, 51,
		]);
		expect(mockLineItemQuantity).toBe(51);
		expect(outcomes).toHaveLength(50);
		expect(outcomes.every(Boolean)).toBe(true);
		expect(mockGetCurrentOrderCalls).toBe(50);
	});

	it('updates line item name correctly', async () => {
		const { result } = renderHook(() => useUpdateCartLine());
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		const newName = 'New Item Name';

		await act(async () => {
			await result.current.updateCartLine('line_items', uuid, { name: newName });
		});

		expect(mockLocalPatch).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					line_items: expect.arrayContaining([
						expect.objectContaining({
							meta_data: expect.arrayContaining([expect.objectContaining({ value: uuid })]),
							name: newName,
						}),
					]),
				}),
			})
		);
	});

	it('updates line item quantity correctly', async () => {
		const { result } = renderHook(() => useUpdateCartLine());

		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		const newQuantity = 3;

		await act(async () => {
			await result.current.updateCartLine('line_items', uuid, { quantity: newQuantity });
		});

		expect(mockLocalPatch).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					line_items: expect.arrayContaining([
						expect.objectContaining({
							meta_data: expect.arrayContaining([expect.objectContaining({ value: uuid })]),
							quantity: newQuantity,
						}),
					]),
				}),
			})
		);
	});

	it('updates line item price correctly', async () => {
		const { result } = renderHook(() => useUpdateCartLine());

		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		const newPrice = 20;

		await act(async () => {
			await result.current.updateCartLine('line_items', uuid, { price: newPrice });
		});

		// Verify localPatch was called with the correct line item
		expect(mockLocalPatch).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					line_items: expect.arrayContaining([
						expect.objectContaining({
							meta_data: expect.arrayContaining([
								expect.objectContaining({ value: uuid }),
								// Verify price was updated in pos_data metadata (typed object, not JSON string)
								expect.objectContaining({
									key: '_woocommerce_pos_data',
									value: expect.objectContaining({ price: newPrice }),
								}),
							]),
						}),
					]),
				}),
			})
		);
	});

	it('persists searchable before-and-after values for quantity changes', async () => {
		const { result } = renderHook(() => useUpdateCartLine());

		await act(async () => {
			await result.current.updateCartLine('line_items', '23e108ca-63a7-469a-ad12-ed72e0d04be3', {
				quantity: 3,
			});
		});

		expect(getLogger([]).info).toHaveBeenCalledWith(
			'Cart line item updated',
			expect.objectContaining({
				context: expect.objectContaining({
					event: 'cart.line-item.updated',
					productName: 'Item 1',
					previousQuantity: 1,
					quantity: 3,
				}),
			})
		);
	});

	it('persists searchable before-and-after values for price changes', async () => {
		const { result } = renderHook(() => useUpdateCartLine());

		await act(async () => {
			await result.current.updateCartLine('line_items', '23e108ca-63a7-469a-ad12-ed72e0d04be3', {
				price: 20,
			});
		});

		expect(getLogger([]).info).toHaveBeenCalledWith(
			'Cart line item updated',
			expect.objectContaining({
				context: expect.objectContaining({ previousPrice: 10, price: 20 }),
			})
		);
	});

	it('updates subtotal and total when quantity is changed', async () => {
		const { result } = renderHook(() => useUpdateCartLine());

		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		const newQuantity = 7;

		await act(async () => {
			await result.current.updateCartLine('line_items', uuid, { quantity: newQuantity });
		});

		expect(mockLocalPatch).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					line_items: expect.arrayContaining([
						expect.objectContaining({
							meta_data: expect.arrayContaining([expect.objectContaining({ value: uuid })]),
							quantity: 7,
							price: 10,
							subtotal: '70',
							total: '70',
						}),
					]),
				}),
			})
		);
	});

	it('updates taxes when quantity is changed', async () => {
		const { result } = renderHook(() => useUpdateCartLine());

		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		const newQuantity = 7;

		await act(async () => {
			await result.current.updateCartLine('line_items', uuid, { quantity: newQuantity });
		});

		expect(mockLocalPatch).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					line_items: expect.arrayContaining([
						expect.objectContaining({
							meta_data: expect.arrayContaining([expect.objectContaining({ value: uuid })]),
							quantity: 7,
							price: 10,
							subtotal: '70',
							total: '70',
							subtotal_tax: '7',
							total_tax: '7',
							// Per-rate taxes are authored at the FIXED six-decimal contract width
							// and keyed by the rate's numeric id. The stub this replaced emitted
							// `'7'` and a string id — a narrower money value than the contract,
							// which is exactly the shape that produced false divergence banners
							// in woocommerce-pos#1548.
							taxes: [
								{
									id: 1,
									subtotal: '7.000000',
									total: '7.000000',
								},
							],
						}),
					]),
				}),
			})
		);
	});

	it('updates taxes when price is changed', async () => {
		const { result } = renderHook(() => useUpdateCartLine());

		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';
		const newPrice = 20;

		await act(async () => {
			await result.current.updateCartLine('line_items', uuid, { price: newPrice });
		});

		// Verify localPatch was called and the line item has tax calculations
		expect(mockLocalPatch).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					line_items: expect.arrayContaining([
						expect.objectContaining({
							meta_data: expect.arrayContaining([expect.objectContaining({ value: uuid })]),
							quantity: 1,
							// The new price reaches pos_data and drives the recalculation: 20 at
							// 10% is 2, and `regular_price` keeps its pre-edit value because the
							// change did not name it.
							price: 20,
							total: '20',
							subtotal_tax: '2',
							total_tax: '2',
							taxes: [{ id: 1, subtotal: '2.000000', total: '2.000000' }],
						}),
					]),
				}),
			})
		);
	});

	/**
	 * Regression for a P1 found in review of the event-time refactor.
	 *
	 * These mutations are queued, so execution can land long after the press. If the callback
	 * resolved `getCurrentOrderRecord()` at EXECUTION time, a cashier switching order tabs while a
	 * mutation was still queued would have the edit applied against the wrong order — the
	 * queue is keyed by the order captured at enqueue time, so the edit lands in the new order
	 * or is silently dropped when its line is not found there.
	 *
	 * The order must be captured at press time and threaded through.
	 */
	it('applies the edit to the order captured at press time, not the one selected later', async () => {
		const { result } = renderHook(() => useUpdateCartLine());
		const uuid = '23e108ca-63a7-469a-ad12-ed72e0d04be3';

		// The cashier switches tabs: the NEXT event-time read would hand back a different
		// order, one that does not contain this line at all.
		mockSwitchedOrder = {
			uuid: 'a-different-order',
			getLatest: () => ({ toMutableJSON: () => ({ payload: { line_items: [] } }) }),
		};

		await act(async () => {
			await result.current.updateCartLine('line_items', uuid, { quantity: 5 });
		});

		// The patch still went to the original order and still found the line.
		expect(mockLocalPatch).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					line_items: expect.arrayContaining([
						expect.objectContaining({
							meta_data: expect.arrayContaining([expect.objectContaining({ value: uuid })]),
							quantity: 5,
						}),
					]),
				}),
			})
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
		resetIncrementFolds();
		jest.clearAllMocks();
		mockLocalPatch.mockResolvedValue(true);
		const payload = {
			status: 'pos-open',
			meta_data: [{ key: 'is_vat_exempt', value: 'no' }],
			line_items: [
				{
					product_id: 1,
					quantity: 1,
					subtotal: '10',
					total: '10',
					tax_class: '',
					meta_data: [
						{ key: '_woocommerce_pos_uuid', value: 'target-line' },
						{ key: '_woocommerce_pos_data', value: { price: 10, tax_status: 'taxable' } },
					],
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
		mockDisplayedPayload = background
			? { id: 999, meta_data: [{ key: 'is_vat_exempt', value: 'no' }] }
			: payload;
		mockConfigReads.length = 0;
		const { result } = renderHook(() => ({
			...useUpdateCartLine(),
			rendered: jest.requireMock('./use-cart-config').useCartConfig(),
		}));
		let edit!: Promise<unknown>;
		await act(async () => {
			edit = result.current.updateCartLine(
				'line_items',
				'target-line',
				{ quantity: 1 },
				{ record: target, skipStockGuard: true }
			);
			payload.meta_data[0].value = 'yes';
			if (background) {
				expect(result.current.rendered.vatExempt).toBe(false);
				expect(mockDisplayedPayload).not.toBe(payload);
			}
			release();
			await held;
			await edit;
		});
		expect(mockLocalPatch).toHaveBeenCalledTimes(1);
		expect(mockLocalPatch.mock.calls[0][0].document.uuid).toBe(target.uuid);
		expect(mockConfigReads).toContain(payload);
		if (background) expect(mockConfigReads).not.toContain(mockDisplayedPayload);
		expect(mockLocalPatch.mock.calls[0][0].data.line_items[0]).toMatchObject({
			total: '10',
			taxes: [],
			total_tax: '0',
		});
	}
);
