export type LockAfter = 'never' | 'after_sale' | 1 | 5 | 15 | 30;
export type PinSettings = { cashierPins: boolean; lockAfter: LockAfter };

export const PIN_SETTINGS_OFF: PinSettings = { cashierPins: false, lockAfter: 'never' };

const MINUTES = [1, 5, 15, 30] as const;

/** The two store values as the store sends them; anything unexpected reads as PINs off / never. */
export function parsePinSettings(raw: {
	cashier_pins?: unknown;
	lock_after?: unknown;
}): PinSettings {
	if (raw.cashier_pins !== true) return PIN_SETTINGS_OFF;
	const value = raw.lock_after;
	if (value === 'never' || value === 'after_sale') return { cashierPins: true, lockAfter: value };
	const minutes = MINUTES.find((m) => value === m || value === String(m));
	return { cashierPins: true, lockAfter: minutes ?? 'never' };
}

/**
 * The ONE read of the store's PIN settings. The `cashier_pins` and `lock_after` store fields are
 * carried by slice 630 (wcpos/roadmap#630), whose migration has not merged on this lane: until it
 * does, PINs are off and nothing changes. Then read both with `useDocField` and `parsePinSettings`.
 */
export function usePinSettings(): PinSettings {
	return PIN_SETTINGS_OFF;
}
