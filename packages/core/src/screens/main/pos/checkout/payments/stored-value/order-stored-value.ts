import { fromMinor, type SettleOptions, toMinor } from '@wcpos/order-math';
import { log } from '@wcpos/utils/logger';

export interface OrderStoredValueEntry {
	extension: string;
	order_shape: 'coupon_line' | 'reduces_total';
	kind: string;
	line_id: string;
	code: string;
	display: string;
	amount: string;
}

/** The order's confirmed stored-value lines; [] for a missing or malformed field. */
export function orderStoredValue(payload: { stored_value?: unknown }): OrderStoredValueEntry[] {
	if (!Array.isArray(payload.stored_value)) return [];
	return payload.stored_value.filter((entry): entry is OrderStoredValueEntry => {
		if (
			entry != null &&
			(entry.order_shape === 'coupon_line' || entry.order_shape === 'reduces_total') &&
			['extension', 'kind', 'line_id', 'code', 'display', 'amount'].every(
				(field) => typeof entry[field] === 'string'
			) &&
			/^\d+(?:\.\d+)?$/.test(entry.amount)
		)
			return true;
		log.warn('Malformed stored-value order entry');
		return false;
	});
}

/** What a local settle must leave to the store; undefined when there are no entries. */
export function storeHeldOf(
	entries: readonly OrderStoredValueEntry[],
	dp: number
): SettleOptions['storeHeld'] | undefined {
	if (!entries.length) return undefined;
	const couponCodes = new Set<string>();
	let sum = 0;
	for (const entry of entries) {
		if (entry.order_shape === 'coupon_line') couponCodes.add(entry.code.toLowerCase());
		sum += toMinor(entry.amount, dp);
	}
	return { couponCodes, totalReduction: fromMinor(sum, dp) };
}
