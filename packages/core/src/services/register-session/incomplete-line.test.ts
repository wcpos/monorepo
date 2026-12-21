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
	expect(incompleteLine({ breakdowns }, createTestT())).toBe(line);
});

it('P2: a closure without a mark has no document line', () => {
	expect(incompleteLine({ breakdowns: {} }, createTestT())).toBeUndefined();
});
