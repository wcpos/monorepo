/**
 * #4127 vectors: a line in a prices-include-tax store keeps its stored net when its quantity
 * changes. The fixture is plain data (a PHP test in another repo reads it too). Every stored line
 * is built here through the engine — created at `rates_at_create`, then moved to `rates_now` with
 * retaxLine — and the operation runs through the public functions.
 *
 * Against the base commit's source, exactly the `anchored: true` rows fail.
 */
import * as fs from 'fs';
import * as path from 'path';

import { calculateCartLine, requantifyLineItem } from './cart-line';
import { createCartConfig } from './config';
import { recalculateCoupons } from './internal/coupons/recalculate';
import { retaxLine } from './retax-line';

import type { CouponDiscountConfig } from './internal/coupons/discount';
import type { LineItemChanges } from './cart-line';
import type { LineItemInput } from './types';

interface VectorConfig {
	prices_include_tax: boolean;
	dp: number;
	tax_round_at_subtotal: boolean;
	vat_exempt: boolean;
	/** The store calculates taxes (default true). */
	calc_taxes?: boolean;
	/** The customer the line was created for was VAT exempt (default false). */
	vat_exempt_at_create?: boolean;
	rates_at_create: number[];
	rates_now: number[];
}
interface Coupon {
	code: string;
	discount_type: CouponDiscountConfig['discount_type'];
	amount: string;
}
type Operation =
	| { kind: 'quantity'; quantity: number }
	| { kind: 'changes'; changes: LineItemChanges }
	| { kind: 'merge'; add: number }
	| { kind: 'split' }
	| { kind: 'retax'; rates: number[] }
	| { kind: 'coupon_reset'; coupons: Coupon[] }
	| { kind: 'sequence'; steps: Operation[] };
type MoneyFields = Pick<
	LineItemInput,
	'quantity' | 'price' | 'subtotal' | 'total' | 'subtotal_tax' | 'total_tax' | 'taxes'
>;
interface Vector {
	id: string;
	description: string;
	anchored: boolean;
	/** The server build, store and coupon a row's expected values were captured from. */
	server_capture?: Record<string, unknown>;
	config: VectorConfig;
	/** The line as created, before retaxLine moves it to `rates_now`. */
	before_move?: MoneyFields;
	stored: MoneyFields & {
		pos_price: string;
		regular_price?: string;
		/**
		 * legacy: subtotal fields from the regular price, totals from P. no_pos_data: created from
		 * `pos_price`, then its `_woocommerce_pos_data` meta is dropped.
		 */
		shape?: 'legacy' | 'no_pos_data';
		tax_status: 'taxable' | 'none';
	};
	operation: Operation;
	expected: MoneyFields[];
	expected_coupon_lines?: { code: string; discount: string; discount_tax: string }[];
	base_subtotal?: string;
	base_total?: string;
}
interface Fixture {
	issue: string;
	base_commit: string;
	rule: string;
	rates: Record<string, { rate: string; class: string; compound: boolean; order: number }>;
	vectors: Vector[];
}

const fixture: Fixture = JSON.parse(
	fs.readFileSync(path.join(__dirname, '__fixtures__', '4127-anchor-net.json'), 'utf8')
);

const TABLE_IDS = [
	'Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'M1', 'S1', 'S2', 'R1', 'T2',
	'E1', 'U1', 'X1', 'V1', 'P1', 'C1', 'C2', 'C3', 'C4', 'D1',
	'D2', 'C5', 'C6', 'Z1', 'Z2', 'D3', 'D3M', 'D3S', 'N1', 'F1',
]; // prettier-ignore

const rateList = (ids: number[]) =>
	ids.map((id) => ({ id, ...fixture.rates[String(id)], shipping: true }));

const cartConfig = (c: VectorConfig, rates: number[], vatExempt: boolean) =>
	createCartConfig({
		rates: rateList(rates),
		allRates: rateList(rates),
		calcTaxes: c.calc_taxes ?? true,
		vatExempt,
		pricesIncludeTax: c.prices_include_tax,
		taxRoundAtSubtotal: c.tax_round_at_subtotal,
		dp: c.dp,
		shippingTaxClass: '',
		taxClassSlugs: ['standard'],
		calcDiscountsSequentially: false,
	});

const money = (line: LineItemInput): MoneyFields => ({
	quantity: line.quantity,
	price: line.price,
	subtotal: line.subtotal,
	total: line.total,
	subtotal_tax: line.subtotal_tax,
	total_tax: line.total_tax,
	taxes: line.taxes,
});

/** The split hook's money path: one unit, copies of it, then the fractional remainder. */
function split(line: LineItemInput, requantify: (l: LineItemInput, q: number) => LineItemInput) {
	const first = requantify(line, 1);
	const whole = Math.floor(line.quantity ?? 0);
	const remainder = parseFloat(((line.quantity ?? 0) - whole).toFixed(6));
	const lines = Array.from({ length: whole }, () => first);
	if (remainder > 0) lines.push({ ...requantify(first, remainder), quantity: remainder });
	return lines;
}

interface State {
	lines: LineItemInput[];
	rates: number[];
	couponLines?: { code?: string | null; discount?: string; discount_tax?: string }[];
}

function run(state: State, op: Operation, c: VectorConfig): State {
	const config = cartConfig(c, state.rates, c.vat_exempt);
	const requantify = (l: LineItemInput, q: number) => requantifyLineItem(l, q, config).line;
	const [line] = state.lines;
	switch (op.kind) {
		case 'quantity': {
			// A quantity edit takes the changes path; requantifyLineItem (merge, split) must agree.
			const edited = calculateCartLine(
				{ kind: 'line_item', line, changes: { quantity: op.quantity } },
				config
			).line;
			expect(money(requantify(line, op.quantity))).toEqual(money(edited));
			return { ...state, lines: [edited] };
		}
		case 'changes':
			return {
				...state,
				lines: [calculateCartLine({ kind: 'line_item', line, changes: op.changes }, config).line],
			};
		case 'merge':
			return { ...state, lines: [requantify(line, (line.quantity ?? 0) + op.add)] };
		case 'split':
			return { ...state, lines: split(line, requantify) };
		case 'retax':
			return {
				lines: [retaxLine({ kind: 'line_item', line }, cartConfig(c, op.rates, c.vat_exempt)).line],
				rates: op.rates,
			};
		case 'coupon_reset': {
			const result = recalculateCoupons({
				vatExempt: c.vat_exempt,
				lineItems: state.lines,
				couponLines: op.coupons.map(({ code }) => ({ code, discount: '0', discount_tax: '0' })),
				couponConfigs: new Map(
					op.coupons.map((coupon) => [
						coupon.code.toLowerCase(),
						{
							discount_type: coupon.discount_type,
							amount: coupon.amount,
							limit_usage_to_x_items: null,
							product_ids: [],
							excluded_product_ids: [],
							product_categories: [],
							excluded_product_categories: [],
							exclude_sale_items: false,
						},
					])
				),
				pricesIncludeTax: c.prices_include_tax,
				calcDiscountsSequentially: false,
				taxRates: rateList(state.rates),
				productCategories: new Map(),
				taxRoundAtSubtotal: c.tax_round_at_subtotal,
				dp: c.dp,
				calcTaxes: c.calc_taxes ?? true,
			});
			return { ...state, lines: result.lineItems, couponLines: result.couponLines };
		}
		case 'sequence':
			return op.steps.reduce((acc, step) => run(acc, step, c), state);
	}
}

test('the fixture names its base commit and carries every table row', () => {
	expect(fixture.base_commit).toMatch(/^[0-9a-f]{40}$/);
	expect(fixture.vectors.map((v) => v.id)).toEqual(TABLE_IDS);
	// The unfixed engine's value is documented on anchored rows only.
	expect(fixture.vectors.filter((v) => (v.base_subtotal ?? v.base_total) != null)).toEqual(
		fixture.vectors.filter((v) => v.anchored)
	);
});

describe.each(fixture.vectors.map((v) => [v.id, v] as const))('%s', (_id, v) => {
	const c = v.config;
	const createConfig = cartConfig(c, c.rates_at_create, c.vat_exempt_at_create ?? false);
	const create = (price: string, regular?: string) =>
		calculateCartLine(
			{
				kind: 'line_item',
				line: {
					product_id: 1,
					quantity: v.stored.quantity,
					tax_class: '',
					meta_data: [
						{
							key: '_woocommerce_pos_data',
							value: {
								price: Number(price),
								...(regular != null && { regular_price: Number(regular) }),
								tax_status: v.stored.tax_status,
							},
						},
					],
				},
			},
			createConfig
		).line;
	const app = create(v.stored.pos_price, v.stored.regular_price);
	// Legacy/server shape: the subtotal fields are the regular price's, the totals P's.
	const regular = v.stored.shape === 'legacy' ? create(v.stored.regular_price!) : undefined;
	const created = regular
		? {
				...app,
				subtotal: regular.subtotal,
				subtotal_tax: regular.subtotal_tax,
				taxes: app.taxes?.map((tax) => ({
					...tax,
					subtotal: regular.taxes?.find(({ id }) => id === tax.id)?.subtotal,
				})),
			}
		: v.stored.shape === 'no_pos_data'
			? { ...app, meta_data: [] }
			: app;
	const stored = retaxLine(
		{ kind: 'line_item', line: created },
		cartConfig(c, c.rates_now, c.vat_exempt)
	).line;

	it('builds the stored line through the engine', () => {
		if (v.before_move) expect(money(created)).toEqual(v.before_move);
		const {
			pos_price: _price,
			regular_price: _regular,
			shape: _shape,
			tax_status: _status,
			...fields
		} = v.stored;
		expect(money(stored)).toEqual(fields);
	});

	it(`${v.description}`, () => {
		const result = run({ lines: [stored], rates: c.rates_now }, v.operation, c);
		expect(result.lines).toHaveLength(v.expected.length);
		result.lines.forEach((line, index) => {
			const expected = v.expected[index];
			expect(line.quantity).toBe(expected.quantity);
			expect(line.subtotal).toBe(expected.subtotal);
			expect(line.total).toBe(expected.total);
			expect(line.subtotal_tax).toBe(expected.subtotal_tax);
			expect(line.total_tax).toBe(expected.total_tax);
			expect(line.price).toBe(expected.price);
			expect(line.taxes).toEqual(expected.taxes);
		});
		if (v.expected_coupon_lines) {
			expect(
				(result.couponLines ?? []).map(({ code, discount, discount_tax }) => ({
					code,
					discount,
					discount_tax,
				}))
			).toEqual(v.expected_coupon_lines);
		}
	});
});
