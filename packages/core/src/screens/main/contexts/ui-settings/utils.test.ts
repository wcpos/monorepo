import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBStatePlugin } from 'rxdb/plugins/state';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { combineLatest } from 'rxjs';

import { withOwnTillSettings } from './till-settings';
import {
	cartPositionFromProductsPosition,
	mergeWithInitalValues,
	patchState,
	type UISettingSchema,
} from './utils';

jest.mock('uuid', () => ({ v4: () => 'quick-filter-id' }));

it('patches own and effective quick discounts in one ops document', async () => {
	addRxPlugin(RxDBStatePlugin);
	const db = await createRxDatabase({
		name: 'cart_patch',
		storage: getRxStorageMemory(),
		multiInstance: false,
	});
	try {
		const state = await db.addState<UISettingSchema<'pos-cart'>>('pos-cart_v2');
		const before = [5, 10, 15];
		const after = [...before, 20];
		await state.set('', () => ({ quickDiscounts: before, ownTillSettings: {} }));
		const count = await state.collection.count().exec();
		const seen: unknown[] = [];
		const subscription = combineLatest([
			state.get$('quickDiscounts'),
			state.get$('ownTillSettings'),
		]).subscribe((pair) => seen.push(pair));
		await patchState<'pos-cart'>(state, withOwnTillSettings({ quickDiscounts: after }));
		subscription.unsubscribe();
		expect((await state.collection.count().exec()) - count).toBe(1);
		expect(state.get('quickDiscounts')).toEqual(after);
		expect(state.get('ownTillSettings').quickDiscounts).toEqual(after);
		expect(seen).not.toContainEqual([before, { quickDiscounts: after }]);
	} finally {
		await db.close();
	}
});

describe('mergeWithInitalValues', () => {
	it('appends missing pos-cart columns for existing settings state', async () => {
		const currentState = {
			columns: [
				{ key: 'quantity', show: true, display: [{ key: 'split', show: false }] },
				{ key: 'name', show: true, flex: 3, display: [{ key: 'sku', show: false }] },
				{ key: 'sku', show: false },
				{ key: 'price', show: true, align: 'right', display: [{ key: 'on_sale', show: true }] },
				{ key: 'regular_price', show: false, align: 'right' },
				{ key: 'subtotal', show: false, align: 'right', display: [{ key: 'tax', show: false }] },
				{
					key: 'total',
					show: true,
					align: 'right',
					display: [
						{ key: 'tax', show: false },
						{ key: 'on_sale', show: true },
					],
				},
				{ key: 'actions', width: 60, hideLabel: true, show: true },
			],
		};

		const state = {
			get: () => currentState,
			set: jest.fn(async (key, updater) => {
				currentState[key as keyof typeof currentState] = updater(
					currentState[key as keyof typeof currentState]
				);
			}),
		};

		await mergeWithInitalValues('pos-cart', state as never);

		expect(currentState.columns).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					key: 'image',
					show: false,
				}),
			])
		);
	});

	it('does not write state when columns are already semantically equal', async () => {
		const currentState = {
			sortLines: 'newest_top',
			position: 'right',
			openOrdersPosition: 'bottom',
			sortBy: 'id',
			sortDirection: 'asc',
			autoShowReceipt: true,
			autoPrintReceipt: false,
			openDrawerOnMovement: false,
			receiptOutputType: 'html',
			openCashDrawer: false,
			quickDiscounts: [5, 10, 15, 20],
			ownTillSettings: {},
			columns: [
				{
					show: true,
					align: 'center',
					key: 'quantity',
					display: [{ show: false, key: 'split' }],
				},
				{
					hideLabel: true,
					width: 56,
					show: false,
					key: 'image',
				},
				{
					display: [{ show: false, key: 'sku' }],
					flex: 3,
					show: true,
					key: 'name',
				},
				{ show: false, key: 'sku' },
				{
					display: [{ show: true, key: 'on_sale' }],
					align: 'right',
					show: true,
					key: 'price',
				},
				{ align: 'right', show: false, key: 'regular_price' },
				{
					display: [{ show: false, key: 'tax' }],
					align: 'right',
					show: false,
					key: 'subtotal',
				},
				{
					display: [
						{ show: false, key: 'tax' },
						{ show: true, key: 'on_sale' },
					],
					align: 'right',
					show: true,
					key: 'total',
				},
				{
					show: true,
					hideLabel: true,
					width: 60,
					key: 'actions',
				},
			],
		};

		const state = {
			get: () => currentState,
			set: jest.fn(async () => undefined),
		};

		await mergeWithInitalValues('pos-cart', state as never);

		expect(state.set).not.toHaveBeenCalled();
	});

	it('heals stale capability flags from initial settings while keeping user preferences (#1347)', async () => {
		// An upgraded install: the persisted coupons columns were seeded before
		// `code` became sortable, so they still carry `disableSort: true` — and the
		// user has hidden the column and moved it after `amount`. The merge must
		// take `disableSort` (a capability flag) from the initial settings and keep
		// `show` + order (the preferences).
		const currentState = {
			sortBy: 'date_created_gmt',
			sortDirection: 'desc',
			columns: [
				{ key: 'amount', show: true, align: 'right', disableSort: true },
				{ key: 'code', show: false, flex: 2, disableSort: true },
			],
		};

		const state = {
			get: () => currentState,
			set: jest.fn(async (key, updater) => {
				currentState[key as keyof typeof currentState] = updater(
					currentState[key as keyof typeof currentState]
				);
			}),
		};

		await mergeWithInitalValues('coupons', state as never);

		const code = currentState.columns.find((column) => column.key === 'code');
		expect(code).toEqual({ key: 'code', show: false, flex: 2 });
		expect(code).not.toHaveProperty('disableSort');
		// Order and the still-disabled sibling's capability flag are untouched.
		expect(currentState.columns[0]).toEqual(
			expect.objectContaining({ key: 'amount', show: true, disableSort: true })
		);
	});

	it('passes through persisted columns the initial settings do not declare', async () => {
		const currentState = {
			columns: [{ key: 'pro_only_column', show: true, disableSort: true }],
		};

		const state = {
			get: () => currentState,
			set: jest.fn(async (key, updater) => {
				currentState[key as keyof typeof currentState] = updater(
					currentState[key as keyof typeof currentState]
				);
			}),
		};

		await mergeWithInitalValues('coupons', state as never);

		expect(currentState.columns.find((column) => column.key === 'pro_only_column')).toEqual({
			key: 'pro_only_column',
			show: true,
			disableSort: true,
		});
	});

	it('seeds the default filter bar on a pos-products state written before the setting existed', async () => {
		const currentState: Record<string, unknown> = { position: 'left', viewMode: 'grid' };

		const state = {
			get: () => currentState,
			set: jest.fn(async (key: string, updater: (value: unknown) => unknown) => {
				currentState[key] = updater(currentState[key]);
			}),
		};

		await mergeWithInitalValues('pos-products', state as never);

		expect(state.set).not.toHaveBeenCalledWith('position', expect.any(Function));
		expect(currentState.filterBar).toEqual([
			{ id: 'stock_status', type: 'pill', show: true },
			{ id: 'featured', type: 'pill', show: true },
			{ id: 'on_sale', type: 'pill', show: true },
			{ id: 'categories', type: 'pill', show: true },
			{ id: 'tags', type: 'pill', show: true },
			{ id: 'brands', type: 'pill', show: true },
		]);
	});

	it('appends migrated legacy quick filters when filterBar is missing', async () => {
		const currentState: Record<string, unknown> = {
			quickFilters: [{ id: 'legacy', label: 'Sale', kind: 'on_sale', value: '' }],
		};
		const state = {
			get: () => currentState,
			set: jest.fn(async (key: string, updater: (value: unknown) => unknown) => {
				currentState[key] = updater(currentState[key]);
			}),
		};

		await mergeWithInitalValues('pos-products', state as never);

		expect(currentState.filterBar).toEqual(
			expect.arrayContaining([
				{
					id: 'legacy',
					type: 'quick',
					label: 'Sale',
					conditions: [{ field: 'on_sale', value: true }],
				},
			])
		);
	});

	it('resets a position outside the enum vocabulary to the authored default', async () => {
		const currentState: Record<string, unknown> = { position: 'top', filterBar: [] };

		const state = {
			get: () => currentState,
			set: jest.fn(async (key: string, updater: (value: unknown) => unknown) => {
				currentState[key] = updater(currentState[key]);
			}),
		};

		await mergeWithInitalValues('pos-cart', state as never);

		expect(currentState.position).toBe('right');
	});

	it('keeps a position the cashier actually chose', async () => {
		const currentState: Record<string, unknown> = { position: 'left', filterBar: [] };

		const state = {
			get: () => currentState,
			set: jest.fn(async (key: string, updater: (value: unknown) => unknown) => {
				currentState[key] = updater(currentState[key]);
			}),
		};

		await mergeWithInitalValues('pos-cart', state as never);

		expect(currentState.position).toBe('left');
	});

	it('seeds only a missing cart position, falling back to the authored default', async () => {
		for (const [stored, seed, expected] of [
			[undefined, 'left', 'left'],
			['right', 'left', 'right'],
			[undefined, undefined, 'right'],
		] as const) {
			const currentState: Record<string, unknown> = { position: stored };
			const state = {
				get: () => currentState,
				set: jest.fn(async (key: string, updater: (value: unknown) => unknown) => {
					currentState[key] = updater(currentState[key]);
				}),
			};
			await mergeWithInitalValues('pos-cart', state as never, { position: seed });
			expect(currentState.position).toBe(expected);
		}
	});

	it('maps the legacy products position to the opposite cart side', () => {
		expect(cartPositionFromProductsPosition('right')).toBe('left');
		expect(cartPositionFromProductsPosition('left')).toBe('right');
		expect(cartPositionFromProductsPosition(undefined)).toBeUndefined();
		expect(cartPositionFromProductsPosition('top')).toBeUndefined();
	});

	it('seeds a cart with no sort as newest at top, and keeps a stored newest_bottom', async () => {
		// The default moved to newest_top (2026-10-12); a profile that chose or was seeded with
		// newest_bottom keeps it — the merge fills only what is missing.
		for (const [stored, expected] of [
			[undefined, 'newest_top'],
			['newest_bottom', 'newest_bottom'],
		] as const) {
			const currentState: Record<string, unknown> = { columns: [] };
			if (stored) currentState.sortLines = stored;
			const state = {
				get: () => currentState,
				set: jest.fn(async (key: string, updater: (value: unknown) => unknown) => {
					currentState[key] = updater(currentState[key]);
				}),
			};

			await mergeWithInitalValues('pos-cart', state as never);

			expect(currentState.sortLines).toBe(expected);
			const wrote = state.set.mock.calls.some(([key]) => key === 'sortLines');
			expect(wrote).toBe(stored === undefined);
		}
	});

	it('resets a browseBy outside the vocabulary to the default, categories', async () => {
		const currentState: Record<string, unknown> = {
			position: 'left',
			browseBy: 'favourites',
			filterBar: [],
		};
		const state = {
			get: () => currentState,
			set: jest.fn(async (key: string, updater: (value: unknown) => unknown) => {
				currentState[key] = updater(currentState[key]);
			}),
		};
		await mergeWithInitalValues('pos-products', state as never);
		expect(currentState.browseBy).toBe('categories');
	});

	it('keeps a browseBy the cashier chose, and seeds categories on a state written before the setting existed', async () => {
		const chosen: Record<string, unknown> = {
			position: 'left',
			browseBy: 'all',
			filterBar: [],
		};
		const older: Record<string, unknown> = { position: 'left', filterBar: [] };
		for (const currentState of [chosen, older]) {
			const state = {
				get: () => currentState,
				set: jest.fn(async (key: string, updater: (value: unknown) => unknown) => {
					currentState[key] = updater(currentState[key]);
				}),
			};
			await mergeWithInitalValues('pos-products', state as never);
		}
		expect(chosen.browseBy).toBe('all');
		expect(older.browseBy).toBe('categories');
	});
});

// Authored status sizing must displace the legacy icon width without undoing user preferences.
it('gives orders status room for its label while keeping stored order and visibility', async () => {
	const current: Record<string, unknown> = {
		columns: [
			{ key: 'number', show: true },
			{ key: 'status', width: 45, hideLabel: true, show: false },
		],
	};
	const state = {
		get: () => current,
		set: async (key: string, update: (value: unknown) => unknown) => {
			current[key] = update(current[key]);
		},
	};
	await mergeWithInitalValues('orders', state as never);
	const columns = current.columns as {
		key: string;
		show: boolean;
		width?: number;
		flex?: number;
		hideLabel?: boolean;
	}[];
	expect(columns.slice(0, 2).map((c) => c.key)).toEqual(['number', 'status']);
	expect(columns[1]).toMatchObject({ show: false, flex: 1.6, hideLabel: false });
	expect(columns[1].width).toBeUndefined();
});
