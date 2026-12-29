import { MoneyCommandError } from '@wcpos/query';
import { isDefinitiveMoneyRefusal, moneyInMotionOf, moneyRefusalOf } from '@wcpos/sync-core';
import { type CategoryLogger, getErrorMessage } from '@wcpos/utils/logger';
import { ERROR_CODES, type ErrorCode } from '@wcpos/utils/logger/generated/error-codes.generated';

import { pushFailureCode } from '../../contexts/push-failure-code';
import { correctionFailureMessage } from './payments/correction-failure';
import { refusedBeforeSend } from './payments/leg-finality';
// Never `./payments`: its index re-exports the record hook, which imports this module.
import {
	RecordManualPaymentError,
	type RecordManualPaymentOutcome,
} from './payments/record-manual-payment';
import { invalidParamContext } from './tender/invalid-param-names';
import { vetoSentence } from './veto-sentence';

import type { VoidPaymentsFailure, VoidPaymentsOutcome } from './payments/void-payments';
import type { useT } from '../../../../contexts/translations';
import type { CloseOutcome } from '../commands/close-sale';
import type { StoreAnswer } from '../commands/land-answer';

type T = ReturnType<typeof useT>;
/** A refusal the store answered for a gateway route: `provider` marks the gateway's own. */
type GatewayRefused = { kind: 'refused'; code: string; message: string; provider?: boolean };

/** The one log line (and toast) a money command's failure earns: the caller adds its own context. */
export interface MoneyReport {
	level: 'info' | 'warn' | 'error';
	/** The log message; the cashier's sentence where there is one. */
	message: string;
	code?: ErrorCode;
	toast?: { title?: string; text2?: string; showErrorCode?: false };
	/** The payment the row is about, on the terminal timeline. */
	terminal?: { operationId: string };
	/** `false`: a log row only, for a refusal another owner already tells the cashier. */
	showToast?: false;
	/** The site's extras, after the caller's base context. */
	context?: Record<string, unknown>;
}

/** What the press knew when it threw. */
export interface PressFacts {
	/** The store answered: a throw after it is a failed status check, never "nothing was taken". */
	answered: boolean;
	savingProvenance: boolean;
	/** A gateway submit or a close left the till: it may have taken money. */
	sent: boolean;
	/** A leg holds money. Read only by the last rule: the caller's read can be a ledger read. */
	liveLeg: () => boolean;
}

/** Says the report on the caller's logger, with no `code` or `toast` key it does not carry. */
export function sayMoneyReport(
	logger: Pick<CategoryLogger, 'info' | 'warn' | 'error'>,
	report: MoneyReport,
	base: Record<string, unknown>
): void {
	logger[report.level](report.message, {
		...(report.code ? { code: report.code } : {}),
		showToast: report.showToast ?? true,
		...(report.toast ? { toast: report.toast } : {}),
		...(report.terminal ? { terminal: report.terminal } : {}),
		context: { ...base, ...report.context },
	} as Parameters<CategoryLogger['error']>[1]);
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * An attempt the provider has not answered (press, close, Try again): it may have taken money,
 * so never a code whose text says nothing was charged.
 */
export function attemptUnanswered(attemptId: string, t: T): MoneyReport {
	return { level: 'warn', message: t('pos_checkout.attempt_unanswered'), context: { attemptId } };
}

/** The press threw: what the cashier reads. */
export function pressFailure(error: unknown, facts: PressFacts, t: T): MoneyReport {
	if (facts.answered)
		return {
			level: 'warn',
			message: getErrorMessage(error),
			code: ERROR_CODES.PAYMENT_OK_STATUS_CHECK_FAILED,
		};
	if (facts.savingProvenance)
		return {
			level: 'error',
			message: 'Checkout failed',
			// The provenance push reports nothing itself; a refused session keeps AUTH101.
			code: pushFailureCode(error, ERROR_CODES.CHECKOUT_FAILED_CART_SAFE),
			toast: { title: t('pos_cart.checkout_failed') },
			context: { error: errorText(error) },
		};
	if (error instanceof RecordManualPaymentError) {
		// The store answered and refused (a definitive refusal writes nothing), so nothing
		// was taken and the order is still open; never the generic "confirm it went through".
		const sentence = t('pos_checkout.payment_refused_by_store', { reason: error.message });
		return {
			level: 'error',
			message: sentence,
			code: ERROR_CODES.PAYMENT_RECORD_REFUSED,
			// The catalogue summary has no slot for the store's reason, and the action text says to read it.
			toast: { title: sentence },
			context: { serverCode: error.code, status: error.status ?? null, error: error.message },
		};
	}
	// The store refused; the new order is already adopted, so the cashier approves the new due.
	const vetoed = error instanceof MoneyCommandError ? vetoSentence(error.veto, t) : null;
	if (vetoed)
		return {
			level: 'error',
			message: vetoed,
			code: ERROR_CODES.PAYMENT_RECORD_REFUSED,
			toast: { title: vetoed },
			context: { serverCode: 'vetoed' },
		};
	// A pre-flight can adopt a changed order: a leg captured elsewhere is in its latest ledger.
	const noLiveLeg = !facts.liveLeg();
	// A fresh command with no revision never left the till, and the poster dropped its entry.
	const unsent =
		refusedBeforeSend(error) ||
		(error instanceof MoneyCommandError &&
			error.reason === 'revision_unavailable' &&
			error.phase === 'unsent');
	const lost =
		facts.sent && !(unsent && noLiveLeg) && !isDefinitiveMoneyRefusal(moneyRefusalOf(error));
	const sentence = lost
		? t('pos_checkout.payment_unanswered')
		: t('pos_checkout.payment_not_recorded');
	return {
		level: 'error',
		message: sentence,
		code: lost ? ERROR_CODES.PAYMENT_OUTCOME_UNKNOWN : ERROR_CODES.PAYMENT_UNEXPECTED,
		// Nothing was taken: PAYMENT999's "confirm whether it went through" would contradict it.
		...(!lost && noLiveLeg ? { toast: { title: sentence, text2: '' } } : {}),
		context: { error: errorText(error), ...invalidParamContext(error) },
	};
}

/** A refusal no code is true for: the store's own sentence, a warning with no code. */
export function storeSentence(
	message: string,
	context: Record<string, unknown>,
	showToast?: false
): MoneyReport {
	return { level: 'warn', message, ...(showToast === false ? { showToast } : {}), context };
}

/** Try again threw: what the cashier reads. `command` is the one it re-sent (query `refusedCommand`). */
export function retryFailure(
	error: unknown,
	t: T,
	command: { kind: string; target: string | null } | null = null,
	held: (paymentId: string) => boolean = () => false, // the latest ledger holds its money
	// A terminal leg on this till presents its own take's refusal of this payment.
	legPresents: (paymentId: string) => boolean = () => false
): MoneyReport {
	// The press's judge refused a re-sent record: the press's own report for it.
	if (error instanceof RecordManualPaymentError)
		return pressFailure(
			error,
			{ answered: false, savingProvenance: false, sent: true, liveLeg: () => false },
			t
		);
	const refusal = moneyRefusalOf(error);
	const inMotion = moneyInMotionOf(refusal);
	// The store stored nothing and the order moved: the cashier approves it again.
	if (error instanceof MoneyCommandError && error.reason === 'order_changed')
		return {
			level: 'info',
			message: vetoSentence(error.veto, t) ?? t('pos_checkout.order_changed_retry'),
			context: { retry: 'order_changed' },
		};
	// The first send of this command still holds it (waiting for wake or re-sending): Try again
	// found nothing unanswered yet, so it says so instead of PAYMENT201 (POS-34W).
	if (error instanceof MoneyCommandError && error.reason === 'in_flight')
		return {
			level: 'info',
			message: t('pos_checkout.payment_still_sending'),
			context: { retry: 'in_flight' },
		};
	if (inMotion?.kind === 'attempt') return attemptUnanswered(inMotion.id, t);
	// The store answered, and refused: its sentence is the toast title, over the code's summary.
	if (refusal?.code && isDefinitiveMoneyRefusal(refusal)) {
		const sentence = refusal.message ?? refusal.code;
		// A tender correction moves no money: the press's own sentence, with no code to replace it.
		if (command?.kind === 'correct') {
			const { message } = correctionFailureMessage(error, t);
			const context = { refusal: refusal.code, paymentId: command.target };
			return { level: 'warn', message, toast: { title: message }, context };
		}
		const paymentId = command?.kind === 'void' ? command.target : null;
		// A void of a payment the store no longer holds (it ended since the send): nothing to refund.
		if (paymentId && !held(paymentId))
			return storeSentence(sentence, { refusal: refusal.code, paymentId });
		// No code is true for every refusal of these: the store's sentence alone. When a terminal leg
		// presents the refusal of its own intent or capture, Try again's line is log-only.
		const kind = command?.kind ?? '';
		const presented = kind !== 'cancel' && !!command?.target && legPresents(command.target);
		if (['cancel', 'intent', 'capture'].includes(kind))
			return storeSentence(sentence, { refusal: refusal.code }, presented ? false : undefined);
		return {
			level: 'error',
			message: sentence,
			code: paymentId
				? ERROR_CODES.PAYMENT_VOID_REFUSED
				: command?.kind === 'close'
					? ERROR_CODES.CHECKOUT_FAILED_CART_SAFE
					: ERROR_CODES.PAYMENT_GATEWAY_REFUSED,
			toast: { title: sentence },
			context: {
				refusal: refusal.code,
				// The press's void report: the row names the payment to refund by hand.
				...(paymentId
					? { type: 'payment.void-refused', paymentId, reason: `${paymentId}: ${sentence}` }
					: {}),
			},
		};
	}
	return {
		level: 'error',
		message: t('pos_checkout.payment_unanswered'),
		code: ERROR_CODES.PAYMENT_OUTCOME_UNKNOWN,
		context: { error: errorText(error), ...invalidParamContext(error) },
	};
}

/** A zero balance the store did not close: say why, and what is due when it said. */
export function closeFailure(
	closed: Exclude<CloseOutcome, { kind: 'answered' }>,
	t: T
): MoneyReport {
	// The store's answer on this sale is a notice; no close at all is a failed checkout.
	if (closed.kind === 'unanswered') return attemptUnanswered(closed.attemptId, t);
	if (closed.kind === 'order_changed')
		return {
			level: 'info',
			message: vetoSentence(closed.veto, t) ?? t('pos_checkout.order_changed_retry'),
		};
	if (closed.kind === 'outstanding')
		return {
			level: 'info',
			message: t('pos_checkout.close_balance_outstanding', {
				balance: closed.order?.balance ?? '',
			}),
		};
	// The toast reads the store's sentence, not the bare "cart is safe" summary.
	const sentence =
		closed.kind === 'refused' ? closed.message : t('pos_checkout.close_needs_connection');
	return {
		level: 'error',
		message: sentence,
		code: ERROR_CODES.CHECKOUT_FAILED_CART_SAFE,
		toast: { title: sentence },
		...(closed.kind === 'refused' ? { context: { reason: closed.code } } : {}),
	};
}

/** A gateway submit or Cancel invoice the store refused. */
export function gatewayRefusal(refused: GatewayRefused, verb: 'submit' | 'cancel'): MoneyReport {
	// No code is true for a refused cancel (the invoice was sent): the store's sentence alone.
	if (verb === 'cancel') return storeSentence(refused.message, { refusal: refused.code });
	return {
		level: 'error',
		message: refused.message,
		code: ERROR_CODES.PAYMENT_GATEWAY_REFUSED,
		// The gateway's own sentence is the cashier copy; a contract refusal gets its code's summary.
		...(refused.provider ? { toast: { title: refused.message } } : {}),
		context: { refusal: refused.code },
	};
}

/** A Cancel invoice that did not cancel it: answered with the order not open again, or thrown. */
export function invoiceCancelled(
	failure: { order: { status: string } } | { thrown: unknown },
	t: T
): MoneyReport {
	if ('thrown' in failure)
		return {
			level: 'error',
			message: t('pos_checkout.invoice_cancel_failed'),
			code: ERROR_CODES.PAYMENT_UNEXPECTED,
			context: { error: errorText(failure.thrown) },
		};
	// Answered, but the order is not open again: the invoice stands (it may have been paid).
	const message = t('pos_checkout.invoice_not_cancelled');
	return { level: 'warn', message, context: { status: failure.order.status } };
}

/** A clear of an unanswered attempt that did not clear it: a warning, no code. */
export function clearFailure(failure: GatewayRefused | { thrown: unknown }, t: T): MoneyReport {
	if ('thrown' in failure)
		return {
			level: 'warn',
			message: t('pos_checkout.attempt_clear_unanswered'),
			context: { error: getErrorMessage(failure.thrown) },
		};
	const invalid = failure.code === 'wcpos_invalid_transition';
	const message = invalid ? t('pos_checkout.attempt_not_cleared') : failure.message;
	return { level: 'warn', message, context: { refusal: failure.code } };
}

/**
 * What a cancel's void says beyond each voided row, in order: one report per kind of unvoided
 * payment the run holds (a failed void, then a leg kept for a refund), or none.
 */
export function voidReport(
	// `unanswered`: refused before any send because the store has not answered these payments
	// yet, while the till is online (offline, the same refusal reads as `offline`).
	outcome: VoidPaymentsOutcome | { kind: 'unanswered'; paymentIds: string[] } | { thrown: unknown },
	t: T
): MoneyReport[] {
	// `voidPayments` reports every send failure itself; what escapes it is a store answer
	// this till could not mirror or settle. The void may well be applied: never "refund these".
	if ('thrown' in outcome)
		return [
			{
				level: 'error',
				message: t('pos_checkout.void_failed'),
				code: ERROR_CODES.PAYMENT_OUTCOME_UNKNOWN,
				context: { type: 'payment.void-unknown', error: errorText(outcome.thrown) },
			},
		];
	// Nothing reached the store: no leg was voided and none was refused, so the cashier is
	// told the cancel needs a connection, never to refund by hand (the legs are still held).
	// Online, "try again when you are online" is wrong: the store just has not answered yet.
	if (outcome.kind === 'offline' || outcome.kind === 'unanswered')
		return [
			{
				level: 'info',
				message:
					outcome.kind === 'offline'
						? t('pos_checkout.void_needs_connection')
						: t('pos_checkout.void_awaiting_answer'),
				context: { paymentId: outcome.paymentIds.join(', ') },
			},
		];
	const names = (failures: VoidPaymentsFailure[]) =>
		failures.map((failure) => failure.paymentId).join(', ');
	const reports: MoneyReport[] = [];
	// A leg the store keeps by its own rule (a captured card leg, a captured row a completion
	// counted) was announced as a refund on the confirm and is never sent a void, so it is
	// not a failed void and "Try again" is wrong advice: it is reported once, as information.
	// The sale stays in checkout, because money is still held (the stage is derived from the
	// live ledger rows, #2861); the leg leaves through a refund from the order (tender flows
	// §6 rule 6: a settled leg leaves through `refund`).
	const retained = outcome.failed.filter(({ message }) => message === 'captured_refund_required');
	const failed = outcome.failed.filter(({ message }) => message !== 'captured_refund_required');
	if (failed.length > 0) {
		// Each of these is money still held on the customer's card. The row has to
		// name them, or the merchant cannot tell which payment to refund by hand.
		//
		// Only a refusal the store actually answered earns the definitive "refund
		// these" instruction. A void whose answer was lost may already have been
		// applied, and refunding it by hand would return the money twice.
		const everyoneRefused = failed.every((failure) => failure.refused);
		reports.push({
			level: 'error',
			message: t('pos_checkout.void_failed'),
			code: everyoneRefused
				? ERROR_CODES.PAYMENT_VOID_REFUSED
				: ERROR_CODES.PAYMENT_OUTCOME_UNKNOWN,
			context: {
				// The type is the row's title on every till; it must not promise a
				// refusal the store never gave.
				type: everyoneRefused ? 'payment.void-refused' : 'payment.void-unknown',
				paymentId: names(failed),
				reason: failed.map((failure) => `${failure.paymentId}: ${failure.message}`).join('; '),
				voided: outcome.rows.length,
			},
		});
	}
	// Each kind of unvoided payment has its own report, whichever others the run holds.
	if (retained.length > 0)
		reports.push({
			level: 'info',
			message: t('pos_checkout.cancel_refund_required'),
			context: {
				type: 'payment.void-refused',
				paymentId: names(retained),
				voided: outcome.rows.length,
			},
		});
	return reports;
}

/**
 * A store answer this till could not mirror: the store has it, only this till's copy is behind.
 * PAYMENT111 names a payment; an invoice (sent, or cancelled) is PAYMENT113.
 */
export function notMirrored(
	answer: Exclude<StoreAnswer, { kind: 'reopened' }> | { kind: 'cancel' },
	cause: unknown,
	t: T
): MoneyReport {
	const invoice = answer.kind === 'sent' || answer.kind === 'cancel';
	const row = answer.kind === 'recorded' ? answer.row : null;
	const message =
		answer.kind === 'sent'
			? t('pos_checkout.invoice_sent_not_synced')
			: answer.kind === 'cancel'
				? t('pos_checkout.invoice_cancelled_not_synced')
				: answer.kind === 'close'
					? t('pos_checkout.sale_closed_not_synced')
					: t('pos_checkout.payment_recorded_not_synced');
	// The code's own summary would replace an invoice's sentence on the toast: it is named. A
	// zero-balance close took no payment: its sentences name the sale, and the toast carries them
	// itself (the code's own summary and Help page describe a payment).
	const toast = invoice
		? { title: message }
		: answer.kind === 'close'
			? {
					title: message,
					text2: t('pos_checkout.sale_closed_not_synced_description'),
					showErrorCode: false as const,
				}
			: null;
	return {
		level: 'warn',
		message,
		code: invoice
			? ERROR_CODES.PAYMENT_INVOICE_NOT_MIRRORED
			: ERROR_CODES.PAYMENT_RECORDED_NOT_MIRRORED,
		...(toast ? { toast } : {}),
		...(row ? { terminal: { operationId: row.id } } : {}),
		context: {
			...(row ? { paymentId: row.id, amount: row.amount, status: row.status } : {}),
			error: getErrorMessage(cause),
		},
	};
}

/** A manual record that failed before the send, or was never answered. Its context has no order base. */
export function recordFailure(
	outcome: Extract<RecordManualPaymentOutcome, { kind: 'failed' | 'unknown' }>,
	provenanceError: unknown,
	orderId: number | null,
	t: T
): MoneyReport {
	if (outcome.kind === 'unknown')
		return {
			level: 'error',
			message: t('pos_checkout.payment_unanswered'),
			code: ERROR_CODES.PAYMENT_OUTCOME_UNKNOWN,
			context: {
				orderId,
				paymentId: outcome.row.id,
				amount: outcome.row.amount,
				reason: outcome.reason,
			},
		};
	// The provenance push's failure, or the money command's refused pre-flight push.
	const cause = provenanceError ?? ('cause' in outcome ? outcome.cause : undefined);
	return {
		level: 'error',
		message: 'Checkout failed',
		// A refused session behind either push still reads as AUTH101.
		code:
			cause === undefined
				? ERROR_CODES.CHECKOUT_FAILED_CART_SAFE
				: pushFailureCode(cause, ERROR_CODES.CHECKOUT_FAILED_CART_SAFE),
		toast: { title: t('pos_cart.checkout_failed') },
		context: {
			error: outcome.reason,
			...(cause === undefined ? {} : { cause: errorText(cause) }),
		},
	};
}
