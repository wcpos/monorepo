import type { ClosureRow } from '@wcpos/query/register-session';
import { fromMinor, toMinor } from '@wcpos/order-math';

type TaxRate = { rate: number; name: string; net: string; tax: string; gross: string };
type SaleFacts = {
	transaction_count?: number;
	items_sold?: string | number;
	discounts?: { count: number; amount: string };
	tax_rates?: Record<string, TaxRate>;
};
export type Correction = {
	id: number;
	type: 'late_sale' | 'late_refund' | 'late_movement' | 'recount';
	created_at: string;
	actor: { id: number; name: string };
	approver: { id: number; name: string } | null;
	reason: string;
	figures: {
		expected_delta?: Record<string, string>;
		cash_delta?: string;
		sales_delta?: string;
		sale_facts?: SaleFacts;
		refunds_delta?: string;
		counted?: Record<string, string>;
		variance?: Record<string, string>;
	};
};
export type RecordedFigures = Pick<
	ClosureRow,
	| 'expected'
	| 'counted'
	| 'variance'
	| 'period_sales_total'
	| 'period_refunds_total'
	| 'perpetual_sales_total'
	| 'perpetual_refunds_total'
> & { breakdowns?: ClosureRow['breakdowns'] & SaleFacts };
export function deriveSettled(recorded: RecordedFigures, corrections: readonly Correction[]) {
	const settled = {
		...recorded,
		expected: { ...recorded.expected },
		counted: { ...recorded.counted },
		variance: { ...recorded.variance },
	};
	const add = (a = '0', b = '0') => fromMinor(toMinor(a, 4) + toMinor(b, 4), 4);
	const seen = new Set<number>();
	let sum: RecordedFigures['breakdowns'];
	const rates = { ...recorded.breakdowns?.tax_rates };
	for (const correction of [...corrections].sort(
		(a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id
	)) {
		if (seen.has(correction.id)) continue;
		seen.add(correction.id);
		const f = correction.figures;
		// A late refund moves expected and the refund totals as a late sale does (it has no sales).
		const late = correction.type === 'late_sale' || correction.type === 'late_refund';
		if (correction.type === 'recount') Object.assign(settled.counted, f.counted);
		const deltas =
			correction.type === 'late_movement'
				? { cash: f.cash_delta ?? '0' }
				: late
					? (f.expected_delta ?? {})
					: {};
		for (const [tender, delta] of Object.entries(deltas))
			settled.expected[tender] = add(settled.expected[tender], delta);
		if (late) {
			for (const period of ['period', 'perpetual'] as const) {
				settled[`${period}_sales_total`] = add(settled[`${period}_sales_total`], f.sales_delta);
				settled[`${period}_refunds_total`] = add(
					settled[`${period}_refunds_total`],
					f.refunds_delta
				);
			}
		}
		const facts = f.sale_facts;
		if (correction.type !== 'late_sale' || !facts || !recorded.breakdowns) continue;
		sum ??= { ...recorded.breakdowns };
		if (sum.transaction_count != null) sum.transaction_count += facts.transaction_count ?? 0;
		if (sum.items_sold != null && facts.items_sold != null)
			sum.items_sold = add(String(sum.items_sold), String(facts.items_sold)).replace(/\.?0+$/, '');
		if (sum.discounts && facts.discounts)
			sum.discounts = {
				count: sum.discounts.count + facts.discounts.count,
				amount: add(sum.discounts.amount, facts.discounts.amount),
			};
		for (const [id, delta] of Object.entries(facts.tax_rates ?? {})) {
			const rate = rates[id];
			rates[id] = { ...(rate ?? delta) };
			for (const key of ['net', 'tax', 'gross'] as const)
				rates[id][key] = add(rate?.[key], delta[key]);
		}
	}
	if (sum) {
		settled.breakdowns = sum;
		if (sum.tax_rates) {
			for (const [id, rate] of Object.entries(rates))
				if (!Number(rate.net) && !Number(rate.tax) && !Number(rate.gross)) delete rates[id];
			sum.tax_rates = rates;
		}
		const count = sum.transaction_count ?? 0;
		const total = toMinor(settled.period_sales_total, 4);
		if (sum.average_sale != null)
			sum.average_sale = fromMinor(count > 0 ? Math.round(total / count) : 0, 4);
	}
	if (corrections.length)
		for (const tender of new Set([
			...Object.keys(settled.expected),
			...Object.keys(settled.counted),
		])) {
			settled.variance[tender] = fromMinor(
				toMinor(settled.counted[tender] ?? '0', 4) - toMinor(settled.expected[tender] ?? '0', 4),
				4
			);
		}
	const touched = new Set<string>();
	for (const field of [
		'expected',
		'counted',
		'variance',
		'period_sales_total',
		'period_refunds_total',
		'perpetual_sales_total',
		'perpetual_refunds_total',
	] as const) {
		const value = settled[field];
		if (typeof value === 'string') {
			if (toMinor(value, 4) !== toMinor(recorded[field] as string, 4)) touched.add(field);
		} else if (value != null)
			for (const [tender, amount] of Object.entries(value)) {
				if (
					toMinor(amount, 4) !==
					toMinor(
						(recorded[field] as Record<string, string> | null | undefined)?.[tender] ?? '0',
						4
					)
				)
					touched.add(`${field}.${tender}`);
			}
	}
	return { settled, touched };
}

/**
 * A closure row as the surfaces show it: settled, after the corrections it carries (ledger
 * closures line 35). A row without them is as recorded, and so is a blind view, which carries no
 * expected figures for a settled result to subtract.
 */
export function settledRow<R extends RecordedFigures & { corrections?: readonly Correction[] }>(
	row: R
): R {
	if (!row.corrections?.length || !row.expected) return row;
	return { ...row, ...deriveSettled(row, row.corrections).settled };
}
