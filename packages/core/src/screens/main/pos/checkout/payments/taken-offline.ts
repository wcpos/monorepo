import {
	type MetaDataEntry,
	type PaymentRow,
	readLedger,
	samePaymentId,
	withLedger,
} from '@wcpos/order-math';

/**
 * The order's meta with each payment taken offline that its ledger lacks (`observeTakenOffline`):
 * a reconnect's push answer adopts the store's ledger without them until their own send is
 * answered (live, dev-pro 2026-12-28). The meta itself when the ledger holds them all.
 */
export function withTakenOffline(
	metaData: readonly MetaDataEntry[] | null | undefined,
	takenOffline: readonly PaymentRow[]
): readonly MetaDataEntry[] | null | undefined {
	const held = readLedger(metaData);
	const missing = takenOffline.filter((row) => !held.some((own) => samePaymentId(own.id, row.id)));
	return missing.length > 0 ? withLedger(metaData, [...held, ...missing]) : metaData;
}
