/** @jest-environment jsdom */
import * as React from 'react';

import { act, renderHook } from '@testing-library/react';
import cloneDeep from 'lodash/cloneDeep';
import isEqual from 'lodash/isEqual';
import { BehaviorSubject } from 'rxjs';
import { distinctUntilChanged, map } from 'rxjs/operators';

import { getLogger } from '@wcpos/utils/logger';

import initialSettings from './initial-settings.json';
import { UISettingsContext, UISettingsProvider } from './provider';
import { withOwnTillSettings } from './till-settings';
import { useUISettings } from './use-ui-settings';

const mockStoreDB = {};
// The session's store record (roadmap#630); undefined for the suites that do not need it.
let mockStore: unknown;
const mockOpenStoreState = jest.fn();
jest.mock('@wcpos/query/store-local', () => ({
	openStoreState: (...args: unknown[]) => mockOpenStoreState(...args),
}));
jest.mock('../../../../contexts/app-state', () => ({
	useStoreSession: () => ({ storeDB: mockStoreDB, store: mockStore }),
}));
jest.mock('./use-ui-label', () => ({
	useUILabel: () => ({ getLabel: jest.fn(), getDisplayLabel: jest.fn() }),
}));
jest.mock('uuid', () => ({ v4: () => 'test-uuid' }));

beforeEach(() => {
	jest.clearAllMocks();
	jest.useFakeTimers();
	mockStore = undefined;
});
afterEach(() => {
	jest.clearAllTimers();
	jest.useRealTimers();
});

/** An RxState stand-in that emits like the real one: get$ of a path, deduplicated deeply. */
function makeSlot(initial: Record<string, unknown>) {
	let data = cloneDeep(initial);
	const changes = new BehaviorSubject(data);
	function get(): Record<string, unknown>;
	function get(path: string): unknown;
	function get(path?: string) {
		return path === undefined ? data : data[path];
	}
	return {
		get,
		set: async (path: string, modifier: (value: unknown) => unknown) => {
			data = { ...data, [path]: modifier(cloneDeep(data[path])) };
			changes.next(data);
		},
		get$: (path: string) =>
			changes.pipe(
				map((value) => value[path]),
				distinctUntilChanged(isEqual)
			),
	};
}
function givenCart(cart: Record<string, unknown>) {
	const slots = new Map<string, ReturnType<typeof makeSlot>>();
	slots.set('pos-cart_v2', makeSlot(cart));
	mockOpenStoreState.mockImplementation(async (_db: unknown, key: string) => {
		if (!slots.has(key)) slots.set(key, makeSlot({}));
		return slots.get(key);
	});
	return slots.get('pos-cart_v2')!;
}
function givenStore(data: Record<string, unknown>) {
	const doc$ = new BehaviorSubject({ toJSON: () => data });
	mockStore = { $: doc$ };
	return (next: Record<string, unknown>) => doc$.next({ toJSON: () => next });
}
const settle = () =>
	act(async () => {
		for (let i = 0; i < 50; i++) await Promise.resolve();
	});
const renderProvider = () =>
	renderHook(() => React.useContext(UISettingsContext), { wrapper: UISettingsProvider });
const unlocked = {
	auto_show_receipt: false,
	auto_print_receipt: false,
	quick_discounts: false,
	default_customer: false,
	currency_format: false,
	tax_display: false,
};

describe('store-wide till settings (roadmap#630)', () => {
	it('never replays an older quick discount edit from a queued resolve', async () => {
		const before = [5, 10, 15];
		const middle = [...before, 20];
		const latest = [...middle, 25];
		const cart = givenCart({
			...initialSettings['pos-cart'],
			ownTillSettings: { quickDiscounts: before },
		});
		givenStore({ quick_discounts: before, till_locks: unlocked });
		const seen: unknown[] = [];
		const subscription = cart.get$('quickDiscounts').subscribe((value) => seen.push(value));
		const { result } = renderHook(() => useUISettings('pos-cart'), {
			wrapper: ({ children }) => (
				<UISettingsProvider>
					<React.Suspense fallback={null}>{children}</React.Suspense>
				</UISettingsProvider>
			),
		});
		await settle();
		const set = cart.set;
		const writes = jest.spyOn(cart, 'set').mockImplementation(async (...args) => {
			await set(...args);
			await new Promise((resolve) => setTimeout(resolve, 1));
		});
		await act(async () => {
			const edits = [middle, latest].map((quickDiscounts) =>
				result.current.patchUI(withOwnTillSettings({ quickDiscounts }))
			);
			await jest.advanceTimersByTimeAsync(50);
			await Promise.all(edits);
		});
		subscription.unsubscribe();
		expect(seen).toEqual([before, middle, latest]);
		expect(cart.get('quickDiscounts')).toEqual(latest);
		expect(cart.get('ownTillSettings')).toEqual({ quickDiscounts: latest });
		expect(writes.mock.calls.length).toBe(5);
	});

	it('upgrade: an earlier explicit choice is seeded into ownTillSettings once', async () => {
		const cart = givenCart({
			position: 'right',
			autoShowReceipt: false,
			autoPrintReceipt: false,
			quickDiscounts: [5, 10, 15],
		});
		const first = renderProvider();
		await settle();
		expect(cart.get().ownTillSettings).toEqual({ autoShowReceipt: false });
		first.unmount();

		// A later top-level value is not re-seeded: the own values exist now.
		await cart.set('autoPrintReceipt', () => true);
		renderProvider();
		await settle();
		expect(cart.get().ownTillSettings).toEqual({ autoShowReceipt: false });
	});

	it("a store lock writes the store's value to the top-level key readers use", async () => {
		const cart = givenCart({
			position: 'right',
			ownTillSettings: { autoShowReceipt: true },
			autoShowReceipt: true,
		});
		const sync = givenStore({
			auto_show_receipt: false,
			till_locks: { ...unlocked, auto_show_receipt: true },
		});
		renderProvider();
		await settle();
		expect(cart.get().autoShowReceipt).toBe(false);
		// The lock never deletes the cashier's own value: unlocked, it is back.
		expect(cart.get().ownTillSettings).toEqual({ autoShowReceipt: true });
		await act(async () => sync({ auto_show_receipt: false, till_locks: unlocked }));
		await settle();
		expect(cart.get().autoShowReceipt).toBe(true);
	});

	it('a cashier with every setting unlocked and an older plugin sees no change', async () => {
		const before = {
			position: 'right',
			autoShowReceipt: false,
			autoPrintReceipt: true,
			quickDiscounts: [5, 10, 15],
		};
		const cart = givenCart(before);
		givenStore({ currency: 'USD' });
		renderProvider();
		await settle();
		expect(cart.get()).toMatchObject(before);
		expect(cart.get().ownTillSettings).toEqual({ autoShowReceipt: false, autoPrintReceipt: true });
	});

	it("reset clears own values and the effective value falls back to the store's", async () => {
		const cart = givenCart({
			position: 'right',
			ownTillSettings: { quickDiscounts: [1, 2] },
			quickDiscounts: [1, 2],
		});
		givenStore({ quick_discounts: [20], till_locks: unlocked });
		const { result } = renderProvider();
		await settle();
		expect(cart.get().quickDiscounts).toEqual([1, 2]);
		await act(async () => result.current!.reset('pos-cart'));
		await settle();
		expect(cart.get().ownTillSettings).toEqual({});
		expect(cart.get().quickDiscounts).toEqual([20]);
	});
});

it('surfaces the rejected open without later reporting a possible hang', async () => {
	const error = new Error('state storage failed');
	mockOpenStoreState.mockRejectedValue(error);
	const { result } = renderHook(() => React.useContext(UISettingsContext), {
		wrapper: UISettingsProvider,
	});
	await act(async () => {});

	for (const resource of Object.values(result.current!.resources)) {
		expect(() => resource.read()).toThrow(error);
	}
	act(() => jest.advanceTimersByTime(5000));
	expect(getLogger(['wcpos', 'ui', 'settings']).warn).not.toHaveBeenCalled();
});

it('keeps the hang warning for an open that is still pending', () => {
	mockOpenStoreState.mockReturnValue(new Promise(() => {}));
	renderHook(() => React.useContext(UISettingsContext), { wrapper: UISettingsProvider });
	act(() => jest.advanceTimersByTime(5000));
	// SYNC181: the outcome is not known yet, and its hint says what to do if a screen stays stuck.
	expect(getLogger(['wcpos', 'ui', 'settings']).warn).toHaveBeenCalledWith(
		expect.stringContaining('is taking longer than 5 seconds'),
		expect.objectContaining({ code: 'SYNC181' })
	);
});

it('opens the screen slot for initial reads, patchUI and resetUI', async () => {
	const slots = new Map<
		string,
		{
			get: () => Record<string, unknown>;
			set: (path: string, modifier: (value: unknown) => unknown) => Promise<void>;
		}
	>();
	mockOpenStoreState.mockImplementation(async (_db: unknown, key: string) => {
		if (!slots.has(key)) {
			const data: Record<string, unknown> = {};
			slots.set(key, {
				get: () => data,
				set: async (path: string, modifier: (value: unknown) => unknown) => {
					data[path] = modifier(data[path]);
				},
			});
		}
		return slots.get(key);
	});
	const { result } = renderHook(() => useUISettings('products'), {
		wrapper: ({ children }) => (
			<UISettingsProvider>
				<React.Suspense fallback={null}>{children}</React.Suspense>
			</UISettingsProvider>
		),
	});
	await act(async () => {});
	expect(result.current.uiSettings).toBe(slots.get('products_v2'));
	expect(result.current.uiSettings.get().sortBy).toBe('name');
	await act(async () => {
		await result.current.patchUI({ sortBy: 'price' });
	});
	expect(result.current.uiSettings.get().sortBy).toBe('price');
	await act(async () => {
		await result.current.resetUI();
	});
	expect(result.current.uiSettings.get().sortBy).toBe('name');
	expect(mockOpenStoreState).toHaveBeenLastCalledWith(mockStoreDB, 'products_v2');
	act(() => jest.advanceTimersByTime(5000));
	expect(getLogger(['wcpos', 'ui', 'settings']).warn).not.toHaveBeenCalled();
});

it('passes a modifier through modifyUI to state.set without capturing the old value', async () => {
	const state = { get: () => ({}), set: jest.fn().mockResolvedValue(undefined) };
	mockOpenStoreState.mockResolvedValue(state);
	const { result } = renderHook(() => useUISettings('products'), {
		wrapper: ({ children }) => (
			<UISettingsProvider>
				<React.Suspense fallback={null}>{children}</React.Suspense>
			</UISettingsProvider>
		),
	});
	await act(async () => {});
	state.set.mockClear();
	await act(async () => {
		await result.current.modifyUI('sortBy', (old) => (old === 'name' ? 'price' : 'name'));
	});
	expect(mockOpenStoreState).toHaveBeenLastCalledWith(mockStoreDB, 'products_v2');
	expect(state.set).toHaveBeenCalledTimes(1);
	expect(state.set).toHaveBeenCalledWith('sortBy', expect.any(Function));
	const [, modifier] = state.set.mock.calls[0];
	expect(modifier('name')).toBe('price');
	expect(modifier('price')).toBe('name');
	expect(modifier(undefined)).toBe('name');
});

it('reports a rejected modifier write with a toast and rethrows it', async () => {
	const state = { get: () => ({}), set: jest.fn().mockResolvedValue(undefined) };
	mockOpenStoreState.mockResolvedValue(state);
	const { result } = renderHook(() => useUISettings('products'), {
		wrapper: ({ children }) => (
			<UISettingsProvider>
				<React.Suspense fallback={null}>{children}</React.Suspense>
			</UISettingsProvider>
		),
	});
	await act(async () => {});
	const error = new Error('write failed');
	state.set.mockRejectedValueOnce(error);
	await act(async () => {
		await expect(result.current.modifyUI('sortBy', () => 'price')).rejects.toBe(error);
	});
	expect(getLogger(['wcpos', 'ui', 'settings']).error).toHaveBeenCalledWith(
		'Failed to save the products settings',
		expect.objectContaining({
			showToast: true,
			context: { settingsId: 'products', keys: ['sortBy'], error: String(error) },
		})
	);
});
