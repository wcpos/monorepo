import { deriveUserCapabilities } from './user-capabilities';

const ALL_FALSE = {
	canEditProducts: false,
	canEditVariations: false,
	canCreateProducts: false,
	canDeleteProducts: false,
	canDeleteVariations: false,
	canEditCoupons: false,
	canCreateCoupons: false,
	canDeleteCoupons: false,
	canEditCustomers: false,
	canCreateCustomers: false,
	canDeleteCustomers: false,
	canAcceptReaderTerms: false,
	canReassignSales: false,
	canViewReports: false,
	canViewCosts: false,
	canViewCustomerDetails: false,
	canManageCash: false,
	canManageClosures: false,
	canManagePos: false,
};
const ALL_TRUE = {
	canEditProducts: true,
	canEditVariations: true,
	canCreateProducts: true,
	canDeleteProducts: true,
	canDeleteVariations: true,
	canEditCoupons: true,
	canCreateCoupons: true,
	canDeleteCoupons: true,
	canEditCustomers: true,
	canCreateCustomers: true,
	canDeleteCustomers: true,
	canAcceptReaderTerms: true,
	canReassignSales: true,
	canViewReports: true,
	canViewCosts: true,
	canViewCustomerDetails: true,
	canManageCash: true,
	canManageClosures: true,
	canManagePos: true,
};

describe('deriveUserCapabilities', () => {
	it('denies every gate when capabilities are unknown', () => {
		expect(deriveUserCapabilities(undefined, { registry: true })).toEqual({
			known: false,
			caps: ALL_FALSE,
		});
	});

	it.each(Object.keys(ALL_FALSE) as (keyof typeof ALL_FALSE)[])(
		'denies %s for unknown and empty capabilities',
		(flag) => {
			expect(deriveUserCapabilities(undefined, { registry: true }).caps[flag]).toBe(false);
			expect(deriveUserCapabilities([], { registry: true }).caps[flag]).toBe(false);
		}
	);

	it.each([
		['canViewReports', 'view_woocommerce_pos_reports'],
		['canViewCosts', 'view_woocommerce_pos_costs'],
		['canViewCustomerDetails', 'view_woocommerce_pos_customer_details'],
		['canManageCash', 'manage_woocommerce_pos_cash'],
		['canManageClosures', 'manage_woocommerce_pos_closures'],
		['canManagePos', 'manage_woocommerce_pos'],
	] as const)('grants %s only with %s', (flag, capability) => {
		expect(deriveUserCapabilities([capability], { registry: true }).caps[flag]).toBe(true);
		expect(deriveUserCapabilities(['manage_woocommerce'], { registry: true }).caps[flag]).toBe(
			false
		);
	});

	it('grants every gate with all required capabilities', () => {
		expect(
			deriveUserCapabilities(
				[
					'edit_products',
					'edit_others_products',
					'edit_published_products',
					'edit_product',
					'publish_products',
					'delete_products',
					'delete_others_products',
					'delete_published_products',
					'delete_product',
					'edit_shop_coupons',
					'edit_others_shop_coupons',
					'edit_published_shop_coupons',
					'publish_shop_coupons',
					'delete_shop_coupons',
					'delete_others_shop_coupons',
					'delete_published_shop_coupons',
					'edit_users',
					'create_customers',
					'delete_users',
					'manage_woocommerce',
					'reassign_woocommerce_pos_sales',
					'view_woocommerce_pos_reports',
					'view_woocommerce_pos_costs',
					'view_woocommerce_pos_customer_details',
					'manage_woocommerce_pos_cash',
					'manage_woocommerce_pos_closures',
					'manage_woocommerce_pos',
				],
				{ registry: true }
			)
		).toEqual({ known: true, caps: ALL_TRUE });
	});

	it('lets manage_woocommerce accept reader terms', () => {
		expect(
			deriveUserCapabilities(['manage_woocommerce'], { registry: true }).caps.canAcceptReaderTerms
		).toBe(true);
	});

	it('lets only reassign_woocommerce_pos_sales reassign sales', () => {
		expect(
			deriveUserCapabilities(['reassign_woocommerce_pos_sales'], { registry: true }).caps
				.canReassignSales
		).toBe(true);
		expect(
			deriveUserCapabilities(['manage_woocommerce'], { registry: true }).caps.canReassignSales
		).toBe(false);
	});

	it('closes every gate for a known empty capability list', () => {
		expect(deriveUserCapabilities([], { registry: true })).toEqual({
			known: true,
			caps: ALL_FALSE,
		});
	});

	it('requires the complete product edit triple and the literal variation capability', () => {
		expect(deriveUserCapabilities(['edit_products'], { registry: true }).caps.canEditProducts).toBe(
			false
		);

		const productCaps = ['edit_products', 'edit_others_products', 'edit_published_products'];
		expect(deriveUserCapabilities(productCaps, { registry: true }).caps).toMatchObject({
			canEditProducts: true,
			canEditVariations: false,
		});
		expect(
			deriveUserCapabilities([...productCaps, 'edit_product'], { registry: true }).caps
				.canEditVariations
		).toBe(true);
	});

	it.each(['create_customers', 'promote_users'])(
		'allows customer creation through %s',
		(capability) => {
			expect(deriveUserCapabilities([capability], { registry: true }).caps.canCreateCustomers).toBe(
				true
			);
		}
	);
});

describe('deriveUserCapabilities on a pre-registry (2.0.x) plugin', () => {
	const ADMIN_20X = [
		'manage_woocommerce',
		'access_woocommerce_pos',
		'manage_woocommerce_pos',
		'view_woocommerce_pos_reports',
		'manage_woocommerce_pos_cash',
		'manage_woocommerce_pos_closures',
	];
	const CASHIER_20X = ['read', 'access_woocommerce_pos', 'manage_woocommerce_pos_cash'];

	it('grants POS management, reader terms and sales reassignment to a known 2.0.x list', () => {
		const list = ['manage_woocommerce', 'manage_woocommerce_pos', 'reassign_woocommerce_pos_sales'];
		expect(deriveUserCapabilities(list, { registry: false }).caps).toMatchObject({
			canManagePos: true,
			canAcceptReaderTerms: true,
			canReassignSales: true,
		});
	});

	it('shows cost to a 2.0.x administrator, who is never granted view_woocommerce_pos_costs', () => {
		expect(deriveUserCapabilities(ADMIN_20X, { registry: false }).caps.canViewCosts).toBe(true);
	});

	it('withholds cost on a registry plugin from the same list', () => {
		expect(deriveUserCapabilities(ADMIN_20X, { registry: true }).caps.canViewCosts).toBe(false);
	});

	it('shows cost on a registry plugin to a list holding view_woocommerce_pos_costs', () => {
		expect(
			deriveUserCapabilities([...ADMIN_20X, 'view_woocommerce_pos_costs'], { registry: true }).caps
				.canViewCosts
		).toBe(true);
	});

	it.each([
		['canViewCosts', true],
		['canViewReports', false],
		['canManageCash', true],
		['canManageClosures', false],
		['canManagePos', false],
	] as const)('gives a 2.0.x cashier %s = %s, as main does', (flag, expected) => {
		expect(deriveUserCapabilities(CASHIER_20X, { registry: false }).caps[flag]).toBe(expected);
	});

	it('denies edits and cash management to a known 2.0.x list without those capabilities', () => {
		const result = deriveUserCapabilities(['read', 'access_woocommerce_pos'], { registry: false });
		expect(result).toEqual({
			known: true,
			caps: { ...ALL_FALSE, canViewCosts: true, canViewCustomerDetails: true },
		});
	});

	it('a pre-registry (2.0.x) plugin always shows customer contact details', () => {
		expect(
			deriveUserCapabilities(CASHIER_20X, { registry: false }).caps.canViewCustomerDetails
		).toBe(true);
		expect(deriveUserCapabilities([], { registry: false }).caps.canViewCustomerDetails).toBe(true);
		expect(deriveUserCapabilities(undefined, { registry: false }).caps.canViewCustomerDetails).toBe(
			true
		);
	});

	it('withholds customer contact details from a registry list without view_woocommerce_pos_customer_details', () => {
		expect(deriveUserCapabilities(ADMIN_20X, { registry: true }).caps.canViewCustomerDetails).toBe(
			false
		);
		expect(
			deriveUserCapabilities([...ADMIN_20X, 'view_woocommerce_pos_customer_details'], {
				registry: true,
			}).caps.canViewCustomerDetails
		).toBe(true);
	});

	it('gives an unknown list main’s unknown behaviour', () => {
		expect(deriveUserCapabilities(undefined, { registry: false })).toEqual({
			known: false,
			caps: {
				...ALL_TRUE,
				canAcceptReaderTerms: false,
				canReassignSales: false,
				canViewReports: false,
				canManageClosures: false,
				canManagePos: false,
			},
		});
	});
});
