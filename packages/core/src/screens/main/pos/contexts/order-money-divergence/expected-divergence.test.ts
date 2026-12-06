import { declaredLineCandidates, isExpectedDivergence } from './expected-divergence';

const declared = new Set(['u1', 'u2']);
const field = (field: string, expected: string, got: string, decimals: number | null = 2) => ({
	field,
	expected,
	got,
	decimals,
});
const credit = field('coupon_lines[u1].discount', '0.00', '50.00');
const discount = field('discount_total', '0.00', '50.00');
const total = field('total', '110.00', '60.00');
const sale = [credit, discount, total];

it('XD1 one declared line explains the discount and total', () => {
	expect(isExpectedDivergence(sale, declared)).toBe(true);
});

it('XD2 sums both lines and requires both to be declared', () => {
	const fields = [
		{ ...credit, got: '30.00' },
		field('coupon_lines[u2].discount', '0.00', '20.00'),
		discount,
		total,
	];
	expect(isExpectedDivergence(fields, declared)).toBe(true);
	expect(isExpectedDivergence(fields, new Set(['u1']))).toBe(false);
});

it('XD3 a line item tax difference rules out classification', () => {
	const fields = [...sale, field('line_items[l1].total_tax', '1.00', '1.10')];
	expect(declaredLineCandidates(fields)).toBeNull();
	expect(isExpectedDivergence(fields, declared)).toBe(false);
});

it('XD4 two minor units outside the declared sum is a real difference', () => {
	expect(isExpectedDivergence([credit, discount, { ...total, got: '59.98' }], declared)).toBe(
		false
	);
});

it('XD5 one minor unit outside the declared sum is expected', () => {
	expect(isExpectedDivergence([credit, discount, { ...total, got: '59.99' }], declared)).toBe(true);
});

it('XD6 order tax and tax line changes each rule out an expected divergence', () => {
	for (const name of ['total_tax', 'tax_lines[3].tax_total']) {
		expect(isExpectedDivergence([...sale, field(name, '10.00', '5.45')], declared)).toBe(false);
	}
});

it('XD7 includes discount tax in both the line sum and the order discount rise', () => {
	const fields = [
		{ ...credit, got: '45.45' },
		field('coupon_lines[u1].discount_tax', '0.00', '4.55'),
		{ ...discount, got: '45.45' },
		total,
	];
	expect(isExpectedDivergence([...fields, field('discount_tax', '0.00', '4.55')], declared)).toBe(
		true
	);
	expect(isExpectedDivergence(fields, declared)).toBe(false);
});

it('XD8 a declared line with no aggregate cannot be checked and banners', () => {
	expect(isExpectedDivergence([credit], declared)).toBe(false);
});

it('XD9 a matching aggregate cannot explain an undeclared line', () => {
	expect(
		isExpectedDivergence(
			[{ ...credit, field: 'coupon_lines[u9].discount' }, discount, total],
			new Set(['u1'])
		)
	).toBe(false);
});

it('XD10 an unparseable field rules out classification', () => {
	const fields = [credit, discount, { ...total, decimals: null }];
	expect(declaredLineCandidates(fields)).toBeNull();
	expect(isExpectedDivergence(fields, declared)).toBe(false);
});

it('XD11 the coarsest comparison width sets the one-unit tolerance', () => {
	const fields = [field(credit.field, '0.000000', '50.000000', 6), { ...total, got: '59.99' }];
	expect(isExpectedDivergence(fields, declared)).toBe(true);
});

it('XD12 an integer-spelled field cannot loosen the tolerance past one cent', () => {
	const fields = [
		field(credit.field, '0', '50', 0),
		field(discount.field, '0.000000', '50.000000', 6),
	];
	const comparedTotal = field('total', '110.000000', '59.500000', 6);
	expect(isExpectedDivergence([...fields, comparedTotal], declared)).toBe(false);
	expect(isExpectedDivergence([...fields, { ...comparedTotal, got: '59.990000' }], declared)).toBe(
		true
	);
});

it('XD13 a three-decimal store gets a one-unit tolerance at its own width', () => {
	const fields = [
		field(credit.field, '0.000', '50.000', 3),
		field(discount.field, '0.000', '50.000', 3),
	];
	const comparedTotal = field('total', '110.000', '59.998', 3);
	expect(isExpectedDivergence([...fields, comparedTotal], declared)).toBe(false);
	expect(isExpectedDivergence([...fields, { ...comparedTotal, got: '59.999' }], declared)).toBe(
		true
	);
});
