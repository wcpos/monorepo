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
		const before = micro(local.discount),
			after = micro(coupon.discount);
		const beforeTax = micro(local.discount_tax),
			afterTax = micro(coupon.discount_tax);
		if (before === null || after === null || beforeTax === null || afterTax === null) return raw;
		discount += after - before;
		tax += afterTax - beforeTax;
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
	if (discount !== 0n || tax !== 0n) {
		const items = entries(pushed.line_items);
		const pairs = pairLinesByUuid(items, entries(acked.line_items));
		let lineDiscount = 0n;
		let lineTax = 0n;
		for (const { local, server } of pairs) {
			const before = micro(local.total),
				after = micro(server.total);
			const beforeTax = micro(local.total_tax),
				afterTax = micro(server.total_tax);
			if (before === null || after === null || beforeTax === null || afterTax === null) return raw;
			lineDiscount += before - after;
			lineTax += beforeTax - afterTax;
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
				const copy = expected.line_items[items.indexOf(local)];
				copy.total = server.total;
				copy.total_tax = server.total_tax;
				const localTaxes = entries(local.taxes);
				const serverTaxes = indexByNumericKey(entries(server.taxes), 'id');
				for (const [id, entry] of indexByNumericKey(localTaxes, 'id')) {
					const other = serverTaxes.get(id);
					if (!other) continue;
					const before = micro(entry.total),
						after = micro(other.total);
					if (before === null || after === null) return raw;
					rates.set(id, (rates.get(id) ?? 0n) + before - after);
					copy.taxes[localTaxes.indexOf(entry)].total = other.total;
				}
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
