/**
 * The store's PIN contract, as wcpos/roadmap#634 CONTRACT.md (8 Dec) states it. Every route
 * string and error code of that contract lives here and nowhere else: if the route moves, this
 * is the only file to change.
 */
/** Relative to `site.wcpos_api_url`, like `auth/refresh`. */
export const PIN_ROUTE = 'auth/pin';
export const PIN_CODES = {
	refused: 'wcpos_pin_refused',
	locked: 'wcpos_pin_locked',
	notSet: 'wcpos_pin_not_set',
	invalid: 'wcpos_pin_invalid',
	disabled: 'wcpos_pin_disabled',
	forbidden: 'wcpos_pin_forbidden',
} as const;
/** The store's lockout buckets are 900 s windows (roadmap#634 DESIGN Q-B4); used when no Retry-After arrives. */
export const PIN_LOCKOUT_FALLBACK_MINUTES = 15;
/** VERIFIER.md: ASCII digits, 4 to 6, no trimming. */
export const PIN_PATTERN = /^[0-9]{4,6}$/;
