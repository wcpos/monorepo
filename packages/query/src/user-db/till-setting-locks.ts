import isEqual from 'lodash/isEqual';

import { TILL_SETTING_LOCK_GROUP_FIELDS } from '@wcpos/database/collections/schemas/stores';

import type { TillSettingLocks } from './till-settings-wire';

/**
 * The patch a store's till locks make to its lockable store fields (roadmap#630, contract §8).
 *
 * Locked: the store's value is written to the field readers already read, and the till's own
 * value is kept in `till_setting_stash` first (once: a held lock never re-stashes the store's
 * value). Unlocked: a stashed value is given back. A lock never deletes the till's own value;
 * only `discardStash` (Restore server settings, the cashier's own request) drops it.
 *
 * `current` is the latest store doc (plain data or an RxDocument); `incoming` is the payload
 * AFTER normalizeStorePayload. A payload with no locks (an older plugin) changes nothing.
 */
export function getTillSettingLockPatch(
	current: Record<string, unknown>,
	incoming: Record<string, unknown>,
	options: { discardStash?: boolean } = {}
): Record<string, unknown> {
	const locks = incoming.till_locks as TillSettingLocks | undefined;
	if (locks === undefined) return {};
	// Plain data, never RxDocument property proxies (see getServerOwnedStorePatch).
	const data: Record<string, unknown> =
		typeof (current as { toJSON?: unknown }).toJSON === 'function'
			? (current as { toJSON: () => Record<string, unknown> }).toJSON()
			: current;
	const currentStash = (data.till_setting_stash ?? {}) as Record<string, unknown>;
	const stash: Record<string, unknown> = { ...currentStash };
	const patch: Record<string, unknown> = {};

	for (const [group, fields] of Object.entries(TILL_SETTING_LOCK_GROUP_FIELDS)) {
		const locked = locks[group as keyof typeof TILL_SETTING_LOCK_GROUP_FIELDS] === true;
		for (const field of fields as readonly string[]) {
			if (locked) {
				if (!(field in stash) && data[field] !== undefined) stash[field] = data[field];
				if (incoming[field] !== undefined && !isEqual(incoming[field], data[field])) {
					patch[field] = incoming[field];
				}
			} else if (field in stash) {
				if (!options.discardStash && !isEqual(stash[field], data[field])) {
					patch[field] = stash[field];
				}
				delete stash[field];
			}
		}
	}

	if (!isEqual(stash, currentStash)) patch.till_setting_stash = stash;
	return patch;
}
