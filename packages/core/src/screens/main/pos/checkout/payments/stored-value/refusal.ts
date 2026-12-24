import { getLogger } from '@wcpos/utils/logger';

const logger = getLogger(['wcpos', 'pos', 'stored-value']);

export interface StoredValueRefusal {
	code: string;
	reason?: string | null;
}

/** The one sentence the cashier sees for a stored-value refusal; an unmapped code is logged. */
export function storedValueRefusalText(
	{ code, reason }: StoredValueRefusal,
	t: (key: string, values?: Record<string, string>) => string
): string {
	if (code === 'instrument_unusable') {
		if (reason === 'apply_before_tax') return t('pos_checkout.stored_value_apply_before_tax');
		if (reason === 'expired') return t('pos_checkout.stored_value_expired');
		if (reason === 'inactive' || reason === 'restricted')
			return t('pos_checkout.stored_value_not_for_this_sale');
		if (reason === 'empty') return t('pos_checkout.stored_value_empty');
		if (reason === 'wrong_currency') return t('pos_checkout.stored_value_wrong_currency');
	}
	switch (code) {
		case 'currency_mismatch':
			return t('pos_checkout.stored_value_wrong_currency');
		case 'instrument_not_found':
			return t('pos_checkout.stored_value_not_found');
		case 'held_elsewhere':
			return t('pos_checkout.stored_value_held_elsewhere');
		case 'insufficient_balance':
			return t('pos_checkout.stored_value_balance_changed');
		case 'instrument_busy':
		case 'busy':
		case 'order_busy':
			return t('pos_checkout.stored_value_busy');
		case 'sale_closed':
			return t('pos_checkout.stored_value_sale_closed');
		case 'order_changed':
			return t('pos_checkout.stored_value_order_changed');
		case 'redeem_exceeds_total':
			return t('pos_checkout.stored_value_exceeds_total');
		case 'key_reused':
			return t('pos_checkout.stored_value_key_reused');
		case 'host_error':
			return t('pos_checkout.stored_value_host_error');
		case 'tender_taken':
			return t('pos_checkout.stored_value_tender_taken');
		case 'void_failed':
			return t('pos_checkout.stored_value_void_failed');
		default:
			logger.warn('Stored value refusal has no sentence', { context: { code, reason } });
			return t('pos_checkout.stored_value_refused');
	}
}

/** The offline refusal (`offline: "none"`), from the contract, never from coupon types. */
export function storedValueOfflineText(t: (key: string) => string): string {
	return t('pos_checkout.stored_value_offline');
}
