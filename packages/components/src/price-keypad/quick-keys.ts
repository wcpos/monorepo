/**
 * Paul's yes of 16 Dec 2026 (front desk, v2.1.0 customer request, wcpos/monorepo#4193) replaces
 * 24 Oct's “three is enough”. Four or fewer fill one row; more use the digit grid's three columns.
 * Free's Checkout_Section::MAX_QUICK_DISCOUNTS and query's MAX_QUICK_DISCOUNTS hold the same 8.
 */
export const QUICK_KEYS = 8;

/** The settings row and the keypad use this rule so their keys always agree. */
export function quickKeys(discounts: readonly number[]): number[] {
	return [...new Set(discounts)].sort((left, right) => left - right).slice(0, QUICK_KEYS);
}
