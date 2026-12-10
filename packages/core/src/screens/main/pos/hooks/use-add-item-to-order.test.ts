/**
 * @jest-environment jsdom
 */
import { serialize } from 'node:v8';

import { act, renderHook, waitFor } from '@testing-library/react';
import { Subject } from 'rxjs';

import { requantifyLineItem } from '@wcpos/order-math';
import { parsePosData } from '@wcpos/order-math/internal';

import { expectSettledWrites } from '../../../../../jest/cart-write';
import { resetOrderMutationQueues } from './order-mutation-queue';
import { registerActionHook, resetActionHookStrikes } from '../../../../extensions/actions';
import { useAddItemToOrder } from './use-add-item-to-order';

const mockLocalPatch = jest.fn();
const mockSetCurrentOrderID = jest.fn();
const mockBirthOrder = jest.fn();
const mockFindBirthState = jest.fn();
const mockReadCatalog = jest.fn();
let mockStockGuardEnabled = false;
// #4136: the catalog read is observable, and a test puts the products it answers with in it.
let mockCatalogProducts: { remoteId: string; payload: { tax_status: string } }[] = [];
const mockObserveCatalog = jest.fn();
// #4136: every config the reader hands out, so a test can tell whether the merge got the same one.
const mockReadConfigs: unknown[] = [];
let mockTaxRates: { id: number; rate: string; compound: boolean; order: number; class: string }[] =
	[];

/**
 * Every line the POS creates carries `_woocommerce_pos_data` — `convertProductToLineItem`
 * writes it — and that is where the AUTHORITATIVE per-unit price lives. Without it the
 * engine falls back to deriving price from the line's own totals, which is wrong the
 * moment a merge has already bumped the quantity (5/2 rather than 5). The retired hook
 * behaved identically; the stub that used to mock it read a top-level `price` field
 * instead, so these fixtures were passing against maths the app never ran.
 */
const posPrice = (price: number) => ({
	key: '_woocommerce_pos_data',
	value: { price, regular_price: price, tax_status: 'taxable' },
});

function completeEngineRecord(record: Record<string, any> | null) {
	if (!record) return null;
	if (record.payload) record.payload.status ??= 'pos-open';
	if (!record.getLatest) record.getLatest = () => record;
	return record;
}

jest.mock('observable-hooks', () => ({
	useObservableEagerState: () => 'billing',
}));

jest.mock('../../../../contexts/app-state', () => {
	const useAppState = () => ({
		wpCredentials: { id: 7 },
		site: { uuid: 'site' },
		store: { id: 11, tax_based_on$: {} },
	});
	return { useAppState, useStoreSession: useAppState };
});

/** The state a resident carries once its create is durably enqueued. */
const CREATE_QUEUED = { local: { dirty: true, pendingMutationIds: ['mutation-1'] } };

const mockActionLog = jest.fn();
jest.mock('./use-action-context', () => ({
	useActionContext: () => ({
		ctx: {
			log: mockActionLog,
			t: (key: string) => key,
			now: Date.now,
			read: { catalog: mockReadCatalog, paymentMethod: () => null },
			register: { resolveSession: async () => ({ registerId: null, sessionId: null }) },
			store: { preventOverselling: mockStockGuardEnabled, priceDecimals: 2 },
		},
		actor: { userId: 7, registerId: 'till', sessionId: null },
	}),
}));

// Only the store settings are stubbed; the merge recalculation runs the real engine.
// The fixtures below therefore carry real `total`/`subtotal` values: per-unit price is
// DERIVED from the line's totals (or from its pos_data), never read off a top-level
// `price` field — the stub this replaced read `lineItem.price`, which the shipped code
// has never done.
// #4127: a passthrough spy, so the merge's wiring to requantifyLineItem is observable.
jest.mock('@wcpos/order-math', () => {
	const actual = jest.requireActual('@wcpos/order-math');
	return {
		...actual,
		requantifyLineItem: jest.fn((...args: unknown[]) => actual.requantifyLineItem(...args)),
	};
});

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
		useCartConfig: () => createCartConfig({ ...config, rates: mockTaxRates }),
		useCartConfigReader: () => (payload: { meta_data?: { key?: string; value?: unknown }[] }) => {
			const read = createCartConfig({
				...config,
				rates: mockTaxRates,
				vatExempt: jest
					.requireActual('@wcpos/sync-core')
					.wooMetaCarrier.vatExempt(payload.meta_data),
			});
			mockReadConfigs.push(read);
			return read;
		},
	};
});

const order: Record<string, unknown> & {
	getLatest(): typeof order;
	payload: { uuid: string; id: number; line_items: Record<string, unknown>[] };
} = {
	uuid: 'order-uuid',
	payload: { uuid: 'order-uuid', id: 42, line_items: [] },
	getLatest: () => order,
	toJSON: () => ({ payload: { uuid: 'order-uuid', id: 42, line_items: [] } }),
	toMutableJSON: () => ({ payload: { uuid: 'order-uuid', id: 42, line_items: [] } }),
	remove: async () => undefined,
};

jest.mock('@wcpos/query', () => ({
	OPEN_ORDER_STATUSES: jest.requireActual('@wcpos/query').OPEN_ORDER_STATUSES,
	isRecordClosed: jest.requireActual('../../../../../../query/src/records/engine-record')
		.isRecordClosed,
	inOpenOrdersScope: jest.requireActual('../../../../../../query/src/open-orders-scope')
		.inOpenOrdersScope,
	useDocField: jest.requireActual('@wcpos/core-test/mock-use-doc-field').mockUseDocField,
	useQueryRuntime: () => ({ engine: {} }),
	// #4136: the merge reads the catalog tax status of a resident line with no pos_data.
	observeCatalogByWooIds: (...args: unknown[]) =>
		mockObserveCatalog(...args) ??
		jest
			.requireActual('rxjs')
			.of({ available: true, products: mockCatalogProducts, variations: [] }),
}));

jest.mock('@wcpos/query/register-session', () => ({
	boundRegisterIdOf: jest.requireActual(
		'../../../../../../query/src/register-session/register-document'
	).boundRegisterIdOf,
}));

// The binding directory's register for this store: the one the `useRegister` mock below binds.
jest.mock('../../../../services/register/use-register-binding', () => ({
	scopedRegisterId: () => 'register',
}));

jest.mock('uuid', () => ({
	v4: () => 'line-item-uuid',
}));

jest.mock('@wcpos/query/mutations', () => ({
	documentRecordId: (document: { uuid?: string }) => document.uuid ?? null,
	birthOrder: async (_manager: unknown, input: unknown) =>
		completeEngineRecord(await mockBirthOrder(input)),
	findBirthState: async (...args: unknown[]) => {
		const state = await mockFindBirthState(...args);
		if (state === 'none') return state;
		return state.born
			? { born: completeEngineRecord(state.born) }
			: { orphan: completeEngineRecord(state.orphan) };
	},
}));

jest.mock('../../../../hooks/use-local-date', () => ({
	convertLocalDateToUTCString: () => '2026-07-14T00:00:00',
}));

jest.mock('../../hooks/mutations/use-local-mutation', () => ({
	useLocalMutation: () => ({
		localPatch: jest
			.requireActual('../../../../../jest/cart-write')
			.resolveCartWrite(mockLocalPatch),
	}),
}));

jest.mock('../contexts/current-order', () => ({
	// The hook resolves the order at event time now, rather than subscribing during render.
	useCurrentOrderActions: () => ({
		getCurrentOrderRecord: () => order,
		setCurrentOrderID: mockSetCurrentOrderID,
	}),
	useCurrentOrder: () => ({
		currentOrder: { getLatest: () => order },
		setCurrentOrderID: mockSetCurrentOrderID,
	}),
}));

describe('useAddItemToOrder', () => {
	beforeEach(() => {
		resetOrderMutationQueues();
		resetActionHookStrikes();
		jest.clearAllMocks();
		mockStockGuardEnabled = false;
		mockTaxRates = [];
		mockCatalogProducts = [];
		mockReadConfigs.length = 0;
		mockFindBirthState.mockResolvedValue('none');
		mockReadCatalog.mockResolvedValue({
			manage_stock: true,
			stock_quantity: 10,
			backorders: 'no',
			name: '',
		});
		order.payload.line_items = [];
		delete (order.payload as { meta_data?: unknown }).meta_data;
		Object.assign(order.payload, { status: 'pos-open' });
		delete (order.payload as { date_created_gmt?: string }).date_created_gmt;
		order.isNew = false;
		order.toJSON = () => ({ payload: { ...order.payload } });
		order.toMutableJSON = () => ({ payload: { ...order.payload } });
	});

	it.each([false, true])('recomputes an exempt add inside its slot, merge=%s', async (merge) => {
		mockTaxRates = [{ id: 1, rate: '10', compound: false, order: 1, class: 'standard' }];
		Object.assign(order.payload, { meta_data: [{ key: 'is_vat_exempt', value: 'yes' }] });
		const line = {
			product_id: 1,
			quantity: 1,
			subtotal: '10',
			total: '10',
			total_tax: '1',
			subtotal_tax: '1',
			taxes: [{ id: 1, total: '1', subtotal: '1' }],
			meta_data: [posPrice(10)],
		};
		if (merge) order.payload.line_items = [line];
		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', line);
		});
		expect(mockLocalPatch).toHaveBeenCalledTimes(1);
		expect(mockLocalPatch.mock.calls[0][0].data.line_items[0]).toMatchObject({
			total: merge ? '20' : '10',
			total_tax: '0',
			taxes: [],
		});
	});

	it.each([false, true])(
		'carries a temporary exemption through the first add, orphan=%s',
		async (orphan) => {
			order.isNew = true;
			mockTaxRates = [{ id: 1, rate: '10', compound: false, order: 1, class: 'standard' }];
			if (orphan) {
				const payload = {
					status: 'pos-open',
					line_items: [],
					meta_data: [{ key: 'is_vat_exempt', value: 'no' }],
				};
				mockFindBirthState.mockResolvedValue({
					orphan: { payload, toMutableJSON: () => ({ payload }) },
				});
			}
			mockBirthOrder.mockImplementation(async ({ payload }) => ({
				payload,
				toMutableJSON: () => ({ payload }),
			}));
			const { result } = renderHook(() => useAddItemToOrder());
			// The temporary-order flag changes after the optimistic line was calculated.
			Object.assign(order.payload, { meta_data: [{ key: 'is_vat_exempt', value: 'yes' }] });
			await act(async () => {
				await result.current.addItemToOrder('line_items', {
					product_id: 1,
					quantity: 1,
					total: '10',
					subtotal: '10',
					total_tax: '1',
					subtotal_tax: '1',
					taxes: [{ id: 1, total: '1', subtotal: '1' }],
					meta_data: [posPrice(10)],
				});
			});
			expect(mockBirthOrder.mock.calls[0][0].payload).toMatchObject({
				meta_data: expect.arrayContaining([{ key: 'is_vat_exempt', value: 'yes' }]),
				line_items: [expect.objectContaining({ total: '10', total_tax: '0', taxes: [] })],
			});
		}
	);
	it('replaces a hook total-only rewrite with the POS catalog price inside the slot', async () => {
		let active = true;
		registerActionHook(
			'cart.line.add',
			async (_ctx, event, next) =>
				next(
					active
						? {
								...event,
								payload: { ...event.payload, line: { ...event.payload.line, total: '999' } },
							}
						: event
				),
			{ id: 'total-only-rewrite', tier: 'extension' }
		);
		try {
			const { result } = renderHook(() => useAddItemToOrder());
			await act(async () => {
				await result.current.addItemToOrder('line_items', {
					product_id: 1,
					quantity: 1,
					total: '10',
					subtotal: '10',
					meta_data: [posPrice(10)],
				});
			});
			expect(mockLocalPatch.mock.calls[0][0].data.line_items[0].total).toBe('10');
		} finally {
			active = false;
		}
	});

	it.each([false, true])(
		'settles resident and create money before birth (orphan: %s)',
		async (orphan) => {
			mockTaxRates = [{ id: 1, rate: '20', compound: false, order: 1, class: 'standard' }];
			order.isNew = true;
			const payload = { uuid: 'order-uuid', line_items: [] };
			if (orphan)
				mockFindBirthState.mockResolvedValue({
					orphan: {
						payload,
						toMutableJSON: () => ({ payload }),
					},
				});
			mockBirthOrder.mockImplementation(async ({ payload }) => ({
				payload,
				toMutableJSON: () => ({ payload }),
			}));

			const { result } = renderHook(() => useAddItemToOrder());
			await act(async () => {
				await result.current.addItemToOrder('line_items', {
					product_id: 1,
					quantity: 1,
					subtotal: '10',
					total: '10',
					subtotal_tax: '2',
					total_tax: '2',
					taxes: [{ id: 1, total: '2', subtotal: '2' }],
				});
			});
			const money = {
				total: '12',
				total_tax: '2',
				tax_lines: [expect.objectContaining({ rate_id: 1, tax_total: '2' })],
			};
			expect(mockBirthOrder.mock.calls[0][0].payload).toMatchObject(money);
		}
	);

	it('creates an engine order from a worker-cloneable temporary-order snapshot', async () => {
		const nestedProxy = new Proxy({ first_name: 'Guest' }, {});
		order.isNew = true;
		order.toJSON = () => ({ payload: { ...order.payload, billing: nestedProxy } });
		order.toMutableJSON = () => ({
			payload: { ...order.payload, billing: { first_name: 'Guest' } },
		});
		mockBirthOrder.mockImplementation(async ({ payload }: { payload: Record<string, unknown> }) => {
			serialize(payload);
			return {
				toMutableJSON: () => ({ payload: { status: 'pos-open' } }),
			};
		});

		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', {
				product_id: 1,
				meta_data: [],
			} as never);
		});

		expect(mockSetCurrentOrderID).toHaveBeenCalledWith('order-uuid');
		expect(mockBirthOrder.mock.calls[0][0].payload.billing).toEqual({ first_name: 'Guest' });
		expect(mockReadCatalog).not.toHaveBeenCalled();
	});

	it('stamps the bound register over a stale template register', async () => {
		order.isNew = true;
		order.toMutableJSON = () => ({
			payload: {
				...order.payload,
				meta_data: [{ key: '_wcpos_register', value: 'previous-register' }],
			},
		});
		mockBirthOrder.mockImplementation(
			async ({ payload }: { payload: Record<string, unknown> }) => ({
				toMutableJSON: () => ({ payload }),
			})
		);

		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', {
				product_id: 1,
				meta_data: [],
			} as never);
		});

		expect(mockBirthOrder.mock.calls[0][0].payload.meta_data).toEqual(
			expect.arrayContaining([
				{ key: '_pos_user', value: '7' },
				{ key: '_pos_store', value: '11' },
				{ key: '_wcpos_register', value: 'register' },
				{ key: '_wcpos_till', value: 'till' },
			])
		);
		// The insert payload is the WIRE body extracted from the temp record's payload —
		// a face regression that spreads the engine envelope instead loses the wire
		// fields (id lives inside .payload) and smuggles envelope keys into the payload.
		const insertPayload = mockBirthOrder.mock.calls[0][0].payload;
		expect(insertPayload.id).toBe(42);
		expect(insertPayload).not.toHaveProperty('payload');
		expect(insertPayload).not.toHaveProperty('sync');
		expect(insertPayload).not.toHaveProperty('local');
	});

	it('keeps both items when two appends overlap for the same order', async () => {
		let releaseFirst!: () => void;
		const firstPatchMayFinish = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let calls = 0;
		mockLocalPatch.mockImplementation(
			async ({ data }: { data: { line_items: Record<string, unknown>[] } }) => {
				calls += 1;
				if (calls === 1) await firstPatchMayFinish;
				order.payload.line_items = data.line_items;
				return { changes: data, document: order };
			}
		);

		const { result } = renderHook(() => useAddItemToOrder());
		const first = { product_id: 1, meta_data: [] };
		const second = { product_id: 2, meta_data: [] };

		let firstAppend!: Promise<unknown>;
		let secondAppend!: Promise<unknown>;
		act(() => {
			firstAppend = result.current.addItemToOrder('line_items', first as never);
			secondAppend = result.current.addItemToOrder('line_items', second as never);
		});

		// #4136: the write awaits the catalog read now, so wait for the first patch, then give a second,
		// unserialised patch ample ticks to show up before asserting it did not.
		for (let tick = 0; tick < 20 && mockLocalPatch.mock.calls.length === 0; tick += 1)
			await Promise.resolve();
		for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
		expect(mockLocalPatch).toHaveBeenCalledTimes(1);
		releaseFirst();
		await act(async () => Promise.all([firstAppend, secondAppend]));

		expect(order.payload.line_items.map((item) => item.product_id)).toEqual([1, 2]);
	});

	it('serializes overlapping additions while a new order is being saved', async () => {
		order.isNew = true;
		mockStockGuardEnabled = true;
		mockReadCatalog.mockResolvedValue({
			manage_stock: true,
			stock_quantity: 1,
			backorders: 'no',
			name: 'Item',
		});
		mockBirthOrder.mockImplementation(
			async ({ payload }: { payload: Record<string, unknown> }) => ({
				payload,
				toMutableJSON: () => ({ payload }),
			})
		);

		const { result: firstHook } = renderHook(() => useAddItemToOrder());
		const { result: secondHook } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await Promise.all([
				firstHook.current.addItemToOrder('line_items', {
					product_id: 1,
					quantity: 1,
					meta_data: [],
				} as never),
				secondHook.current.addItemToOrder('line_items', {
					product_id: 1,
					quantity: 1,
					meta_data: [],
				} as never),
			]);
		});

		expect(mockReadCatalog).toHaveBeenCalledTimes(2);
		expect(mockBirthOrder).toHaveBeenCalledTimes(1);
	});

	it('reuses an existing engine order when the current order is a stale temporary order', async () => {
		order.isNew = true;
		mockStockGuardEnabled = true;
		const resident = {
			...CREATE_QUEUED,
			payload: { uuid: 'order-uuid', line_items: [{ product_id: 1 }] },
			toMutableJSON: () => ({
				payload: { uuid: 'order-uuid', line_items: [{ product_id: 1 }] },
			}),
		};
		mockBirthOrder.mockResolvedValue(resident);

		mockLocalPatch.mockResolvedValue({ document: resident });

		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', {
				product_id: 1,
				meta_data: [],
			} as never);
		});
		mockFindBirthState.mockResolvedValue({ born: resident });
		await act(async () => {
			await result.current.addItemToOrder('line_items', {
				product_id: 2,
				meta_data: [],
			} as never);
		});

		expect(mockBirthOrder).toHaveBeenCalledTimes(1);

		expect(mockLocalPatch).toHaveBeenCalledTimes(1);
		expect(mockLocalPatch).toHaveBeenCalledWith({
			document: resident,
			data: expect.objectContaining({
				line_items: [{ product_id: 1 }, expect.objectContaining({ product_id: 2 })],
			}),
		});
		// Stock is read on both adds; the guard sees the recovered resident's line because the
		// lookup runs before the dispatch, and the second patch above carries both lines.
		expect(mockReadCatalog).toHaveBeenCalledTimes(2);
	});

	it('reuses an acked order that carries a server id but no revision', async () => {
		order.isNew = true;
		// What a created order looks like once wc/v3 acks it: the queue row is gone
		// (not dirty, nothing pending) and the ack stamped `remoteId`. Woo answers
		// with a bare order, so `sync.revision` NEVER moves off '' — reading the
		// revision alone would call this an orphan and create the order twice.
		const ackedPayload = { uuid: 'order-uuid', id: 4711, line_items: [{ product_id: 1 }] };
		const resident = {
			local: { dirty: false, pendingMutationIds: [] },
			sync: { revision: '', source: 'skeleton' },
			remoteId: '4711',
			payload: ackedPayload,
			toMutableJSON: () => ({ payload: ackedPayload }),
			remove: jest.fn().mockResolvedValue(undefined),
		};
		mockFindBirthState.mockResolvedValue({ born: resident });
		mockLocalPatch.mockResolvedValue({ document: resident });

		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', {
				product_id: 2,
				meta_data: [],
			} as never);
		});

		expect(mockBirthOrder).not.toHaveBeenCalled();
		expect(resident.remove).not.toHaveBeenCalled();
		expect(mockLocalPatch).toHaveBeenCalledTimes(1);
	});

	it('checks stock against the recovered engine order, not the stale temporary order', async () => {
		order.isNew = true;
		mockStockGuardEnabled = true;
		const resident = {
			...CREATE_QUEUED,
			payload: { uuid: 'order-uuid', line_items: [{ product_id: 1, quantity: 1 }] },
			toMutableJSON: () => ({
				payload: { uuid: 'order-uuid', line_items: [{ product_id: 1, quantity: 1 }] },
			}),
		};
		mockBirthOrder.mockResolvedValue(resident);

		mockLocalPatch.mockResolvedValue({ document: resident });
		// Only one unit in stock: the cart is allowed to go from empty to one item.
		mockReadCatalog.mockResolvedValue({
			manage_stock: true,
			stock_quantity: 1,
			backorders: 'no',
			name: 'Item',
		});

		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', {
				product_id: 1,
				quantity: 1,
				meta_data: [],
			} as never);
		});

		// The scanner still holds the temporary order, but the engine order now exists.
		mockFindBirthState.mockResolvedValue({ born: resident });
		let secondAdd: unknown;
		await act(async () => {
			secondAdd = await result.current.addItemToOrder('line_items', {
				product_id: 1,
				quantity: 1,
				meta_data: [],
			} as never);
		});

		// The second check must see the resident's line item, otherwise the stale empty
		// temporary order would let an out-of-stock repeat scan through.
		expect(mockReadCatalog).toHaveBeenCalledTimes(2);
		expect(secondAdd).toBe(false);
		expect(mockLocalPatch).not.toHaveBeenCalled();
		expect(mockBirthOrder).toHaveBeenCalledTimes(1);
	});

	it('merges a repeat scan into the resident line instead of splitting it', async () => {
		order.isNew = true;
		const residentLine = {
			product_id: 1,
			quantity: 1,
			price: 5,
			total: '5',
			subtotal: '5',
			meta_data: [{ key: '_woocommerce_pos_uuid', value: 'line-1' }, posPrice(5)],
		};
		const resident = {
			...CREATE_QUEUED,
			payload: { uuid: 'order-uuid', line_items: [residentLine] },
			toMutableJSON: () => ({ payload: { uuid: 'order-uuid', line_items: [residentLine] } }),
		};
		mockFindBirthState.mockResolvedValue({ born: resident });
		mockLocalPatch.mockResolvedValue({ document: resident });

		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', {
				product_id: 1,
				quantity: 1,
				price: 5,
				total: '5',
				subtotal: '5',
				meta_data: [posPrice(5)],
			} as never);
		});

		// useAddProduct skipped its own increment path (its order still looks new),
		// so the merge has to happen here — a second line would never merge again.
		expect(mockBirthOrder).not.toHaveBeenCalled();
		expect(mockLocalPatch).toHaveBeenCalledTimes(1);
		const patched = mockLocalPatch.mock.calls[0][0].data.line_items;
		expect(patched).toHaveLength(1);
		expect(patched[0]).toMatchObject({ product_id: 1, quantity: 2, total: '10' });
		// The merge keeps the resident line's identity and its pos_data — it must not mint a
		// second uuid, and it must not drop the per-unit price the next recalculation reads.
		expect(patched[0].meta_data).toEqual([
			{ key: '_woocommerce_pos_uuid', value: 'line-1' },
			posPrice(5),
		]);
	});

	it('merges through requantifyLineItem with the resident line and the summed quantity (#4127)', async () => {
		const residentLine = {
			product_id: 1,
			quantity: 2,
			total: '10',
			subtotal: '10',
			meta_data: [{ key: '_woocommerce_pos_uuid', value: 'line-1' }, posPrice(5)],
		};
		order.payload.line_items = [residentLine];
		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', {
				product_id: 1,
				quantity: 3,
				total: '15',
				subtotal: '15',
				meta_data: [posPrice(5)],
			} as never);
		});
		expect(requantifyLineItem).toHaveBeenCalledTimes(1);
		expect(requantifyLineItem).toHaveBeenCalledWith(
			expect.objectContaining({ product_id: 1, quantity: 2, subtotal: '10' }),
			5,
			expect.anything()
		);
		expect(mockLocalPatch.mock.calls[0][0].data.line_items).toEqual([
			expect.objectContaining({ quantity: 5, total: '25' }),
		]);
	});

	it('#4136: a merge into a line with pos_data uses the config as read, and no catalog query', async () => {
		order.payload.line_items = [
			{
				product_id: 1,
				quantity: 1,
				total: '5',
				subtotal: '5',
				meta_data: [{ key: '_woocommerce_pos_uuid', value: 'line-1' }, posPrice(5)],
			},
		];
		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', {
				product_id: 1,
				quantity: 1,
				total: '5',
				subtotal: '5',
				meta_data: [posPrice(5)],
			} as never);
		});
		expect(mockObserveCatalog).not.toHaveBeenCalled();
		expect(requantifyLineItem).toHaveBeenCalledTimes(1);
		expect(mockReadConfigs).toContain((requantifyLineItem as jest.Mock).mock.calls[0][2]);
	});

	it('#4136: a merge into a line with no pos_data takes the catalog tax status', async () => {
		mockTaxRates = [{ id: 1, rate: '10', compound: false, order: 1, class: 'standard' }];
		mockCatalogProducts = [{ remoteId: '1', payload: { tax_status: 'none' } }];
		order.payload.line_items = [
			{
				product_id: 1,
				quantity: 1,
				total: '5',
				subtotal: '5',
				meta_data: [{ key: '_woocommerce_pos_uuid', value: 'line-1' }],
			},
		];
		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', {
				product_id: 1,
				quantity: 1,
				total: '5',
				subtotal: '5',
				meta_data: [posPrice(5)],
			} as never);
		});
		expect(mockObserveCatalog).toHaveBeenCalledTimes(1);
		const config = (requantifyLineItem as jest.Mock).mock.calls[0][2];
		expect(config.taxStatusFor({ product_id: 1 })).toBe('none');
		const [merged] = mockLocalPatch.mock.calls[0][0].data.line_items;
		expect(merged).toMatchObject({ quantity: 2, total: '10', total_tax: '0' });
		expect(parsePosData(merged)?.tax_status).toBe('none');
	});

	it('#4136 race: merge on add preserves a pulled line', async () => {
		const resident = {
			product_id: 1,
			quantity: 1,
			total: '5',
			subtotal: '5',
			meta_data: [{ key: '_woocommerce_pos_uuid', value: 'line-1' }],
		};
		order.payload.line_items = [resident];
		const pulled = { product_id: 2, name: 'Pulled line' };
		const catalog = new Subject();
		mockObserveCatalog.mockReturnValueOnce(catalog);
		const { result } = renderHook(useAddItemToOrder);
		await act(async () => {
			const pending = result.current.addItemToOrder('line_items', {
				...resident,
				meta_data: [posPrice(5)],
			} as never);
			await waitFor(() => expect(mockObserveCatalog).toHaveBeenCalledTimes(1));
			const revision = { ...order, payload: { ...order.payload, line_items: [resident, pulled] } };
			const latest = jest.spyOn(order, 'getLatest').mockReturnValue(revision);
			try {
				catalog.next({
					available: true,
					products: [{ remoteId: '1', payload: { tax_status: 'none' } }],
					variations: [],
				});
				await pending;
			} finally {
				latest.mockRestore();
			}
		});
		const [merged, other] = mockLocalPatch.mock.calls[0][0].data.line_items;
		expect(other).toEqual(pulled);
		expect(merged).toMatchObject({ quantity: 2, total: '10', total_tax: '0' });
		expect(parsePosData(merged)?.tax_status).toBe('none');
	});

	it('merges two overlapping scans of one product on a persisted order', async () => {
		// No temporary order here: the cart is already persisted, so useAddProduct DOES
		// run its duplicate check — but both scans run it before either patch lands, so
		// both see an empty cart and arrive as appends.
		let releaseFirst!: () => void;
		const firstPatchMayFinish = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let calls = 0;
		mockLocalPatch.mockImplementation(
			async ({ data }: { data: { line_items: Record<string, unknown>[] } }) => {
				calls += 1;
				if (calls === 1) await firstPatchMayFinish;
				order.payload.line_items = data.line_items;
				return { changes: data, document: order };
			}
		);

		const { result: firstHook } = renderHook(() => useAddItemToOrder());
		const { result: secondHook } = renderHook(() => useAddItemToOrder());
		let firstScan!: Promise<unknown>;
		let secondScan!: Promise<unknown>;
		act(() => {
			firstScan = firstHook.current.addItemToOrder('line_items', {
				product_id: 1,
				quantity: 1,
				price: 5,
				total: '5',
				subtotal: '5',
				meta_data: [posPrice(5)],
			} as never);
			secondScan = secondHook.current.addItemToOrder('line_items', {
				product_id: 1,
				quantity: 1,
				price: 5,
				total: '5',
				subtotal: '5',
				meta_data: [posPrice(5)],
			} as never);
		});
		await Promise.resolve();
		releaseFirst();
		await act(async () => Promise.all([firstScan, secondScan]));

		expect(mockLocalPatch).toHaveBeenCalledTimes(2);
		expect(order.payload.line_items).toHaveLength(1);
		expect(order.payload.line_items[0]).toMatchObject({ product_id: 1, quantity: 2, total: '10' });
	});

	it('merges a repeat scan into its own variation line, not a sibling variation', async () => {
		order.isNew = true;
		// Two variations of one parent product — the everyday variable-product cart.
		const lines = [
			{
				product_id: 1,
				variation_id: 11,
				quantity: 1,
				price: 5,
				total: '5',
				subtotal: '5',
				meta_data: [{ key: '_woocommerce_pos_uuid', value: 'line-11' }, posPrice(5)],
			},
			{
				product_id: 1,
				variation_id: 12,
				quantity: 1,
				price: 5,
				total: '5',
				subtotal: '5',
				meta_data: [{ key: '_woocommerce_pos_uuid', value: 'line-12' }, posPrice(5)],
			},
		];
		const resident = {
			...CREATE_QUEUED,
			payload: { uuid: 'order-uuid', line_items: lines },
			toMutableJSON: () => ({ payload: { uuid: 'order-uuid', line_items: lines } }),
		};
		mockFindBirthState.mockResolvedValue({ born: resident });
		mockLocalPatch.mockResolvedValue({ document: resident });

		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', {
				product_id: 1,
				variation_id: 11,
				quantity: 1,
				price: 5,
				total: '5',
				subtotal: '5',
				meta_data: [posPrice(5)],
			} as never);
		});

		// variation_id is half the match key. Matching on product_id alone sees two
		// lines here, calls the match ambiguous and appends a third — so the scanned
		// variation splits instead of merging, and the cart never recovers.
		const patched = mockLocalPatch.mock.calls[0][0].data.line_items;
		expect(patched).toHaveLength(2);
		expect(patched[0]).toMatchObject({ variation_id: 11, quantity: 2, total: '10' });
		expect(patched[1]).toMatchObject({ variation_id: 12, quantity: 1 });
	});

	it('appends when the resident already holds more than one line for the product', async () => {
		order.isNew = true;
		const lines = [
			{ product_id: 1, quantity: 1, price: 5, total: '5', subtotal: '5', meta_data: [] },
			{ product_id: 1, quantity: 1, price: 5, total: '5', subtotal: '5', meta_data: [] },
		];
		const resident = {
			...CREATE_QUEUED,
			payload: { uuid: 'order-uuid', line_items: lines },
			toMutableJSON: () => ({ payload: { uuid: 'order-uuid', line_items: lines } }),
		};
		mockFindBirthState.mockResolvedValue({ born: resident });
		mockLocalPatch.mockResolvedValue({ document: resident });

		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', {
				product_id: 1,
				quantity: 1,
				price: 5,
				total: '5',
				subtotal: '5',
				meta_data: [posPrice(5)],
			} as never);
		});

		// Ambiguous match: the callers append too, rather than guess a line.
		expect(mockLocalPatch.mock.calls[0][0].data.line_items).toHaveLength(3);
	});

	it('keeps miscellaneous products on their own line', async () => {
		order.isNew = true;
		const lines = [
			{ product_id: 0, quantity: 1, price: 5, total: '5', subtotal: '5', meta_data: [] },
		];
		const resident = {
			...CREATE_QUEUED,
			payload: { uuid: 'order-uuid', line_items: lines },
			toMutableJSON: () => ({ payload: { uuid: 'order-uuid', line_items: lines } }),
		};
		mockFindBirthState.mockResolvedValue({ born: resident });
		mockLocalPatch.mockResolvedValue({ document: resident });

		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', {
				product_id: 0,
				quantity: 1,
				price: 7,
				meta_data: [],
			} as never);
		});

		expect(mockLocalPatch.mock.calls[0][0].data.line_items).toHaveLength(2);
	});

	it('retries the create for a skeleton resident whose create was never queued', async () => {
		order.isNew = true;
		const skeletonPayload = { uuid: 'order-uuid', line_items: [{ product_id: 1, quantity: 1 }] };
		const skeleton = {
			local: { dirty: false, pendingMutationIds: [] },
			sync: { revision: '', source: 'skeleton' },
			payload: skeletonPayload,
			toMutableJSON: () => ({ payload: skeletonPayload }),
			remove: jest.fn().mockResolvedValue(undefined),
		};
		mockFindBirthState.mockResolvedValue({ orphan: skeleton });
		mockBirthOrder.mockImplementation(
			async ({ payload: changes }: { payload: Record<string, unknown> }) => {
				const payload = { ...skeletonPayload, ...changes };
				return { payload, toMutableJSON: () => ({ payload }) };
			}
		);

		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', {
				product_id: 2,
				quantity: 1,
				meta_data: [],
			} as never);
		});

		// The server has never seen this order, so an update would 404 forever.
		expect(mockLocalPatch).not.toHaveBeenCalled();
		expect(mockBirthOrder).toHaveBeenCalledWith(
			expect.objectContaining({
				recordId: 'order-uuid',
				orphan: skeleton,
				payload: expect.objectContaining({
					line_items: [{ product_id: 1, quantity: 1 }, expect.objectContaining({ product_id: 2 })],
					meta_data: expect.arrayContaining([
						{ key: '_pos_user', value: '7' },
						{ key: '_pos_store', value: '11' },
					]),
				}),
			})
		);

		expect(mockSetCurrentOrderID).toHaveBeenCalledWith('order-uuid');
	});

	it('rebinds an orphaned skeleton to the current register before creating the order', async () => {
		order.isNew = true;
		const skeletonPayload = {
			uuid: 'order-uuid',
			line_items: [],
			meta_data: [{ key: '_wcpos_register', value: 'previous-register' }],
		};
		mockFindBirthState.mockResolvedValue({
			orphan: {
				local: { dirty: false, pendingMutationIds: [] },
				sync: { revision: '', source: 'skeleton' },
				payload: skeletonPayload,
				toMutableJSON: () => ({ payload: skeletonPayload }),
			},
		});
		mockBirthOrder.mockImplementation(
			async ({ payload: changes }: { payload: Record<string, unknown> }) => {
				const payload = { ...skeletonPayload, ...changes };
				return { payload, toMutableJSON: () => ({ payload }) };
			}
		);

		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', { product_id: 2, quantity: 1 });
		});

		expect(mockBirthOrder).toHaveBeenCalledWith(
			expect.objectContaining({
				payload: expect.objectContaining({
					meta_data: expect.arrayContaining([{ key: '_wcpos_register', value: 'register' }]),
				}),
			})
		);
	});

	it('does not select the order when birth fails', async () => {
		order.isNew = true;
		mockBirthOrder.mockRejectedValue(new Error('write: scope moved during enqueue'));
		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await expect(result.current.addItemToOrder('line_items', { product_id: 1 })).rejects.toThrow(
				'scope moved during enqueue'
			);
		});
		expect(mockSetCurrentOrderID).not.toHaveBeenCalled();
	});

	it('merges a repeat scan that lands while the order is still being created', async () => {
		order.isNew = true;
		mockBirthOrder.mockImplementation(
			async ({ payload }: { payload: Record<string, unknown> }) => ({
				payload,
				toMutableJSON: () => ({ payload }),
			})
		);

		mockLocalPatch.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
			changes: data,
			document: order,
		}));

		const { result: firstHook } = renderHook(() => useAddItemToOrder());
		const { result: secondHook } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await Promise.all([
				firstHook.current.addItemToOrder('line_items', {
					product_id: 1,
					quantity: 1,
					price: 5,
					total: '5',
					subtotal: '5',
					meta_data: [posPrice(5)],
				} as never),
				secondHook.current.addItemToOrder('line_items', {
					product_id: 1,
					quantity: 1,
					price: 5,
					total: '5',
					subtotal: '5',
					meta_data: [posPrice(5)],
				} as never),
			]);
		});

		// The second scan queues behind the create and lands on the order the first
		// one just made — no resident lookup involved. Its caller still held the
		// temporary order, so the merge has to happen here too.
		expect(mockBirthOrder).toHaveBeenCalledTimes(1);
		expect(mockLocalPatch).toHaveBeenCalledTimes(1);
		const patched = mockLocalPatch.mock.calls[0][0].data.line_items;
		expect(patched).toHaveLength(1);
		expect(patched[0]).toMatchObject({ product_id: 1, quantity: 2, total: '10' });
	});

	it('merges a repeat scan into an orphaned skeleton while retrying its create', async () => {
		order.isNew = true;
		const skeletonLine = {
			product_id: 1,
			quantity: 1,
			price: 5,
			total: '5',
			subtotal: '5',
			meta_data: [{ key: '_woocommerce_pos_uuid', value: 'line-1' }, posPrice(5)],
		};
		const skeletonPayload = { uuid: 'order-uuid', line_items: [skeletonLine] };
		const skeleton = {
			local: { dirty: false, pendingMutationIds: [] },
			sync: { revision: '', source: 'skeleton' },
			payload: skeletonPayload,
			toMutableJSON: () => ({ payload: skeletonPayload }),
			remove: jest.fn().mockResolvedValue(undefined),
		};
		mockFindBirthState.mockResolvedValue({ orphan: skeleton });
		mockBirthOrder.mockImplementation(
			async ({ payload: changes }: { payload: Record<string, unknown> }) => {
				const payload = { ...skeletonPayload, ...changes };
				return { payload, toMutableJSON: () => ({ payload }) };
			}
		);

		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', {
				product_id: 1,
				quantity: 1,
				price: 5,
				total: '5',
				subtotal: '5',
				meta_data: [posPrice(5)],
			} as never);
		});

		// The retried create carries ONE line at quantity 2 — the skeleton's own
		// line, not a duplicate of it.
		const retried = mockBirthOrder.mock.calls[0][0].payload.line_items;
		expect(retried).toHaveLength(1);
		expect(retried[0]).toMatchObject({ product_id: 1, quantity: 2, total: '10' });
		expect(mockBirthOrder).toHaveBeenCalledWith(
			expect.objectContaining({
				payload: expect.objectContaining({
					line_items: [expect.objectContaining({ quantity: 2 })],
				}),
			})
		);
	});

	it("toasts a stock refusal exactly once (the guard's own, not presented again)", async () => {
		mockStockGuardEnabled = true;
		mockReadCatalog.mockResolvedValueOnce({
			manage_stock: true,
			stock_quantity: 0,
			backorders: 'no',
			name: 'Item',
		});
		const { result } = renderHook(() => useAddItemToOrder());
		const outcome = await result.current.addItemToOrder('line_items', {
			product_id: 1,
			quantity: 1,
			name: 'Item',
		} as never);
		expect(outcome).toBe(false);
		expect(mockLocalPatch).not.toHaveBeenCalled();
		const toasts = mockActionLog.mock.calls.filter(
			([, , options]) => (options as { showToast?: boolean } | undefined)?.showToast === true
		);
		expect(toasts).toHaveLength(1);
		expect(toasts[0][2]).toMatchObject({ toast: { title: 'pos_cart.only_n_available' } });
	});

	it('shows a dispatcher refusal as a toast when the stock read itself throws', async () => {
		mockStockGuardEnabled = true;
		mockReadCatalog.mockRejectedValueOnce(new Error('database closed'));
		const { result } = renderHook(() => useAddItemToOrder());
		const outcome = await result.current.addItemToOrder('line_items', {
			product_id: 1,
			quantity: 1,
			name: 'Item',
		} as never);
		expect(outcome).toBe(false);
		expect(mockLocalPatch).not.toHaveBeenCalled();
		// The guard's failure is logged with its reason, and the refusal is presented to the cashier.
		expect(mockActionLog).toHaveBeenCalledWith(
			'warn',
			'Action hook failed',
			expect.objectContaining({
				context: expect.objectContaining({ reason: 'threw', error: 'database closed' }),
			})
		);
		expect(mockActionLog).toHaveBeenCalledWith(
			'warn',
			'actions.hook_failed',
			expect.objectContaining({ showToast: true })
		);
	});

	it('checks stock inside the append chain so overlapping adds see the latest cart', async () => {
		mockStockGuardEnabled = true;
		mockReadCatalog.mockResolvedValue({
			manage_stock: true,
			stock_quantity: 1,
			backorders: 'no',
			name: 'Item',
		});
		mockLocalPatch.mockImplementation(
			async ({ data }: { data: { line_items: Record<string, unknown>[] } }) => {
				order.payload.line_items = data.line_items;
				return { changes: data, document: order };
			}
		);

		const { result: firstHook } = renderHook(() => useAddItemToOrder());
		const { result: secondHook } = renderHook(() => useAddItemToOrder());
		let firstAppend!: Promise<unknown>;
		let secondAppend!: Promise<unknown>;
		act(() => {
			firstAppend = firstHook.current.addItemToOrder('line_items', {
				product_id: 1,
				quantity: 1,
				meta_data: [],
			} as never);
			secondAppend = secondHook.current.addItemToOrder('line_items', {
				product_id: 1,
				quantity: 1,
				meta_data: [],
			} as never);
		});
		await act(async () => Promise.all([firstAppend, secondAppend]));

		expect(mockReadCatalog).toHaveBeenCalledTimes(2);
		expect(mockLocalPatch).toHaveBeenCalledTimes(1);
	});

	const scan = () =>
		({
			product_id: 1,
			quantity: 1,
			price: 5,
			total: '5',
			subtotal: '5',
			meta_data: [posPrice(5)],
		}) as never;

	it('restarts an emptied open cart: the first line back in restamps the creation time', async () => {
		// The cart was started, emptied (the removed line left a tombstone the server still
		// holds) and is now getting its first line again — the sale begins now (#2183).
		Object.assign(order.payload, {
			status: 'pos-open',
			date_created_gmt: '2026-07-01T00:00:00',
			line_items: [{ id: 7, product_id: null, quantity: 1 }],
			meta_data: [{ key: '_wcpos_register', value: 'previous-register' }],
		});
		mockLocalPatch.mockResolvedValue({ document: order });

		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', scan());
		});

		expect(mockLocalPatch).toHaveBeenCalledTimes(1);
		// Both creation fields are restamped to now (the values are restartStamp's, pinned in
		// cart-restart.test.ts); the abandoned cart's date is gone from the patch.
		const wcDate = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
		expect(mockLocalPatch.mock.calls[0][0].data).toMatchObject({
			date_created_gmt: expect.stringMatching(wcDate),
			date_created: expect.stringMatching(wcDate),
			meta_data: expect.arrayContaining([{ key: '_wcpos_register', value: 'register' }]),
		});
		expect(mockLocalPatch.mock.calls[0][0].data.date_created_gmt).not.toBe('2026-07-01T00:00:00');
		expect(mockLocalPatch.mock.calls[0][0].data.line_items).toHaveLength(2);
	});

	it('does not restamp a cart that still holds a line, or one that is not pos-open', async () => {
		Object.assign(order.payload, {
			status: 'pos-open',
			date_created_gmt: '2026-07-01T00:00:00',
			line_items: [{ product_id: 2, quantity: 1, meta_data: [posPrice(5)] }],
		});
		mockLocalPatch.mockResolvedValue({ document: order });
		const { result } = renderHook(() => useAddItemToOrder());
		await act(async () => {
			await result.current.addItemToOrder('line_items', scan());
		});
		expect(mockLocalPatch.mock.calls[0][0].data).not.toHaveProperty('date_created_gmt');

		Object.assign(order.payload, { status: 'pos-partial', line_items: [] });
		await act(async () => {
			await result.current.addItemToOrder('line_items', scan());
		});
		expect(mockLocalPatch.mock.calls[1][0].data).not.toHaveProperty('date_created_gmt');
	});
});

jest.mock('../../../../services/register/use-register', () => ({
	useRegister: () => ({ id: 'till', sites: { site: { register_id: 'register' } } }),
}));

afterEach(() => expectSettledWrites(mockLocalPatch));

jest.mock('../commands/use-boundary-commit', () => ({
	useBoundaryCommit: () => jest.fn(),
}));
