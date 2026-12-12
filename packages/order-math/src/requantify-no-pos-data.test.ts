/**
 * #4131: a line with no `_woocommerce_pos_data` meta reads its price from total ÷ quantity, so
 * requantifyLineItem (merge, split) must read it at the STORED quantity, as a quantity edit does.
 * The stored lines are literal objects, not built through the engine.
 */
import { calculateCartLine, requantifyLineItem } from './cart-line';
import { createCartConfig } from './config';

import type { LineItemInput } from './types';

interface Setup {
	name: string;
	pricesIncludeTax: boolean;
	calcTaxes: boolean;
	rate: '0' | '19';
	/** Tax on a qty-1 stored line (price 10). */
	unitTax: number;
	/** The stored line carries no taxes entries (taxes not calculated). */
	noTaxEntries?: boolean;
	merge: { subtotal: number; total: number; total_tax: number };
	split: { subtotal: number; total: number; total_tax: number };
	bill: number;
}

const RATE_ID = 1;

const SETUPS: Setup[] = [
	{
		name: 'A: prices include tax, taxes calculated, standard 0%',
		pricesIncludeTax: true,
		calcTaxes: true,
		rate: '0',
		unitTax: 0,
		merge: { subtotal: 20, total: 20, total_tax: 0 },
		split: { subtotal: 10, total: 10, total_tax: 0 },
		bill: 30,
	},
	{
		name: 'B: prices include tax, taxes not calculated, standard 19% configured',
		pricesIncludeTax: true,
		calcTaxes: false,
		rate: '19',
		unitTax: 0,
		noTaxEntries: true,
		merge: { subtotal: 20, total: 20, total_tax: 0 },
		split: { subtotal: 10, total: 10, total_tax: 0 },
		bill: 30,
	},
	{
		name: 'C: prices exclude tax, taxes calculated, standard 19%',
		pricesIncludeTax: false,
		calcTaxes: true,
		rate: '19',
		unitTax: 1.9,
		merge: { subtotal: 20, total: 20, total_tax: 3.8 },
		split: { subtotal: 10, total: 10, total_tax: 1.9 },
		bill: 35.7,
	},
	{
		name: 'D: prices include tax, taxes calculated, standard 19%, stored net exact',
		pricesIncludeTax: true,
		calcTaxes: true,
		rate: '19',
		unitTax: 1.9,
		merge: { subtotal: 20, total: 20, total_tax: 3.8 },
		split: { subtotal: 10, total: 10, total_tax: 1.9 },
		bill: 35.7,
	},
];

const configFor = (s: Setup) => {
	const rates = [
		{ id: RATE_ID, rate: s.rate, class: 'standard', compound: false, order: 1, shipping: true },
	];
	return createCartConfig({
		rates,
		allRates: rates,
		calcTaxes: s.calcTaxes,
		vatExempt: false,
		pricesIncludeTax: s.pricesIncludeTax,
		taxRoundAtSubtotal: false,
		dp: 2,
		shippingTaxClass: '',
		taxClassSlugs: ['standard'],
		calcDiscountsSequentially: false,
	});
};

/** A stored line with no pos_data meta: qty units at price 10. */
const storedLine = (s: Setup, quantity: number): LineItemInput => {
	const net = String(10 * quantity);
	const tax = String(parseFloat((s.unitTax * quantity).toFixed(6)));
	return {
		product_id: 1,
		quantity,
		price: 10,
		tax_status: 'taxable',
		tax_class: '',
		subtotal: net,
		total: net,
		subtotal_tax: tax,
		total_tax: tax,
		taxes: s.noTaxEntries ? [] : [{ id: RATE_ID, subtotal: tax, total: tax }],
		meta_data: [],
	};
};

const num = (v: string | undefined) => parseFloat(v ?? 'NaN');

/** requantifyLineItem must agree with the quantity-edit (changes) path on every money field. */
function expectMatchesQuantityEdit(
	stored: LineItemInput,
	quantity: number,
	config: ReturnType<typeof configFor>
) {
	const requantified = requantifyLineItem(stored, quantity, config).line;
	const edited = calculateCartLine(
		{ kind: 'line_item', line: stored, changes: { quantity } },
		config
	).line;
	expect(requantified.quantity).toBe(edited.quantity);
	for (const key of ['subtotal', 'total', 'subtotal_tax', 'total_tax'] as const) {
		expect(num(requantified[key])).toBeCloseTo(num(edited[key]), 6);
	}
	expect(requantified.taxes?.length).toBe(edited.taxes?.length);
	(edited.taxes ?? []).forEach((entry, i) => {
		const got = requantified.taxes?.[i];
		expect(got?.id).toBe(entry.id);
		expect(num(got?.subtotal)).toBeCloseTo(num(entry.subtotal), 6);
		expect(num(got?.total)).toBeCloseTo(num(entry.total), 6);
	});
	return requantified;
}

describe.each(SETUPS)('requantifyLineItem with no pos_data: $name', (s) => {
	const config = configFor(s);

	test('merge qty 1 → 2', () => {
		const line = expectMatchesQuantityEdit(storedLine(s, 1), 2, config);
		expect(line.quantity).toBe(2);
		expect(num(line.subtotal)).toBeCloseTo(s.merge.subtotal, 6);
		expect(num(line.total)).toBeCloseTo(s.merge.total, 6);
		expect(num(line.total_tax)).toBeCloseTo(s.merge.total_tax, 6);
	});

	test('split qty 3, requantify to 1', () => {
		const stored = storedLine(s, 3);
		const first = expectMatchesQuantityEdit(stored, 1, config);
		expect(first.quantity).toBe(1);
		expect(num(first.subtotal)).toBeCloseTo(s.split.subtotal, 6);
		expect(num(first.total)).toBeCloseTo(s.split.total, 6);
		expect(num(first.total_tax)).toBeCloseTo(s.split.total_tax, 6);
		// The split hook copies the qty-1 line once per whole unit (see split() in the 4127 vectors).
		const whole = Math.floor(stored.quantity ?? 0);
		const bill = whole * (num(first.total) + num(first.total_tax));
		expect(bill).toBeCloseTo(s.bill, 6);
	});
});

test('a tombstone line passes through requantifyLineItem unchanged', () => {
	const tombstone: LineItemInput = { ...storedLine(SETUPS[0], 3), product_id: null };
	const result = requantifyLineItem(tombstone, 1, configFor(SETUPS[0]));
	expect(result.line).toBe(tombstone);
	expect(result.warnings).toEqual([]);
});
