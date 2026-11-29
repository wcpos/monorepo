import { HOLD_READ_RETRY_MS, readVetoedHoldWithRetry } from './read-vetoed-hold';

function setup() {
	const read = jest.fn();
	const wait = jest.fn((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const active = jest.fn(() => true);
	const start = () =>
		readVetoedHoldWithRetry({ read, record: jest.fn(), clear: jest.fn() }, 'leg', wait, active);
	return { read, wait, active, start };
}

beforeEach(() => {
	jest.useFakeTimers({ now: 0 });
});
afterEach(() => {
	jest.useRealTimers();
});

it('RH1 the first read that succeeds is the answer', async () => {
	const { read, wait, start } = setup();
	read.mockResolvedValue({ message: 'Store said no' });
	await expect(start()).resolves.toEqual({ kind: 'hold', message: 'Store said no' });
	expect(read.mock.calls).toEqual([['leg']]);
	expect(wait).not.toHaveBeenCalled();
});

it('RH2 a rejected read is retried after HOLD_READ_RETRY_MS', async () => {
	const { read, start } = setup();
	read.mockRejectedValueOnce(new Error('read failed')).mockResolvedValue(null);
	const answer = start();
	await jest.advanceTimersByTimeAsync(HOLD_READ_RETRY_MS - 1);
	expect(read).toHaveBeenCalledTimes(1);
	await jest.advanceTimersByTimeAsync(1);
	await expect(answer).resolves.toEqual({ kind: 'none' });
	expect(read.mock.calls).toEqual([['leg'], ['leg']]);
});

it('RH3 three rejected reads are unreadable, read at 0, 2500 and 5000 ms', async () => {
	const { read, start } = setup();
	const times: number[] = [];
	read.mockImplementation(async () => {
		times.push(Date.now());
		throw new Error('read failed');
	});
	const answer = start();
	await jest.advanceTimersByTimeAsync(2 * HOLD_READ_RETRY_MS);
	await expect(answer).resolves.toEqual({ kind: 'unreadable' });
	expect(times).toEqual([0, 2500, 5000]);
});

it('RH4 a leg that stopped after a failed read reads no more and is unreadable', async () => {
	const { read, wait, active, start } = setup();
	read.mockRejectedValue(new Error('read failed'));
	const answer = start();
	active.mockReturnValue(false);
	await expect(answer).resolves.toEqual({ kind: 'unreadable' });
	expect(read).toHaveBeenCalledTimes(1);
	expect(wait).not.toHaveBeenCalled();
});
