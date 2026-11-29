import { visibleColumnMove } from './columns-form';

jest.mock('@wcpos/components/dnd', () => ({}));
jest.mock('@wcpos/components/form', () => ({}));
jest.mock('@wcpos/components/icon', () => ({}));
jest.mock('@wcpos/components/section-heading', () => ({}));
jest.mock('../../../../contexts/translations', () => ({}));
jest.mock('../../contexts/withheld-fields', () => ({}));

const all = ['a', 'cost_of_goods_sold', 'b', 'c'].map((key) => ({ key }));
const visible = [all[0], all[2], all[3]];

it('moves the first visible column past the hidden column', () => {
	expect(visibleColumnMove(all, visible, 0, 1)).toEqual([0, 2]);
});

it('moves the last visible column to the front', () => {
	expect(visibleColumnMove(all, visible, 2, 0)).toEqual([3, 0]);
});

it('passes indices through when nothing is withheld', () => {
	expect(visibleColumnMove(all, all, 1, 3)).toEqual([1, 3]);
});
