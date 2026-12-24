import type { useT } from '../../../../contexts/translations';
import type { CheckoutRejection } from './hooks/use-checkout-save';

export function orderRefusalText(
	rejection: Pick<CheckoutRejection, 'reason' | 'message'>,
	t: ReturnType<typeof useT>
) {
	return rejection.reason === 'tender_taken'
		? t('pos_cart.stored_value_locked')
		: (rejection.message ?? rejection.reason ?? t('pos_checkout.order_refused_no_reason'));
}
