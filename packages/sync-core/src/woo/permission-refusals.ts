/**
 * The store's per-permission refusals (v2.1.0 cashier permissions, roadmap#627), one row per code.
 *
 * PROVISIONAL until the plugin settles them in roadmap#625/#626: this table is the only place a
 * code, its permission or its message key changes.
 *
 * - `restorable`: the store saves the order without the guarded change and answers 200; the
 *   response envelope's `refused[]` names the code. On a sale that already has money the change
 *   is kept instead (`kept: true`).
 * - `outright`: the write is rejected (HTTP 403) and nothing changes.
 */
export type PermissionRefusalKind = 'restorable' | 'outright';

export interface PermissionRefusal {
	/** The WordPress capability the cashier lacks. */
	readonly permission: string;
	/** The core.json key of the one-line message, `permissions.refused_*`. */
	readonly messageKey: string;
	readonly kind: PermissionRefusalKind;
}

// prettier-ignore
export const PERMISSION_REFUSALS: Readonly<Record<string, PermissionRefusal>> = {
	wcpos_discount_not_permitted:     { permission: 'apply_woocommerce_pos_discounts',   messageKey: 'permissions.refused_discount',    kind: 'restorable' },
	wcpos_coupon_not_permitted:       { permission: 'apply_woocommerce_pos_coupons',     messageKey: 'permissions.refused_coupon',      kind: 'restorable' },
	wcpos_price_not_permitted:        { permission: 'edit_woocommerce_pos_prices',       messageKey: 'permissions.refused_price',       kind: 'restorable' },
	wcpos_custom_line_not_permitted:  { permission: 'add_woocommerce_pos_custom_lines',  messageKey: 'permissions.refused_custom_line', kind: 'restorable' },
	wcpos_tax_not_permitted:          { permission: 'edit_woocommerce_pos_taxes',        messageKey: 'permissions.refused_tax',         kind: 'restorable' },
	wcpos_reassign_not_permitted:     { permission: 'reassign_woocommerce_pos_sales',    messageKey: 'permissions.refused_reassign',    kind: 'restorable' },
	wcpos_void_not_permitted:         { permission: 'void_woocommerce_pos_sales',        messageKey: 'permissions.refused_void',        kind: 'outright' },
	wcpos_refund_not_permitted:       { permission: 'refund_woocommerce_pos_sales',      messageKey: 'permissions.refused_refund',      kind: 'outright' },
	wcpos_reopen_not_permitted:       { permission: 'reopen_woocommerce_pos_sales',      messageKey: 'permissions.refused_reopen',      kind: 'outright' },
	wcpos_order_status_not_permitted: { permission: 'edit_woocommerce_pos_order_status', messageKey: 'permissions.refused_status',      kind: 'outright' },
};

/** The row for a refusal reason, or null when the reason is not a permission refusal. */
export function permissionRefusalOf(reason: unknown): PermissionRefusal | null {
	if (typeof reason !== 'string' || !Object.hasOwn(PERMISSION_REFUSALS, reason)) return null;
	return PERMISSION_REFUSALS[reason];
}
