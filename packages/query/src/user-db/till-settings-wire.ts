/**
 * The store record's till-settings wire (roadmap#630, contract §8).
 *
 * Wire names taken from the Free plugin's `next` (Abstracts/Store.php,
 * Checkout_Section::till_lock_defaults; Free #2953/#2954): three flat values and a
 * `till_locks` object that carries all six groups as booleans, true meaning locked.
 * Confirm against a dev-next cashier response before merge; change only this file.
 */

/** App store field → wire key, for the store's own values (flat on the store record). */
export const WIRE_TILL_SETTING_VALUE_KEYS = {
	auto_show_receipt: 'auto_show_receipt',
	auto_print_receipt: 'auto_print_receipt',
	quick_discounts: 'quick_discounts',
} as const;
/** Store-record key of the locks object. */
export const WIRE_TILL_LOCKS_KEY = 'till_locks';
/** Lock group id → wire key, inside WIRE_TILL_LOCKS_KEY. */
export const WIRE_TILL_LOCK_KEYS = {
	auto_show_receipt: 'auto_show_receipt',
	auto_print_receipt: 'auto_print_receipt',
	quick_discounts: 'quick_discounts',
	default_customer: 'default_customer',
	currency_format: 'currency_format',
	tax_display: 'tax_display',
} as const;

export type TillSettingLockGroup = keyof typeof WIRE_TILL_LOCK_KEYS;
/** At most this many quick keys; the components package's QUICK_KEYS and the Free plugin's
 * Checkout_Section::MAX_QUICK_DISCOUNTS hold the same number. */
export const MAX_QUICK_DISCOUNTS = 8;
export interface StoreTillSettings {
	auto_show_receipt?: boolean;
	auto_print_receipt?: boolean;
	quick_discounts?: number[]; // at most 8 finite numbers, 0 < n ≤ 100
}
export type TillSettingLocks = Partial<Record<TillSettingLockGroup, boolean>>;

const isQuickDiscounts = (value: unknown): value is number[] =>
	Array.isArray(value) &&
	value.length <= MAX_QUICK_DISCOUNTS &&
	value.every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= 100);

/**
 * Reads the wire values and locks into app shape. Unknown keys and wrong types are dropped.
 * A half with nothing readable on the wire returns `undefined`, which means "not sent"
 * (an older plugin), not "unlocked".
 */
export function readTillSettings(payload: Record<string, unknown>): {
	values: StoreTillSettings | undefined;
	locks: TillSettingLocks | undefined;
} {
	const values: StoreTillSettings = {};
	const showReceipt = payload[WIRE_TILL_SETTING_VALUE_KEYS.auto_show_receipt];
	if (typeof showReceipt === 'boolean') values.auto_show_receipt = showReceipt;
	const printReceipt = payload[WIRE_TILL_SETTING_VALUE_KEYS.auto_print_receipt];
	if (typeof printReceipt === 'boolean') values.auto_print_receipt = printReceipt;
	const discounts = payload[WIRE_TILL_SETTING_VALUE_KEYS.quick_discounts];
	if (isQuickDiscounts(discounts)) values.quick_discounts = [...discounts];

	const wireLocks = payload[WIRE_TILL_LOCKS_KEY];
	let locks: TillSettingLocks | undefined;
	if (wireLocks !== null && typeof wireLocks === 'object' && !Array.isArray(wireLocks)) {
		locks = {};
		for (const [group, wireKey] of Object.entries(WIRE_TILL_LOCK_KEYS)) {
			const locked = (wireLocks as Record<string, unknown>)[wireKey];
			if (typeof locked === 'boolean') locks[group as TillSettingLockGroup] = locked;
		}
	}

	return { values: Object.keys(values).length > 0 ? values : undefined, locks };
}
