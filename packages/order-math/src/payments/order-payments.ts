/**
 * One read of an order's payments, so a reader does not rebuild the ledger read, the derivation
 * and the "took money" predicates itself.
 */

import { derive, effectiveRows } from './derive';
import { isSettledPaymentRow, readLedger } from './ledger';
import { toMinor } from './money';

import type { MetaDataEntry } from './ledger';
import type { DerivedOrderView, PaymentMethodDescriptor, PaymentRow } from './types';

export interface OrderPayments extends DerivedOrderView {
	/** Every ledger row, in ledger order. */
	rows: PaymentRow[];
	/**
	 * Legs that took money: settled rows (captured, or an offline device authorization) minus every
	 * R- and every row an R- reversed (#3647). Not the rows behind `paid`: paid is captured only
	 * (ADR 0040 D6) and nets R-/R+ over every counting row.
	 */
	taken: PaymentRow[];
	/** `paid` in minor units at `options.dp`. */
	paidMinor: number;
	/** `balance` in minor units at `options.dp`. */
	balanceMinor: number;
}

/**
 * The one definition of a leg that took money (see `OrderPayments.taken`), over rows the caller
 * already read: reports read thousands of orders and need the rows too, without the order view.
 */
export function takenLegs(rows: readonly PaymentRow[]): PaymentRow[] {
	return effectiveRows(rows).filter(isSettledPaymentRow);
}

/**
 * A till's offline manual money (cash, or another manual method): `taken` while a leg captured offline
 * stands, `revoked` when every such leg was voided, reversed or refused, null when there is none.
 */
export function readOfflineManualLeg(
	meta: readonly MetaDataEntry[] | null | undefined
): 'taken' | 'revoked' | null {
	const rows = readLedger(meta);
	const offline = (row: PaymentRow) => row.capture_mode === 'manual' && row.recorded_offline;
	if (takenLegs(rows).some((row) => offline(row) && row.status === 'captured')) return 'taken';
	return rows.some((row) => offline(row) && !row.reverses) ? 'revoked' : null;
}

export function readOrderPayments(
	order: { total?: string | number | null; meta_data?: readonly MetaDataEntry[] | null },
	options?: {
		dp?: number;
		methods?:
			readonly PaymentMethodDescriptor[] | Readonly<Record<string, PaymentMethodDescriptor>>;
	}
): OrderPayments {
	const { dp = 2, methods = [] } = options ?? {};
	const rows = readLedger(order.meta_data);
	const view = derive(order.total, rows, methods, { dp });
	return {
		...view,
		rows,
		taken: takenLegs(rows),
		paidMinor: toMinor(view.paid, dp),
		balanceMinor: toMinor(view.balance, dp),
	};
}
