import {
	isLivePaymentStatus,
	type MetaDataEntry,
	readLedger,
	samePaymentId,
} from '@wcpos/order-math';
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

import type { useT } from '../../../../contexts/translations';

type T = ReturnType<typeof useT>;

/** The one log line (and toast) a money command's failure earns: the caller adds its own context. */
export interface MoneyReport {
	level: 'info' | 'warn' | 'error';
	/** The log message; the cashier's sentence where there is one. */
	message: string;
	code?: ErrorCode;
	toast?: { title?: string; text2?: string };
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

/**
 * Whether the order's ledger still holds a refused void's payment (pending, authorized or captured):
 * PAYMENT221's "refund it, the money is still held" only then. Read after the refusal's refresh.
 */
export const holdsPayment =
	(meta: readonly MetaDataEntry[] | null | undefined) => (paymentId: string) =>
		readLedger(meta).some(
			(row) => samePaymentId(row.id, paymentId) && isLivePaymentStatus(row.status)
		);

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
