import { createTestT } from '../../../jest/translate';
import { incompleteLine } from './incomplete-line';

it.each([
	['payment', false, 'These figures are not final: the store has not confirmed a payment yet.'],
	['sale', false, 'These figures are not final: the store has not accepted a sale yet.'],
	['missing', false, 'Some sales are still loading, so these figures are incomplete.'],
	['no_answer', false, 'The store has not confirmed these figures yet.'],
	['missing', true, 'Some sales of this session are missing, so these figures are incomplete.'],
	['no_answer', true, 'The store did not confirm these figures.'],
])('C5: %s with final=%s has its own notice', (reason, final, line) => {
	const breakdowns = { incomplete: { reason, final } };
	expect(incompleteLine({ breakdowns }, createTestT(), String)).toBe(line);
});

it('P2: a closure without a mark has no document line', () => {
	expect(incompleteLine({ breakdowns: {} }, createTestT(), String)).toBeUndefined();
});

const payment = { order_number: 'N', amount: '1.09', kind: 'payment', counted: false };
const change = { ...payment, kind: 'change', amount: '0.50' };
const paymentLine =
	'One payment of $1.09 on order N was unresolved when this closure was released. It is in no figure here.';
const changeLine =
	'One change to a payment of $0.50 on order N had no answer when this closure was released. The figures show the order as the till had it.';
const format = (amount: string) => '$' + amount;

it.each([
	{ released: [payment], expected: paymentLine },
	{ released: [change], expected: changeLine },
	{ released: [{ ...payment, counted: true }], expected: undefined },
])('reports only what was left out ($expected)', ({ released, expected }) => {
	expect(incompleteLine({ breakdowns: { released } }, createTestT(), format)).toBe(expected);
});

it.each([
	[
		'change',
		'One change on order N had no answer when this closure was released. The figures show the order as the till had it.',
	],
	[
		'payment',
		'One payment whose amount the till does not have on order N was unresolved when this closure was released. It is in no figure here.',
	],
])('reports a released %s with no amount', (kind, expected) => {
	const released = [{ ...payment, kind, amount: null }];
	const line = incompleteLine({ breakdowns: { released } }, createTestT(), format);
	expect(line).toBe(expected);
	expect(line).not.toContain('$');
});

it('puts each release before the outstanding mark', () => {
	const breakdowns = {
		released: [change, payment],
		incomplete: { reason: 'missing', final: false },
	};
	expect(incompleteLine({ breakdowns }, createTestT(), format)).toBe(
		[
			changeLine,
			paymentLine,
			'Some sales are still loading, so these figures are incomplete.',
		].join(' ')
	);
});

it.each([
	['alone', {}, ''],
	['after the other lines', { released: [payment] }, paymentLine + ' '],
	[
		'after the outstanding mark',
		{ incomplete: { reason: 'no_answer', final: false } },
		'The store has not confirmed these figures yet. ',
	],
])('#4420: says the running total was not checked, %s', (_, others, before) => {
	const breakdowns = { ...others, totals_unread: true };
	expect(incompleteLine({ breakdowns }, createTestT(), format)).toBe(
		before + 'Running total not checked'
	);
});
