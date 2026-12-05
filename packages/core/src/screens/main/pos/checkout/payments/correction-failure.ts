import { isDefinitiveMoneyRefusal, moneyRefusalOf } from '@wcpos/sync-core';

import type { useT } from '../../../../../contexts/translations';

type T = ReturnType<typeof useT>;
/** The store's refusal table (#3647), one string per `data.reason`; literal keys for extraction. */
const isText = (value: unknown) => typeof value === 'string' || typeof value === 'number';
const REASONS = new Map<string, (t: T, data: Record<string, unknown>) => string | undefined>([
	['not_captured', (t) => t('orders.change_tender_not_captured')],
	['voidable', (t) => t('orders.change_tender_voidable')],
	['is_reversal', (t) => t('orders.change_tender_is_reversal')],
	['already_corrected', (t) => t('orders.change_tender_already_corrected')],
	['refunded', (t) => t('orders.change_tender_refunded')],
	['provider_row', (t) => t('orders.change_tender_provider_row')],
	['method_invalid', (t) => t('orders.change_tender_method_invalid')],
	['same_method', (t) => t('orders.change_tender_same_method')],
	[
		'off_rounding_increment',
		// The store's values reach the interpolation only as text; else its own message stands.
		(t, { increment, amount }) =>
			isText(increment) && isText(amount)
				? t('orders.change_tender_off_increment', { increment, amount })
				: undefined,
	],
]);

/**
 * What the cashier is told when `correct` did not answer. Only the store's own decision is a
 * refusal; anything else may have landed, and a replay under the same `command_id` is safe, so
 * it is never "failed, try again".
 */
export function correctionFailureMessage(
	error: unknown,
	t: T
): { refused: boolean; message: string } {
	const refusal = moneyRefusalOf(error);
	if (!isDefinitiveMoneyRefusal(refusal))
		return { refused: false, message: t('orders.change_tender_unknown') };
	if (refusal?.code === 'wcpos_tender_correction_unavailable')
		return { refused: true, message: t('orders.change_tender_unavailable') };
	const data = refusal?.data ?? {};
	const known = typeof data.reason === 'string' ? REASONS.get(data.reason) : undefined;
	const message = known?.(t, data) ?? refusal?.message;
	return { refused: true, message: message || t('orders.change_tender_unknown') };
}
