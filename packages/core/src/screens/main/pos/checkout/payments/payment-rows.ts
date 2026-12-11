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

/** A manual payment the store took (or the till journaled offline): its one Logs row. */
export const sayPaymentRecorded = (row: PaymentRow, via: 'online' | 'offline', facts: RowFacts) =>
	sayRow(
		'Manual payment recorded',
		via === 'offline' ? 'payment.recorded-offline' : 'payment.recorded',
		row,
		facts
	);

/** A payment the store voided: its one Logs row. */
export const sayPaymentVoided = (row: PaymentRow, facts: RowFacts) =>
	sayRow('Payment voided', 'payment.voided', row, facts);
