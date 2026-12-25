/**
 * A real plugin 2.0.9 receipt payload (local store, one 10% rate, captured
 * 2026-12-09), trimmed to the money keys the mapper reads. Plugins 2.0.x send
 * the store's "display prices" setting only as `tax.display`; they never send
 * `presentation_hints.display_tax` (#4095).
 *
 * Every amount below is copied from the captures, never computed:
 * - ENTERED_EXCL: `display-*_prices-incl-no_*.clean.json`
 * - ENTERED_INCL: `display-*_prices-incl-yes_*.clean.json`
 * In the captures unit_subtotal equals unit_price and line_subtotal equals
 * line_total (no discounts), and discounts are 0 on both sides.
 */
interface Side {
	excl: number;
	incl: number;
}

/** [name, qty, unit_price excl, unit_price incl, line_total excl, line_total incl, line tax] */
type CapturedLine = [string, number, number, number, number, number, number];

interface Capture {
	lines: CapturedLine[];
	subtotal: Side;
	total: Side;
	tax_total: number;
	paid_total: number;
}

const ENTERED_EXCL: Capture = {
	lines: [
		['Alpha Widget', 1, 10, 11, 10, 11, 1],
		['Beta Gadget', 2, 25, 27.5, 50, 55, 5],
		['Gamma Thing', 3, 4.5, 4.95, 13.5, 14.85, 1.35],
	],
	subtotal: { excl: 73.5, incl: 80.85 },
	total: { excl: 73.5, incl: 80.85 },
	tax_total: 7.35,
	paid_total: 80.85,
};

const ENTERED_INCL: Capture = {
	lines: [
		['Alpha Widget', 1, 9.09, 10, 9.090909, 10.000909, 0.909091],
		['Beta Gadget', 2, 22.73, 25, 45.454545, 50.004545, 4.545455],
		['Gamma Thing', 3, 4.09, 4.5, 12.272727, 13.502727, 1.227273],
	],
	subtotal: { excl: 66.81818100000001, incl: 73.50818100000001 },
	total: { excl: 66.81, incl: 73.5 },
	tax_total: 6.69,
	paid_total: 73.5,
};

export interface ServerPayloadOptions {
	display: 'incl' | 'excl' | undefined;
	pricesEnteredWithTax: boolean;
	breakdown: 'single' | 'itemized';
	displayTaxHint?: string;
}

/** The canonical receipt payload a 2.0.x plugin sends for these settings. */
export function serverPayload(options: ServerPayloadOptions): Record<string, any> {
	const { display, pricesEnteredWithTax, breakdown, displayTaxHint } = options;
	const capture = pricesEnteredWithTax ? ENTERED_INCL : ENTERED_EXCL;
	// The server's bare amounts follow its own `tax.display` setting.
	const sided = (key: string, excl: number, incl: number) => ({
		[key]: display === 'excl' ? excl : incl,
		[`${key}_incl`]: incl,
		[`${key}_excl`]: excl,
	});

	return {
		order: { id: 22, number: '22', currency: 'USD' },
		store: { name: 'Test Store' },
		lines: capture.lines.map(([name, qty, unitExcl, unitIncl, totalExcl, totalIncl, tax]) => ({
			sku: '',
			name,
			qty,
			...sided('unit_subtotal', unitExcl, unitIncl),
			...sided('unit_price', unitExcl, unitIncl),
			...sided('line_subtotal', totalExcl, totalIncl),
			...sided('discounts', 0, 0),
			...sided('line_total', totalExcl, totalIncl),
			taxes: [{ code: '1', rate: 10, label: 'TAX10', amount: tax }],
			meta: [],
		})),
		fees: [],
		shipping: [],
		discounts: [],
		totals: {
			...sided('subtotal', capture.subtotal.excl, capture.subtotal.incl),
			...sided('discount_total', 0, 0),
			tax_total: capture.tax_total,
			...sided('total', capture.total.excl, capture.total.incl),
			paid_total: capture.paid_total,
			change_total: 0,
			total_qty: 6,
			line_count: 3,
		},
		tax: display === undefined ? { breakdown } : { display, breakdown },
		tax_summary: [
			{
				code: '1',
				rate: 10,
				label: 'TAX10',
				compound: false,
				taxable_amount_excl: capture.subtotal.excl,
				tax_amount: capture.tax_total,
				taxable_amount_incl: capture.subtotal.incl,
			},
		],
		payments: [{ method_id: 'pos_cash', method_title: '', amount: capture.paid_total }],
		presentation_hints: {
			prices_entered_with_tax: pricesEnteredWithTax,
			rounding_mode: 'no',
			locale: 'en_US',
			...(displayTaxHint === undefined ? {} : { display_tax: displayTaxHint }),
		},
	};
}
