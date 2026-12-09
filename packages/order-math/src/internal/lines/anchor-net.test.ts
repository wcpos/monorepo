import { anchoredUnitNet } from './anchor-net';

// P 9.99 at 19% gives a net of 8.394958; the line stored 9.336449 when it was taxed at 7%.
const moved = {
	pricesIncludeTax: true,
	calcTaxes: true,
	subtotal: '9.336449',
	quantity: 1,
	netsFromPrices: [8.394958],
	dp: 2,
};

describe('anchoredUnitNet (#4127)', () => {
	it('anchors a moved line to its stored unit net', () => {
		expect(anchoredUnitNet(moved)).toBe(9.336449);
	});

	it('accepts a numeric stored subtotal', () => {
		expect(anchoredUnitNet({ ...moved, subtotal: 9.336449 })).toBe(9.336449);
	});

	it('never anchors when prices exclude tax', () => {
		expect(anchoredUnitNet({ ...moved, pricesIncludeTax: false })).toBeUndefined();
	});

	it('never anchors when the store does not calculate taxes', () => {
		expect(anchoredUnitNet({ ...moved, calcTaxes: false })).toBeUndefined();
	});

	it.each([0, -1, null, undefined])('never anchors a stored quantity of %p', (quantity) => {
		expect(anchoredUnitNet({ ...moved, quantity })).toBeUndefined();
	});

	it.each(['', undefined, null, 'abc'])('never anchors an unreadable subtotal %p', (subtotal) => {
		expect(anchoredUnitNet({ ...moved, subtotal })).toBeUndefined();
	});

	it('does not anchor inside the 1e-5 tolerance at dp 2', () => {
		expect(
			anchoredUnitNet({ ...moved, subtotal: '18.672898', quantity: 2, netsFromPrices: [18.672897] })
		).toBeUndefined();
		expect(
			anchoredUnitNet({ ...moved, subtotal: '9.336449', netsFromPrices: [9.336449] })
		).toBeUndefined();
	});

	it('does not anchor when the second net (the regular price, legacy shape) matches', () => {
		// P 8.00 and regular 10.00 at 19%: nets 6.722689 and 8.403361; legacy lines store the latter.
		expect(
			anchoredUnitNet({ ...moved, subtotal: '8.403361', netsFromPrices: [6.722689, 8.403361] })
		).toBeUndefined();
	});

	it('anchors when the stored net matches neither price', () => {
		expect(
			anchoredUnitNet({ ...moved, subtotal: '9.336449', netsFromPrices: [8.394958, 10.084034] })
		).toBe(9.336449);
	});

	it('anchors just outside the tolerance', () => {
		expect(anchoredUnitNet({ ...moved, subtotal: '9.33646', netsFromPrices: [9.336449] })).toBe(
			9.33646
		);
	});

	it('rounds the unit half up at the rounding precision for a fractional quantity', () => {
		// 23.341121 / 2.5 = 9.3364484 → 9.336448
		expect(
			anchoredUnitNet({
				...moved,
				subtotal: '23.341121',
				quantity: 2.5,
				netsFromPrices: [20.987395],
			})
		).toBe(9.336448);
		// 23.341122 / 2.5 = 9.3364488 → 9.336449
		expect(
			anchoredUnitNet({
				...moved,
				subtotal: '23.341122',
				quantity: 2.5,
				netsFromPrices: [20.987395],
			})
		).toBe(9.336449);
	});

	it('uses rounding precision dp + 2 above dp 4', () => {
		// dp 6 → precision 8, tolerance 1e-7
		expect(
			anchoredUnitNet({ ...moved, subtotal: '1.00000030', netsFromPrices: [1.0000001], dp: 6 })
		).toBe(1.0000003);
	});
});
