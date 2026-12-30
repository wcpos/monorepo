/**
 * @jest-environment node
 *
 * Several coupons on one cart, spare cents and traces of a cent, through `settleCart` (#4472).
 *
 * `storeCases` hold WooCommerce 11.2.2's own answer over REST: two decimals, and no tax per line.
 * `modelCases` hold the figures at full width, a line as total + tax. They agree with the store at
 * two decimals, except the last one, which comes from the model only.
 */
import { calculateCartLine } from '../../cart-line';
import { createCartConfig } from '../../config';
import { settleCart } from '../../settle';
import { roundHalfUp } from '../money/precision';
import { recalculateCoupons, type RecalculateInput } from './recalculate';

import type { CartSnapshot } from '../../snapshot';
import type { CouponContext, LineItemInput, TaxRateInput } from '../../types';

type Type = 'percent' | 'fixed_cart' | 'fixed_product';

interface StepsCase {
	name: string;
	pricesIncludeTax?: boolean;
	sequential?: boolean;
	taxRoundAtSubtotal?: boolean;
	rates: TaxRateInput[];
	cart: {
		price: number;
		quantity: number;
		/** Without it the line is built the way the app does it */
		subtotal?: string;
		tax?: string;
		productId?: number;
		regularPrice?: number;
		taxClass?: string;
		untaxed?: boolean;
	}[];
	coupons: {
		discount_type: Type;
		amount: string;
		limit_usage_to_x_items?: number;
		product_ids?: number[];
		excluded_product_ids?: number[];
		product_categories?: number[];
		exclude_sale_items?: boolean;
		maximum_amount?: string;
	}[];
	/** Rows and discount are discount + tax */
	store: { lines: string[]; rows: string[]; discount: string; tax: string; total: string };
}

const taxRates = (...rates: [rate: string, compound?: boolean][]): TaxRateInput[] =>
	rates.map(([rate, compound = false], index) => ({
		id: index + 1,
		rate,
		compound,
		order: index + 1,
		priority: index + 1,
		class: 'standard',
	}));
const tax8875 = taxRates(['8.875']);
const tax20 = taxRates(['20']);
const taxTwo = taxRates(['10'], ['2.2']);
const taxCompound = taxRates(['5'], ['7.5', true]);

const line = (
	price: number,
	quantity: number,
	subtotal: string,
	tax: string,
	productId?: number
) => ({ price, quantity, subtotal, tax, productId });
const coupon = (discount_type: Type) => (amount: string, limit_usage_to_x_items?: number) => ({
	discount_type,
	amount,
	limit_usage_to_x_items,
});
const percent = coupon('percent');
const fixedCart = coupon('fixed_cart');
const fixedProduct = coupon('fixed_product');

type StepsInput = Omit<StepsCase, 'name' | 'store'>;

function buildSteps({ cart, coupons, rates, ...settings }: StepsInput) {
	const config = createCartConfig({
		rates,
		allRates: rates,
		calcTaxes: true,
		pricesIncludeTax: settings.pricesIncludeTax ?? false,
		taxRoundAtSubtotal: settings.taxRoundAtSubtotal ?? false,
		dp: 2,
		shippingTaxClass: '',
		taxClassSlugs: ['standard', 'reduced-rate', 'zero-rate'],
		calcDiscountsSequentially: settings.sequential ?? false,
	});
	const snapshot: CartSnapshot = {
		line_items: cart.map(({ price, quantity, subtotal, tax, ...options }, index) => {
			const posData = {
				price: `${price}`,
				regular_price: `${options.regularPrice ?? price}`,
				tax_status: options.untaxed ? 'none' : 'taxable',
			};
			const raw: LineItemInput = {
				product_id: options.productId ?? index + 1,
				quantity,
				tax_class: options.taxClass ?? '',
				meta_data: [{ key: '_woocommerce_pos_data', value: JSON.stringify(posData) }],
			};
			if (subtotal === undefined) {
				return calculateCartLine({ kind: 'line_item', line: raw }, config).line;
			}
			let taxed = Number(subtotal);
			return {
				...raw,
				subtotal,
				subtotal_tax: tax,
				total: subtotal,
				total_tax: tax,
				taxes: rates.map(({ id, rate, compound }) => {
					const amount = ((compound ? taxed : Number(subtotal)) * Number(rate)) / 100;
					taxed += amount;
					const rateTax = String(Number(amount.toFixed(6)));
					return { id, subtotal: rateTax, total: rateTax };
				}),
			};
		}),
		coupon_lines: coupons.map((_, index) => ({
			code: `coupon-${index}`,
			discount: '0',
			discount_tax: '0',
			meta_data: [],
		})),
	};
	const context: CouponContext = {
		coupons: new Map(
			coupons.map((config, index) => [`coupon-${index}`, { code: `coupon-${index}`, ...config }])
		),
		productCategories: new Map(),
	};
	const settle = (from: CartSnapshot) => {
		const result = settleCart(from, config, { coupons: context });
		if (!result.ok) throw new Error(`settleCart failed: ${JSON.stringify(result.error)}`);
		return result.patch;
	};
	return { snapshot, config, settle };
}

function settleSteps(input: StepsInput, print: (figure: number) => string): StepsCase['store'] {
	const { snapshot, settle } = buildSteps(input);
	const patch = settle(snapshot);
	const show = (...figures: unknown[]) => figures.map((figure) => print(Number(figure))).join('+');
	return {
		lines: patch.line_items!.map(({ total, total_tax }) => show(total, total_tax)),
		rows: patch.coupon_lines!.map(({ discount, discount_tax }) => show(discount, discount_tax)),
		discount: show(patch.discount_total, patch.discount_tax),
		tax: show(patch.total_tax),
		total: show(patch.total),
	};
}

/** All with prices that include tax, coupons one after another. */
const storeCases: StepsCase[] = [
	{
		name: '#4472, the reported cart: fixed cart twice, then 100 % on 4 items (1510006208)',
		rates: taxCompound,
		cart: [
			line(95.12, 0.75, '57.072', '7.34'),
			line(141.1, 0.5, '56.44', '7.26'),
			line(128.17, 7, '717.752', '92.41'),
			line(58.63, 1, '46.904', '6.04'),
		],
		coupons: [fixedCart('524.32'), fixedCart('458.83'), percent('100', 4)],
		store: {
			lines: ['0.01', '5.31', '0.79', '0.00'],
			rows: ['464.51+59.81', '406.50+52.33', '1.05+0.13'],
			discount: '872.05+112.28',
			tax: '0.79',
			total: '6.90',
		},
	},
	{
		name: 'fixed cart, limited fixed product, limited percent (1510000008)',
		rates: taxCompound,
		cart: [line(115.1, 0.667, '63.447686', '8.17'), line(1, 1, '0.826446', '0.11')],
		coupons: [fixedCart('47.06'), fixedProduct('17.97', 2), percent('20', 3)],
		store: {
			lines: ['9.57', '0.00'],
			rows: ['41.70+5.37', '10.62+1.37', '2.39+0.31'],
			discount: '54.71+7.04',
			tax: '1.23',
			total: '10.80',
		},
	},
	{
		name: 'fixed product, then limited fixed product (1510000029)',
		rates: taxCompound,
		cart: [
			line(83.76, 0.667, '50.789018', '6.54'),
			line(19.99, 1, '18.172727', '2.34'),
			line(31, 3, '84.545455', '10.89'),
		],
		coupons: [fixedProduct('5.95'), fixedProduct('20.46', 6)],
		store: {
			lines: ['35.18', '0.00', '14.35'],
			rows: ['24.60+3.17', '79.37+10.22'],
			discount: '103.98+13.39',
			tax: '6.38',
			total: '55.91',
		},
	},
	{
		name: 'fixed cart, fixed product, limited percent (1510000087)',
		rates: tax8875,
		cart: [
			line(74.98, 6.667, '420.077025', '37.28'),
			line(56, 4, '188.235294', '16.71'),
			line(111.08, 0.245, '22.869412', '2.03'),
			line(9.39, 4.5, '35.508403', '3.15'),
		],
		coupons: [fixedCart('338.56'), fixedProduct('27.51'), percent('75', 3)],
		store: {
			lines: ['55.19', '0.00', '10.50', '0.00'],
			rows: ['310.96+27.60', '261.93+23.25', '28.11+2.50'],
			discount: '601.01+53.34',
			tax: '5.83',
			total: '71.52',
		},
	},
	{
		name: 'fixed cart, then limited fixed product: the store asks 0.00 (1510000249)',
		rates: tax8875,
		cart: [line(55, 1, '44', '3.9'), line(114.99, 7, '643.944', '57.15')],
		coupons: [fixedCart('673.57'), fixedProduct('27.82', 3)],
		store: {
			lines: ['0.00', '0.00'],
			rows: ['618.67+54.90', '69.27+6.15'],
			discount: '687.94+61.05',
			tax: '0.00',
			total: '0.00',
		},
	},
	{
		name: 'fixed cart twice, then limited fixed product (1510000263)',
		rates: taxTwo,
		cart: [
			line(94.21, 3, '226.104', '27.58'),
			line(72.87, 0.75, '43.722', '5.33'),
			line(61.46, 1, '49.168', '6'),
		],
		coupons: [fixedCart('103.64'), fixedCart('37.88'), fixedProduct('39.64', 4)],
		store: {
			lines: ['40.44', '23.81', '0.00'],
			rows: ['92.38+11.27', '33.77+4.12', '128.61+15.69'],
			discount: '254.74+31.08',
			tax: '7.83',
			total: '72.08',
		},
	},
	{
		name: 'fixed cart, then limited fixed product on 6 of 12 (1510000961)',
		rates: taxTwo,
		cart: [line(54.63, 7, '316.041322', '38.55'), line(67.87, 5, '280.454545', '34.22')],
		coupons: [fixedCart('546.78'), fixedProduct('13.66', 6)],
		store: {
			lines: ['19.62', '16.51'],
			rows: ['487.32+59.46', '73.04+8.92'],
			discount: '560.36+68.37',
			tax: '4.40',
			total: '40.53',
		},
	},
	{
		name: 'fixed product, fixed cart, percent on 1 item (1510001776)',
		rates: taxCompound,
		cart: [
			line(0.08, 2.5, '0.16', '0.02'),
			line(0.53, 0.245, '0.10388', '0.02'),
			line(36.78, 1, '29.424', '3.79'),
			line(43.22, 0.75, '25.932', '3.34'),
		],
		coupons: [fixedProduct('16.57'), fixedCart('26.89'), percent('10', 1)],
		store: {
			lines: ['0.00', '0.00', '1.01', '4.72'],
			rows: ['25.96+3.34', '23.83+3.06', '0.12+0.01'],
			discount: '49.88+6.42',
			tax: '0.74',
			total: '6.47',
		},
	},
];

const twoFixedCartWhole: Omit<StepsCase, 'name' | 'sequential'> = {
	pricesIncludeTax: true,
	rates: tax8875,
	cart: [line(60.01, 7, '347.165289', '30.81'), line(7.8, 1, '6.446281', '0.57')],
	coupons: [fixedCart('73.11'), fixedCart('45.09')],
	store: {
		lines: ['245.048182+21.75', '0+0'],
		rows: ['67.15+5.96', '41.41+3.68'],
		discount: '108.57+9.63',
		tax: '21.75',
		total: '266.8',
	},
};
const twoFixedCartPart: Omit<StepsCase, 'name' | 'sequential'> = {
	rates: taxTwo,
	cart: [line(30.03, 3.245, '97.44735', '11.88')],
	coupons: [fixedCart('7.11'), fixedCart('11.82')],
	store: {
		lines: ['78.509+9.58'],
		rows: ['7.11655+0.87', '11.8218+1.44'],
		discount: '18.94+2.31',
		tax: '9.58',
		total: '88.09',
	},
};

const modelCases: StepsCase[] = [
	{
		name: 'sequential, two fixed cart, whole (1840000286)',
		sequential: true,
		...twoFixedCartWhole,
	},
	{ name: 'sequential, two fixed cart, part (1840000762)', sequential: true, ...twoFixedCartPart },
	{ name: 'not sequential, two fixed cart, whole (1840000286)', ...twoFixedCartWhole },
	{ name: 'not sequential, two fixed cart, part (1840000762)', ...twoFixedCartPart },
	{
		name: 'percent, then limited fixed product, whole (1840003795)',
		pricesIncludeTax: true,
		rates: taxCompound,
		cart: [line(21, 2, '35.294118', '4.54')],
		coupons: [percent('15'), fixedProduct('10.39', 1)],
		store: {
			lines: ['20.800208+2.68'],
			rows: ['5.29+0.68', '9.2+1.19'],
			discount: '14.49+1.87',
			tax: '2.68',
			total: '23.48',
		},
	},
	{
		name: 'percent, then limited fixed product, part (1840000608)',
		pricesIncludeTax: true,
		rates: taxTwo,
		cart: [line(104.02, 0.667, '57.33995', '6.99')],
		coupons: [percent('66.6'), fixedProduct('3.83', 3)],
		store: {
			lines: ['16.881295+2.06'],
			rows: ['38.18+4.66', '2.27461+0.28'],
			discount: '40.46+4.94',
			tax: '2.06',
			total: '18.94',
		},
	},
	{
		name: 'one fixed cart, spare cents, whole (1840000008)',
		pricesIncludeTax: true,
		rates: tax20,
		cart: [line(29.3, 1, '26.636364', '5.33'), line(122.02, 1, '110.927273', '22.19')],
		coupons: [fixedCart('125.39')],
		store: {
			lines: ['0+0', '33.077273+6.62'],
			rows: ['104.49+20.9'],
			discount: '104.49+20.9',
			tax: '6.62',
			total: '39.7',
		},
	},
	{
		name: 'one fixed cart, spare cents, part (1840000016)',
		rates: tax8875,
		cart: [line(59, 0.75, '44.25', '3.93')],
		coupons: [fixedCart('2.39')],
		store: {
			lines: ['41.855+3.71'],
			rows: ['2.395+0.21'],
			discount: '2.39+0.21',
			tax: '3.71',
			total: '45.57',
		},
	},
	{
		name: 'percent, then limited percent, part (1840001692)',
		sequential: true,
		rates: tax8875,
		cart: [line(138.84, 1.667, '231.44628', '20.54')],
		coupons: [percent('75'), percent('20', 1)],
		store: {
			lines: ['50.91628+4.52'],
			rows: ['173.59+15.41', '6.94+0.62'],
			discount: '180.53+16.02',
			tax: '4.52',
			total: '55.44',
		},
	},
	{
		name: 'a trace of a cent left takes no units (1620000543)',
		sequential: true,
		rates: taxCompound,
		cart: [
			line(11.48, 4, '45.92', '5.92'),
			line(136.37, 0.245, '33.41065', '4.3'),
			line(89.19, 3, '267.57', '34.45'),
			line(113.66, 1, '113.66', '14.63'),
			line(71.97, 3.245, '233.54265', '30.07'),
		],
		coupons: [percent('100', 4), percent('90', 2)],
		store: {
			lines: ['45.92+5.92', '33.41065+4.3', '0+0', '0+0', '104.00265+13.39'],
			rows: ['381.23+49.08', '129.54+16.68'],
			discount: '510.77+65.76',
			tax: '23.61',
			total: '206.94',
		},
	},
	{
		name: 'half a cent below 0 counts as 1 cent (1620000404)',
		sequential: true,
		rates: tax8875,
		cart: [
			line(102.63, 0.245, '25.14435', '2.23'),
			line(36.5, 1.75, '63.875', '5.67'),
			line(0.03, 7, '0.21', '0.02', 2),
			line(66.82, 0.667, '44.56894', '3.96'),
			line(119.29, 4, '477.16', '42.35'),
		],
		coupons: [fixedProduct('34.2'), fixedCart('41.83'), percent('90', 5)],
		store: {
			lines: ['14.8862+1.32', '0+0', '0+0', '1.67165+0.15', '30.95+2.75'],
			rows: ['228.0504+20.23', '41.83254+3.72', '293.67+26.06'],
			discount: '563.45+50.01',
			tax: '4.22',
			total: '51.73',
		},
	},
	{
		name: 'a hair off half a cent is cut at 6 decimals first',
		sequential: true,
		rates: tax8875,
		cart: [
			line(0.02, 7, '0.14', '0.01'),
			line(77.24, 1, '77.24', '6.86'),
			line(90.39, 3.245, '293.31555', '26.03'),
			line(9.99, 1.5, '14.985', '1.33'),
		],
		coupons: [fixedCart('390.04'), percent('75', 5), fixedCart('4.48')],
		store: {
			lines: ['0+0', '0+0', '0+0', '0+0'],
			rows: ['390.04005+34.62', '3.27+0.29', '4.48115+0.4'],
			discount: '385.69+34.23',
			tax: '0',
			total: '0',
		},
	},
];

describe('coupons take the steps of WooCommerce', () => {
	it.each(storeCases)('$name', ({ store, ...cart }) => {
		const till = settleSteps({ ...cart, pricesIncludeTax: true, sequential: true }, (figure) =>
			roundHalfUp(figure, 2).toFixed(2)
		);
		expect({ ...till, lines: till.lines.map((total) => total.split('+')[0]) }).toEqual(store);
	});

	it.each(modelCases)('$name', ({ store, ...cart }) => {
		expect(settleSteps(cart, String)).toEqual(store);
	});
});

/** WooCommerce 11.2.2's own answer at two decimals, a line as total + tax. */
const returnCases: StepsCase[] = [
	{
		name: 'R1 fixed cart twice, prices without tax',
		rates: taxRates(['10']),
		cart: [line(83, 1, '83', '8.3'), line(24, 1, '24', '2.4'), line(15, -1, '-15', '-1.5')],
		coupons: [fixedCart('30'), fixedCart('30')],
		store: {
			lines: ['47.00+4.70', '0.00+0.00', '0.00+0.00'],
			rows: ['30.00+3.00', '30.00+3.00'],
			discount: '60.00+6.00',
			tax: '4.70',
			total: '51.70',
		},
	},
	{
		name: 'R2 percent, prices with tax, a part quantity returned',
		pricesIncludeTax: true,
		rates: tax20,
		cart: [line(49.99, 2, '83.316667', '16.663333'), line(12.5, -0.75, '-7.8125', '-1.5625')],
		coupons: [percent('10')],
		store: {
			lines: ['74.98+15.00', '0.00+0.00'],
			rows: ['8.33+1.67'],
			discount: '8.34+1.67',
			tax: '15.00',
			total: '89.98',
		},
	},
	{
		name: 'R3 fixed product that does not cover the returned line',
		rates: taxRates(['10']),
		cart: [line(40, 1, '40', '4', 1), line(18.5, -2, '-37', '-3.7', 2)],
		coupons: [{ ...fixedProduct('5'), product_ids: [1] }],
		store: {
			lines: ['35.00+3.50', '0.00+0.00'],
			rows: ['5.00+0.50'],
			discount: '5.00+0.50',
			tax: '3.50',
			total: '38.50',
		},
	},
	{
		name: 'R11 percent on every line, a whole line returned',
		sequential: true,
		rates: [],
		cart: [line(100, 1, '100', '0'), line(20, -1, '-20', '0')],
		coupons: [percent('10')],
		store: {
			lines: ['90.00+0.00', '0.00+0.00'],
			rows: ['10.00+0.00'],
			discount: '10.00+0.00',
			tax: '0.00',
			total: '90.00',
		},
	},
];

describe('a returned line while a coupon is on the order', () => {
	const [r1] = returnCases;
	const r7 = {
		...r1,
		cart: [r1.cart[0], r1.cart[2]],
		coupons: [{ ...percent('10'), product_ids: [999] }],
	};
	/** toEqual tells -0 from 0, so a stray sign fails here too. */
	const money = (item: LineItemInput) => ({
		total: Number(item.total),
		total_tax: Number(item.total_tax),
		subtotal: Number(item.subtotal),
		subtotal_tax: Number(item.subtotal_tax),
		taxes: item.taxes!.map((tax) => [tax.id, Number(tax.subtotal), Number(tax.total)]),
	});
	const nothing = { total: 0, total_tax: 0, subtotal: 0, subtotal_tax: 0, taxes: [[1, 0, 0]] };
	const returned = {
		total: -15,
		total_tax: -1.5,
		subtotal: -15,
		subtotal_tax: -1.5,
		taxes: [[1, -1.5, -1.5]],
	};
	/** As `use-remove-coupon.ts`: the coupon rows stay, without a code. */
	const removeCoupons = (
		{ config }: ReturnType<typeof buildSteps>,
		lineItems: LineItemInput[],
		couponLines: RecalculateInput['couponLines']
	) =>
		recalculateCoupons({
			...config,
			taxRates: [...config.rates] as RecalculateInput['taxRates'],
			lineItems,
			couponLines: couponLines.map((row) => ({ ...row, code: null })),
			couponConfigs: new Map(),
			productCategories: new Map(),
		}).lineItems;

	it.each(returnCases)('$name', ({ store, ...cart }) => {
		expect(settleSteps(cart, (figure) => roundHalfUp(figure, 2).toFixed(2))).toEqual(store);
	});

	it('R4 is a return again once the coupons are removed', () => {
		const steps = buildSteps(r1);
		const { line_items, coupon_lines } = steps.settle(steps.snapshot);
		expect(money(line_items![2])).toEqual(nothing);
		const lines = removeCoupons(steps, line_items!, coupon_lines!);
		expect(lines.map(money)).toEqual(steps.snapshot.line_items!.map(money));
		expect(money(lines[2])).toEqual(returned);
	});

	it("R5 is a return again from the store's own shape of the line", () => {
		const steps = buildSteps(r1);
		const { line_items, coupon_lines } = steps.settle(steps.snapshot);
		const stored: LineItemInput = {
			...line_items![2],
			quantity: -1,
			subtotal: '0.00',
			subtotal_tax: '0.00',
			total: '0.00',
			total_tax: '0.00',
			taxes: [{ id: 1, subtotal: '0', total: '0' }],
		};
		const lines = removeCoupons(steps, [...line_items!.slice(0, 2), stored], coupon_lines!);
		expect(money(lines[2])).toEqual(returned);
	});

	it('R6 settles to the same patch a second time', () => {
		const { snapshot, settle } = buildSteps(r1);
		const first = settle(snapshot);
		expect(money(first.line_items![2])).toEqual(nothing);
		expect(settle({ ...snapshot, ...first })).toEqual(first);
	});

	it('R7 counts as 0 under a coupon that gives no discount at all', () => {
		const { snapshot, settle } = buildSteps(r7);
		const { line_items, total } = settle(snapshot);
		expect(line_items!.map(money)).toEqual([money(snapshot.line_items![0]), nothing]);
		expect(Number(total)).toBe(91.3);
	});

	it('R8 stays 0 after the coupon when the line has no POS price (named limit)', () => {
		const steps = buildSteps(r7);
		const [first, second] = steps.snapshot.line_items!;
		const { line_items, coupon_lines } = steps.settle({
			...steps.snapshot,
			line_items: [first, { ...second, meta_data: [] }],
		});
		expect(money(line_items![1])).toEqual(nothing);
		const lines = removeCoupons(steps, line_items!, coupon_lines!);
		expect(money(lines[1])).toEqual(nothing);
	});

	it('R9 a line marked as deleted keeps its amount under a coupon', () => {
		const { snapshot, settle } = buildSteps(r7);
		const [first, second] = snapshot.line_items!;
		const { line_items } = settle({
			...snapshot,
			line_items: [first, { ...second, product_id: null }],
		});
		expect(line_items!.map(money)).toEqual([money(first), returned]);
	});

	it('R10 a sold line with a saved subtotal of 0 keeps it when the coupons are recalculated', () => {
		const steps = buildSteps({ ...r1, cart: [line(24, 1, '0', '0')] });
		const { line_items, coupon_lines } = steps.snapshot;
		const lines = removeCoupons(steps, [...line_items!], [...coupon_lines!]);
		expect(lines.map(money)).toEqual([
			{ total: 24, total_tax: 2.4, subtotal: 0, subtotal_tax: 0, taxes: [[1, 0, 2.4]] },
		]);
	});
});

type SoldOptions = Omit<StepsCase['cart'][number], 'price' | 'quantity' | 'subtotal' | 'tax'>;
const sold = (price: number, quantity: number, options?: SoldOptions) => ({
	price,
	quantity,
	...options,
});
const standardAndReduced = (standard: string, reduced: string) => [
	...taxRates([standard]),
	{ ...taxRates([reduced])[0], id: 2, class: 'reduced-rate' },
];

/**
 * WooCommerce 11.2.2's own answer at two decimals, a line as total + tax. The first six are from a
 * real store, the last six from WooCommerce's own functions.
 */
const builtCases: StepsCase[] = [
	{
		name: 'fixed cart: half a cent less than nothing left on the part quantity',
		pricesIncludeTax: true,
		rates: tax20,
		cart: [sold(52.67, 1), sold(1.93, 2.5)],
		coupons: [fixedCart('50')],
		store: {
			lines: ['6.24+1.25', '0.00+0.00'],
			rows: ['41.67+8.33'],
			discount: '41.67+8.33',
			tax: '1.25',
			total: '7.49',
		},
	},
	{
		name: 'fixed cart: the part quantity comes first',
		pricesIncludeTax: true,
		rates: tax20,
		cart: [sold(12.07, 2.5), sold(60.97, 1)],
		coupons: [fixedCart('75')],
		store: {
			lines: ['0.00+0.00', '13.46+2.69'],
			rows: ['62.50+12.50'],
			discount: '62.50+12.50',
			tax: '2.69',
			total: '16.15',
		},
	},
	{
		name: 'fixed cart: seven of a cheap product used up',
		pricesIncludeTax: true,
		rates: tax20,
		cart: [sold(49.21, 7), sold(0.45, 7)],
		coupons: [fixedCart('180.55')],
		store: {
			lines: ['140.16+28.03', '0.00+0.00'],
			rows: ['150.46+30.09'],
			discount: '149.53+29.90',
			tax: '28.03',
			total: '168.19',
		},
	},
	{
		name: 'fixed cart, tax rounded on the order',
		pricesIncludeTax: true,
		taxRoundAtSubtotal: true,
		rates: tax20,
		cart: [sold(52.67, 1), sold(1.93, 2.5)],
		coupons: [fixedCart('50')],
		store: {
			lines: ['8.44+1.69', '0.00+0.00'],
			rows: ['41.67+8.33'],
			discount: '39.47+7.89',
			tax: '1.69',
			total: '10.13',
		},
	},
	{
		name: 'fixed cart over two tax classes, a tenth of an expensive product',
		pricesIncludeTax: true,
		rates: standardAndReduced('19', '5'),
		cart: [
			sold(31.09, 2.5, { taxClass: 'reduced-rate' }),
			sold(174.2, 2),
			sold(1990.5, 0.1, { taxClass: 'reduced-rate' }),
		],
		coupons: [fixedCart('512.61')],
		store: {
			lines: ['0.00+0.00', '0.00+0.00', '107.20+5.36'],
			rows: ['449.16+63.45'],
			discount: '449.16+63.45',
			tax: '5.36',
			total: '112.56',
		},
	},
	{
		name: 'two lines at one price, one in a class without a rate: percent, then limited fixed product',
		pricesIncludeTax: true,
		taxRoundAtSubtotal: true,
		sequential: true,
		rates: taxRates(['10']),
		cart: [sold(35.76, 1, { taxClass: 'reduced-rate' }), sold(35.76, 5)],
		coupons: [percent('90'), fixedProduct('42.92', 3)],
		store: {
			lines: ['3.58+0.00', '0.00+0.00'],
			rows: ['178.47+14.63', '16.25+1.63'],
			discount: '194.73+16.25',
			tax: '0.00',
			total: '3.58',
		},
	},
	{
		name: 'percent with two rates, an untaxed line and a line on sale',
		pricesIncludeTax: true,
		rates: taxRates(['6.25'], ['1.75']),
		cart: [sold(101.27, 0.667, { untaxed: true }), sold(1.67, 1, { regularPrice: 3.09 })],
		coupons: [percent('25')],
		store: {
			lines: ['50.66+0.00', '1.16+0.09'],
			rows: ['17.28+0.03'],
			discount: '17.28+0.03',
			tax: '0.09',
			total: '51.91',
		},
	},
	{
		name: 'the cents left are kept across a coupon that covers nothing',
		rates: tax20,
		cart: [sold(10, 1), sold(8, 1)],
		coupons: [fixedCart('12'), { ...percent('50'), product_ids: [999] }, fixedCart('5')],
		store: {
			lines: ['1.00+0.20', '0.00+0.00'],
			rows: ['12.00+2.40', '0.00+0.00', '5.00+1.00'],
			discount: '17.00+3.40',
			tax: '0.20',
			total: '1.20',
		},
	},
	{
		name: 'the discount of the order a hair under half a cent, prices without tax',
		taxRoundAtSubtotal: true,
		sequential: true,
		rates: taxRates(['19']),
		cart: [
			sold(85.81, 0.05, { taxClass: 'reduced-rate' }),
			sold(53.71, 0.25),
			sold(38.88, 1.333),
			sold(38.88, 0.1, { regularPrice: 49.6 }),
		],
		coupons: [
			{ ...fixedProduct('15', 5), exclude_sale_items: true },
			{ ...percent('12.5'), excluded_product_ids: [2] },
		],
		store: {
			lines: ['3.10+0.00', '9.68+1.84', '27.84+5.29', '3.41+0.65'],
			rows: ['24.50+4.51', '4.91+0.85'],
			discount: '29.41+5.36',
			tax: '7.78',
			total: '51.80',
		},
	},
	{
		name: 'two lines at one price in two tax classes, 100 % off one item',
		pricesIncludeTax: true,
		taxRoundAtSubtotal: true,
		rates: standardAndReduced('20', '7'),
		cart: [sold(223.14, 3.245), sold(223.14, 1.5, { taxClass: 'reduced-rate' })],
		coupons: [percent('100', 1)],
		store: {
			lines: ['417.46+83.49', '312.81+21.90'],
			rows: ['185.95+37.19'],
			discount: '185.95+37.19',
			tax: '105.39',
			total: '835.66',
		},
	},
	{
		name: 'three lines at one price in two tax classes, fixed product off two items',
		pricesIncludeTax: true,
		taxRoundAtSubtotal: true,
		rates: standardAndReduced('25', '9'),
		cart: [sold(99.62, 1), sold(99.62, 1.333, { taxClass: 'reduced-rate' }), sold(99.62, 0.5)],
		coupons: [fixedProduct('39.85', 2)],
		store: {
			lines: ['58.43+14.61', '73.09+6.58', '39.85+9.96'],
			rows: ['70.00+9.70'],
			discount: '70.00+9.70',
			tax: '31.15',
			total: '202.52',
		},
	},
	{
		name: 'percent off five of six: exactly half a cent goes down',
		pricesIncludeTax: false,
		rates: tax20,
		cart: [sold(10.7, 6)],
		coupons: [percent('55', 5)],
		store: {
			lines: ['34.78+6.96'],
			rows: ['29.42+5.88'],
			discount: '29.42+5.88',
			tax: '6.96',
			total: '41.74',
		},
	},
];

describe('coupons on lines built by the app', () => {
	it.each(builtCases)('$name', ({ store, ...cart }) => {
		expect(settleSteps(cart, (figure) => roundHalfUp(figure, 2).toFixed(2))).toEqual(store);
	});

	it('gives a fixed cart coupon for at most 1 item in 2000 rounds', () => {
		const cart = [sold(100, 2000, { taxClass: 'zero-rate' })];
		const input = { rates: tax20, cart, coupons: [fixedCart('10000', 1)] };
		const store = { total: '190000', tax: '0', discount: '10000+0' };
		expect(settleSteps(input, String)).toMatchObject(store);
	});
});

describe("a returned line and a coupon's maximum spend (#4472)", () => {
	const cartA: StepsInput = {
		sequential: true,
		taxRoundAtSubtotal: true,
		rates: [],
		cart: [sold(29.11, -5), sold(90.93, -1), sold(122.48, 2)],
		coupons: [fixedProduct('3.25')],
	};
	const cartB: StepsInput = {
		pricesIncludeTax: true,
		rates: taxRates(['0.5'], ['7.5']),
		cart: [sold(130.04, -0.75), sold(1524.49, 0.667)],
		coupons: [fixedProduct('0.01', 6)],
	};
	const taxedA = { ...cartA, rates: taxRates(['8.875'], ['7.5', true]) };
	const orderRoundedB = { ...cartB, taxRoundAtSubtotal: true };
	const withMaximum = (input: StepsInput, maximum_amount: string): StepsInput => ({
		...input,
		coupons: input.coupons.map((config) => ({ ...config, maximum_amount })),
	});
	type Patch = ReturnType<ReturnType<typeof buildSteps>['settle']>;
	const returnedLines = (patch: Patch) => patch.line_items!.filter((item) => item.quantity! < 0);
	const subtotals = (patch: Patch) => returnedLines(patch).map((item) => Number(item.subtotal));
	const negative = [-145.55, -90.93];

	it.each<[string, StepsInput, string, number[], string, number[]?]>([
		['X1 over with 0, within as sent', cartA, '194.12', negative, '1.98'],
		['X2 equal to the cart with 0', cartA, '244.96', [0, 0], '238.46'],
		['X3 one cent less than the cart with 0', cartA, '244.95', negative, '1.98'],
		['X4 equal to the cart with the returns', cartA, '8.48', negative, '1.98'],
		['X5 one cent less than the cart with the returns', cartA, '8.47', [0, 0], '238.46'],
		['X6 with a compound tax', taxedA, '194.12', negative, '2.32', [-24.80263, -15.495041]],
		['X7 prices with tax, equal', cartB, '919.30', [-90.305556], '919.30', [-7.22]],
		['X8 prices with tax, one cent less', cartB, '919.29', [0], '1016.83'],
		['X9 tax rounded on the order, equal', orderRoundedB, '919.31', [-90.305556], '919.30'],
		['X10 tax rounded on the order, one cent less', orderRoundedB, '919.30', [0], '1016.83'],
		['X14 tax on top is not counted, equal to the cart with 0', taxedA, '244.96', [0, 0], '279.10'],
		[
			'X15 tax on top is not counted, equal to the cart with the returns',
			taxedA,
			'8.48',
			negative,
			'2.32',
			[-24.80263, -15.495041],
		],
	])('%s', (_name, input, maximum, returned, total, ...[taxes]) => {
		const { snapshot, settle } = buildSteps(withMaximum(input, maximum));
		const patch = settle(snapshot);
		expect({ returned: subtotals(patch), total: Number(patch.total).toFixed(2) }).toEqual({
			returned,
			total,
		});
		if (taxes) {
			expect(returnedLines(patch).map((item) => Number(item.subtotal_tax))).toEqual(taxes);
		}
	});

	it('X1 sends the whole request as app 2.0.7 does', () => {
		const { snapshot, settle } = buildSteps(withMaximum(cartA, '194.12'));
		const patch = settle(snapshot);
		const figures = patch.line_items!.map(({ subtotal, subtotal_tax, total, total_tax }) =>
			[subtotal, subtotal_tax, total, total_tax].map(Number)
		);
		expect(figures).toEqual([
			[-145.55, 0, -145.55, 0],
			[-90.93, 0, -90.93, 0],
			[244.96, 0, 238.46, 0],
		]);
		expect(patch.coupon_lines!.map((row) => Number(row.discount))).toEqual([6.5]);
		expect(Number(patch.total)).toBe(1.98);
	});

	it('X11 counts the returned lines as 0 once the store has answered with the coupon', () => {
		const { snapshot, settle } = buildSteps(withMaximum(cartA, '194.12'));
		const coupon_lines = snapshot.coupon_lines!.map((row) => ({ ...row, id: 7 }));
		const patch = settle({ ...snapshot, coupon_lines });
		expect(subtotals(patch)).toEqual([0, 0]);
		expect(Number(patch.total)).toBe(238.46);
	});

	it('X12 settles to the same patch a second time', () => {
		const { snapshot, settle } = buildSteps(withMaximum(cartA, '194.12'));
		const first = settle(snapshot);
		expect(subtotals(first)).toEqual(negative);
		expect(settle({ ...snapshot, ...first })).toEqual(first);
	});

	it.each([
		['8.48', negative],
		['8.47', [0, 0]],
	])(
		'X13 a second coupon with a maximum of %s after an answered one',
		(maximum_amount, returned) => {
			const coupons = [fixedProduct('3.25'), { ...percent('10'), maximum_amount }];
			const { snapshot, settle } = buildSteps({ ...cartA, coupons });
			const [first, second] = snapshot.coupon_lines!;
			const patch = settle({ ...snapshot, coupon_lines: [{ ...first, id: 7 }, second] });
			expect(subtotals(patch)).toEqual(returned);
		}
	);

	it('takes a second coupon on what the returned lines at 0 were worth', () => {
		const { snapshot, config, settle } = buildSteps(cartA);
		const first = settle(snapshot);
		expect(subtotals(first)).toEqual([0, 0]);
		const enterSecond = (maximum_amount: string) =>
			settleCart({ ...snapshot, ...first }, config, {
				coupons: {
					coupons: new Map([
						['coupon-0', { code: 'coupon-0', ...fixedProduct('3.25') }],
						['second', { code: 'second', ...percent('10'), maximum_amount }],
					]),
					productCategories: new Map(),
				},
				validate: { codes: ['second'], now: 0 },
			});
		expect(enterSecond('8.47')).toMatchObject({
			ok: false,
			error: { code: 'invalid_coupon', rejection: { code: 'maximum_spend_exceeded' } },
		});
		expect(enterSecond('8.48')).toMatchObject({ ok: true });
	});
});

describe('stored lines, step for step as the store takes them', () => {
	interface StoredCase {
		name: string;
		settings: { inclusive: boolean; sequential: boolean; dp: number };
		/** id rate priority class [compound] */
		rates: string[];
		coupons: StepsCase['coupons'];
		/** product quantity class price/regular[/none] subtotal+subtotal_tax rateId:tax,… */
		cart: string[];
		categories?: number[][];
		/** total, tax, discount+tax */
		order: string[];
		rows: string[];
		lines: string[];
	}
	const storedRate = (row: string): TaxRateInput => {
		const [id, rate, priority, taxClass, compound] = row.split(' ');
		const order = Number(priority);
		return { id: Number(id), rate, compound: !!compound, order, priority: order, class: taxClass };
	};
	const storedLine = (row: string): LineItemInput => {
		const [product, quantity, taxClass, prices, amounts, rateTaxes] = row.split(' ');
		const [price, regular_price, tax_status = 'taxable'] = prices.split('/');
		const [subtotal, subtotal_tax] = amounts.split('+');
		const posData = { price, regular_price, tax_status };
		return {
			product_id: Number(product),
			quantity: Number(quantity),
			tax_class: taxClass === 'standard' ? '' : taxClass,
			subtotal,
			subtotal_tax,
			total: subtotal,
			total_tax: subtotal_tax,
			taxes: (rateTaxes === '-' ? [] : rateTaxes.split(',')).map((entry) => {
				const [id, tax] = entry.split(':');
				return { id: Number(id), subtotal: tax, total: tax };
			}),
			meta_data: [{ key: '_woocommerce_pos_data', value: JSON.stringify(posData) }],
		};
	};
	const settleStored = ({ settings, rates, coupons, cart, categories = [] }: StoredCase) => {
		const taxRates = rates.map(storedRate);
		const config = createCartConfig({
			rates: taxRates,
			allRates: taxRates,
			calcTaxes: true,
			pricesIncludeTax: settings.inclusive,
			taxRoundAtSubtotal: true,
			dp: settings.dp,
			shippingTaxClass: '',
			taxClassSlugs: ['standard', 'reduced-rate', 'zero-rate'],
			calcDiscountsSequentially: settings.sequential,
		});
		const configs = coupons.map((config, index) => ({ code: `c${index}`, ...config }));
		const rows = configs.map(({ code }) => ({ code, discount: '0', discount_tax: '0' }));
		const context: CouponContext = {
			coupons: new Map(configs.map((config) => [config.code, config])),
			productCategories: new Map(categories.map((ids, i) => [i + 1, ids.map((id) => ({ id }))])),
		};
		const snapshot: CartSnapshot = { line_items: cart.map(storedLine), coupon_lines: rows };
		const result = settleCart(snapshot, config, { coupons: context });
		if (!result.ok) throw new Error(`settleCart failed: ${JSON.stringify(result.error)}`);
		return result.patch;
	};
	const numbers = (figures: string[]) => figures.map((figure) => figure.split('+').map(Number));

	/** The app's own lines, and the answers of WooCommerce 11.2.2's discount class. */
	it.each<StoredCase>([
		{
			name: 'fixed product, a stored net a millionth from the price (9501727)',
			settings: { inclusive: true, sequential: true, dp: 2 },
			rates: ['1 5.5 1 standard', '2 7 1 reduced-rate'],
			coupons: [fixedProduct('8.91')],
			cart: [
				'1 2.5 standard 24/24 56.872038+3.127962 1:3.127962',
				'2 1 standard 164.83/164.83 156.236967+8.593033 1:8.593033',
				'3 5 reduced-rate 21.14/21.14 98.785048+6.914953 2:6.914953',
				'4 2 standard 2.11/2.11 4+0.22 1:0.220000',
				'5 1 reduced-rate 1574/1574 1471.028037+102.971963 2:102.971963',
			],
			order: ['1819.89', '116.48', '83.52+5.34'],
			rows: ['83.521859+5.343141'],
			lines: ['35.758294', '147.791469', '57.149534', '0', '1462.700934'],
		},
		{
			name: 'fixed cart, a stored net a millionth from the price (9000262)',
			settings: { inclusive: true, sequential: true, dp: 2 },
			rates: ['1 13 1 standard', '2 9.975 2 standard compound', '3 8 1 reduced-rate'],
			coupons: [fixedCart('35.95')],
			cart: [
				'1 0.75 standard 15/15 9.052742+2.197258 1:1.176856,2:1.020402',
				'2 5 standard 18/18 72.42193+17.57807 1:9.414851,2:8.163219',
				'3 12 reduced-rate 4.07/4.07/none 48.84+0 -',
			],
			order: ['114.14', '17.5', '33.67+2.28'],
			rows: ['33.674734+2.280266'],
			lines: ['7.825592', '64.254346', '24.56'],
		},
		{
			name: 'fixed cart and fixed product, a stored net a millionth from the price (9007309)',
			settings: { inclusive: true, sequential: false, dp: 2 },
			rates: ['1 21 1 standard', '2 5.5 1 reduced-rate', '3 7 2 reduced-rate compound'],
			coupons: [fixedCart('361.72'), { ...fixedProduct('13.54', 3), exclude_sale_items: true }],
			cart: [
				'1 1 zero-rate 1111.15/1111.15 1111.15+0 -',
				'2 1 standard 28.61/28.61 23.644628+4.965372 1:4.965372',
				'3 1 zero-rate 28.49/28.49 28.49+0 -',
				'4 1.333 standard 112.17/112.17 123.572406+25.950205 1:25.950205',
				'5 2 standard 41/54.3 67.768594+14.231405 1:14.231405',
				'6 1 zero-rate 25.64/25.64/none 25.64+0 -',
				'7 2.5 reduced-rate 11.35/11.35 25.1362+3.238799 2:1.382491,3:1.856308',
			],
			order: ['1060.47', '6.1', '351.03+42.29'],
			rows: ['322.57145+39.15446', '28.45638+3.13244'],
			lines: ['1025.33', '0', '0', '29.039571', '0', '0', '0.004428'],
		},
		{
			name: 'three decimals, a stored net a millionth from the price (9009707)',
			settings: { inclusive: true, sequential: false, dp: 3 },
			rates: ['1 2.5 1 standard', '2 21 1 reduced-rate'],
			coupons: [fixedCart('16.122'), fixedProduct('2', 4)],
			cart: [
				'1 5 reduced-rate 1.8729/1.8729 7.739255+1.625244 2:1.625244',
				'2 2 standard 124.8/163.24 243.512196+6.087805 1:6.087805',
			],
			order: ['238.843', '5.826', '18.234+1.888'],
			rows: ['14.332014+1.789986', '3.902439+0.097561'],
			lines: ['0.000412', '233.016586'],
		},
		{
			name: 'prices without tax, nets a millionth off and a free line at 0.000001 (6000962)',
			settings: { inclusive: false, sequential: false, dp: 2 },
			rates: ['1 20 1 standard', '2 21 1 reduced-rate'],
			coupons: [fixedCart('25')],
			cart: [
				'1 4 standard 29.74/29.74 118.959999+23.792 1:23.792000',
				'2 4.888 standard 0/1 0.000001+0 1:0.000000',
				'3 1 standard 140.26/140.26 140.260001+28.052 1:28.052000',
				'4 1 standard 14.34/14.34 14.339999+2.868 1:2.868000',
				'5 1.5 zero-rate 8/11.4 12.000001+0 -',
				'6 4 standard 12.86/12.86 51.439999+10.288 1:10.288000',
				'7 11 standard 0/0 0+0 1:0.000000',
			],
			order: ['372.65', '60.65', '25.01+4.35'],
			rows: ['25.005+4.35'],
			lines: ['110.239999', '0.000001', '138.080001', '12.169999', '8.745001', '42.759999', '0'],
		},
		{
			name: 'a fixed cart coupon for at most 3 items (164)',
			settings: { inclusive: true, sequential: false, dp: 2 },
			rates: ['1 0.5 1 standard', '2 7.5 1 reduced-rate'],
			coupons: [fixedCart('6.16', 3)],
			cart: [
				'1 0.53 reduced-rate 7/7 3.451163+0.258837 2:0.258837',
				'2 0.25 zero-rate 2.58/2.58 0.645+0 -',
				'3 0.667 zero-rate 160.54/160.54 107.08018+0 -',
			],
			order: ['105.27', '0.09', '5.99+0.17'],
			rows: ['5.991107+0.170093'],
			lines: ['1.183256', '0', '104.00198'],
		},
		{
			name: 'a fixed cart coupon whose only matching product is returned (4000105)',
			settings: { inclusive: true, sequential: false, dp: 2 },
			rates: ['1 6.25 1 standard', '2 19 2 standard', '3 9.975 1 reduced-rate'],
			coupons: [percent('5', 4), { ...fixedCart('42.61'), product_ids: [2] }],
			cart: [
				'1 0.1 standard 132.66/132.66 10.591617+2.674383 1:0.661976,2:2.012407',
				'2 -1 standard 26.5/26.5 -21.157685+-5.342315 1:-1.322355,2:-4.019960',
			],
			order: ['0', '0', '10.59+2.67'],
			rows: ['0.526946+0.133054', '10.067864+2.542136'],
			lines: ['0', '0'],
		},
		{
			name: 'percent, a product list and a category list (8003981)',
			settings: { inclusive: true, sequential: true, dp: 2 },
			rates: [
				'1 13 1 standard',
				'2 6.25 2 standard',
				'3 13 1 reduced-rate',
				'4 7.5 2 reduced-rate',
			],
			coupons: [{ ...percent('12.5', 5), product_ids: [1, 3], product_categories: [11] }],
			cart: [
				'1 3 standard 25/33.5 62.893082+12.106919 1:8.176101,2:3.930818',
				'2 1 zero-rate 344.84/344.84 344.84+0 -',
				'3 3.596 standard 2.64/2.64 7.960956+1.532484 1:1.034924,2:0.497560',
			],
			categories: [[12], [11, 12], [11]],
			order: ['376.52', '12.07', '51.24+1.57'],
			rows: ['51.244172+1.565828'],
			lines: ['55.027254', '301.73', '7.692612'],
		},
		{
			name: 'fixed_product, a product list and a category list (8000093)',
			settings: { inclusive: true, sequential: false, dp: 2 },
			rates: ['1 12.5 1 standard', '2 9.975 1 reduced-rate'],
			coupons: [{ ...fixedProduct('13.28'), product_ids: [2, 3], product_categories: [12] }],
			cart: [
				'1 4 standard 29.31/29.31 104.213333+13.026667 1:13.026667',
				'2 2 standard 8.84/8.84 15.715556+1.964445 1:1.964445',
				'3 3.068 zero-rate 23.54/23.54 72.22072+0 -',
			],
			categories: [[12], [11], [13]],
			order: ['95.6', '7.12', '103.68+7.87'],
			rows: ['103.676374+7.866666'],
			lines: ['56.995555', '0', '31.47768'],
		},
		{
			name: 'fixed_cart, a product list and a category list (8000686)',
			settings: { inclusive: false, sequential: true, dp: 2 },
			rates: ['1 25 1 standard', '2 5 2 standard', '3 7 1 reduced-rate'],
			coupons: [{ ...fixedCart('9'), product_ids: [1], product_categories: [12] }],
			cart: [
				'1 6 reduced-rate 45.59/45.59 273.54+19.1478 3:19.147800',
				'2 6 reduced-rate 3.8919/3.8919 23.3514+1.634598 3:1.634598',
			],
			categories: [[], [11, 12]],
			order: ['308.04', '20.15', '9+0.63'],
			rows: ['9+0.63'],
			lines: ['269.04', '18.8514'],
		},
	])('$name', (stored) => {
		const { order, rows, lines } = stored;
		const patch = settleStored(stored);
		const discount = `${patch.discount_total}+${patch.discount_tax}`;
		expect({
			order: numbers([patch.total!, patch.total_tax!, discount]),
			rows: patch.coupon_lines!.map((row) => [row.discount, row.discount_tax].map(Number)),
			lines: patch.line_items!.map(({ total }) => [Number(total)]),
		}).toEqual({ order: numbers(order), rows: numbers(rows), lines: numbers(lines) });
	});
});
