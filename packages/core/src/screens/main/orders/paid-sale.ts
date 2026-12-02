import {
	effectiveRows,
	isCompletingStatus,
	isSettledPaymentRow,
	readLedger,
} from '@wcpos/order-math';

/** #3184 ruling (Paul, 2026-11-01), carried to 2.0 (#3949): Re-open refuses a sale already paid. */
export function isPaidSale(payload: {
	status?: string | null;
	date_paid_gmt?: string | null;
	transaction_id?: string | null;
	meta_data?: Parameters<typeof readLedger>[0];
}): boolean {
	// On-hold means the money has not arrived (tender/store-settled.ts); the owner kept Re-open available (#3949).
	if (payload.status === 'on-hold') return false;
	if (!isCompletingStatus(payload.status ?? '')) return false;
	return Boolean(
		payload.date_paid_gmt ||
		payload.transaction_id ||
		effectiveRows(readLedger(payload.meta_data)).some(isSettledPaymentRow)
	);
}
