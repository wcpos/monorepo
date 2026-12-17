import * as React from 'react';

import isEqual from 'lodash/isEqual';
import pick from 'lodash/pick';
import { ObservableResource } from 'observable-hooks';
import { combineLatest, from } from 'rxjs';
import { concatMap, distinctUntilChanged, map, switchMap } from 'rxjs/operators';

import type { StoreTillSettings, TillSettingLocks } from '@wcpos/query/user-db';
import { openStoreState } from '@wcpos/query/store-local';
import { getLogger, markErrorReported } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';

import {
	CART_TILL_SETTING_KEYS,
	getCartTillSettingsPatch,
	type OwnTillSettings,
	resolveCartTillSettings,
	seedOwnTillSettings,
} from './till-settings';
import { useUILabel } from './use-ui-label';
import {
	cartPositionFromProductsPosition,
	mergeWithInitalValues,
	modifyState,
	patchState,
	resetToInitialValues,
	UISettingID,
	UISettingSchema,
	UISettingState,
} from './utils';
import { useStoreSession } from '../../../../contexts/app-state';

const uiLogger = getLogger(['wcpos', 'ui', 'settings']);

interface UISettingsProviderProps {
	children: React.ReactNode;
}

export interface UISettingsContextValue {
	resources: {
		'pos-products': ObservableResource<UISettingState<'pos-products'>>;
		'pos-cart': ObservableResource<UISettingState<'pos-cart'>>;
		products: ObservableResource<UISettingState<'products'>>;
		orders: ObservableResource<UISettingState<'orders'>>;
		coupons: ObservableResource<UISettingState<'coupons'>>;
		customers: ObservableResource<UISettingState<'customers'>>;
		'reports-orders': ObservableResource<UISettingState<'reports-orders'>>;
	};
	getLabel: (id: string, key: string) => string;
	getDisplayLabel: (id: string, columnKey: string, displayKey: string) => string;
	reset: (id: UISettingID) => Promise<void>;
	patchSettings: <T extends UISettingID>(
		id: T,
		data: Partial<UISettingSchema<T>>
	) => Promise<UISettingState<T>>;
	modifySettings: <T extends UISettingID, K extends keyof UISettingSchema<T>>(
		id: T,
		key: K,
		modifier: (old: UISettingSchema<T>[K] | undefined) => UISettingSchema<T>[K]
	) => Promise<UISettingState<T>>;
}

export const UISettingsContext = React.createContext<UISettingsContextValue | null>(null);

/**
 *
 */
export function UISettingsProvider({ children }: UISettingsProviderProps) {
	const { storeDB, store } = useStoreSession();
	const { getLabel, getDisplayLabel } = useUILabel();

	/**
	 * Reset UI Settings
	 */
	const reset = React.useCallback(
		async (id: UISettingID) => {
			const state = await openStoreState<UISettingSchema<typeof id>>(storeDB, `${id}_v2`);
			await resetToInitialValues(id, state);
		},
		[storeDB]
	);

	/**
	 * Patch UI Settings
	 */
	const writeSettings = React.useCallback(
		async <T extends UISettingID>(
			id: T,
			keys: string[],
			write: (state: UISettingState<T>) => Promise<UISettingState<T>>
		) => {
			const state = await openStoreState<UISettingSchema<typeof id>>(storeDB, `${id}_v2`);
			try {
				return await write(state);
			} catch (error) {
				// Every caller fires this and moves on (`void patchUI(...)`), so a lost device
				// setting was silent: reported here once, then rethrown for the caller that waits.
				uiLogger.error(`Failed to save the ${id} settings`, {
					showToast: true,
					code: ERROR_CODES.LOCAL_DB_WRITE_FAILED,
					context: { settingsId: id, keys, error: String(error) },
				});
				markErrorReported(error);
				throw error;
			}
		},
		[storeDB]
	);

	const patchSettings = React.useCallback(
		<T extends UISettingID>(id: T, data: Partial<UISettingSchema<T>>) =>
			writeSettings(id, Object.keys(data), (state) => patchState(state, data)),
		[writeSettings]
	);
	const modifySettings = React.useCallback(
		<T extends UISettingID, K extends keyof UISettingSchema<T>>(
			id: T,
			key: K,
			modifier: (old: UISettingSchema<T>[K] | undefined) => UISettingSchema<T>[K]
		) => writeSettings(id, [String(key)], (state) => modifyState(state, key, modifier)),
		[writeSettings]
	);

	/**
	 * Create a reusable function to generate ObservableResource instances.
	 *
	 * These CANNOT loop across a Suspense retry, and need no cache. Every reader is a screen
	 * far below this provider, behind its own boundary — `useUISettings` is only ever called
	 * inside one — so when a reader suspends React unwinds to THAT boundary and commits
	 * everything above it, this provider included, alongside the fallback. The `useMemo` below
	 * therefore survives and the retry reads back the same resource. Only a builder inside the
	 * suspending boundary's own subtree loses its state, which is the Orders blank body (#1707);
	 * `packages/query/tests/suspense-boundary-placement.test.tsx` pins both halves of the rule.
	 */
	const createUIResource = React.useCallback(
		<T extends UISettingID>(id: T) => {
			// Add timeout detection for potential hangs
			const addStatePromise = openStoreState(storeDB, `${id}_v2`);
			const timeoutId = setTimeout(() => {
				// SYNC181: the outcome is not known yet, and its hint says what to do if a
				// screen stays stuck.
				uiLogger.warn(`storeDB.addState('${id}_v2') is taking longer than 5 seconds`, {
					code: ERROR_CODES.LOCAL_DB_STALLED,
					context: { settingsId: id },
				});
			}, 5000);

			// Settled either way (`finally`) — a rejection must not leave the stall row to fire later.
			const observable$ = from(addStatePromise.finally(() => clearTimeout(timeoutId))).pipe(
				switchMap(async (state) => {
					try {
						// The panel side moved from the products doc to the cart doc (2026-10-30): a profile
						// that chose a products side before the move keeps its layout.
						let seed: Record<string, unknown> | undefined;
						if (
							id === 'pos-cart' &&
							(state.get() as { position?: unknown }).position === undefined
						) {
							const products = await openStoreState<{ position?: unknown }>(
								storeDB,
								'pos-products_v2'
							);
							seed = { position: cartPositionFromProductsPosition(products.get().position) };
						}
						// roadmap#630: a choice saved before store-wide till settings is the cashier's own.
						const current = state.get() as Record<string, unknown>;
						if (id === 'pos-cart' && current.ownTillSettings === undefined) {
							seed = { ...seed, ownTillSettings: seedOwnTillSettings(current) };
						}
						await mergeWithInitalValues(id, state as UISettingState<UISettingID>, seed);
						return state as UISettingState<T>;
					} catch (error) {
						uiLogger.error(`Failed to merge initial values for ${id}`, {
							code: ERROR_CODES.UNEXPECTED_ERROR,
							context: { error: String(error) },
						});
						// The error boundary that catches the rethrow must not log it again.
						markErrorReported(error);
						throw error;
					}
				})
			);

			return new ObservableResource(observable$);
		},
		[storeDB]
	);

	/**
	 * Store-wide till settings (roadmap#630): the cart's three till settings resolve from the
	 * store's values and locks and the cashier's own choices, and the effective value is written
	 * to the top-level key every reader already reads. The top-level keys are watched too, so a
	 * Reset (which empties the own choices) resolves again.
	 */
	React.useEffect(() => {
		if (!store) return;
		const storeTill$ = store.$.pipe(
			map((doc) => {
				const data = doc.toJSON() as Record<string, unknown>;
				return {
					storeValues: pick(data, Object.values(CART_TILL_SETTING_KEYS)) as StoreTillSettings,
					locks: data.till_locks as TillSettingLocks | undefined,
				};
			}),
			distinctUntilChanged(isEqual)
		);
		const subscription = from(openStoreState<Record<string, unknown>>(storeDB, 'pos-cart_v2'))
			.pipe(
				switchMap((state) =>
					combineLatest([
						storeTill$,
						state.get$('ownTillSettings'),
						...Object.keys(CART_TILL_SETTING_KEYS).map((key) => state.get$(key)),
					]).pipe(map(([till]) => ({ state, till })))
				),
				concatMap(async ({ state, till }) => {
					const own = state.get('ownTillSettings') as OwnTillSettings | undefined;
					if (own === undefined) return; // not seeded yet: the resource merge writes it
					const resolved = resolveCartTillSettings({ own, ...till });
					const patch = getCartTillSettingsPatch(state.get() as Record<string, unknown>, resolved);
					if (Object.keys(patch).length === 0) return;
					try {
						await patchState(state as unknown as UISettingState<'pos-cart'>, patch as never);
					} catch (error) {
						uiLogger.error('Failed to apply the store till settings', {
							code: ERROR_CODES.LOCAL_DB_WRITE_FAILED,
							context: { keys: Object.keys(patch), error: String(error) },
						});
					}
				})
			)
			.subscribe({
				error: (error) =>
					uiLogger.error('Failed to apply the store till settings', {
						code: ERROR_CODES.LOCAL_DB_WRITE_FAILED,
						context: { error: String(error) },
					}),
			});
		return () => subscription.unsubscribe();
	}, [storeDB, store]);

	/**
	 * Create UI Resources
	 */
	const resources = React.useMemo(
		() => ({
			'pos-products': createUIResource('pos-products'),
			'pos-cart': createUIResource('pos-cart'),
			products: createUIResource('products'),
			orders: createUIResource('orders'),
			coupons: createUIResource('coupons'),
			customers: createUIResource('customers'),
			'reports-orders': createUIResource('reports-orders'),
		}),
		[createUIResource]
	);

	/**
	 * Provide the context value
	 */
	const value = React.useMemo(
		() => ({
			resources,
			getLabel,
			getDisplayLabel,
			reset,
			patchSettings,
			modifySettings,
		}),
		[resources, getLabel, getDisplayLabel, reset, patchSettings, modifySettings]
	);

	return <UISettingsContext.Provider value={value}>{children}</UISettingsContext.Provider>;
}
