import type { UserCapabilities } from './user-capabilities';

/** §2 rule 3: what the till does without the capability. */
export type Without = 'gone' | 'read-only' | 'blind' | 'no-change';

export interface ActionPermission {
	capability: string;
	flag: keyof UserCapabilities;
	without: Without;
}

/**
 * Every action row of contract §3 (and the expected-cash data split), in table order.
 *
 * The app's half of §6's "the same map drives the app's gating": `action-permissions.test.ts`
 * fails when a row has no gate. The `edit_products` and `edit_shop_coupons` families are keyed
 * by their head capability.
 */
export const ACTION_PERMISSIONS = [
	{ capability: 'apply_woocommerce_pos_discounts', flag: 'canApplyDiscounts', without: 'gone' },
	{ capability: 'edit_woocommerce_pos_prices', flag: 'canEditPrices', without: 'read-only' },
	{ capability: 'apply_woocommerce_pos_coupons', flag: 'canApplyCoupons', without: 'gone' },
	{ capability: 'add_woocommerce_pos_custom_lines', flag: 'canAddCustomLines', without: 'gone' },
	{ capability: 'edit_woocommerce_pos_taxes', flag: 'canEditTaxes', without: 'read-only' },
	{ capability: 'void_woocommerce_pos_sales', flag: 'canVoidSales', without: 'gone' },
	{ capability: 'refund_woocommerce_pos_sales', flag: 'canRefundSales', without: 'gone' },
	{ capability: 'reopen_woocommerce_pos_sales', flag: 'canReopenSales', without: 'gone' },
	{
		capability: 'edit_woocommerce_pos_order_status',
		flag: 'canEditOrderStatus',
		without: 'read-only',
	},
	{ capability: 'reassign_woocommerce_pos_sales', flag: 'canReassignSales', without: 'read-only' },
	{ capability: 'create_customers', flag: 'canCreateCustomers', without: 'gone' },
	{ capability: 'edit_users', flag: 'canEditCustomers', without: 'read-only' },
	{ capability: 'edit_products', flag: 'canEditProducts', without: 'read-only' },
	{ capability: 'edit_woocommerce_pos_stock', flag: 'canEditStock', without: 'read-only' },
	{ capability: 'edit_shop_coupons', flag: 'canEditCoupons', without: 'read-only' },
	{ capability: 'manage_woocommerce_pos_cash', flag: 'canManageCash', without: 'gone' },
	{ capability: 'open_woocommerce_pos_drawer', flag: 'canOpenDrawer', without: 'gone' },
	{
		capability: 'view_woocommerce_pos_expected_cash',
		flag: 'canViewExpectedCash',
		without: 'blind',
	},
	{
		capability: 'manage_woocommerce_pos_closures',
		flag: 'canManageClosures',
		without: 'no-change',
	},
] as const satisfies readonly ActionPermission[];

export type ActionCapability = (typeof ACTION_PERMISSIONS)[number]['capability'];
