import { addNumberPrecision, removeNumberPrecision, roundDiscount } from '../money/precision';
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
}

/**
 * Calculates coupon discount amounts for the three WooCommerce discount types:
 * - percent: percentage off each eligible item
 * - fixed_cart: fixed amount distributed proportionally across eligible items
 * - fixed_product: fixed amount per unit of each eligible item
 *
 * All calculations use cent-precision math with Math.floor() and penny distribution
 * to match WooCommerce's WC_Discounts class exactly.
 *
 * @param dp - Price decimal places (wc_get_price_decimals), default 2
 * @param remaining - Money left per lineIndex; a line not in the map has price * quantity left
 */
export function calculateCouponDiscount(
	config: CouponDiscountConfig,
	lineItems: CouponLineItem[],
	dp = 2,
	remaining?: ReadonlyMap<number, number>
): DiscountResult {
	// WC: WC_Discounts::get_items_to_apply_coupon skips `0 >= $item->quantity`, so a returned
	// line (a negative quantity) is never discounted, counted toward a unit limit or given a
	// share of a fixed cart amount. Validation (minimum spend included) still sees every line.
	const items = lineItems.filter((item) => item.quantity > 0);
	const amount = parseFloat(config.amount) || 0;
	const limit = config.limit_usage_to_x_items;
	const leftCents = (item: CouponLineItem) =>
		addNumberPrecision(remaining?.get(item.lineIndex ?? -1) ?? item.price * item.quantity, dp);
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

	const eligible = getEligibleItems(items, {
		product_ids: config.product_ids,
		excluded_product_ids: config.excluded_product_ids,
		product_categories: config.product_categories,
		excluded_product_categories: config.excluded_product_categories,
		exclude_sale_items: config.exclude_sale_items,
	});
	// WC skips a line whose remaining price rounds to 0 cents; it still counts as eligible below.
	const targets = eligible.filter((item) => leftCents(item) >= 0.5);

	if (eligible.length === 0) {
		return { totalDiscount: 0, perItem: [] };
	}

	switch (config.discount_type) {
		case 'percent':
			return calculatePercentDiscount(amount, targets, limit, leftCents, dp);
		case 'fixed_cart':
			// WC: fixed_cart distributes across ALL items, not just category-eligible ones.
			// product_categories/product_ids restrictions only affect validation (the
			// eligible.length === 0 early return above), not which items receive the discount.
			// This matches WC_Discounts::get_items_to_apply_coupon() where is_valid_for_cart()
			// returns true for fixed_cart, bypassing per-item product checks.
			return calculateFixedCartDiscount(amount, items, leftCents, dp);
		case 'fixed_product':
			return calculateFixedProductDiscount(amount, targets, limit, leftCents, dp);
		default:
			return { totalDiscount: 0, perItem: [] };
	}
}

/**
 * Select the top N highest-priced units from the given items.
 * Expands each item into individual units, sorts by price descending,
 * takes the top N, and re-aggregates by item index (not product_id,
 * since multiple line items can share the same product_id).
 * Returns the original items unchanged when no limit applies.
 */
function selectTopPricedUnits(
	items: CouponLineItem[],
	limitToXItems: number | null
): CouponLineItem[] {
	if (limitToXItems === null || limitToXItems <= 0) {
		return items;
	}

	const expanded: { item: CouponLineItem; itemIndex: number }[] = [];
	items.forEach((item, itemIndex) => {
		for (let i = 0; i < item.quantity; i++) {
			expanded.push({ item, itemIndex });
		}
	});
	expanded.sort((a, b) => b.item.price - a.item.price);

	const quantityMap = new Map<number, number>();
	for (const { itemIndex } of expanded.slice(0, limitToXItems)) {
		quantityMap.set(itemIndex, (quantityMap.get(itemIndex) || 0) + 1);
	}

	return items.reduce<CouponLineItem[]>((acc, item, itemIndex) => {
		const qty = quantityMap.get(itemIndex);
		if (qty) acc.push({ ...item, quantity: qty });
		return acc;
	}, []);
}

/**
 * WC: WC_Discounts::apply_coupon_percent
 *
 * Percentage discount: shift to cents, floor() per-item, cap at what is left, then hand out the rest
 * 1 cent at a time to most-expensive items first.
 */
function calculatePercentDiscount(
	percent: number,
	items: CouponLineItem[],
	limitToXItems: number | null,
	leftCents: (item: CouponLineItem) => number,
	dp: number
): DiscountResult {
	const targetItems = selectTopPricedUnits(items, limitToXItems);

	// Compute per-item discount in cents using floor
	const itemDiscountsCents: { item: CouponLineItem; discountCents: number; index: number }[] = [];
	let totalDiscountCents = 0;

	for (let i = 0; i < targetItems.length; i++) {
		const item = targetItems[i];
		const itemTotalCents = addNumberPrecision(item.price * item.quantity, dp);
		const discountCents = Math.floor(itemTotalCents * (percent / 100));
		const cappedCents = Math.min(discountCents, leftCents(item));
		itemDiscountsCents.push({ item, discountCents: cappedCents, index: i });
		totalDiscountCents += cappedCents;
	}

	// Calculate exact total discount and distribute remainder
	const exactTotalCents = targetItems.reduce((sum, item) => {
		const itemTotalCents = addNumberPrecision(item.price * item.quantity, dp);
		return sum + itemTotalCents * (percent / 100);
	}, 0);
	const expectedTotalCents = roundDiscount(exactTotalCents, 0);

	applyCouponRemainder(itemDiscountsCents, expectedTotalCents - totalDiscountCents, leftCents);

	// Convert back from cents
	const perItem: PerItemDiscount[] = [];
	let totalDiscount = 0;
	for (const { item, discountCents } of itemDiscountsCents) {
		const discount = removeNumberPrecision(discountCents, dp);
		perItem.push({ product_id: item.product_id, discount, lineIndex: item.lineIndex });
		totalDiscount += discount;
	}

	return { totalDiscount: roundDiscount(totalDiscount, dp), perItem };
}

/**
 * WC: WC_Discounts::apply_coupon_fixed_cart
 *
 * Fixed cart discount: floor(amountInCents / itemCount) per item,
 * then distribute remainder via applyCouponRemainder.
 */
function calculateFixedCartDiscount(
	amount: number,
	items: CouponLineItem[],
	leftCents: (item: CouponLineItem) => number,
	dp: number
): DiscountResult {
	// WC filters out items with nothing left before counting (apply_coupon_fixed_cart)
	const discountableItems = items.filter((item) => leftCents(item) >= 0.5);
	if (discountableItems.length === 0) {
		return { totalDiscount: 0, perItem: [] };
	}

	// Not clipped to what is left on the cart: WC divides the full amount by the unit count
	const amountCents = addNumberPrecision(amount, dp);

	// Count total discountable units (WC: array_sum(wp_list_pluck($items_to_apply, 'quantity')))
	const totalItemCount = discountableItems.reduce((sum, item) => sum + item.quantity, 0);

	// Per-item discount = floor(amount in cents / total item count)
	const perItemCents = Math.floor(amountCents / totalItemCount);

	const itemDiscountsCents: { item: CouponLineItem; discountCents: number; index: number }[] = [];
	let totalDiscountCents = 0;

	for (let i = 0; i < discountableItems.length; i++) {
		const item = discountableItems[i];
		const discountCents = Math.min(perItemCents * item.quantity, leftCents(item));
		itemDiscountsCents.push({ item, discountCents, index: i });
		totalDiscountCents += discountCents;
	}

	// Distribute remainder
	applyCouponRemainder(itemDiscountsCents, amountCents - totalDiscountCents, leftCents, true);

	// Convert back from cents
	const perItem: PerItemDiscount[] = [];
	let totalDiscount = 0;
	for (const { item, discountCents } of itemDiscountsCents) {
		const discount = removeNumberPrecision(discountCents, dp);
		perItem.push({ product_id: item.product_id, discount, lineIndex: item.lineIndex });
		totalDiscount += discount;
	}

	return { totalDiscount: roundDiscount(totalDiscount, dp), perItem };
}

/**
 * WC: WC_Discounts::apply_coupon_fixed_product
 *
 * Fixed product discount: floor(perUnitInCents * qty) per line item up to what is left.
 */
function calculateFixedProductDiscount(
	amount: number,
	items: CouponLineItem[],
	limitToXItems: number | null,
	leftCents: (item: CouponLineItem) => number,
	dp: number
): DiscountResult {
	const targetItems = selectTopPricedUnits(items, limitToXItems);

	const amountCents = addNumberPrecision(amount, dp);

	const itemDiscountsCents: { item: CouponLineItem; discountCents: number }[] = [];

	for (let i = 0; i < targetItems.length; i++) {
		const item = targetItems[i];
		const itemPriceCents = addNumberPrecision(item.price, dp);
		const perUnitCents = Math.min(amountCents, itemPriceCents);
		const discountCents = Math.min(Math.floor(perUnitCents * item.quantity), leftCents(item));
		itemDiscountsCents.push({ item, discountCents });
	}

	// Convert back from cents
	const perItem: PerItemDiscount[] = [];
	let totalDiscount = 0;
	for (const { item, discountCents } of itemDiscountsCents) {
		const discount = removeNumberPrecision(discountCents, dp);
		perItem.push({ product_id: item.product_id, discount, lineIndex: item.lineIndex });
		totalDiscount += discount;
	}

	return { totalDiscount: roundDiscount(totalDiscount, dp), perItem };
}

/**
 * WC: WC_Discounts::apply_coupon_remainder
 *
 * After floor(), total discount may be less than the intended amount.
 * Distribute the remainder 1 cent at a time to the most expensive items first.
 *
 * One pass of a cent per unit, or with `repeat` (fixed cart) a pass for as long as a cent per
 * unit is left: when a cheap item is used up, the excess flows back to items with remaining
 * capacity. With less than a cent per unit left there is one last pass, and what the items
 * cannot take in it is lost. This mirrors WC's recursive apply_coupon_fixed_cart(), which
 * ends in apply_coupon_remainder().
 */
function applyCouponRemainder(
	itemDiscounts: { item: CouponLineItem; discountCents: number; index: number }[],
	remainderCents: number,
	leftCents: (item: CouponLineItem) => number,
	repeat = false
): void {
	if (remainderCents <= 0) return;

	let remaining = remainderCents;

	// Iterative redistribution: keep distributing until remainder = 0,
	// the last pass is done or no item can absorb more.
	while (remaining > 0) {
		// Filter to items with remaining capacity, sorted by price descending
		const withCapacity = [...itemDiscounts]
			.filter((entry) => entry.discountCents < leftCents(entry.item))
			.sort((a, b) => b.item.price - a.item.price);

		if (withCapacity.length === 0) break;

		const units = withCapacity.reduce((sum, entry) => sum + entry.item.quantity, 0);
		const lastPass = !repeat || remaining < units;
		let distributed = false;

		for (const entry of withCapacity) {
			const maxCents = leftCents(entry.item);
			const original = itemDiscounts.find((d) => d.index === entry.index);
			if (!original) continue;

			for (let unit = 0; unit < entry.item.quantity; unit++) {
				if (remaining <= 0) return;

				if (original.discountCents < maxCents) {
					const addCent = Math.min(1, remaining);
					original.discountCents = Math.min(original.discountCents + addCent, maxCents);
					remaining -= addCent;
					distributed = true;
				}

				if (remaining <= 0) return;
			}
		}

		// If a full pass distributed nothing, no item can absorb more
		if (lastPass || !distributed) break;
	}
}
