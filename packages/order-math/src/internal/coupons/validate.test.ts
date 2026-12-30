/**
 * @jest-environment node
 *
 * Tests for coupon validation logic.
 *
 * validateCoupon mirrors WooCommerce's server-side coupon checks so the POS
 * can give instant feedback before sending the order to the server. Every
 * validation rule has its own describe block with pass/fail edge cases.
 */
import { type CouponValidationContext, validateCoupon } from './validate';

import type { CouponLineItem } from './helpers';

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

/**
 * Fixed clock for deterministic expiry checks — validateCoupon takes the time
 * via context.now instead of reading Date.now() (SPEC §4). Expiry fixtures are
 * built relative to this instant so the pass/fail semantics are unchanged.
 */
const FIXED_NOW = Date.UTC(2026, 0, 15);

const createItem = (overrides: Partial<CouponLineItem> = {}): CouponLineItem => ({
	product_id: 1,
	quantity: 1,
	price: 25,
	subtotal: '25',
	total: '25',
	categories: [{ id: 100 }],
	on_sale: false,
	...overrides,
});

const createContext = (
	overrides: Partial<CouponValidationContext> = {}
): CouponValidationContext => ({
	lineItems: [createItem()],
	appliedCoupons: [],
	cartSubtotal: 100,
	customerEmail: 'test@example.com',
	customerId: 42,
	now: FIXED_NOW,
	...overrides,
});

const createCoupon = (overrides: Record<string, unknown> = {}) => ({
	code: 'SAVE10',
	discount_type: 'percent',
	amount: '10',
	date_expires_gmt: null,
	usage_limit: null,
	usage_count: 0,
	usage_limit_per_user: null,
	used_by: [],
	minimum_amount: '',
	maximum_amount: '',
	individual_use: false,
	email_restrictions: [],
	product_ids: [],
	excluded_product_ids: [],
	product_categories: [],
	excluded_product_categories: [],
	exclude_sale_items: false,
	...overrides,
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('coupon-validation', () => {
	describe('validateCoupon', () => {
		// ---------------------------------------------------------------
		// Already applied
		// ---------------------------------------------------------------
		describe('already applied check', () => {
			it('should fail when the same coupon code is already applied', () => {
				const coupon = createCoupon({ code: 'SAVE10' });
				const context = createContext({ appliedCoupons: ['SAVE10'] });

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(false);
				expect(result).toEqual({ valid: false, rejection: { code: 'already_applied' } });
			});

			it('should pass when a different coupon is applied', () => {
				const coupon = createCoupon({ code: 'SAVE10' });
				const context = createContext({ appliedCoupons: ['OTHER'] });

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});
		});

		// ---------------------------------------------------------------
		// Expiry
		// ---------------------------------------------------------------
		describe('expiry check', () => {
			it('should pass when no expiry date is set', () => {
				const coupon = createCoupon({ date_expires_gmt: null });
				const result = validateCoupon(coupon, createContext());
				expect(result.valid).toBe(true);
			});

			it('should pass when expiry date is in the future', () => {
				const future = new Date(FIXED_NOW + 86_400_000).toISOString();
				const coupon = createCoupon({ date_expires_gmt: future });

				const result = validateCoupon(coupon, createContext());
				expect(result.valid).toBe(true);
			});

			it('should fail when expiry date is in the past', () => {
				const past = new Date(FIXED_NOW - 86_400_000).toISOString();
				const coupon = createCoupon({ date_expires_gmt: past });

				const result = validateCoupon(coupon, createContext());
				expect(result.valid).toBe(false);
				expect(result).toEqual({ valid: false, rejection: { code: 'expired' } });
			});

			it('should parse bare ISO strings (no Z suffix) as UTC, not local time', () => {
				// WooCommerce sends date_expires_gmt without Z suffix
				const futureUtc = new Date(FIXED_NOW + 86_400_000);
				const bareIso = futureUtc.toISOString().replace('Z', '');
				const coupon = createCoupon({ date_expires_gmt: bareIso });

				const result = validateCoupon(coupon, createContext());
				expect(result.valid).toBe(true);
			});

			it('should handle date strings with explicit Z suffix', () => {
				const future = new Date(FIXED_NOW + 86_400_000).toISOString();
				expect(future.endsWith('Z')).toBe(true);
				const coupon = createCoupon({ date_expires_gmt: future });

				const result = validateCoupon(coupon, createContext());
				expect(result.valid).toBe(true);
			});

			it('should handle date strings with timezone offset', () => {
				const future = new Date(FIXED_NOW + 86_400_000);
				const withOffset = future.toISOString().replace('Z', '+00:00');
				const coupon = createCoupon({ date_expires_gmt: withOffset });

				const result = validateCoupon(coupon, createContext());
				expect(result.valid).toBe(true);
			});
		});

		// ---------------------------------------------------------------
		// Usage limit
		// ---------------------------------------------------------------
		describe('usage limit check', () => {
			it('should pass when no usage limit is set', () => {
				const coupon = createCoupon({ usage_limit: null, usage_count: 99 });
				const result = validateCoupon(coupon, createContext());
				expect(result.valid).toBe(true);
			});

			it('should pass when usage_limit is 0 (unlimited)', () => {
				const coupon = createCoupon({ usage_limit: 0, usage_count: 99 });
				const result = validateCoupon(coupon, createContext());
				expect(result.valid).toBe(true);
			});

			it('should pass when usage count is below the limit', () => {
				const coupon = createCoupon({ usage_limit: 10, usage_count: 5 });
				const result = validateCoupon(coupon, createContext());
				expect(result.valid).toBe(true);
			});

			it('should fail when usage count equals the limit', () => {
				const coupon = createCoupon({ usage_limit: 10, usage_count: 10 });
				const result = validateCoupon(coupon, createContext());
				expect(result.valid).toBe(false);
				expect(result).toEqual({ valid: false, rejection: { code: 'usage_limit_reached' } });
			});

			it('should fail when usage count exceeds the limit', () => {
				const coupon = createCoupon({ usage_limit: 5, usage_count: 8 });
				const result = validateCoupon(coupon, createContext());
				expect(result.valid).toBe(false);
				expect(result).toEqual({ valid: false, rejection: { code: 'usage_limit_reached' } });
			});
		});

		// ---------------------------------------------------------------
		// Per-user usage limit
		// ---------------------------------------------------------------
		describe('per-user usage limit check', () => {
			it('should pass when no per-user limit is set', () => {
				const coupon = createCoupon({ usage_limit_per_user: null });
				const result = validateCoupon(coupon, createContext());
				expect(result.valid).toBe(true);
			});

			it('should pass when per-user limit is 0 (unlimited)', () => {
				const coupon = createCoupon({ usage_limit_per_user: 0 });
				const result = validateCoupon(coupon, createContext());
				expect(result.valid).toBe(true);
			});

			it('should pass when user usage count is below the per-user limit', () => {
				const coupon = createCoupon({
					usage_limit_per_user: 3,
					used_by: ['42', '99'],
				});
				const context = createContext({ customerId: 42 });

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should fail when user usage count meets the per-user limit', () => {
				const coupon = createCoupon({
					usage_limit_per_user: 2,
					used_by: ['42', '99', '42'],
				});
				const context = createContext({ customerId: 42 });

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(false);
				expect(result).toEqual({
					valid: false,
					rejection: { code: 'usage_limit_reached_for_customer' },
				});
			});

			it('should not match customer IDs in used_by against a guest identifier', () => {
				const coupon = createCoupon({
					usage_limit_per_user: 1,
					used_by: ['42', '42', '42'],
				});
				// customerId null = guest: the identifier is the email, so account
				// usage recorded under id 42 is not this guest's usage.
				const context = createContext({ customerId: null });

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should skip the check when there is neither a customer ID nor an email', () => {
				const coupon = createCoupon({
					usage_limit_per_user: 1,
					used_by: ['', 'test@example.com'],
				});
				const context = createContext({ customerId: null, customerEmail: '' });

				// Nothing to identify the shopper by, so the limit cannot be enforced
				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			// WooCommerce records guest coupon usage by billing email, never as
			// customer 0 — so a guest order must reach here with customerId null
			// for the email fallback to fire (#976).
			it('should fail when a guest email has reached the per-user limit', () => {
				const coupon = createCoupon({
					usage_limit_per_user: 1,
					used_by: ['guest@example.com', '42'],
				});
				const context = createContext({
					customerId: null,
					customerEmail: 'guest@example.com',
				});

				const result = validateCoupon(coupon, context);
				expect(result).toEqual({
					valid: false,
					rejection: { code: 'usage_limit_reached_for_customer' },
				});
			});

			it('should match guest emails case-insensitively', () => {
				const coupon = createCoupon({
					usage_limit_per_user: 1,
					used_by: ['Guest@Example.com'],
				});
				const context = createContext({
					customerId: null,
					customerEmail: 'GUEST@EXAMPLE.COM',
				});

				const result = validateCoupon(coupon, context);
				expect(result).toEqual({
					valid: false,
					rejection: { code: 'usage_limit_reached_for_customer' },
				});
			});

			it('should pass when a guest email is below the per-user limit', () => {
				const coupon = createCoupon({
					usage_limit_per_user: 2,
					used_by: ['guest@example.com', 'other@example.com'],
				});
				const context = createContext({
					customerId: null,
					customerEmail: 'guest@example.com',
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should pass when a different guest email used the coupon', () => {
				const coupon = createCoupon({
					usage_limit_per_user: 1,
					used_by: ['someone-else@example.com'],
				});
				const context = createContext({
					customerId: null,
					customerEmail: 'guest@example.com',
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should ignore the billing email once a customer ID is present', () => {
				const coupon = createCoupon({
					usage_limit_per_user: 1,
					used_by: ['guest@example.com'],
				});
				// A logged-in customer is identified by ID only — WooCommerce records
				// their usage as the ID, so an email match here would be a false reject.
				const context = createContext({
					customerId: 42,
					customerEmail: 'guest@example.com',
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should handle numeric IDs in used_by alongside string customerId comparison', () => {
				const coupon = createCoupon({
					usage_limit_per_user: 1,
					used_by: [42],
				});
				const context = createContext({ customerId: 42 });

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(false);
				expect(result).toEqual({
					valid: false,
					rejection: { code: 'usage_limit_reached_for_customer' },
				});
			});
		});

		// ---------------------------------------------------------------
		// Minimum amount
		// ---------------------------------------------------------------
		describe('minimum amount check', () => {
			it('should pass when no minimum is set', () => {
				const coupon = createCoupon({ minimum_amount: '' });
				const result = validateCoupon(coupon, createContext({ cartSubtotal: 1 }));
				expect(result.valid).toBe(true);
			});

			it('should pass when minimum_amount is "0"', () => {
				const coupon = createCoupon({ minimum_amount: '0' });
				const result = validateCoupon(coupon, createContext({ cartSubtotal: 1 }));
				expect(result.valid).toBe(true);
			});

			it('should pass when cart subtotal meets the minimum', () => {
				const coupon = createCoupon({ minimum_amount: '50' });
				const result = validateCoupon(coupon, createContext({ cartSubtotal: 50 }));
				expect(result.valid).toBe(true);
			});

			it('should pass when cart subtotal exceeds the minimum', () => {
				const coupon = createCoupon({ minimum_amount: '50' });
				const result = validateCoupon(coupon, createContext({ cartSubtotal: 100 }));
				expect(result.valid).toBe(true);
			});

			it('should fail when cart subtotal is below the minimum', () => {
				const coupon = createCoupon({ minimum_amount: '50' });
				const result = validateCoupon(coupon, createContext({ cartSubtotal: 30 }));
				expect(result.valid).toBe(false);
				expect(result).toEqual({
					valid: false,
					rejection: { code: 'minimum_spend_not_met', params: { amount: '50' } },
				});
			});
		});

		// ---------------------------------------------------------------
		// Maximum amount
		// ---------------------------------------------------------------
		describe('maximum amount check', () => {
			it('should pass when no maximum is set', () => {
				const coupon = createCoupon({ maximum_amount: '' });
				const result = validateCoupon(coupon, createContext({ cartSubtotal: 99999 }));
				expect(result.valid).toBe(true);
			});

			it('should pass when maximum_amount is "0"', () => {
				const coupon = createCoupon({ maximum_amount: '0' });
				const result = validateCoupon(coupon, createContext({ cartSubtotal: 99999 }));
				expect(result.valid).toBe(true);
			});

			it('should pass when cart subtotal equals the maximum', () => {
				const coupon = createCoupon({ maximum_amount: '200' });
				const result = validateCoupon(coupon, createContext({ cartSubtotal: 200 }));
				expect(result.valid).toBe(true);
			});

			it('should pass when cart subtotal is below the maximum', () => {
				const coupon = createCoupon({ maximum_amount: '200' });
				const result = validateCoupon(coupon, createContext({ cartSubtotal: 100 }));
				expect(result.valid).toBe(true);
			});

			it('should fail when cart subtotal exceeds the maximum', () => {
				const coupon = createCoupon({ maximum_amount: '200' });
				const result = validateCoupon(coupon, createContext({ cartSubtotal: 250 }));
				expect(result.valid).toBe(false);
				expect(result).toEqual({
					valid: false,
					rejection: { code: 'maximum_spend_exceeded', params: { amount: '200' } },
				});
			});

			it('should count returned lines that stand at 0 at their own price, for the maximum only', () => {
				const context = createContext({ cartSubtotal: 244.96, zeroedReturns: -236.48 });
				const check = (limits: Record<string, string>) =>
					validateCoupon(createCoupon(limits), context);
				expect(check({ maximum_amount: '8.47' })).toEqual({
					valid: false,
					rejection: { code: 'maximum_spend_exceeded', params: { amount: '8.47' } },
				});
				expect(check({ minimum_amount: '100' })).toEqual({ valid: true });
				expect(check({ maximum_amount: '8.48' })).toEqual({ valid: true });
			});
		});

		// ---------------------------------------------------------------
		// Individual use
		// ---------------------------------------------------------------
		describe('individual use check', () => {
			it('should pass when individual_use is false and other coupons exist', () => {
				const coupon = createCoupon({ individual_use: false });
				const context = createContext({ appliedCoupons: ['OTHER'] });

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should pass when individual_use is true and no other coupons exist', () => {
				const coupon = createCoupon({ individual_use: true });
				const context = createContext({ appliedCoupons: [] });

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should fail when individual_use is true and other coupons are applied', () => {
				const coupon = createCoupon({ code: 'SOLO', individual_use: true });
				const context = createContext({ appliedCoupons: ['FIRST'] });

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(false);
				expect(result).toEqual({
					valid: false,
					rejection: { code: 'individual_use', params: { code: 'SOLO' } },
				});
			});

			it('should fail when an already-applied coupon has individual_use (reverse check)', () => {
				const coupon = createCoupon({ code: 'BONUS', individual_use: false });
				const context = createContext({
					appliedCoupons: ['SOLO'],
					appliedCouponsWithIndividualUse: ['SOLO'],
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(false);
				expect(result).toEqual({
					valid: false,
					rejection: { code: 'individual_use_conflict', params: { code: 'SOLO' } },
				});
			});

			it('should pass when appliedCouponsWithIndividualUse is empty', () => {
				const coupon = createCoupon({ code: 'BONUS', individual_use: false });
				const context = createContext({
					appliedCoupons: ['OTHER'],
					appliedCouponsWithIndividualUse: [],
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should pass when appliedCouponsWithIndividualUse is not provided', () => {
				const coupon = createCoupon({ code: 'BONUS', individual_use: false });
				const context = createContext({ appliedCoupons: ['OTHER'] });
				// appliedCouponsWithIndividualUse defaults to undefined

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});
		});

		// ---------------------------------------------------------------
		// Email restrictions
		// ---------------------------------------------------------------
		describe('email restriction check', () => {
			it('should pass when no email restrictions are set', () => {
				const coupon = createCoupon({ email_restrictions: [] });
				const result = validateCoupon(coupon, createContext());
				expect(result.valid).toBe(true);
			});

			it('should pass when customer email matches exactly', () => {
				const coupon = createCoupon({
					email_restrictions: ['test@example.com'],
				});
				const context = createContext({ customerEmail: 'test@example.com' });

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should pass with case-insensitive email match', () => {
				const coupon = createCoupon({
					email_restrictions: ['Test@Example.COM'],
				});
				const context = createContext({ customerEmail: 'test@example.com' });

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should pass with wildcard domain match', () => {
				const coupon = createCoupon({ email_restrictions: ['*@example.com'] });
				const context = createContext({ customerEmail: 'anyone@example.com' });

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should pass when one of several restrictions matches', () => {
				const coupon = createCoupon({
					email_restrictions: ['vip@store.com', '*@example.com'],
				});
				const context = createContext({ customerEmail: 'test@example.com' });

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should fail when email does not match any restriction', () => {
				const coupon = createCoupon({ email_restrictions: ['vip@store.com'] });
				const context = createContext({ customerEmail: 'test@example.com' });

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(false);
				expect(result).toEqual({ valid: false, rejection: { code: 'email_not_allowed' } });
			});

			it('should fail when wildcard domain does not match', () => {
				const coupon = createCoupon({ email_restrictions: ['*@store.com'] });
				const context = createContext({ customerEmail: 'test@example.com' });

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(false);
				expect(result).toEqual({ valid: false, rejection: { code: 'email_not_allowed' } });
			});

			it('should reject email-restricted coupon when no customer email is on the order', () => {
				const coupon = createCoupon({ email_restrictions: ['vip@store.com'] });
				const context = createContext({ customerEmail: '' });

				// Without an email we cannot validate against restrictions, so reject
				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(false);
				expect(result).toEqual({ valid: false, rejection: { code: 'email_required' } });
			});
		});

		// ---------------------------------------------------------------
		// Exclude sale items
		// ---------------------------------------------------------------
		describe('exclude sale items check', () => {
			it('should pass when exclude_sale_items is false', () => {
				const coupon = createCoupon({ exclude_sale_items: false });
				const context = createContext({
					lineItems: [createItem({ on_sale: true })],
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should pass when no items are on sale', () => {
				const coupon = createCoupon({ exclude_sale_items: true });
				const context = createContext({
					lineItems: [
						createItem({ product_id: 1, on_sale: false }),
						createItem({ product_id: 2, on_sale: false }),
					],
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should fail when all items are on sale and exclude_sale_items is true', () => {
				const coupon = createCoupon({ exclude_sale_items: true });
				const context = createContext({
					lineItems: [
						createItem({ product_id: 1, on_sale: true }),
						createItem({ product_id: 2, on_sale: true }),
					],
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(false);
				expect(result).toEqual({ valid: false, rejection: { code: 'not_applicable_to_cart' } });
			});

			it('should pass when some items are on sale but others are not', () => {
				const coupon = createCoupon({ exclude_sale_items: true });
				const context = createContext({
					lineItems: [
						createItem({ product_id: 1, on_sale: true }),
						createItem({ product_id: 2, on_sale: false }),
					],
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should REJECT fixed_cart coupon when any item is on sale and exclude_sale_items is true', () => {
				const coupon = createCoupon({
					discount_type: 'fixed_cart',
					exclude_sale_items: true,
				});
				const context = createContext({
					lineItems: [
						createItem({ product_id: 1, on_sale: true }),
						createItem({ product_id: 2, on_sale: false }),
					],
				});

				// WooCommerce: fixed_cart + exclude_sale_items rejects the ENTIRE coupon
				// when ANY sale item is in the cart (unlike percent/fixed_product which just skip sale items)
				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(false);
				expect(result).toEqual({ valid: false, rejection: { code: 'not_applicable_to_cart' } });
			});

			it('should ACCEPT fixed_product coupon when some items are on sale and exclude_sale_items is true', () => {
				const coupon = createCoupon({
					discount_type: 'fixed_product',
					exclude_sale_items: true,
				});
				const context = createContext({
					lineItems: [
						createItem({ product_id: 1, on_sale: true }),
						createItem({ product_id: 2, on_sale: false }),
					],
				});

				// fixed_product just skips sale items, coupon remains valid
				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should ACCEPT percent coupon when some items are on sale and exclude_sale_items is true', () => {
				const coupon = createCoupon({
					discount_type: 'percent',
					exclude_sale_items: true,
				});
				const context = createContext({
					lineItems: [
						createItem({ product_id: 1, on_sale: true }),
						createItem({ product_id: 2, on_sale: false }),
					],
				});

				// percent just skips sale items, coupon remains valid
				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});
		});

		// ---------------------------------------------------------------
		// Product / category restrictions
		// ---------------------------------------------------------------
		describe('product and category restriction checks', () => {
			it('should pass with no product or category restrictions', () => {
				const coupon = createCoupon();
				const result = validateCoupon(coupon, createContext());
				expect(result.valid).toBe(true);
			});

			it('should pass when a product matches product_ids', () => {
				const coupon = createCoupon({ product_ids: [1] });
				const context = createContext({
					lineItems: [createItem({ product_id: 1 }), createItem({ product_id: 2 })],
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should fail when no products match product_ids', () => {
				const coupon = createCoupon({ product_ids: [99] });
				const context = createContext({
					lineItems: [createItem({ product_id: 1 }), createItem({ product_id: 2 })],
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(false);
				expect(result).toEqual({ valid: false, rejection: { code: 'not_applicable_to_cart' } });
			});

			it('should fail when all items are in excluded_product_ids', () => {
				const coupon = createCoupon({ excluded_product_ids: [1, 2] });
				const context = createContext({
					lineItems: [createItem({ product_id: 1 }), createItem({ product_id: 2 })],
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(false);
				expect(result).toEqual({ valid: false, rejection: { code: 'not_applicable_to_cart' } });
			});

			it('should pass when some items are excluded but others are eligible', () => {
				const coupon = createCoupon({ excluded_product_ids: [1] });
				const context = createContext({
					lineItems: [createItem({ product_id: 1 }), createItem({ product_id: 2 })],
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should pass when items match a required category', () => {
				const coupon = createCoupon({ product_categories: [100] });
				const context = createContext({
					lineItems: [createItem({ categories: [{ id: 100 }] })],
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			it('should fail when no items match required categories', () => {
				const coupon = createCoupon({ product_categories: [999] });
				const context = createContext({
					lineItems: [createItem({ categories: [{ id: 100 }] })],
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(false);
				expect(result).toEqual({ valid: false, rejection: { code: 'not_applicable_to_cart' } });
			});

			it('should fail when all items belong to excluded categories', () => {
				const coupon = createCoupon({ excluded_product_categories: [100] });
				const context = createContext({
					lineItems: [
						createItem({ categories: [{ id: 100 }] }),
						createItem({ categories: [{ id: 100 }] }),
					],
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(false);
				expect(result).toEqual({ valid: false, rejection: { code: 'not_applicable_to_cart' } });
			});

			it('should pass when some items are in excluded categories but others are not', () => {
				const coupon = createCoupon({ excluded_product_categories: [100] });
				const context = createContext({
					lineItems: [
						createItem({ categories: [{ id: 100 }] }),
						createItem({ categories: [{ id: 200 }] }),
					],
				});

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});

			const line = (product_id: number, id: number, on_sale = false, quantity = 1) =>
				createItem({ product_id, categories: [{ id }], on_sale, quantity });
			const [one, two] = [line(1, 200), line(2, 100)];
			const no = { valid: false, rejection: { code: 'not_applicable_to_cart' } };
			it.each([
				[[line(1, 100)], {}, [true, true, true]],
				[[one, two], {}, [true, true, true]],
				[[one], {}, [false, false, false]],
				[[two], {}, [false, false, false]],
				[[one, two, line(3, 200)], { excluded_product_ids: [3] }, [true, true, false]],
				[[one, two, line(3, 300)], { excluded_product_categories: [300] }, [true, true, false]],
				[[one, line(2, 100, true)], { exclude_sale_items: true }, [false, false, false]],
				[[line(1, 200, true), two], { exclude_sale_items: true }, [true, true, false]],
				[[line(1, 200, false, -1), two], {}, [true, true, true]],
			])('a product list and a category list, cart %#', (lineItems, extra, valid) => {
				const coupon = { product_ids: [1], product_categories: [100], ...extra };
				const results = ['percent', 'fixed_product', 'fixed_cart'].map((discount_type) =>
					validateCoupon(createCoupon({ ...coupon, discount_type }), createContext({ lineItems }))
				);
				expect(results).toEqual(valid.map((yes) => (yes ? { valid: true } : no)));
			});
		});

		// ---------------------------------------------------------------
		// Valid coupon (happy path)
		// ---------------------------------------------------------------
		describe('valid coupon', () => {
			it('should return valid: true with no rejection for a fully valid coupon', () => {
				const coupon = createCoupon();
				const result = validateCoupon(coupon, createContext());

				expect(result).toEqual({ valid: true });
				if (!result.valid) {
					throw new Error('Expected valid coupon');
				}
			});

			it('should return valid: true for a coupon with future expiry and under limits', () => {
				const future = new Date(FIXED_NOW + 86_400_000).toISOString();
				const coupon = createCoupon({
					date_expires_gmt: future,
					usage_limit: 100,
					usage_count: 5,
					minimum_amount: '10',
					maximum_amount: '500',
				});
				const context = createContext({ cartSubtotal: 200 });

				const result = validateCoupon(coupon, context);
				expect(result.valid).toBe(true);
			});
		});
	});
});
