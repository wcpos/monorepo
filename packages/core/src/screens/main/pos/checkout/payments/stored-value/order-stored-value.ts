import { fromMinor, type SettleOptions, toMinor } from '@wcpos/order-math';
import { OPEN_ORDER_STATUSES } from '@wcpos/query';
import type { readStoredValueSales } from '@wcpos/query/store-local';
import { type MetaDataEntry, wooMetaCarrier } from '@wcpos/sync-core';
import { log } from '@wcpos/utils/logger';

import type { ActionRefusal } from '../../../../../../extensions/actions';

export const STORED_VALUE_LOCKED = {
	deny: { reasonKey: 'pos_cart.stored_value_locked' },
} as const satisfies ActionRefusal;

export const STORED_VALUE_CHECKING = {
	deny: { reasonKey: 'pos_checkout.stored_value_still_checking' },
} as const satisfies ActionRefusal;

type Payload = { status?: unknown; stored_value?: unknown; meta_data?: MetaDataEntry[] };

export const storedValueLockKey = (payload: Payload) =>
	(orderStoredValue(payload).length ? STORED_VALUE_LOCKED : STORED_VALUE_CHECKING).deny.reasonKey;

/** The lock toast: one literal `t()` per key, so the string extractor keeps both. */
export function storedValueLockText(
	t: (key: string) => string,
	key: ReturnType<typeof storedValueLockKey>
): string {
	switch (key) {
		case 'pos_cart.stored_value_locked':
			return t('pos_cart.stored_value_locked');
		case 'pos_checkout.stored_value_still_checking':
			return t('pos_checkout.stored_value_still_checking');
	}
}

const paying = new Set<string>();
/** Held by the Pay press from the revision read to the confirm answer; returns the release. */
export function markStoredValuePaying(uuid: string): () => void {
	paying.add(uuid);
	return () => paying.delete(uuid);
}

export function storedValuePaying(uuid: string): boolean {
	return paying.has(uuid);
}

export async function storedValueUnsettled(
	storeDB: Parameters<typeof readStoredValueSales>[0],
	uuid: string,
	payload: Payload
): Promise<boolean> {
	if (storedValuePaying(uuid)) return true;
	try {
		const { readStoredValueSales } = await import('@wcpos/query/store-local');
		const sales = await readStoredValueSales(storeDB, uuid);
		const lines = orderStoredValue(payload).map((line) => line.line_id);
		return sales.some((sale) => sale.state === 'sent' || !lines.some((id) => id === sale.lineId));
	} catch {
		return true;
	}
}

export function storedValueLocks(
	payload: Payload,
	patch: Record<string, unknown>,
	unsettled = false
): boolean {
	if (!OPEN_ORDER_STATUSES.some((status) => status === payload.status)) return false;
	if (!unsettled && !orderStoredValue(payload).length) return false;
	const has = (field: string) => field in patch;
	if (['line_items', 'fee_lines', 'shipping_lines', 'coupon_lines'].some(has)) return true;
	if (['currency', 'prices_include_tax', 'discount_total', 'total'].some(has)) return true;
	if (['customer_id', 'billing', 'shipping'].some(has)) return true;
	const meta = patch.meta_data;
	if (!Array.isArray(meta)) return false;
	const { taxBasedOnOverride, vatExempt } = wooMetaCarrier;
	return (
		taxBasedOnOverride(meta) !== taxBasedOnOverride(payload.meta_data) ||
		vatExempt(meta) !== vatExempt(payload.meta_data)
	);
}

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
