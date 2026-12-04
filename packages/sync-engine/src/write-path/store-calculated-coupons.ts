import { pairLinesByUuid } from './graft-server-line-identity';
import {
	compareOrderMoney,
	decimalsOf,
	indexByNumericKey,
	moneyString,
	type OrderMoneyDivergence,
	ROUNDING_TIE_MICROUNITS,
} from './order-money-divergence';

export type StoreCalculatedCouponLine = {
	code: string;
	sentDiscount: string;
	returnedDiscount: string;
	sentDiscountTax: string;
	returnedDiscountTax: string;
};

export type OrderMoneyAckComparison =
	| { kind: 'clean' }
	| { kind: 'store-calculated'; lines: StoreCalculatedCouponLine[] }
	| { kind: 'divergence'; divergence: OrderMoneyDivergence };

function micro(value: unknown): bigint | null {
	if (value == null || value === '') return 0n;
	const text = moneyString(value);
	if (text === null) return null;
	const decimals = decimalsOf(text);
	if (decimals === null || decimals > 6) return null;
	return BigInt(text.replace('.', '') + '0'.repeat(6 - decimals));
}

function gap(left: unknown, right: unknown): bigint | null {
	const minuend = micro(left);
	const subtrahend = micro(right);
	return minuend === null || subtrahend === null ? null : minuend - subtrahend;
}

function decimal(value: bigint): string {
	const digits = (value < 0n ? -value : value).toString().padStart(7, '0');
	return `${value < 0n ? '-' : ''}${digits.slice(0, -6)}.${digits.slice(-6)}`;
}

const normalize = (code: string) => code.trim().toLowerCase();
const entries = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value : []);

function declared(line: Record<string, unknown>, types: ReadonlySet<string>): boolean {
	const info = entries(line?.meta_data).filter((entry) => entry?.key === 'coupon_info');
	if (typeof line?.code !== 'string' || info.length !== 1) return false;
	let value = info[0]!.value;
	if (typeof value === 'string') {
		try {
			value = JSON.parse(value);
		} catch {
			return false;
		}
	}
	return (
		Array.isArray(value) &&
		types.has(value[2]) &&
		normalize(String(value[1])) === normalize(line.code)
	);
}

export function compareOrderMoneyAtAck({
	pushed,
	acked,
	storeCalculatedCouponTypes,
}: {
	pushed: Record<string, unknown>;
	acked: Record<string, unknown>;
	storeCalculatedCouponTypes: ReadonlySet<string> | null;
}): OrderMoneyAckComparison {
	const divergence = compareOrderMoney({ pushed, acked });
	if (!divergence) return { kind: 'clean' };
	const raw = { kind: 'divergence' as const, divergence };
	if (divergence.renameOnly || !storeCalculatedCouponTypes?.size) return raw;
	if (!Array.isArray(pushed.coupon_lines) || !Array.isArray(acked.coupon_lines)) return raw;
	const coupons = acked.coupon_lines.filter((line) => declared(line, storeCalculatedCouponTypes));
	if (!coupons.length) return raw;
	const expected = JSON.parse(JSON.stringify(pushed));
	const lines: StoreCalculatedCouponLine[] = [];
	let discount = 0n;
	let tax = 0n;
	for (const coupon of coupons) {
		const code = normalize(coupon.code);
		const matches = (line: Record<string, unknown>) =>
			typeof line?.code === 'string' && normalize(line.code) === code;
		const sent = pushed.coupon_lines.filter(matches);
		if (sent.length !== 1 || acked.coupon_lines.filter(matches).length !== 1) return raw;
		const local = sent[0];
		const copy = expected.coupon_lines[pushed.coupon_lines.indexOf(local)];
		const discountGap = gap(coupon.discount, local.discount);
		const taxGap = gap(coupon.discount_tax, local.discount_tax);
		if (discountGap === null || taxGap === null) return raw;
		discount += discountGap;
		tax += taxGap;
		copy.discount = coupon.discount;
		copy.discount_tax = coupon.discount_tax;
		lines.push({
			code: coupon.code,
			sentDiscount: String(local.discount || '0'),
			returnedDiscount: String(coupon.discount),
			sentDiscountTax: String(local.discount_tax || '0'),
			returnedDiscountTax: String(coupon.discount_tax),
		});
	}
	for (const [field, delta] of Object.entries({
		discount_total: discount,
		discount_tax: tax,
		total: -discount - tax,
		total_tax: -tax,
		cart_tax: -tax,
	})) {
		if (!(field in pushed)) continue;
		const amount = micro(pushed[field]);
		if (amount === null) return raw;
		expected[field] = decimal(amount + delta);
	}
	// Without the till aggregate the order total is unchecked, so a line drop cannot be attributed to the credit.
	if ('total' in pushed && (discount !== 0n || tax !== 0n)) {
		const items = entries(pushed.line_items);
		const pairs = pairLinesByUuid(items, entries(acked.line_items));
		let lineDiscount = 0n;
		let lineTax = 0n;
		for (const { local, server } of pairs) {
			const discountGap = gap(local.total, server.total);
			const taxGap = gap(local.total_tax, server.total_tax);
			if (discountGap === null || taxGap === null) return raw;
			lineDiscount += discountGap;
			lineTax += taxGap;
		}
		const tie = BigInt(pairs.length) * ROUNDING_TIE_MICROUNITS;
		const withinTie = (gap: bigint) => gap >= -tie && gap <= tie;
		if (
			(lineDiscount !== 0n || lineTax !== 0n) &&
			withinTie(lineDiscount - discount) &&
			withinTie(lineTax - tax)
		) {
			const rates = new Map<number, bigint>();
			for (const { local, server } of pairs) {
				const lineGap = gap(local.total, server.total);
				const lineTaxGap = gap(local.total_tax, server.total_tax);
				if (lineGap === null || lineTaxGap === null) return raw;
				for (const [delta, credit] of [
					[lineGap, discount],
					[lineTaxGap, tax],
				] as const) {
					if (delta > 0n && (credit <= 0n || delta > credit + ROUNDING_TIE_MICROUNITS)) return raw;
					if (delta < 0n && (credit >= 0n || delta < credit - ROUNDING_TIE_MICROUNITS)) return raw;
				}
				const copy = expected.line_items[items.indexOf(local)];
				copy.total = server.total;
				copy.total_tax = server.total_tax;
				const localTaxes = entries(local.taxes);
				const serverTaxes = indexByNumericKey(entries(server.taxes), 'id');
				let rateSum = 0n;
				let rateCount = 0n;
				for (const [id, entry] of indexByNumericKey(localTaxes, 'id')) {
					const other = serverTaxes.get(id);
					if (!other) continue;
					const rateGap = gap(entry.total, other.total);
					if (rateGap === null) return raw;
					rateSum += rateGap;
					rateCount++;
					rates.set(id, (rates.get(id) ?? 0n) + rateGap);
					copy.taxes[localTaxes.indexOf(entry)].total = other.total;
				}
				const rateTie = (rateCount || 1n) * ROUNDING_TIE_MICROUNITS;
				if (rateSum < lineTaxGap - rateTie || rateSum > lineTaxGap + rateTie) return raw;
			}
			const taxLines = entries(pushed.tax_lines);
			for (const [id, entry] of indexByNumericKey(taxLines, 'rate_id')) {
				const delta = rates.get(id);
				if (delta === undefined) continue;
				const amount = micro(entry.tax_total);
				if (amount === null) return raw;
				expected.tax_lines[taxLines.indexOf(entry)].tax_total = decimal(amount - delta);
			}
		}
	}
	const residual = compareOrderMoney({ pushed: expected, acked });
	return residual
		? { kind: 'divergence', divergence: residual }
		: { kind: 'store-calculated', lines };
}
