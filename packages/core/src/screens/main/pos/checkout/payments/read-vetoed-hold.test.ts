import { readVetoedHoldWithRetry } from './read-vetoed-hold';

const read = jest.fn();
const holds = { read, record: jest.fn(), clear: jest.fn() };
const wait = jest.fn(async (_ms: number) => {});
beforeEach(() => {
	read.mockReset();
	wait.mockClear();
});

it('RH1 returns a hold on the first read without waiting', async () => {
	read.mockResolvedValue({ message: 'Store says no' });
	expect(await readVetoedHoldWithRetry(holds, 'leg', wait, () => true)).toEqual({
		kind: 'hold',
		message: 'Store says no',
	});
	expect(read.mock.calls).toEqual([['leg']]);
	expect(wait).not.toHaveBeenCalled();
});

it('RH2 two rejections then no hold returns none', async () => {
	const error = new Error('read failed');
	read.mockRejectedValueOnce(error).mockRejectedValueOnce(error).mockResolvedValue(null);
	expect(await readVetoedHoldWithRetry(holds, 'leg', wait, () => true)).toEqual({ kind: 'none' });
	expect(read.mock.calls).toEqual([['leg'], ['leg'], ['leg']]);
	expect(wait.mock.calls).toEqual([[2500], [2500]]);
});

it('RH3 three rejections return unreadable', async () => {
	read.mockRejectedValue(new Error('read failed'));
	expect(await readVetoedHoldWithRetry(holds, 'leg', wait, () => true)).toEqual({
		kind: 'unreadable',
	});
	expect(read).toHaveBeenCalledTimes(3);
	expect(wait.mock.calls).toEqual([[2500], [2500]]);
});

it('RH4 an inactive leg does not wait or read again after rejection', async () => {
	read.mockRejectedValue(new Error('read failed'));
	expect(await readVetoedHoldWithRetry(holds, 'leg', wait, () => false)).toEqual({
		kind: 'unreadable',
	});
	expect(read).toHaveBeenCalledTimes(1);
	expect(wait).not.toHaveBeenCalled();
});
