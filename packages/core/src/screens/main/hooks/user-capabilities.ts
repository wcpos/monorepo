export interface UserCapabilities {
	canEditProducts: boolean;
	canEditVariations: boolean;
	canCreateProducts: boolean;
	canDeleteProducts: boolean;
	canDeleteVariations: boolean;
	canEditCoupons: boolean;
	canCreateCoupons: boolean;
	canDeleteCoupons: boolean;
	canEditCustomers: boolean;
	canCreateCustomers: boolean;
	canDeleteCustomers: boolean;
	/**
	 * Accept a card provider's Tap to Pay terms on behalf of the business. Apple requires an
	 * administrator (`manage_woocommerce`).
	 */
	canAcceptReaderTerms: boolean;
	/**
	 * Change an order's cashier or store with `reassign_woocommerce_pos_sales`.
	 */
	canReassignSales: boolean;
	/** View reports with `view_woocommerce_pos_reports`. */
	canViewReports: boolean;
	/** See cost, profit and margin with `view_woocommerce_pos_costs` (cashier-permissions spec §5). */
	canViewCosts: boolean;
	/** May see customer contact details: email, phone, company, street lines (contract §1, roadmap#633). Pre-registry plugins hold it. */
	canViewCustomerDetails: boolean;
	/** See other cashiers' sales with `view_others_woocommerce_pos_sales` (cashier-permissions spec §9). Without it the store narrows every order list to the cashier's own, and no control offers another cashier's sales. */
	canViewOthersSales: boolean;
	/** Manage cash with `manage_woocommerce_pos_cash`. */
	canManageCash: boolean;
	/** Manage closures with `manage_woocommerce_pos_closures`. */
	canManageClosures: boolean;
	/** Manage POS with `manage_woocommerce_pos`. */
	canManagePos: boolean;
	/** §3 Selling, "Give a discount": `apply_woocommerce_pos_discounts`. */
	canApplyDiscounts: boolean;
	/** §3 Selling, "Change a line's price": `edit_woocommerce_pos_prices`. */
	canEditPrices: boolean;
	/** §3 Selling, "Apply a coupon": `apply_woocommerce_pos_coupons`. */
	canApplyCoupons: boolean;
	/** §3 Selling, "Add a custom item, fee or shipping": `add_woocommerce_pos_custom_lines`. */
	canAddCustomLines: boolean;
	/** §3 Selling, "Change tax or mark a sale tax exempt": `edit_woocommerce_pos_taxes`. */
	canEditTaxes: boolean;
	/** §3 Selling, "Void an open sale": `void_woocommerce_pos_sales`. */
	canVoidSales: boolean;
	/** §3 After the sale, "Refund": `refund_woocommerce_pos_sales`. */
	canRefundSales: boolean;
	/** §3 After the sale, "Reopen or edit a completed sale": `reopen_woocommerce_pos_sales`. */
	canReopenSales: boolean;
	/** §3 After the sale, "Change an order's status": `edit_woocommerce_pos_order_status`. */
	canEditOrderStatus: boolean;
	/** §3 Products, "Change stock levels": `edit_woocommerce_pos_stock`. */
	canEditStock: boolean;
	/** §3 Cash, "Open the drawer without a sale": `open_woocommerce_pos_drawer`. */
	canOpenDrawer: boolean;
	/** §3 Cash, "See expected cash": `view_woocommerce_pos_expected_cash`. */
	canViewExpectedCash: boolean;
}

export interface DerivedUserCapabilities {
	caps: UserCapabilities;
	known: boolean;
	/** The plugin has the permission registry (2.1+): the `registry` the caps were derived with. */
	registry: boolean;
}

/**
 * On a registry plugin (`registry`, 2.1+) an unknown capability list denies every gate
 * (cashier-permissions spec §4). On a pre-registry (2.0.x) plugin every gate is derived as the
 * 2.0 app on `main` derives the same surface; the file:line notes below are on `main`.
 */
export function deriveUserCapabilities(
	capabilities: readonly string[] | undefined,
	{ registry }: { registry: boolean }
): DerivedUserCapabilities {
	const known = capabilities !== undefined;
	const granted = new Set(capabilities);
	// Pre-registry an unknown list grants, as on main; `hasKnown` fails closed on both lines.
	const has = (capability: string) => (known ? granted.has(capability) : !registry);
	const hasKnown = (capability: string) => known && granted.has(capability);
	const canEditProducts =
		has('edit_products') && has('edit_others_products') && has('edit_published_products');
	const canDeleteProducts =
		has('delete_products') && has('delete_others_products') && has('delete_published_products');

	return {
		known,
		registry,
		caps: {
			canEditProducts,
			canEditVariations: canEditProducts && has('edit_product'),
			canCreateProducts: has('publish_products') && has('edit_products'),
			canDeleteProducts,
			canDeleteVariations: canDeleteProducts && has('delete_product'),
			canEditCoupons:
				has('edit_shop_coupons') &&
				has('edit_others_shop_coupons') &&
				has('edit_published_shop_coupons'),
			canCreateCoupons: has('publish_shop_coupons') && has('edit_shop_coupons'),
			canDeleteCoupons:
				has('delete_shop_coupons') &&
				has('delete_others_shop_coupons') &&
				has('delete_published_shop_coupons'),
			canEditCustomers: has('edit_users'),
			canCreateCustomers: has('create_customers') || has('promote_users'),
			canDeleteCustomers: has('delete_users'),
			canAcceptReaderTerms: hasKnown('manage_woocommerce'),
			canReassignSales: hasKnown('reassign_woocommerce_pos_sales'),
			// The blind gates fail closed (reports/closures/index.tsx:78, closures/session-card.tsx:280,
			// services/register-session/use-register-session.ts:164); reports/index.tsx:523 fails open.
			canViewReports: hasKnown('view_woocommerce_pos_reports'),
			// Ungated: the COGS cell is drawn for everyone (pos/products/cells-for-row.ts:29).
			canViewCosts: !registry || has('view_woocommerce_pos_costs'),
			canViewCustomerDetails: !registry || has('view_woocommerce_pos_customer_details'),
			// Pre-registry (2.0.x) has no scope, so every cashier sees every sale, as on main.
			canViewOthersSales: !registry || has('view_others_woocommerce_pos_sales'),
			// services/register-session/use-register-session.ts:165, unknown grants.
			canManageCash: has('manage_woocommerce_pos_cash'),
			// reports/closures/recount-sheet.tsx:70, unknown denies.
			canManageClosures: hasKnown('manage_woocommerce_pos_closures'),
			// pos/cart/register-gate-card.tsx:31, unknown denies.
			canManagePos: hasKnown('manage_woocommerce_pos'),
			// The §3 action rows main never gated: ungated before the registry, as canViewCosts.
			canApplyDiscounts: !registry || has('apply_woocommerce_pos_discounts'),
			canEditPrices: !registry || has('edit_woocommerce_pos_prices'),
			canApplyCoupons: !registry || has('apply_woocommerce_pos_coupons'),
			canAddCustomLines: !registry || has('add_woocommerce_pos_custom_lines'),
			canEditTaxes: !registry || has('edit_woocommerce_pos_taxes'),
			canVoidSales: !registry || has('void_woocommerce_pos_sales'),
			canRefundSales: !registry || has('refund_woocommerce_pos_sales'),
			canReopenSales: !registry || has('reopen_woocommerce_pos_sales'),
			canEditOrderStatus: !registry || has('edit_woocommerce_pos_order_status'),
			canEditStock: !registry || has('edit_woocommerce_pos_stock'),
			// Splits: on 2.0.x each follows the capability it was split from (§2 rule 4, §3 "the three splits").
			canOpenDrawer: registry
				? has('open_woocommerce_pos_drawer')
				: has('manage_woocommerce_pos_cash'),
			canViewExpectedCash: registry
				? hasKnown('view_woocommerce_pos_expected_cash')
				: hasKnown('view_woocommerce_pos_reports'),
		},
	};
}
