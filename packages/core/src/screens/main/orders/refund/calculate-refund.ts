import { QUANTITY_PLACES } from '@wcpos/components/quantity-keypad/reducer';
import { fromMinor, netRefundable, type PaymentRow, toMinor } from '@wcpos/order-math';
import { roundHalfUp } from '@wcpos/order-math/internal';

interface LineItemInput {
	quantity: number;
	total: string;
	taxes: { id: number; total: string }[];
	refundQty: number;
	dp?: number;
	/** The sold line's id, its quantity not yet refunded, and the store's refunds naming it. */
	id?: number;
	remainingQuantity?: number;
	refunds?: RefundLike[] | null;
}

type RefundLineItemLike = {
	id?: number;
	item_id?: number;
	quantity?: number | string;
	total?: string;
	taxes?: { id?: number; total?: string }[];
	meta_data?: { key?: string; value?: unknown }[];
};

type RefundLike = {
	line_items?: RefundLineItemLike[];
	fee_lines?: RefundLineItemLike[];
};

export interface LineItemRefund {
	refund_total: string;
	refund_tax: { id: number; refund_total: string }[];
}

/**
 * Calculate proportional refund amounts for a line item based on refund quantity. The line's last
 * units take what the store has not yet refunded on it, total and each tax, so refunding unit by
 * unit returns the line exactly; only while every earlier refund of the line recorded the rounded
 * share of its own quantity, total and each tax, so a line refunded for another amount, or a
 * quantity returned with no money (or no recorded amount), keeps the share for the whole line. A
 * line sold for a negative total or tax keeps the share too.
 */
export function calculateLineItemRefund(input: LineItemInput): LineItemRefund {
	const share = calculateLineItemShare(input);
	const { id, remainingQuantity, refunds, total, taxes, refundQty, dp = 2 } = input;
	if (id === undefined || !remainingQuantity || refundQty < remainingQuantity) return share;
	if ([total, ...taxes.map((tax) => tax.total)].some((sold) => toMinor(sold, dp) < 0)) return share;
	const lines = (refunds || [])
		.flatMap((refund) => (Array.isArray(refund.line_items) ? refund.line_items : []))
		.filter((line) => getRefundLineOriginalId(line) === id);
	const taxOf = (line: RefundLineItemLike, taxId: number) =>
		line.taxes?.find((lineTax) => lineTax.id === taxId)?.total;
	// WooCommerce stores a refund line's total and taxes negative; a missing amount is not a zero.
	const recorded = (amount: string | undefined, shared: string) =>
		amount !== undefined && amount !== '' && toMinor(amount, dp) === -toMinor(shared, dp);
	const exact = lines.every((line) => {
		const own = calculateLineItemShare({
			...input,
			refundQty: Math.abs(Number(line.quantity) || 0),
		});
		return (
			recorded(line.total, own.refund_total) &&
			taxes.every((tax, index) => recorded(taxOf(line, tax.id), own.refund_tax[index].refund_total))
		);
	});
	if (!lines.length || !exact) return share;
	const left = (sold: string, refunded: (line: RefundLineItemLike) => string | undefined) =>
		lines.reduce((sum, line) => sum + toMinor(refunded(line), dp), toMinor(sold, dp));
	const parts = [left(total, (line) => line.total)].concat(
		taxes.map((tax) => left(tax.total, (line) => taxOf(line, tax.id)))
	);
	// Earlier shares rounded up can cover a part already: it refunds nothing, never a negative, and
	// its excess comes off the line's other parts (the total first), so the line's sum stays exact.
	let excess = parts.reduce((sum, part) => sum + Math.max(0, -part), 0);
	const [totalLeft, ...taxesLeft] = parts.map((part) => {
		const take = Math.min(Math.max(0, part), excess);
		excess -= take;
		return fromMinor(Math.max(0, part) - take, dp);
	});
	return {
		refund_total: totalLeft,
		refund_tax: taxes.map((tax, index) => ({ id: tax.id, refund_total: taxesLeft[index] })),
	};
}

/**
 * Every line's refund. The last units' remainders are used only while together they fit what is
 * still refundable: money refunded by amount alone (a custom amount) can already have returned part
 * of a line's remainder, and then the rounded shares, which the form allowed before, are used.
 * The refund's amount (computeRefundAmount: the custom amount and the rounding fee's share counted)
 * is what must fit, and it comes back with the lines.
 */
export function calculateLineItemRefunds(
	items: LineItemInput[],
	input: Omit<Parameters<typeof computeRefundAmount>[0], 'lineItemRefunds'>
): { lineItemRefunds: LineItemRefund[]; amount: string; rounding: string | null } {
	const refund = (lineItemRefunds: LineItemRefund[]) => ({
		lineItemRefunds,
		...computeRefundAmount({ ...input, lineItemRefunds }),
	});
	const fits = ({ amount }: { amount: string }) =>
		toMinor(amount, input.dp ?? 2) <= toMinor(input.maxRefundable, input.dp ?? 2);
	const remainders = refund(items.map(calculateLineItemRefund));
	if (fits(remainders)) return remainders;
	const shares = refund(items.map(calculateLineItemShare));
	return fits(shares) ? shares : remainders;
}

function calculateLineItemShare(input: LineItemInput): LineItemRefund {
	const { quantity, total, taxes, refundQty, dp = 2 } = input;

	const zeroPad = (0).toFixed(dp);
	const zero = {
		refund_total: zeroPad,
		refund_tax: taxes.map((tax) => ({ id: tax.id, refund_total: zeroPad })),
	};
	// A returned line (a negative quantity) sold nothing: its money went back inside the sale.
	if (quantity <= 0) return zero;
	const safeRefundQty = Math.min(Math.max(refundQty, 0), quantity);
	if (safeRefundQty === 0) return zero;

	const ratio = safeRefundQty / quantity;
	const refundTotal = roundHalfUp(parseFloat(total) * ratio, dp).toFixed(dp);
	const refundTax = taxes.map((tax) => ({
		id: tax.id,
		refund_total: roundHalfUp(parseFloat(tax.total) * ratio, dp).toFixed(dp),
	}));

	return { refund_total: refundTotal, refund_tax: refundTax };
}

/**
 * Calculate the total refund amount from line item refunds + optional custom amount.
 * Includes tax in the total (line item refund_total + refund_tax amounts + custom amount).
 */
export function calculateRefundTotal(input: {
	lineItemRefunds: LineItemRefund[];
	customAmount: string;
	dp?: number;
}): string {
	const { lineItemRefunds, customAmount, dp = 2 } = input;

	let total = 0;

	for (const item of lineItemRefunds) {
		total += parseFloat(item.refund_total) || 0;
		for (const tax of item.refund_tax) {
			total += parseFloat(tax.refund_total) || 0;
		}
	}

	if (customAmount) {
		total += parseFloat(customAmount) || 0;
	}

	return roundHalfUp(total, dp).toFixed(dp);
}

/**
 * The refund's amount: the lines and the custom amount, plus, when every remaining unit of every
 * line is selected on an order carrying the cash-rounding fee, the rounding still unrefunded, so a
 * full refund returns the cash taken. That share is the gap between the goods and what is still
 * refundable, and only when the rounding fee explains it (same sign, no larger); otherwise, as on
 * an order without the fee, the goods alone. A custom amount is the cashier's own figure, so it
 * takes no share. `rounding` is that share, signed as the fee is, for the fee's own refund line:
 * WooCommerce refuses line totals above the amount, so a rounded-down sale's goods alone cannot go.
 */
export function computeRefundAmount(input: {
	lineItems: { refund_qty: number; remaining_quantity: number }[];
	lineItemRefunds: LineItemRefund[];
	customAmount: string;
	maxRefundable: number;
	/** The order's cash-rounding fee total, when it carries one. */
	roundingFee?: string;
	dp?: number;
}): { amount: string; rounding: string | null } {
	const { lineItems, lineItemRefunds, customAmount, maxRefundable, roundingFee, dp = 2 } = input;
	const total = calculateRefundTotal({ lineItemRefunds, customAmount, dp });
	const feeMinor = toMinor(roundingFee, dp);
	const everyUnit =
		lineItems.some((item) => item.remaining_quantity > 0) &&
		lineItems.every((item) => item.refund_qty === item.remaining_quantity);
	if (feeMinor === 0 || !everyUnit || toMinor(customAmount, dp) !== 0) {
		return { amount: total, rounding: null };
	}
	const gapMinor = toMinor(maxRefundable, dp) - toMinor(total, dp);
	const explained = gapMinor * feeMinor > 0 && Math.abs(gapMinor) <= Math.abs(feeMinor);
	return explained
		? { amount: fromMinor(toMinor(total, dp) + gapMinor, dp), rounding: fromMinor(gapMinor, dp) }
		: { amount: total, rounding: null };
}

export function formatLineItemRefundWithTax(
	itemRefund: LineItemRefund | undefined,
	dp: number
): string {
	if (!itemRefund) {
		return (0).toFixed(dp);
	}

	const totalWithTax =
		parseFloat(itemRefund.refund_total) +
		itemRefund.refund_tax.reduce((sum, tax) => sum + parseFloat(tax.refund_total), 0);

	return roundHalfUp(totalWithTax, dp).toFixed(dp);
}

/**
 * Calculate the maximum refundable amount for an order,
 * accounting for previous refunds.
 */
export function computeMaxRefundable(
	orderTotal: string,
	refunds: { total?: string }[],
	dp: number = 2,
	rows: readonly PaymentRow[] = []
): number {
	if (rows.length) return Number(netRefundable(orderTotal, refunds, rows).toFixed(dp));
	const previousTotal = refunds.reduce((sum, r) => sum + Math.abs(parseFloat(r.total || '0')), 0);
	return Number((parseFloat(orderTotal || '0') - previousTotal).toFixed(dp));
}

export function formatRefundUnitPrice(input: {
	quantity: number;
	total: string;
	totalTax: string;
	displayTax: 'incl' | 'excl';
	dp: number;
}): string {
	const { quantity, total, totalTax, displayTax, dp } = input;
	if (quantity <= 0) {
		return (0).toFixed(dp);
	}

	const lineTotal = parseFloat(total) || 0;
	const lineTax = displayTax === 'incl' ? parseFloat(totalTax) || 0 : 0;
	return roundHalfUp((lineTotal + lineTax) / quantity, dp).toFixed(dp);
}

export function computeRemainingRefundQuantity(input: {
	lineItemId: number;
	quantity: number;
	refunds?: RefundLike[] | null;
}): number {
	const { lineItemId, quantity, refunds } = input;
	const refundedQuantity = (refunds || []).reduce((sum, refund) => {
		const refundLineItems = Array.isArray(refund.line_items) ? refund.line_items : [];
		return (
			sum +
			refundLineItems.reduce((lineSum, lineItem) => {
				const refundLineItemId = getRefundLineOriginalId(lineItem);
				if (refundLineItemId !== lineItemId) {
					return lineSum;
				}

				return lineSum + Math.abs(Number(lineItem.quantity) || 0);
			}, 0)
		);
	}, 0);

	return roundHalfUp(Math.max(0, quantity - refundedQuantity), QUANTITY_PLACES);
}

/**
 * What is still unrefunded on a fee line: its total plus the refund fee lines that name it, which
 * WooCommerce stores with the opposite sign, so a fee an earlier refund returned has nothing left.
 */
export function computeRemainingFeeTotal(input: {
	feeId: number;
	total: string;
	refunds?: RefundLike[] | null;
	dp?: number;
}): string {
	const { feeId, total, refunds, dp = 2 } = input;
	const refundedMinor = (refunds || [])
		.flatMap((refund) => (Array.isArray(refund.fee_lines) ? refund.fee_lines : []))
		.filter((line) => getRefundLineOriginalId(line) === feeId)
		.reduce((sum, line) => sum + toMinor(line.total, dp), 0);
	return fromMinor(toMinor(total, dp) + refundedMinor, dp);
}

function getRefundLineOriginalId(lineItem: RefundLineItemLike): number | undefined {
	if (lineItem.item_id) {
		return lineItem.item_id;
	}

	const refundedItemId = lineItem.meta_data?.find(
		(meta) => meta.key === '_refunded_item_id'
	)?.value;
	if (typeof refundedItemId === 'number') {
		return refundedItemId;
	}

	if (typeof refundedItemId === 'string') {
		const parsed = Number(refundedItemId);
		return Number.isFinite(parsed) ? parsed : undefined;
	}

	return lineItem.id;
}
