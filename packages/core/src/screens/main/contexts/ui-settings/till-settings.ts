import * as React from 'react';

import isEqual from 'lodash/isEqual';

import type { StoreTillSettings, TillSettingLocks } from '@wcpos/query/user-db';

import initialSettings from './initial-settings.json';

/**
 * The three cart settings a store can set and lock in WP Admin (roadmap#630, contract §8),
 * keyed by their pos-cart UI-settings name → the store field (and lock group) of the same value.
 *
 * Readers keep reading the top-level pos-cart keys. The cashier's own choices live in
 * `ownTillSettings`; the provider writes the effective value to the top-level key.
 */
export const CART_TILL_SETTING_KEYS = {
	autoShowReceipt: 'auto_show_receipt',
	autoPrintReceipt: 'auto_print_receipt',
	quickDiscounts: 'quick_discounts',
} as const;

export type CartTillSettingKey = keyof typeof CART_TILL_SETTING_KEYS;
export interface OwnTillSettings {
	autoShowReceipt?: boolean;
	autoPrintReceipt?: boolean;
	quickDiscounts?: number[];
}
type CartTillSettings = Required<OwnTillSettings>;

const cartDefaults = initialSettings['pos-cart'];
const KEYS = Object.keys(CART_TILL_SETTING_KEYS) as CartTillSettingKey[];

/** Locked: the store's value. Unlocked: the cashier's own, else the store's, else the default. */
export function resolveCartTillSettings({
	own,
	storeValues,
	locks,
}: {
	own: OwnTillSettings | undefined;
	storeValues: StoreTillSettings | undefined;
	locks: TillSettingLocks | undefined;
}): CartTillSettings {
	const resolved = {} as Record<CartTillSettingKey, unknown>;
	for (const key of KEYS) {
		const field = CART_TILL_SETTING_KEYS[key];
		const store = storeValues?.[field];
		resolved[key] = (locks?.[field] === true ? store : (own?.[key] ?? store)) ?? cartDefaults[key];
	}
	return resolved as CartTillSettings;
}

/**
 * The upgrade seed: a choice saved before #630 counts as the cashier's own only when it differs
 * from the bundled default (a value equal to the default was never told apart from "unset").
 */
export function seedOwnTillSettings(current: Record<string, unknown>): OwnTillSettings {
	const own: Record<string, unknown> = {};
	for (const key of KEYS) {
		if (current[key] !== undefined && !isEqual(current[key], cartDefaults[key])) {
			own[key] = current[key];
		}
	}
	return own as OwnTillSettings;
}

/** The top-level keys that differ from the effective values; `{}` when nothing changes. */
export function getCartTillSettingsPatch(
	current: Record<string, unknown>,
	resolved: CartTillSettings
): Partial<CartTillSettings> {
	const patch: Record<string, unknown> = {};
	for (const key of KEYS) {
		if (!isEqual(current[key], resolved[key])) patch[key] = resolved[key];
	}
	return patch as Partial<CartTillSettings>;
}

/**
 * A cashier's change to a till setting is also recorded as their own. The `ownTillSettings.*`
 * entries come first, so a resolve that runs between the writes already sees the new choice.
 */
export function withOwnTillSettings(changes: Record<string, unknown>): Record<string, unknown> {
	const own: Record<string, unknown> = {};
	for (const key of KEYS) {
		if (key in changes) own[`ownTillSettings.${key}`] = changes[key];
	}
	return { ...own, ...changes };
}

/**
 * A settings-screen field the store locks in WP Admin (roadmap#630). Wraps a FormField render:
 * locked, the row it returns keeps its label but reads the store's value, read-only, with no
 * editor and the given provenance; `shown` turns the field's value into what the row reads.
 */
export function lockedByStore(
	locked: boolean | undefined,
	where: string,
	testIDPrefix: string,
	shown: (name: string, value: unknown) => unknown = (_name, value) => value
) {
	return <P extends { field: { name: string; value?: unknown } }>(
			render: (props: P) => React.ReactElement
		) =>
		(props: P) => {
			const row = render(props);
			if (!locked) return row;
			const { name, value } = props.field;
			return React.cloneElement(
				row as React.ReactElement<Record<string, unknown>>,
				{
					name: undefined,
					help: undefined,
					control: undefined,
					locked: { where },
					testID: `${testIDPrefix}${name}`,
				},
				shown(name, value) as React.ReactNode
			);
		};
}
