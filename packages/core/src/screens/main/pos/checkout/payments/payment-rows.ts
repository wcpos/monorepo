import type { PaymentRow } from '@wcpos/order-math';
import { getLogger } from '@wcpos/utils/logger';

/** The tender's category: a payment's row reads the same wherever its answer landed. */
const logger = getLogger(['wcpos', 'pos', 'checkout', 'tender']);

interface RowFacts {
	actor?: { id: string; name: string };
	orderContext: { orderId: number | null; orderUUID: string };
}

function sayRow(message: string, type: string, row: PaymentRow, { actor, orderContext }: RowFacts) {
	logger.info(message, {
		...(actor ? { actor } : {}),
		terminal: { operationId: row.id },
		context: {
			...orderContext,
			type,
			paymentId: row.id,
			amount: row.amount,
			method: row.method_id,
		},
	});
}

/**
 * The rows this run has said, by type and payment. The reconnect recovery can settle a record or
 * a void the tender still holds (between its retries, or before a late 2xx after its claim
 * lapsed), and both land it: the first says it, so one payment is one row (Codex, CodeRabbit on
 * #4164). An offline record's row is its own, said when the till journaled it.
 */
const said = new Set<string>();
/** The race spans one claim lease (30 s): far more payments than a till takes in that time. */
export const SAID_ROWS_KEPT = 500;
const once = (type: string, row: PaymentRow) => {
	const key = `${type} ${row.id}`;
	if (said.has(key)) return false;
	said.add(key);
	// A Set iterates in insertion order: the oldest goes first (Greptile on #4164).
	if (said.size > SAID_ROWS_KEPT) said.delete(said.values().next().value as string);
	return true;
};

/** A new run, for tests: rows are said once per payment for the life of the app. */
export function resetSaidRows(): void {
	said.clear();
}

/** A manual payment the store took (or the till journaled offline): its one Logs row. */
export const sayPaymentRecorded = (row: PaymentRow, via: 'online' | 'offline', facts: RowFacts) => {
	if (via === 'offline')
		return sayRow('Manual payment recorded', 'payment.recorded-offline', row, facts);
	if (once('payment.recorded', row))
		sayRow('Manual payment recorded', 'payment.recorded', row, facts);
};

/** A payment the store voided: its one Logs row. */
export const sayPaymentVoided = (row: PaymentRow, facts: RowFacts) => {
	if (once('payment.voided', row)) sayRow('Payment voided', 'payment.voided', row, facts);
};
