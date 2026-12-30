import {
	addNumberPrecision,
	removeNumberPrecision,
	roundDiscount,
	roundHalfUp,
} from '../money/precision';
import { getEligibleItems } from './helpers';

import type { CouponLineItem } from './helpers';

export interface CouponDiscountConfig {
	discount_type: 'percent' | 'fixed_cart' | 'fixed_product';
	amount: string;
	limit_usage_to_x_items: number | null;
	product_ids: number[];
	excluded_product_ids: number[];
	product_categories: number[];
	excluded_product_categories: number[];
	exclude_sale_items: boolean;
}

export interface PerItemDiscount {
	product_id: number;
	discount: number;
	/** Stable index into the source line-items array for per-line matching */
	lineIndex?: number;
}

export interface DiscountResult {
	totalDiscount: number;
	perItem: PerItemDiscount[];
	/** Cents left per lineIndex after this coupon, not rounded: the next coupon's `remaining` */
	remaining?: ReadonlyMap<number, number>;
}

/** A line while a coupon works through it; every amount is in cents. */
interface DiscountLine {
	item: CouponLineItem;
	/** The full line, never lowered by an earlier coupon */
	cents: number;
	/** What the earlier coupons left of it */
	open: number;
	/** What this coupon takes */
	given: number;
}

/**
 * Calculates coupon discount amounts for the three WooCommerce discount types:
 * - percent: percentage off each eligible item
 * - fixed_cart: fixed amount distributed proportionally across eligible items
 * - fixed_product: fixed amount per unit of each eligible item
 *
 * All calculations take the steps of WooCommerce's WC_Discounts class, in cents.
 *
 * @param dp - Price decimal places (wc_get_price_decimals), default 2
 * @param remaining - Cents left per lineIndex; a line not in the map has its `cents`, else price * quantity
 * @param sequential - Coupons apply one after another: a percentage is of what is left
 */
export function calculateCouponDiscount(
	config: CouponDiscountConfig,
	lineItems: CouponLineItem[],
	dp = 2,
	remaining?: ReadonlyMap<number, number>,
	sequential = false
): DiscountResult {
	// WC: WC_Discounts::get_items_to_apply_coupon skips `0 >= $item->quantity`, so a returned
	// line (a negative quantity) is never discounted, counted toward a unit limit or given a
	// share of a fixed cart amount. Validation (minimum spend included) still sees every line.
	const items = lineItems.filter((item) => item.quantity > 0);
	const amount = parseFloat(config.amount) || 0;
	const limit = config.limit_usage_to_x_items;
	if (amount === 0 || items.length === 0) {
		return { totalDiscount: 0, perItem: [] };
	}

	// WooCommerce: fixed_cart + exclude_sale_items rejects the entire coupon
	// when ANY sale item is in the cart. This must be enforced here (not only
	// in validateCoupon) because recalculation can run without re-validation
	// when cart items change after the coupon has been applied.
	if (
		config.discount_type === 'fixed_cart' &&
		config.exclude_sale_items &&
		lineItems.some((item) => item.on_sale)
	) {
		return { totalDiscount: 0, perItem: [] };
	}

	// WC validates products and categories on every line, a returned one included.
	const eligible = getEligibleItems(lineItems, {
		product_ids: config.product_ids,
		excluded_product_ids: config.excluded_product_ids,
		product_categories: config.product_categories,
		excluded_product_categories: config.excluded_product_categories,
		exclude_sale_items: config.exclude_sale_items,
	});

	if (eligible.length === 0) {
		return { totalDiscount: 0, perItem: [] };
	}

	// WC: fixed_cart distributes across ALL items, not just category-eligible ones.
	// product_categories/product_ids restrictions only affect validation (the
	// eligible.length === 0 early return above), not which items receive the discount.
	// This matches WC_Discounts::get_items_to_apply_coupon() where is_valid_for_cart()
	// returns true for fixed_cart, bypassing per-item product checks.
	const receiving =
		config.discount_type === 'fixed_cart' ? items : eligible.filter((item) => item.quantity > 0);
	const lines = receiving
		.map((item): DiscountLine => {
			const cents = item.cents ?? addNumberPrecision(item.price * item.quantity, dp);
			return { item, cents, open: remaining?.get(item.lineIndex ?? -1) ?? cents, given: 0 };
		})
		.filter((line) => left(line) > 0);
	const ranked = [...lines].sort((a, b) => rank(b) - rank(a));

	switch (config.discount_type) {
		case 'percent':
			givePercent(ranked, amount, limit, sequential);
			break;
		case 'fixed_cart':
			giveFixedCart(ranked, addNumberPrecision(amount, dp), limit);
			break;
		case 'fixed_product':
			giveFixedProduct(ranked, addNumberPrecision(amount, dp), limit);
			break;
	}

	const perItem = lines
		.filter((line) => line.given > 0)
		.map(({ item, given }) => ({
			product_id: item.product_id,
			discount: removeNumberPrecision(given, dp),
			lineIndex: item.lineIndex,
		}));
	const nextRemaining = new Map(remaining);
	for (const { item, open, given } of lines) {
		if (item.lineIndex != null) nextRemaining.set(item.lineIndex, open - given);
	}

	return {
		totalDiscount: roundDiscount(
			perItem.reduce((sum, { discount }) => sum + discount, 0),
			dp
		),
		perItem,
		remaining: nextRemaining,
	};
}

/** WC: NumberUtil::round rounds to 6 decimals before any other cut: 1606.4999999999998 is 1606.5. */
const normalized = (cents: number) => roundHalfUp(cents, 6);

/** WC: sort_by_price. A line of 1 or less ranks by its total, any other by its unit price. */
const rank = ({ item, cents }: DiscountLine) => (item.quantity > 1 ? cents / item.quantity : cents);

/**
 * WC: get_discounted_price_in_cents
 *
 * WC drops the sign (absint): a line with half a cent too much taken has 1 cent left.
 */
const left = ({ open, given }: DiscountLine) => Math.abs(roundHalfUp(normalized(open - given), 0));

/** The units a coupon takes of each line; a part quantity counts as itself. 0 is no limit. */
function takeUnits(lines: DiscountLine[], limit: number | null) {
	let applied = 0;
	return lines.map((line) => {
		const { quantity } = line.item;
		const units = limit ? Math.max(0, Math.min(limit - applied, quantity)) : quantity;
		applied += units;
		return { line, units };
	});
}

/** WC: apply_coupon_percent */
function givePercent(
	lines: DiscountLine[],
	percent: number,
	limit: number | null,
	sequential: boolean
): void {
	let base = 0;
	let given = 0;
	for (const { line, units } of takeUnits(lines, limit)) {
		const available = left(line);
		const full = sequential ? available : roundHalfUp(normalized(line.cents), 0);
		const lineBase = (full / line.item.quantity) * units;
		const discount = Math.min(Math.floor(lineBase * (percent / 100)), available);
		line.given += discount;
		base += lineBase;
		given += discount;
	}
	giveSingleCents(lines, roundDiscount(normalized(base * (percent / 100)), 0) - given);
}

/** WC: apply_coupon_fixed_product. Returns the cents given. */
function giveFixedProduct(lines: DiscountLine[], amount: number, limit: number | null): number {
	let given = 0;
	for (const { line, units } of takeUnits(lines, limit)) {
		const perUnit = limit ? Math.min(amount, line.cents / line.item.quantity) : amount;
		const discount = Math.min(perUnit * units, left(line));
		line.given += discount;
		given += discount;
	}
	return given;
}

/** WC: apply_coupon_fixed_cart. What was not given goes round again, with the item limit afresh. */
function giveFixedCart(lines: DiscountLine[], amount: number, limit: number | null): void {
	const priced = lines.filter((line) => left(line) > 0);
	if (priced.length === 0) return;
	const perUnit = Math.floor(amount / priced.reduce((sum, { item }) => sum + item.quantity, 0));
	if (perUnit === 0) {
		giveSingleCents(priced, amount);
		return;
	}
	const given = giveFixedProduct(priced, perUnit, limit);
	if (given > 0 && given < amount) giveFixedCart(priced, amount - given, limit);
}

/** WC: apply_coupon_remainder. One pass, a cent per unit; a part unit takes a whole cent. */
function giveSingleCents(lines: DiscountLine[], amount: number): void {
	let given = 0;
	for (const line of lines) {
		for (let unit = 0; unit < Math.ceil(line.item.quantity); unit++) {
			if (given >= amount) return;
			const discount = Math.min(left(line), 1);
			line.given += discount;
			given += discount;
		}
	}
}
