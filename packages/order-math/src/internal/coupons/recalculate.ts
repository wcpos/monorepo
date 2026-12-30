import round from 'lodash/round';

import { POS_META_KEYS } from '@wcpos/sync-core';

import {
	calculateCouponDiscount,
	type CouponDiscountConfig,
	type PerItemDiscount,
} from './discount';
import {
	calculateCouponDiscountTaxSplit,
	computeDiscountedLineItems,
	type CouponLineItem,
} from './helpers';
import { calculateTaxes } from '../money/calculate-taxes';
import { addNumberPrecision, getRoundingPrecision, roundHalfUp } from '../money/precision';
import { sumStoredLineTax } from '../money/sum-taxes';
import { anchoredUnitNet } from '../lines/anchor-net';
import { getLineItemTaxStatus, parsePosData } from '../lines/pos-data';
import { normalizeTaxClass } from '../tax-class';

import type { TaxStatus } from '../../retax-line';
import type { CouponLineInput as CouponLine, LineItemInput as LineItem } from '../../types';

export interface RecalculateInput {
	vatExempt?: boolean;
	taxStatusFor?: (line: LineItem) => TaxStatus | undefined;
	lineItems: LineItem[];
	couponLines: CouponLine[];
	/** Map of coupon code (lowercase) -> coupon config from RxDB */
	couponConfigs: Map<string, CouponDiscountConfig>;
	pricesIncludeTax: boolean;
	calcDiscountsSequentially: boolean;
	taxRates: {
		id: number;
		rate: string;
		compound: boolean;
		order: number;
		/** WooCommerce `tax_rate_priority` — decides compound sequencing (#1548). */
		priority?: number;
		class?: string;
	}[];
	/** Product categories by product_id for coupon restriction checks */
	productCategories: Map<number, { id: number }[]>;
	/** Whether to round tax at subtotal level (default false = round per-item) */
	taxRoundAtSubtotal?: boolean;
	/** Price decimal places (default 2) */
	dp?: number;
	/** The store calculates taxes (default true); with taxes off no line anchors (#4127). */
	calcTaxes?: boolean;
	keepReturned?: boolean; // leave returned lines negative instead of at 0 (#4472)
}

export interface RecalculateResult {
	lineItems: LineItem[];
	couponLines: CouponLine[];
}

// WC_Order_Item::calculate_taxes derives each rate from the final net total.
// WC_Order_Item_Product::set_taxes sums stored rates using the subtotal-rounding setting.
function rederiveOrderItemTaxes(
	items: LineItem[],
	taxRates: RecalculateInput['taxRates'],
	{
		pricesIncludeTax,
		taxRoundAtSubtotal,
		dp,
		statusOf,
	}: {
		pricesIncludeTax: boolean;
		taxRoundAtSubtotal: boolean;
		dp: number;
		statusOf: (line: LineItem) => TaxStatus;
	}
): LineItem[] {
	return items.map((item) => {
		if (statusOf(item) !== 'taxable') return item;
		const normalizedClass = normalizeTaxClass(item.tax_class);
		const itemRates = taxRates.filter((r) => normalizeTaxClass(r.class) === normalizedClass);
		if (itemRates.length === 0) return item;

		const perRate = calculateTaxes({
			amount: Number(item.total),
			rates: itemRates.map((r) => ({
				id: r.id,
				rate: r.rate,
				compound: r.compound,
				order: r.order,
				priority: r.priority,
			})),
			amountIncludesTax: false,
			dp,
			perRatePrecision: getRoundingPrecision(dp),
		}).taxes;
		const taxes = (item.taxes || []).map((tax) => {
			const matching = perRate.find((t) => t.id === tax.id);
			return matching ? { ...tax, total: String(matching.total) } : tax;
		});
		for (const tax of perRate) {
			if (!taxes.some((t) => t.id === tax.id)) {
				taxes.push({ id: tax.id, subtotal: '0', total: String(tax.total) });
			}
		}
		return {
			...item,
			taxes,
			total_tax: String(
				sumStoredLineTax(
					perRate.map((t) => t.total),
					dp,
					pricesIncludeTax,
					taxRoundAtSubtotal
				)
			),
		};
	});
}

/**
 * Round per-rate line taxes to the configured wire precision — ONCE, at the exit.
 *
 * Both halves matter and they pull against each other:
 *
 *  - WIDTH. These strings ship as `line_items[].taxes[]`. `String(n)` emits
 *    whatever the float prints — "0.0050015" (7dp) or "3.67647" (5dp) — and the
 *    divergence comparator forgives a one-microunit cross-engine tie only when
 *    BOTH sides were authored at exactly the store's rounding precision. A stray
 *    width turns a tie into a cashier-facing "your store changed this order's
 *    totals" banner on a correct sale (woocommerce-pos#1548).
 *
 *  - PRECISION. Rounding any EARLIER — in the reset below, or per rate as the
 *    coupon stage builds them — feeds already-rounded values into the next
 *    computation. That double rounding is the exact 1-microunit error this
 *    module was fixed to remove: a quantity-two compound line came out
 *    3.676470 against WooCommerce's 3.676471.
 *
 * Hence full precision all the way through, one half-up cut at the boundary.
 * Applied at BOTH exits — the no-coupon reset returns early.
 */
function serializeLineItemTaxes<T extends LineItem>(items: T[], roundingPrecision: number): T[] {
	return items.map((item) => {
		if (!Array.isArray(item.taxes)) return item;
		return {
			...item,
			taxes: item.taxes.map((tax) => {
				const widen = (value: unknown) => {
					const parsed =
						typeof value === 'number'
							? value
							: typeof value === 'string' && value.trim() !== ''
								? Number(value)
								: NaN;
					return Number.isFinite(parsed)
						? roundHalfUp(parsed, roundingPrecision).toFixed(roundingPrecision)
						: value;
				};
				return {
					...tax,
					...(tax.subtotal === '' || tax.subtotal == null ? {} : { subtotal: widen(tax.subtotal) }),
					...(tax.total == null ? {} : { total: widen(tax.total) }),
				};
			}),
		};
	});
}

/**
 * Determine whether a line item represents a POS-discounted (on sale) product
 * by comparing the POS price against the regular price in _woocommerce_pos_data.
 */
export function isLineItemOnSale(item: LineItem | null | undefined): boolean {
	if (!item) return false;
	const posData = parsePosData(item);
	if (posData?.price == null || posData.regular_price == null) return false;
	const price = parseFloat(String(posData.price));
	const regularPrice = parseFloat(String(posData.regular_price));
	if (!Number.isFinite(price) || !Number.isFinite(regularPrice) || regularPrice <= 0) return false;
	return price < regularPrice;
}

/**
 * Recalculate all coupon discounts from scratch, mirroring WooCommerce's
 * recalculate_coupons() in abstract-wc-order.php.
 *
 * Algorithm:
 * 1. Reset line item totals to subtotals (pre-coupon state)
 * 2. Build discount items on the line's net plus its tax, as the store has it
 * 3. Apply each coupon in order, capping by remaining item value
 * 4. Update line item totals and coupon line discount amounts
 */
export function recalculateCoupons(input: RecalculateInput): RecalculateResult {
	const {
		lineItems,
		couponLines,
		couponConfigs,
		taxRates,
		pricesIncludeTax,
		calcDiscountsSequentially,
		productCategories,
		taxRoundAtSubtotal = false,
		dp = 2,
		calcTaxes = true,
		keepReturned = false,
	} = input;

	const statusOf = (item: LineItem): TaxStatus =>
		(!item.meta_data?.some(({ key }) => key === POS_META_KEYS.posData)
			? input.taxStatusFor?.(item)
			: undefined) ?? getLineItemTaxStatus(item);
	const finish = (result: RecalculateResult): RecalculateResult =>
		input.vatExempt
			? {
					lineItems: result.lineItems.map((item) => ({
						...item,
						taxes: [],
						total_tax: '0',
						subtotal_tax: '0',
					})),
					couponLines: result.couponLines.map((cl) => ({ ...cl, discount_tax: '0' })),
				}
			: result;

	// Filter to active coupon lines (code is not null/undefined)
	const activeCouponLines = couponLines.filter(
		(cl): cl is CouponLine & { code: string } => cl.code != null
	);

	// Step 1: Reset — set total to POS price × qty, unless the line keeps a stored net that
	// neither its POS price nor its regular price gives (#4127: anchor, see anchoredUnitNet); that line takes the
	// standard reset, matching WC's recalculate_coupons() $item->set_total($item->get_subtotal()).
	const standardReset = (item: LineItem): LineItem => ({
		...item,
		total: item.subtotal,
		total_tax: item.subtotal_tax,
		taxes: (item.taxes || []).map((tax) => ({
			...tax,
			total: tax.subtotal ?? tax.total,
		})),
	});
	// Indices of the lines that took the anchored reset; step 2 bases their coupon on the stored money.
	const anchoredLines = new Set<number>();
	const resetItems = lineItems.map((item, index) => {
		const posData = parsePosData(item);

		const parsedPosPrice = posData?.price != null ? parseFloat(String(posData.price)) : NaN;
		if (Number.isFinite(parsedPosPrice)) {
			const qty = item.quantity ?? 1;
			const posTotal = parsedPosPrice * qty;

			// Non-taxable items (tax_status !== 'taxable') get no tax, matching WC.
			// For product line items tax_status lives in _woocommerce_pos_data, so
			// filtering by tax_class alone would wrongly tax a 'none' item that
			// happens to sit in the standard class — the very bug this guards against.
			const taxStatus = statusOf(item);

			// Determine which tax rates apply to this item's tax class
			const normalizedClass = normalizeTaxClass(item.tax_class);
			const itemRates =
				taxStatus === 'taxable'
					? taxRates.filter((r) => normalizeTaxClass(r.class) === normalizedClass)
					: [];

			// Use calculateTaxes for exact WC-matching decomposition.
			// This replaces the ratio shortcut which diverged from WC on compound rates.
			const taxResult = calculateTaxes({
				amount: posTotal,
				rates: itemRates.map((r) => ({
					id: r.id,
					rate: r.rate,
					compound: r.compound,
					order: r.order,
					// WC sorts compound rates by tax_rate_priority (#1548) — must survive this map.
					priority: r.priority,
				})),
				amountIncludesTax: pricesIncludeTax,
				dp,
			});

			const taxTotal = taxResult.total;
			const exTaxTotal = pricesIncludeTax ? posTotal - taxTotal : posTotal;
			// A legacy/server-shape line stores the regular price's net as its subtotal (pos_data only).
			const netsFromPrices = [exTaxTotal];
			const regularPrice =
				posData?.regular_price != null ? parseFloat(String(posData.regular_price)) : NaN;
			if (Number.isFinite(regularPrice) && regularPrice !== parsedPosPrice) {
				const regularTotal = regularPrice * qty;
				const regularTax = calculateTaxes({
					amount: regularTotal,
					rates: itemRates,
					amountIncludesTax: pricesIncludeTax,
					dp,
				});
				netsFromPrices.push(pricesIncludeTax ? regularTotal - regularTax.total : regularTotal);
			}
			if (
				anchoredUnitNet({
					pricesIncludeTax,
					calcTaxes,
					subtotal: item.subtotal,
					quantity: qty,
					netsFromPrices,
					dp,
				}) !== undefined
			) {
				// total = subtotal, as the server's set_total(get_subtotal()) (no subtotal filter in
				// woocommerce-pos a490fbc5): a legacy-shape line's POS discount is reset here, as there.
				anchoredLines.add(index);
				return standardReset(item);
			}
			// The store starts from the net it holds: a millionth beside the price's can move a cent (#4472).
			const stored = parseFloat(String(item.subtotal));
			const tolerance = Math.pow(10, 1 - getRoundingPrecision(dp));
			const kept = stored > 0 && Math.abs(stored - exTaxTotal) <= tolerance;

			// The subtotal of a returned line is 0 here when step 4 zeroed it under a coupon.
			const wasZeroed = exTaxTotal < 0 && parseFloat(String(item.subtotal)) === 0;
			const total = String(kept ? stored : round(exTaxTotal, 6));
			const total_tax = String(round(taxTotal, 6));

			// Per-rate taxes from calculateTaxes (already decomposed correctly)
			const taxes = taxResult.taxes.map((tax) => {
				const origTax = (item.taxes || []).find((t) => t.id === tax.id);
				return {
					...(origTax || { id: tax.id }),
					subtotal: (wasZeroed ? undefined : origTax?.subtotal) ?? String(tax.total),
					total: String(tax.total),
				};
			});

			return {
				...item,
				...(wasZeroed ? { subtotal: total, subtotal_tax: total_tax } : {}),
				total,
				total_tax,
				taxes,
			};
		}

		// No POS data — standard reset (total = subtotal)
		return standardReset(item);
	});

	// If no active coupons, return reset items
	if (activeCouponLines.length === 0) {
		return finish({
			lineItems: serializeLineItemTaxes(resetItems, getRoundingPrecision(dp)),
			couponLines,
		});
	}

	// Step 2: Build CouponLineItems on the amount the store has for the line.
	//
	// WC_Discounts::set_items_from_order() uses get_subtotal() + get_subtotal_tax(): the net at
	// 6 decimals plus the tax worked out from that net, not price x quantity. Half a cent of
	// difference moves a whole coupon round (#4472). The tax is taken out of the discounts later.
	// Net and tax go into cents apart, as there: which line comes first can hang on the last digit.
	const buildCouponLineItems = (items: typeof resetItems): CouponLineItem[] =>
		items
			.map((item, lineIndex) => ({ item, lineIndex }))
			.filter(({ item }) => item.product_id != null)
			.map(({ item, lineIndex }) => {
				const qty = item.quantity ?? 1;
				const posData = parsePosData(item);

				// Prices with tax: net + its tax, as the store. An anchored line (#4127) keeps its
				// stored money, which is what the server bases the coupon on.
				let net: number;
				let tax = 0;
				const posPriceParsed = posData?.price != null ? parseFloat(String(posData.price)) : NaN;
				if (!anchoredLines.has(lineIndex) && Number.isFinite(posPriceParsed)) {
					const taxes = (item.taxes || []).map((tax) => Number(tax.total));
					net = Number(item.total);
					if (pricesIncludeTax) tax = sumStoredLineTax(taxes, dp, true, taxRoundAtSubtotal);
				} else {
					net = parseFloat(item.subtotal || '0');
					if (pricesIncludeTax) tax = parseFloat(item.subtotal_tax || '0');
				}

				return {
					lineIndex,
					product_id: item.product_id!,
					quantity: qty,
					price: qty > 0 ? (net + tax) / qty : 0,
					cents: addNumberPrecision(net, dp) + addNumberPrecision(tax, dp),
					subtotal: item.subtotal || '0',
					total: item.total || '0',
					categories: productCategories.get(item.product_id!) || [],
					on_sale: isLineItemOnSale(item),
				};
			});

	// Step 3: Apply each coupon in order
	const allPerItemDiscounts: PerItemDiscount[][] = [];
	const taxOptions = { pricesIncludeTax, taxRoundAtSubtotal, dp, statusOf };
	// The reset took the tax out of the gross price; the store works it out from the net.
	const currentItems = buildCouponLineItems(
		pricesIncludeTax ? rederiveOrderItemTaxes(resetItems, taxRates, taxOptions) : resetItems
	);

	// Track the cents left per line item after the coupons so far.
	// WC's WC_Discounts::get_discounted_price_in_cents() caps each coupon's
	// actual allocation by the remaining item value after prior coupons,
	// regardless of sequential mode.
	let remaining: ReadonlyMap<number, number> | undefined;

	const updatedCouponLines = activeCouponLines.map((cl) => {
		const config = couponConfigs.get(cl.code.toLowerCase());
		if (!config) {
			return {
				...cl,
				discount: '0',
				discount_tax: '0',
			};
		}

		const discountResult = calculateCouponDiscount(
			config,
			currentItems,
			dp,
			remaining,
			calcDiscountsSequentially
		);
		remaining = discountResult.remaining ?? remaining;

		allPerItemDiscounts.push(discountResult.perItem);

		const { discount, discount_tax } = calculateCouponDiscountTaxSplit(
			// WC calculates coupon-line tax from discounts in the store's price basis.
			discountResult.perItem,
			resetItems,
			taxRates,
			{ pricesIncludeTax, taxRoundAtSubtotal, dp, statusOf }
		);

		return { ...cl, discount, discount_tax };
	});

	// WC set_item_discount_amounts takes the tax out of each item's discount ONCE, from
	// get_discounts_by_item(): every coupon's inclusive amount for that item, added up
	// first. Extracting per coupon rounds each coupon's tax on its own, and the ex-tax
	// parts can land a line 1 µ off WooCommerce — 7.999999 where it stores 8 (#2593).
	const toExTaxLineDiscounts = (entries: PerItemDiscount[]): PerItemDiscount[] => {
		const byLine = new Map<string, PerItemDiscount>();
		for (const entry of entries) {
			// Same keys computeDiscountedLineItems matches on: the line, or the product without one.
			const key =
				entry.lineIndex != null ? `line:${entry.lineIndex}` : `product:${entry.product_id}`;
			const sum = byLine.get(key);
			byLine.set(key, { ...entry, discount: (sum?.discount ?? 0) + entry.discount });
		}
		// Convert inclusive discounts to ex-tax using calculateTaxes for exact
		// WC-matching compound rate decomposition (replaces ratio shortcut).
		return [...byLine.values()].map((entry) => {
			if (entry.discount <= 0) return entry;
			const li =
				entry.lineIndex != null
					? resetItems[entry.lineIndex]
					: resetItems.find((item) => item.product_id === entry.product_id);
			if (!li) return entry;

			// Non-taxable items carry no embedded tax, so the inclusive
			// discount is already ex-tax — skip extraction.
			if (statusOf(li) !== 'taxable') return entry;

			// Get the applicable tax rates for this item's tax class
			const itemTaxClass = normalizeTaxClass(li.tax_class);
			const itemRates = taxRates.filter((r) => normalizeTaxClass(r.class) === itemTaxClass);
			if (itemRates.length === 0) return entry;

			// Decompose the inclusive discount into tax + ex-tax using WC's algorithm
			const taxResult = calculateTaxes({
				amount: entry.discount,
				rates: itemRates.map((r) => ({
					id: r.id,
					rate: r.rate,
					compound: r.compound,
					order: r.order,
					// WC sorts compound rates by tax_rate_priority (#1548) — must survive this map.
					priority: r.priority,
				})),
				amountIncludesTax: true,
				dp,
				// WC set_item_discount_amounts → WC_Tax::calc_inclusive_tax rounds each
				// rate with WC_Tax::round at wc_get_rounding_precision().
				perRatePrecision: getRoundingPrecision(dp),
			});
			const exTaxDiscount = entry.discount - taxResult.total;
			return { ...entry, discount: round(exTaxDiscount, 6) };
		});
	};

	// Step 4: Apply all discounts to line items
	const discountedLineItems = computeDiscountedLineItems(
		resetItems,
		pricesIncludeTax ? [toExTaxLineDiscounts(allPerItemDiscounts.flat())] : allPerItemDiscounts,
		getRoundingPrecision(dp)
	);
	// WC set_item_discount_amounts runs over every line, covered by the coupon or not:
	// set_total(max(0, total - discount)) makes a returned line's total 0, and set_total lowers
	// the subtotal with it ("Subtotal cannot be less than total").
	const flooredLineItems = discountedLineItems.map((item) =>
		!keepReturned && item.product_id != null && parseFloat(String(item.total)) < 0
			? {
					...item,
					total: '0',
					total_tax: '0',
					subtotal: '0',
					subtotal_tax: '0',
					taxes: (item.taxes || []).map((tax) => ({ ...tax, subtotal: '0', total: '0' })),
				}
			: item
	);
	const taxedLineItems = rederiveOrderItemTaxes(flooredLineItems, taxRates, {
		statusOf,
		pricesIncludeTax,
		taxRoundAtSubtotal,
		dp,
	});

	// Merge updated coupon lines back, preserving non-active ones
	const finalCouponLines = couponLines.map((cl) => {
		if (cl.code == null) return cl;
		const updated = updatedCouponLines.find(
			(u) => u.code?.toLowerCase() === cl.code?.toLowerCase()
		);
		return updated || cl;
	});

	return finish({
		lineItems: serializeLineItemTaxes(taxedLineItems, getRoundingPrecision(dp)),
		couponLines: finalCouponLines,
	});
}
