import { describe, expect, it } from 'vitest';

import { isCanonicalShape, mapReceiptData } from '../map-receipt-data';
import { serverPayload } from './server-receipt-payload.fixture';

import type { ServerPayloadOptions } from './server-receipt-payload.fixture';

/**
 * #4095: plugins 2.0.x send the store's tax display only as `tax.display`.
 * Each row's expected amounts are copied from the captured payload's excl or
 * incl side (see server-receipt-payload.fixture.ts), never from the mapper.
 */
interface Row {
	row: number;
	input: ServerPayloadOptions;
	hint: string;
	line: number;
	subtotal: number;
	total: number;
}

const row = (
	n: number,
	display: ServerPayloadOptions['display'],
	pricesEnteredWithTax: boolean,
	breakdown: ServerPayloadOptions['breakdown'],
	displayTaxHint: string | undefined,
	expected: Pick<Row, 'hint' | 'line' | 'subtotal' | 'total'>
): Row => ({
	row: n,
	input: { display, pricesEnteredWithTax, breakdown, displayTaxHint },
	...expected,
});

// Excl and incl sides of the two captures (prices entered excl / incl tax).
const EXCL_ENTERED_EXCL = { line: 10, subtotal: 73.5, total: 73.5 };
const INCL_ENTERED_EXCL = { line: 11, subtotal: 80.85, total: 80.85 };
const EXCL_ENTERED_INCL = { line: 9.090909, subtotal: 66.81818100000001, total: 66.81 };
const INCL_ENTERED_INCL = { line: 10.000909, subtotal: 73.50818100000001, total: 73.5 };

const ROWS: Row[] = [
	row(1, 'excl', false, 'single', undefined, { hint: 'excl', ...EXCL_ENTERED_EXCL }),
	row(2, 'excl', false, 'itemized', undefined, { hint: 'excl', ...EXCL_ENTERED_EXCL }),
	row(3, 'excl', true, 'single', undefined, { hint: 'excl', ...EXCL_ENTERED_INCL }),
	row(4, 'excl', true, 'itemized', undefined, { hint: 'excl', ...EXCL_ENTERED_INCL }),
	row(5, 'incl', false, 'single', undefined, { hint: 'incl', ...INCL_ENTERED_EXCL }),
	row(6, 'incl', true, 'itemized', undefined, { hint: 'incl', ...INCL_ENTERED_INCL }),
	row(7, undefined, true, 'itemized', undefined, { hint: 'incl', ...INCL_ENTERED_INCL }),
	row(8, 'excl', false, 'single', 'incl', { hint: 'incl', ...INCL_ENTERED_EXCL }),
	row(9, 'incl', false, 'single', 'excl', { hint: 'excl', ...EXCL_ENTERED_EXCL }),
];

/** The same payload in the older shape: no nested `order` block. */
function preCanonical(payload: Record<string, any>): Record<string, any> {
	const { order, ...rest } = payload;
	return { ...rest, order_number: order.number, currency: order.currency };
}

const PATHS = [
	{ path: 'canonical', shape: (p: Record<string, any>) => p, canonical: true, rows: ROWS },
	{
		path: 'pre-canonical',
		shape: preCanonical,
		canonical: false,
		rows: ROWS.filter((r) => [1, 5, 7, 8].includes(r.row)),
	},
];

describe.each(PATHS)('#4095 display tax on the $path path', ({ shape, canonical, rows }) => {
	it(`is ${canonical ? '' : 'not '}the canonical shape`, () => {
		for (const r of rows) {
			expect(isCanonicalShape(shape(serverPayload(r.input)))).toBe(canonical);
		}
	});

	it.each(rows)(
		'row $row: tax.display $input.display, entered incl $input.pricesEnteredWithTax, $input.breakdown, hint $input.displayTaxHint',
		({ input, hint, line, subtotal, total }) => {
			const mapped = mapReceiptData(shape(serverPayload(input)));

			expect(mapped.presentation_hints.display_tax).toBe(hint);
			expect(mapped.lines[0].line_total).toBe(line);
			expect(mapped.totals.subtotal).toBe(subtotal);
			expect(mapped.totals.total).toBe(total);
		}
	);
});

describe('#4095 row 10: a hidden hint', () => {
	it('stays hidden and maps exactly as it does without tax.display', () => {
		const payload = serverPayload({
			display: 'excl',
			pricesEnteredWithTax: false,
			breakdown: 'single',
			displayTaxHint: 'hidden',
		});
		const withoutDisplay = structuredClone(payload);
		delete withoutDisplay.tax.display;

		const mapped = mapReceiptData(payload);
		const today = mapReceiptData(withoutDisplay);
		// The printed stamp is the wall clock; everything else must match.
		const { printed: _a, ...order } = mapped.order;
		const { printed: _b, ...todayOrder } = today.order;

		expect(mapped.presentation_hints.display_tax).toBe('hidden');
		expect({ ...mapped, order }).toEqual({ ...today, order: todayOrder });
	});
});
