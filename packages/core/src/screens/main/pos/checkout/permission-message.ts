type Translate = (key: string) => string;

/**
 * The app's one line for a store refusal code in `PERMISSION_REFUSALS` (roadmap#627), or null
 * for any other code. One literal `t('…')` per code, so the string extractor sees every key; a
 * code added to the table needs its case here.
 */
export function permissionMessage(t: Translate, code: unknown): string | null {
	switch (code) {
		case 'wcpos_discount_not_permitted':
			return t('permissions.refused_discount');
		case 'wcpos_coupon_not_permitted':
			return t('permissions.refused_coupon');
		case 'wcpos_price_not_permitted':
			return t('permissions.refused_price');
		case 'wcpos_custom_line_not_permitted':
			return t('permissions.refused_custom_line');
		case 'wcpos_tax_not_permitted':
			return t('permissions.refused_tax');
		case 'wcpos_reassign_not_permitted':
			return t('permissions.refused_reassign');
		case 'wcpos_void_not_permitted':
			return t('permissions.refused_void');
		case 'wcpos_refund_not_permitted':
			return t('permissions.refused_refund');
		case 'wcpos_reopen_not_permitted':
			return t('permissions.refused_reopen');
		case 'wcpos_order_status_not_permitted':
			return t('permissions.refused_status');
		default:
			return null;
	}
}
