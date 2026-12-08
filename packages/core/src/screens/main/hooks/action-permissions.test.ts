import * as fs from 'fs';
import * as path from 'path';

import { ACTION_PERMISSIONS, type ActionCapability } from './action-permissions';
import { deriveUserCapabilities } from './user-capabilities';

/** `packages/core/src`: gate sites are named relative to it. */
const CORE_SRC = path.resolve(__dirname, '../../..');

/** Contract §3's action rows and the expected-cash split, typed in, never derived from the registry. */
const CONTRACT_ROWS = Object.freeze([
	'apply_woocommerce_pos_discounts',
	'edit_woocommerce_pos_prices',
	'apply_woocommerce_pos_coupons',
	'add_woocommerce_pos_custom_lines',
	'edit_woocommerce_pos_taxes',
	'void_woocommerce_pos_sales',
	'refund_woocommerce_pos_sales',
	'reopen_woocommerce_pos_sales',
	'edit_woocommerce_pos_order_status',
	'reassign_woocommerce_pos_sales',
	'create_customers',
	'edit_users',
	'edit_products',
	'edit_woocommerce_pos_stock',
	'edit_shop_coupons',
	'manage_woocommerce_pos_cash',
	'open_woocommerce_pos_drawer',
	'view_woocommerce_pos_expected_cash',
	'manage_woocommerce_pos_closures',
] as const);

const CART = 'screens/main/pos/cart';
const CELLS = `${CART}/cells`;
const ORDERS = 'screens/main/orders';

/** register-panel.tsx builds each movement button's testID from its type with this template. */
const MOVEMENT_ID = "testID={`register-panel-${type.replace('_', '-')}`}";

interface GateSite {
	file: string;
	testID: string;
	/** A movement button: the type literal its exact `testID` is built from by MOVEMENT_ID. */
	movement?: 'paid_in' | 'paid_out';
}

/** Every row's gate sites (§3 "Gates"): a template testID is its static prefix or suffix. */
const GATE_SITES: Record<ActionCapability, readonly GateSite[]> = {
	apply_woocommerce_pos_discounts: [
		{ file: `${CART}/add-cart-items-menu.tsx`, testID: 'menu-add-discount' },
		{ file: `${CART}/add-discount-sheet.tsx`, testID: 'add-discount-kind' },
		{ file: `${CART}/totals.tsx`, testID: 'remove-coupon-' },
		{ file: `${CELLS}/price.tsx`, testID: 'cart-price' },
		{ file: `${CELLS}/regular_price.tsx`, testID: 'cart-regular-price' },
	],
	edit_woocommerce_pos_prices: [
		{ file: `${CELLS}/price.tsx`, testID: 'cart-price' },
		{ file: `${CELLS}/regular_price.tsx`, testID: 'cart-regular-price' },
		{ file: `${CELLS}/fee-price.tsx`, testID: 'cart-fee-price' },
		{ file: `${CELLS}/shipping-price.tsx`, testID: 'cart-shipping-price' },
		{ file: `${CELLS}/edit-line-item/form.tsx`, testID: 'edit-line-item-price-input' },
		{ file: `${CELLS}/edit-line-item/form.tsx`, testID: 'edit-line-item-regular_price-input' },
		{ file: `${CELLS}/edit-fee-line/form.tsx`, testID: 'edit-fee-line-amount-input' },
		{ file: `${CELLS}/edit-shipping-line/form.tsx`, testID: 'edit-shipping-line-amount-input' },
	],
	apply_woocommerce_pos_coupons: [
		{ file: `${CART}/add-cart-items-menu.tsx`, testID: 'menu-add-discount' },
		{ file: `${CART}/add-discount-sheet.tsx`, testID: 'add-discount-kind' },
		{ file: `${CART}/totals.tsx`, testID: 'remove-coupon-' },
	],
	add_woocommerce_pos_custom_lines: [
		{ file: `${CART}/add-cart-items-menu.tsx`, testID: 'menu-add-misc-product' },
		{ file: `${CART}/add-cart-items-menu.tsx`, testID: 'menu-add-fee' },
		{ file: `${CART}/add-cart-items-menu.tsx`, testID: 'menu-add-shipping' },
	],
	edit_woocommerce_pos_taxes: [
		{ file: `${CELLS}/cart-line-rows.tsx`, testID: '-tax-select' },
		{ file: `${CELLS}/edit-fee-line/form.tsx`, testID: 'edit-fee-line-includes-tax-switch' },
		{
			file: `${CELLS}/edit-shipping-line/form.tsx`,
			testID: 'edit-shipping-line-includes-tax-switch',
		},
		{ file: `${CART}/add-misc-product.tsx`, testID: 'misc-product-tax-select' },
		{ file: `${CART}/add-fee.tsx`, testID: 'fee-tax-select' },
		{ file: `${CART}/add-fee.tsx`, testID: 'fee-includes-tax-switch' },
		{ file: `${CART}/add-shipping.tsx`, testID: 'shipping-includes-tax-switch' },
		{ file: `${CART}/buttons/edit-order-meta/form.tsx`, testID: 'order-meta-tax-exempt-switch' },
	],
	void_woocommerce_pos_sales: [
		{ file: `${CART}/order-sheet.tsx`, testID: 'void-button' },
		{ file: `${ORDERS}/edit/view.tsx`, testID: 'order-modal-delete' },
	],
	refund_woocommerce_pos_sales: [
		{ file: `${ORDERS}/order-actions.tsx`, testID: 'order-modal-refund' },
	],
	reopen_woocommerce_pos_sales: [
		{ file: `${ORDERS}/edit/modal.tsx`, testID: 'order-modal' },
		{ file: `${ORDERS}/edit/view.tsx`, testID: 'order-modal-reopen' },
		{ file: `${ORDERS}/invoice-actions.tsx`, testID: 'orders-send-again' },
		{ file: `${ORDERS}/invoice-actions.tsx`, testID: 'orders-cancel-invoice' },
	],
	edit_woocommerce_pos_order_status: [
		{ file: `${ORDERS}/edit/form.tsx`, testID: 'order-edit-status' },
		{ file: `${ORDERS}/edit/form.tsx`, testID: 'order-edit-update-status' },
		{ file: `${CART}/buttons/edit-order-meta/form.tsx`, testID: 'order-meta-status' },
	],
	reassign_woocommerce_pos_sales: [
		{ file: `${CART}/buttons/edit-order-meta/form.tsx`, testID: 'order-meta-cashier' },
		{ file: `${CART}/buttons/edit-order-meta/form.tsx`, testID: 'order-meta-store-select' },
		{ file: `${ORDERS}/edit/form.tsx`, testID: 'order-edit-update-cashier' },
	],
	create_customers: [{ file: `${CART}/add-cart-items-menu.tsx`, testID: 'menu-add-customer' }],
	edit_users: [
		{ file: 'screens/main/customers/cells/actions.tsx', testID: 'customer-open-button' },
	],
	edit_products: [
		{ file: 'screens/main/products/cells/actions.tsx', testID: 'product-open-button' },
	],
	edit_woocommerce_pos_stock: [
		{ file: 'screens/main/products/cells/stock-quantity.tsx', testID: 'stock-quantity-input' },
		{ file: 'screens/main/components/product/catalogue-rows.tsx', testID: '-stock-tracking' },
	],
	edit_shop_coupons: [
		{ file: 'screens/main/coupons/cells/actions.tsx', testID: 'coupon-open-button' },
	],
	manage_woocommerce_pos_cash: [
		{ file: `${CART}/register-panel.tsx`, testID: 'register-panel-paid-in', movement: 'paid_in' },
		{ file: `${CART}/register-panel.tsx`, testID: 'register-panel-paid-out', movement: 'paid_out' },
	],
	open_woocommerce_pos_drawer: [
		{ file: `${CART}/register-panel.tsx`, testID: 'register-panel-' },
		{
			file: 'screens/main/settings/printer/dialog/use-printer-footer.ts',
			testID: 'add-printer-open-drawer-button',
		},
	],
	view_woocommerce_pos_expected_cash: [
		{ file: 'screens/main/reports/closures/session-card.tsx', testID: 'session-expected' },
		{ file: 'screens/main/reports/closures/index.tsx', testID: 'reports-closures' },
	],
	manage_woocommerce_pos_closures: [
		{ file: 'screens/main/reports/closures/recount-sheet.tsx', testID: 'recount-sheet' },
	],
};

/** Every §3 capability, the families' other members and the reports capability. */
const FULL = [
	...CONTRACT_ROWS,
	'edit_others_products',
	'edit_published_products',
	'edit_others_shop_coupons',
	'edit_published_shop_coupons',
	'promote_users',
	'view_woocommerce_pos_reports',
];

/** What a row's denial also drops: `create_customers` is granted by `promote_users` too. */
const dropped = (capability: string) =>
	capability === 'create_customers' ? [capability, 'promote_users'] : [capability];

/** A 2.0.x cashier, copied from `user-capabilities.test.ts`. */
const CASHIER_20X = ['read', 'access_woocommerce_pos', 'manage_woocommerce_pos_cash'];

describe('action permissions registry', () => {
	it('the registry holds every action row of §3 and nothing else', () => {
		const registry = ACTION_PERMISSIONS.map((row) => row.capability);
		expect(new Set(registry)).toEqual(new Set(CONTRACT_ROWS));
		expect(registry).toHaveLength(CONTRACT_ROWS.length);
	});

	it('every row names at least one gate site', () => {
		const empty = ACTION_PERMISSIONS.filter((row) => GATE_SITES[row.capability].length === 0);
		expect(empty.map((row) => row.capability)).toEqual([]);
	});

	it("every gate site reads its row's flag and carries its testID", () => {
		const missing: string[] = [];
		for (const row of ACTION_PERMISSIONS) {
			for (const site of GATE_SITES[row.capability]) {
				const source = fs.readFileSync(path.join(CORE_SRC, site.file), 'utf8');
				if (!source.includes(row.flag)) missing.push(`${site.file}: ${row.flag}`);
				if (site.movement) {
					// The source builds the ID: it must carry the template and the type, and the
					// template must yield exactly the named testID.
					const built = `register-panel-${site.movement.replace('_', '-')}`;
					const found = source.includes(MOVEMENT_ID) && source.includes(`'${site.movement}'`);
					if (!found || built !== site.testID) missing.push(`${site.file}: ${site.testID}`);
				} else if (!source.includes(site.testID)) missing.push(`${site.file}: ${site.testID}`);
			}
		}
		expect(missing).toEqual([]);
	});

	it("a registry plugin denies a row's flag when only that capability is missing", () => {
		for (const row of ACTION_PERMISSIONS) {
			const without = FULL.filter((c) => !dropped(row.capability).includes(c));
			const { caps } = deriveUserCapabilities(without, { registry: true });
			expect({ row: row.capability, granted: caps[row.flag] }).toEqual({
				row: row.capability,
				granted: false,
			});
		}
	});

	it("a registry plugin grants every row's flag with the full list", () => {
		const { caps } = deriveUserCapabilities(FULL, { registry: true });
		for (const row of ACTION_PERMISSIONS) {
			expect({ row: row.capability, granted: caps[row.flag] }).toEqual({
				row: row.capability,
				granted: true,
			});
		}
	});

	it("an unknown list on a registry plugin denies every row's flag", () => {
		const { caps } = deriveUserCapabilities(undefined, { registry: true });
		for (const row of ACTION_PERMISSIONS) {
			expect({ row: row.capability, granted: caps[row.flag] }).toEqual({
				row: row.capability,
				granted: false,
			});
		}
	});

	it("a 2.0.x plugin keeps main's gates", () => {
		const { caps } = deriveUserCapabilities(CASHIER_20X, { registry: false });
		for (const flag of [
			'canApplyDiscounts',
			'canEditPrices',
			'canApplyCoupons',
			'canAddCustomLines',
			'canEditTaxes',
			'canVoidSales',
			'canRefundSales',
			'canReopenSales',
			'canEditOrderStatus',
			'canEditStock',
		] as const) {
			expect({ flag, granted: caps[flag] }).toEqual({ flag, granted: true });
		}
		expect(caps.canOpenDrawer).toBe(caps.canManageCash);
		expect(caps.canViewExpectedCash).toBe(caps.canViewReports);
	});
});
