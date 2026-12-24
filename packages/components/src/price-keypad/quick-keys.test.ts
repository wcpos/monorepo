import { quickKeys } from './quick-keys';

it('returns distinct keys in ascending order', () => {
	expect(quickKeys([20, 10, 5, 10])).toEqual([5, 10, 20]);
});

it('keeps the eight smallest keys', () => {
	expect(quickKeys([60, 10, 15, 20, 25, 30, 40, 50, 5])).toEqual([5, 10, 15, 20, 25, 30, 40, 50]);
});

it('returns no keys for an empty list', () => {
	expect(quickKeys([])).toEqual([]);
});
