import { getRoundingPrecision, roundHalfUp } from '../money/precision';

/**
 * #4127: the per-unit net a line item keeps when its quantity changes in a store where prices
 * include tax. WooCommerce keeps the stored ex-tax subtotal and re-taxes it; it never re-derives
 * the net from the gross price at the customer's current rate. A line moved between rates
 * (`retaxLine`) holds a net that its prices no longer give, so re-deriving it would drop that
 * net and drift the line on every move.
 *
 * Returns the stored unit net, `round6(subtotal / quantity)`, when the stored subtotal differs
 * from every net in `netsFromPrices` by more than one unit in the fifth decimal (at dp 2);
 * otherwise `undefined`, and the caller keeps today's price-derived maths byte for byte. With
 * taxes off there is no rate to move between, so nothing anchors.
 */
export function anchoredUnitNet(input: {
	pricesIncludeTax: boolean;
	calcTaxes: boolean;
	/** Stored ex-tax subtotal. */
	subtotal: string | number | null | undefined;
	/** Stored quantity. */
	quantity: number | null | undefined;
	/**
	 * Ex-tax subtotals the line's prices give at the stored quantity under the current config:
	 * P's, then the regular price's when it differs. An unmoved line stores one of them (app
	 * shape: P's; legacy/server shape: the regular price's).
	 */
	netsFromPrices: number[];
	dp: number;
}): number | undefined {
	const { pricesIncludeTax, calcTaxes, quantity, netsFromPrices, dp } = input;
	if (!pricesIncludeTax || !calcTaxes || quantity == null || !(quantity > 0)) return undefined;
	const subtotal = parseFloat(String(input.subtotal));
	if (!Number.isFinite(subtotal)) return undefined;
	const roundingPrecision = getRoundingPrecision(dp);
	const tolerance = Math.pow(10, -(roundingPrecision - 1));
	if (netsFromPrices.some((net) => !(Math.abs(subtotal - net) > tolerance))) return undefined;
	return roundHalfUp(subtotal / quantity, roundingPrecision);
}
