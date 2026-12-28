import * as React from 'react';

import { defer, firstValueFrom } from 'rxjs';

import {
	type MetaDataEntry,
	type PaymentRow,
	readLedger,
	readOrderPayments,
	samePaymentId,
	withLedger,
} from '@wcpos/order-math';
import { observeTakenOffline } from '@wcpos/query/store-local';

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

/** What the order has taken: the one read of the tender's pane, its plan and the commit check. */
export const readTaken = (
	order: { total?: string; meta_data?: readonly MetaDataEntry[] | null },
	takenOffline: readonly PaymentRow[],
	options: Parameters<typeof readOrderPayments>[1]
) =>
	readOrderPayments(
		{ ...order, meta_data: withTakenOffline(order.meta_data, takenOffline) },
		options
	);

/** The journal's payments taken offline, now; an unreadable journal counts none (the store re-checks). */
export const readTakenOffline = (...args: Parameters<typeof observeTakenOffline>) =>
	Promise.resolve(args)
		.then((read) => firstValueFrom(observeTakenOffline(...read)))
		.catch((): PaymentRow[] => []);

/** The same, live, for a reader that renders (`readTaken`). */
export function useTakenOffline(...args: Parameters<typeof observeTakenOffline>): PaymentRow[] {
	const [rows, setRows] = React.useState<PaymentRow[]>([]);
	React.useEffect(() => {
		const read = defer(() => observeTakenOffline(...args)); // a missing database errors, not throws
		const subscription = read.subscribe({ next: setRows, error: () => {} });
		return () => subscription.unsubscribe();
	}, args); // eslint-disable-line react-hooks/exhaustive-deps -- the store database and the order
	return rows;
}
