/**
 * #4136: a line item with no `_woocommerce_pos_data` meta takes its tax status from the
 * catalog (`config.taxStatusFor`) on a quantity edit, an increment, a merge and a split,
 * instead of being stamped 'taxable'. An unknown status falls back to today's 'taxable'.
 * Rows are the spec's combination table; stored lines are literal objects.
 */
import { calculateCartLine, requantifyLineItem } from './cart-line';
import { createCartConfig } from './config';
import { parsePosData } from './internal/lines/pos-data';
import { settleCart } from './settle';

import type { CartConfig } from './config';
import type { TaxStatus } from './retax-line';
import type { CouponContext, LineItemInput } from './types';

type Resolver = (line: LineItemInput) => TaxStatus | undefined;

interface Setup {
	pricesIncludeTax: boolean;
	calcTaxes?: boolean;
	rate?: '0' | '19';
	taxStatusFor?: Resolver;
}

const configFor = ({ pricesIncludeTax, calcTaxes = true, rate = '19', taxStatusFor }: Setup) => {
	const rates = [{ id: 1, rate, class: 'standard', compound: false, order: 1, shipping: true }];
	return createCartConfig({
		rates,
		allRates: rates,
		calcTaxes,
		vatExempt: false,
		pricesIncludeTax,
		taxRoundAtSubtotal: false,
		dp: 2,
		shippingTaxClass: '',
		taxClassSlugs: ['standard'],
		calcDiscountsSequentially: false,
		...(taxStatusFor && { taxStatusFor }),
	});
};

/** A stored line with no pos_data meta: `quantity` units at net 10 and tax `unitTax` each. */
const bare = (quantity: number, unitTax: number, taxEntries = true): LineItemInput => {
	const net = String(10 * quantity);
	const tax = String(parseFloat((unitTax * quantity).toFixed(6)));
	return {
		product_id: 82,
		quantity,
		tax_class: '',
		subtotal: net,
		total: net,
		subtotal_tax: tax,
		total_tax: tax,
		taxes: taxEntries ? [{ id: 1, subtotal: tax, total: tax }] : [],
		meta_data: [],
	};
};

/** An app-created line: pos_data with the given status, `quantity` units at price 10. */
const withPosData = (status: TaxStatus, quantity: number, pricesIncludeTax: boolean) => {
	const taxed = status !== 'none';
	const unitTax = taxed ? (pricesIncludeTax ? 10 - 10 / 1.19 : 1.9) : 0;
	const unitNet = pricesIncludeTax && taxed ? 10 / 1.19 : 10;
	const net = String(parseFloat((unitNet * quantity).toFixed(6)));
	const tax = String(parseFloat((unitTax * quantity).toFixed(6)));
	return {
		product_id: 82,
		quantity,
		tax_class: '',
		subtotal: net,
		total: net,
		subtotal_tax: tax,
		total_tax: tax,
		taxes: taxed ? [{ id: 1, subtotal: tax, total: tax }] : [],
		meta_data: [
			{
				key: '_woocommerce_pos_data',
				value: JSON.stringify({ price: '10', regular_price: '10', tax_status: status }),
			},
		],
	} satisfies LineItemInput;
};

const qtyEdit = (line: LineItemInput, quantity: number, config: CartConfig) =>
	calculateCartLine({ kind: 'line_item', line, changes: { quantity } }, config);
const increment = (line: LineItemInput, config: CartConfig) =>
	qtyEdit(line, (line.quantity ?? 0) + 1, config);
const merge = (line: LineItemInput, config: CartConfig) =>
	requantifyLineItem(line, (line.quantity ?? 0) + 1, config);
/** One unit and the remainder, each requantified from the stored line (the hook copies the unit line instead; same numbers for whole quantities). */
const split = (line: LineItemInput, config: CartConfig) => [
	requantifyLineItem(line, 1, config),
	requantifyLineItem(line, (line.quantity ?? 0) - 1, config),
];

const stamp = (line: LineItemInput) => parsePosData(line)?.tax_status;
const money = ({ meta_data: _meta, ...rest }: LineItemInput) => rest;

/** The stamp is `status`; the rest of pos_data is base's. */
function expectStampedOverBase(line: LineItemInput, base: LineItemInput, status: TaxStatus) {
	expect(parsePosData(line)).toStrictEqual({ ...parsePosData(base), tax_status: status });
}

const INCL = { pricesIncludeTax: true } as const;
const EXCL = { pricesIncludeTax: false } as const;

test('row A: a taxed bare line keeps its unit net when the catalog says none', () => {
	// WooCommerce's recalculation keeps the stored net.
	const stored = { ...bare(1, 1.596639), subtotal: '8.403361', total: '8.403361' };
	const taxStatusFor = jest.fn<TaxStatus | undefined, [LineItemInput]>(() => 'none');
	const { line } = qtyEdit(stored, 2, configFor({ ...INCL, taxStatusFor }));
	expect(line).toMatchObject({
		subtotal: '16.806722',
		total: '16.806722',
		subtotal_tax: '0',
		total_tax: '0',
	});
	expect(stamp(line)).toBe('none');
	expect(taxStatusFor).toHaveBeenCalledTimes(1);
});

test('row B: an untaxed bare line stays at net 20 and tax 0 when the catalog says none', () => {
	const { line } = qtyEdit(
		bare(1, 0, false),
		2,
		configFor({ ...INCL, taxStatusFor: () => 'none' })
	);
	expect(line).toMatchObject({ subtotal: '20', total: '20', subtotal_tax: '0', total_tax: '0' });
	expect(stamp(line)).toBe('none');
});

test('row S: an untaxed bare line with catalog shipping goes to net 20 / tax 0 on qty 1 → 2 (WooCommerce stores the same)', () => {
	// Probe 2026-12-10, WC 10.4.3, PUT wc/v3 qty 2: subtotal 20 / total 20 / tax 0.
	const { line } = qtyEdit(
		bare(1, 0, false),
		2,
		configFor({ ...INCL, taxStatusFor: () => 'shipping' })
	);
	expect(line).toMatchObject({ subtotal: '20', total: '20', subtotal_tax: '0', total_tax: '0' });
	expect(stamp(line)).toBe('shipping');
});

test('row S split: an untaxed bare line at qty 2 with catalog shipping splits into 10 / tax 0 and 10 / tax 0', () => {
	const config = configFor({ ...INCL, taxStatusFor: () => 'shipping' });
	// Probe 2026-12-10, WC 10.4.3: a shipping-status product's bare line holds tax 0 (row S).
	const [unit, rest] = split(bare(2, 0, false), config);
	for (const line of [unit.line, rest.line]) {
		expect(line).toMatchObject({
			quantity: 1,
			subtotal: '10',
			total: '10',
			subtotal_tax: '0',
			total_tax: '0',
		});
		expect(stamp(line)).toBe('shipping');
	}
});

test('row N: a name-only edit of a taxed bare line with catalog none drops the tax to 0, net kept (WooCommerce stores the same)', () => {
	const stored = { ...bare(1, 1.596639), subtotal: '8.403361', total: '8.403361' };
	// Probe 2026-12-10, WC 10.4.3, PUT wc/v3 name only: subtotal 8.403361 / total 8.403361 / tax 0.
	const { line } = calculateCartLine(
		{ kind: 'line_item', line: stored, changes: { name: 'x' } },
		configFor({ ...INCL, taxStatusFor: () => 'none' })
	);
	expect(line).toMatchObject({
		name: 'x',
		subtotal: '8.403361',
		total: '8.403361',
		subtotal_tax: '0',
		total_tax: '0',
	});
	expect(stamp(line)).toBe('none');
});

describe('row 1: catalog none, prices include tax, qty edit 1 → 2', () => {
	test('net 20 / tax 0, stamped none', () => {
		const { line } = qtyEdit(bare(1, 0), 2, configFor({ ...INCL, taxStatusFor: () => 'none' }));
		expect(line).toMatchObject({ subtotal: '20', total: '20', subtotal_tax: '0', total_tax: '0' });
		expect(stamp(line)).toBe('none');
	});
});

describe('row 2: catalog none, prices exclude tax, qty edit 1 → 2', () => {
	test('tax 0, stamped none', () => {
		const { line } = qtyEdit(bare(1, 0), 2, configFor({ ...EXCL, taxStatusFor: () => 'none' }));
		expect(line).toMatchObject({ subtotal: '20', total: '20', subtotal_tax: '0', total_tax: '0' });
		expect(stamp(line)).toBe('none');
	});
});

describe.each([
	['incl.', INCL],
	['excl.', EXCL],
] as const)('row 3: catalog shipping, %s (known gap, #4141)', (_name, setup) => {
	const stored = bare(1, 1.9);
	const base = () => qtyEdit(stored, 2, configFor(setup));
	const run = () => qtyEdit(stored, 2, configFor({ ...setup, taxStatusFor: () => 'shipping' }));

	test('net and tax identical to base', () => {
		expect(money(run().line)).toStrictEqual(money(base().line));
	});

	test('stamped shipping, the rest of pos_data as base', () => {
		expectStampedOverBase(run().line, base().line, 'shipping');
	});
});

describe.each([
	['incl., taxed stored line (case D)', INCL, 1.9],
	['incl., untaxed stored line (anchored)', INCL, 0],
	['excl., taxed stored line (case C)', EXCL, 1.9],
] as const)('row 4: catalog taxable, %s', (_name, setup, unitTax) => {
	test('identical to base', () => {
		const stored = bare(1, unitTax);
		const base = qtyEdit(stored, 2, configFor(setup));
		const result = qtyEdit(stored, 2, configFor({ ...setup, taxStatusFor: () => 'taxable' }));
		expect(result).toStrictEqual(base);
		expect(stamp(result.line)).toBe('taxable');
	});
});

test('row 4: anchoring kept, an untaxed incl. stored line goes to net 20 / tax 3.8', () => {
	const { line } = qtyEdit(bare(1, 0), 2, configFor({ ...INCL, taxStatusFor: () => 'taxable' }));
	expect(line).toMatchObject({ total: '20', total_tax: '3.8' });
});

describe.each([
	['incl.', INCL],
	['excl.', EXCL],
] as const)('row 5: taxes not calculated, %s', (_name, prices) => {
	const setup = { ...prices, calcTaxes: false };
	const stored = bare(1, 0, false);
	const base = () => qtyEdit(stored, 2, configFor(setup));
	const none = () => qtyEdit(stored, 2, configFor({ ...setup, taxStatusFor: () => 'none' }));

	test('catalog none: money identical to base', () => {
		expect(money(none().line)).toStrictEqual(money(base().line));
	});

	test('catalog none: stamped none, the rest of pos_data as base', () => {
		expectStampedOverBase(none().line, base().line, 'none');
	});

	test('catalog taxable: identical to base', () => {
		const result = qtyEdit(stored, 2, configFor({ ...setup, taxStatusFor: () => 'taxable' }));
		expect(result).toStrictEqual(base());
	});
});

describe('row 6: 0% rate, prices include tax (case A)', () => {
	const setup = { ...INCL, rate: '0' } as const;
	const stored = bare(1, 0);
	const base = () => qtyEdit(stored, 2, configFor(setup));
	const none = () => qtyEdit(stored, 2, configFor({ ...setup, taxStatusFor: () => 'none' }));
	const totals = ({ subtotal, subtotal_tax, total, total_tax }: LineItemInput) => ({
		subtotal,
		subtotal_tax,
		total,
		total_tax,
	});

	test('catalog taxable: identical to base', () => {
		const result = qtyEdit(stored, 2, configFor({ ...setup, taxStatusFor: () => 'taxable' }));
		expect(result).toStrictEqual(base());
	});

	test('catalog none: same net and tax as base', () => {
		expect(totals(none().line)).toStrictEqual(totals(base().line));
	});

	// A non-taxable line carries no tax entry, where base keeps a zero-rate one.
	test('catalog none: stamped none, with no zero-rate tax entry', () => {
		expect(stamp(none().line)).toBe('none');
		expect(base().line.taxes).toStrictEqual([{ id: 1, subtotal: '0.000000', total: '0.000000' }]);
		expect(none().line.taxes).toStrictEqual([]);
	});
});

describe('row 7: merge, split and increment', () => {
	describe('as row 1 (catalog none, incl., untaxed stored line)', () => {
		const config = configFor({ ...INCL, taxStatusFor: () => 'none' });

		test.each([
			['merge', merge],
			['increment', increment],
		] as const)('%s 1 → 2: net 20 / tax 0, stamped none', (_name, op) => {
			const { line } = op(bare(1, 0), config);
			expect(line).toMatchObject({ quantity: 2, total: '20', total_tax: '0' });
			expect(stamp(line)).toBe('none');
		});

		test('split 3 → 1 + 2: net 10 / tax 0 and net 20 / tax 0, both stamped none', () => {
			const [one, rest] = split(bare(3, 0), config);
			expect(one.line).toMatchObject({ quantity: 1, total: '10', total_tax: '0' });
			expect(rest.line).toMatchObject({ quantity: 2, total: '20', total_tax: '0' });
			expect([stamp(one.line), stamp(rest.line)]).toEqual(['none', 'none']);
		});
	});

	describe.each([
		['incl., taxed (case D)', INCL, 1.9],
		['incl., untaxed (anchored)', INCL, 0],
		['excl., taxed (case C)', EXCL, 1.9],
	] as const)('as row 4 (catalog taxable, %s)', (_name, setup, unitTax) => {
		const base = configFor(setup);
		const config = configFor({ ...setup, taxStatusFor: () => 'taxable' });

		test.each([
			['merge', merge],
			['increment', increment],
		] as const)('%s: identical to base', (_op, op) => {
			expect(op(bare(1, unitTax), config)).toStrictEqual(op(bare(1, unitTax), base));
		});

		test('split: identical to base', () => {
			expect(split(bare(3, unitTax), config)).toStrictEqual(split(bare(3, unitTax), base));
		});
	});
});

describe.each([
	['incl.', INCL],
	['excl.', EXCL],
] as const)('row 8: the resolver answers undefined, %s', (_name, setup) => {
	const run = (unitTax: number) => {
		const taxStatusFor = jest.fn<TaxStatus | undefined, [LineItemInput]>(() => undefined);
		const result = qtyEdit(bare(1, unitTax), 2, configFor({ ...setup, taxStatusFor }));
		return { result, taxStatusFor };
	};

	test.each([0, 1.9])('identical to base, stamped taxable, unit tax %s', (unitTax) => {
		const { result } = run(unitTax);
		expect(result).toStrictEqual(qtyEdit(bare(1, unitTax), 2, configFor(setup)));
		expect(stamp(result.line)).toBe('taxable');
	});

	test('the resolver was asked, once', () => {
		expect(run(0).taxStatusFor).toHaveBeenCalledTimes(1);
	});
});

describe('row 9: no resolver in the config', () => {
	test('prices include tax: anchored to net 20 / tax 3.8, stamped taxable', () => {
		const { line } = qtyEdit(bare(1, 0), 2, configFor(INCL));
		expect(line).toMatchObject({ total: '20', total_tax: '3.8' });
		expect(stamp(line)).toBe('taxable');
	});

	test('prices exclude tax: net 20 / tax 3.8, stamped taxable', () => {
		const { line } = qtyEdit(bare(1, 0), 2, configFor(EXCL));
		expect(line).toMatchObject({ total: '20', total_tax: '3.8' });
		expect(stamp(line)).toBe('taxable');
	});
});

describe.each(
	(['taxable', 'none', 'shipping'] as const).flatMap((status) =>
		[INCL, EXCL].map((setup) => ({
			status,
			setup,
			name: `${status}, ${setup.pricesIncludeTax ? 'incl.' : 'excl.'}`,
		}))
	)
)('row 10: app-created line with pos_data, $name', ({ status, setup }) => {
	const other: TaxStatus = status === 'none' ? 'taxable' : 'none';
	const resolver = () => jest.fn<TaxStatus | undefined, [LineItemInput]>(() => other);

	test.each([
		['qty edit', (line: LineItemInput, c: CartConfig) => qtyEdit(line, 2, c)],
		['merge', merge],
	] as const)('%s: resolver never called, output identical', (_op, op) => {
		const taxStatusFor = resolver();
		const result = op(
			withPosData(status, 1, setup.pricesIncludeTax),
			configFor({ ...setup, taxStatusFor })
		);
		expect(taxStatusFor).not.toHaveBeenCalled();
		expect(result).toStrictEqual(
			op(withPosData(status, 1, setup.pricesIncludeTax), configFor(setup))
		);
	});

	test('split: resolver never called, output identical', () => {
		const taxStatusFor = resolver();
		const result = split(
			withPosData(status, 3, setup.pricesIncludeTax),
			configFor({ ...setup, taxStatusFor })
		);
		expect(taxStatusFor).not.toHaveBeenCalled();
		expect(result).toStrictEqual(
			split(withPosData(status, 3, setup.pricesIncludeTax), configFor(setup))
		);
	});
});

describe.each([
	['incl.', INCL],
	['excl.', EXCL],
] as const)('row 11: the edit form sends tax_status, %s', (_name, setup) => {
	test.each([
		['taxable', 'none'],
		['none', 'taxable'],
	] as const)('the change %s wins over the catalog %s, resolver not called', (status, catalog) => {
		const taxStatusFor = jest.fn<TaxStatus | undefined, [LineItemInput]>(() => catalog);
		const edit = (config: CartConfig) =>
			calculateCartLine(
				{ kind: 'line_item', line: bare(1, 0), changes: { quantity: 2, tax_status: status } },
				config
			);
		const result = edit(configFor({ ...setup, taxStatusFor }));
		expect(taxStatusFor).not.toHaveBeenCalled();
		expect(stamp(result.line)).toBe(status);
		expect(result).toStrictEqual(edit(configFor(setup)));
	});
});

describe('row 12: row 1 on an order with an active 20% coupon', () => {
	test('the coupon replay keeps the line at tax 0', () => {
		const config = configFor({ ...INCL, taxStatusFor: () => 'none' });
		const { line } = qtyEdit(bare(1, 0), 2, config);
		const coupons: CouponContext = {
			coupons: new Map([['twenty', { code: 'twenty', discount_type: 'percent', amount: '20' }]]),
			productCategories: new Map(),
		};
		const result = settleCart(
			{
				line_items: [line],
				coupon_lines: [{ code: 'twenty', discount: '0', discount_tax: '0', meta_data: [] }],
			},
			config,
			{ coupons }
		);
		expect(result).toMatchObject({
			ok: true,
			patch: {
				line_items: [{ subtotal: '20', total: '16', subtotal_tax: '0', total_tax: '0' }],
				discount_tax: '0',
			},
		});
	});
});
