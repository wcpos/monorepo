import { getLogger } from '@wcpos/utils/logger';

import { createRetryingVetoedHolds } from './retrying-vetoed-holds';

const warn = getLogger(['wcpos', 'terminal-payments']).warn;
const failure = new Error('write failed');

function setup(holds = new Map()) {
	const inner = {
		read: jest.fn(async (_id: string) => null),
		record: jest.fn<Promise<void>, [string, string | null]>().mockRejectedValue(failure),
		clear: jest.fn(async (_id: string) => {}),
	};
	const deps = { setTimeout, clearTimeout, holds, onUnpersisted: jest.fn() };
	return { inner, deps, wrapper: createRetryingVetoedHolds(inner, deps) };
}

beforeEach(() => {
	jest.clearAllMocks();
	jest.useFakeTimers();
});
afterEach(() => {
	jest.clearAllTimers();
	jest.useRealTimers();
});

it('H1 reads a failed write from memory and otherwise delegates to durable storage', async () => {
	const { inner, wrapper } = setup();
	await expect(wrapper.record('leg', null)).rejects.toBe(failure);
	await expect(wrapper.read('leg')).resolves.toEqual({ message: null });
	expect(inner.read).not.toHaveBeenCalled();
	await expect(wrapper.read('other')).resolves.toBeNull();
	expect(inner.read).toHaveBeenCalledWith('other');
	const readError = new Error('read failed');
	inner.read.mockRejectedValueOnce(readError);
	await expect(wrapper.read('other')).rejects.toBe(readError);
});

it('H2 retries every five seconds until the write lands', async () => {
	const { inner, wrapper } = setup();
	inner.record.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure).mockResolvedValue();
	await expect(wrapper.record('leg', 'Refused')).rejects.toBe(failure);
	expect(inner.record).toHaveBeenCalledTimes(1);
	await jest.advanceTimersByTimeAsync(4999);
	expect(inner.record).toHaveBeenCalledTimes(1);
	await jest.advanceTimersByTimeAsync(1);
	expect(inner.record).toHaveBeenCalledTimes(2);
	await jest.advanceTimersByTimeAsync(5000);
	expect(inner.record).toHaveBeenCalledTimes(3);
	await jest.advanceTimersByTimeAsync(20000);
	expect(inner.record).toHaveBeenCalledTimes(3);
});

it('H3 does not repeat a pending or successful attention write and logs each failed retry', async () => {
	const { deps, wrapper } = setup();
	let land!: () => void;
	deps.onUnpersisted.mockReturnValueOnce(
		new Promise<void>((resolve) => {
			land = resolve;
		})
	);
	await expect(wrapper.record('leg', 'Refused')).rejects.toBe(failure);
	expect(deps.onUnpersisted.mock.calls).toEqual([['leg']]);
	expect(warn).not.toHaveBeenCalled();
	await jest.advanceTimersByTimeAsync(5000);
	expect(deps.onUnpersisted).toHaveBeenCalledTimes(1);
	land();
	await jest.advanceTimersByTimeAsync(5000);
	expect(deps.onUnpersisted).toHaveBeenCalledTimes(1);
	expect(warn).toHaveBeenCalledTimes(2);
	for (const call of [1, 2]) {
		expect(warn).toHaveBeenNthCalledWith(call, 'Vetoed hold write failed; retrying', {
			context: { rowId: 'leg', error: failure.message },
		});
	}
});

it('H4 clearing cancels a retry and drops the memory hold', async () => {
	const { inner, wrapper } = setup();
	await expect(wrapper.record('leg', null)).rejects.toBe(failure);
	await wrapper.clear('leg');
	expect(inner.clear).toHaveBeenCalledWith('leg');
	await jest.advanceTimersByTimeAsync(20000);
	expect(inner.record).toHaveBeenCalledTimes(1);
	await expect(wrapper.read('leg')).resolves.toBeNull();
	expect(inner.read).toHaveBeenCalledWith('leg');
});

it('H5 clears again when a write lands after the hold was cleared', async () => {
	const { inner, wrapper } = setup();
	let land!: () => void;
	inner.record.mockReturnValueOnce(
		new Promise<void>((resolve) => {
			land = resolve;
		})
	);
	const writing = wrapper.record('leg', null);
	await wrapper.clear('leg');
	expect(inner.clear.mock.calls).toEqual([['leg']]);
	land();
	await writing;
	expect(inner.clear.mock.calls).toEqual([['leg'], ['leg']]);
});

it.each(['before', 'after'])('H6 only B retries when A fails %s B starts', async (when) => {
	const { inner, wrapper } = setup();
	let fail!: (error: Error) => void;
	inner.record.mockReturnValueOnce(
		new Promise<void>((_resolve, reject) => {
			fail = reject;
		})
	);
	const first = expect(wrapper.record('leg', 'A')).rejects.toBe(failure);
	if (when === 'before') {
		fail(failure);
		await first;
	}
	await expect(wrapper.record('leg', 'B')).rejects.toBe(failure);
	if (when === 'after') {
		fail(failure);
		await first;
	}
	await jest.advanceTimersByTimeAsync(5000);
	expect(inner.record.mock.calls).toEqual([
		['leg', 'A'],
		['leg', 'B'],
		['leg', 'B'],
	]);
	await expect(wrapper.read('leg')).resolves.toEqual({ message: 'B' });
});

it('H7 disposal cancels pending retries, prevents late retries and keeps session holds', async () => {
	const { deps, inner, wrapper } = setup();
	await expect(wrapper.record('leg', 'Refused')).rejects.toBe(failure);
	const inFlight = expect(wrapper.record('other', null)).rejects.toBe(failure);
	wrapper.dispose();
	await inFlight;
	await jest.advanceTimersByTimeAsync(20000);
	expect(inner.record).toHaveBeenCalledTimes(2);
	await expect(wrapper.read('leg')).resolves.toEqual({ message: 'Refused' });
	const restarted = createRetryingVetoedHolds(inner, deps);
	await expect(restarted.read('leg')).resolves.toEqual({ message: 'Refused' });
	expect(inner.read).not.toHaveBeenCalled();
});

it('H8 a successful first write keeps the memory hold without retries or attention', async () => {
	const { deps, inner, wrapper } = setup();
	inner.record.mockResolvedValueOnce();
	await wrapper.record('leg', 'Refused');
	await jest.advanceTimersByTimeAsync(20000);
	expect(inner.record).toHaveBeenCalledTimes(1);
	expect(deps.onUnpersisted).not.toHaveBeenCalled();
	expect(warn).not.toHaveBeenCalled();
	await expect(wrapper.read('leg')).resolves.toEqual({ message: 'Refused' });
	expect(inner.read).not.toHaveBeenCalled();
	await wrapper.clear('leg');
	await expect(wrapper.read('leg')).resolves.toBeNull();
	expect(inner.read).toHaveBeenCalledWith('leg');
});

it('H9 a restarted wrapper adopts the write on read but does not repeat successful attention', async () => {
	const first = setup();
	first.deps.onUnpersisted.mockResolvedValueOnce(undefined);
	await expect(first.wrapper.record('leg', 'Refused')).rejects.toBe(failure);
	expect(first.deps.onUnpersisted).toHaveBeenCalledWith('leg');
	first.wrapper.dispose();
	const restarted = setup(first.deps.holds);
	await expect(restarted.wrapper.read('leg')).resolves.toEqual({ message: 'Refused' });
	expect(restarted.inner.record.mock.calls).toEqual([['leg', 'Refused']]);
	await jest.advanceTimersByTimeAsync(4999);
	expect(restarted.inner.record).toHaveBeenCalledTimes(1);
	await jest.advanceTimersByTimeAsync(1);
	expect(restarted.inner.record).toHaveBeenCalledTimes(2);
	expect(first.inner.record).toHaveBeenCalledTimes(1);
	expect(restarted.deps.onUnpersisted).not.toHaveBeenCalled();
	expect(restarted.inner.read).not.toHaveBeenCalled();
});

it('H10 a restarted wrapper reads a persisted hold without rewriting it', async () => {
	const first = setup();
	first.inner.record.mockResolvedValueOnce();
	await first.wrapper.record('leg', 'Refused');
	first.wrapper.dispose();
	const restarted = setup(first.deps.holds);
	await expect(restarted.wrapper.read('leg')).resolves.toEqual({ message: 'Refused' });
	await jest.advanceTimersByTimeAsync(5000);
	expect(restarted.inner.record).not.toHaveBeenCalled();
});

it('H11 retries rejected attention on the next failed write but not after attention lands', async () => {
	const { deps, wrapper } = setup();
	deps.onUnpersisted.mockRejectedValueOnce(failure).mockResolvedValue(undefined);
	await expect(wrapper.record('leg', null)).rejects.toBe(failure);
	expect(deps.onUnpersisted).toHaveBeenCalledTimes(1);
	await jest.advanceTimersByTimeAsync(5000);
	expect(deps.onUnpersisted).toHaveBeenCalledTimes(2);
	await jest.advanceTimersByTimeAsync(5000);
	expect(deps.onUnpersisted).toHaveBeenCalledTimes(2);
});

it('H12 a synchronous throw from onUnpersisted keeps the retry and retries the attention', async () => {
	const { deps, inner, wrapper } = setup();
	deps.onUnpersisted.mockImplementationOnce(() => {
		throw new Error('t');
	});
	await expect(wrapper.record('leg', null)).rejects.toBe(failure);
	await jest.advanceTimersByTimeAsync(5000);
	expect(inner.record).toHaveBeenCalledTimes(2);
	expect(deps.onUnpersisted).toHaveBeenCalledTimes(2);
});

it('H13 onUnpersisted returning false does not count as raised attention', async () => {
	const { deps, wrapper } = setup();
	deps.onUnpersisted.mockReturnValueOnce(false);
	await expect(wrapper.record('leg', null)).rejects.toBe(failure);
	await jest.advanceTimersByTimeAsync(5000);
	expect(deps.onUnpersisted).toHaveBeenCalledTimes(2);
	await jest.advanceTimersByTimeAsync(5000);
	expect(deps.onUnpersisted).toHaveBeenCalledTimes(2);
});

it("H14 a hold persisted by a disposed wrapper stops the restarted wrapper's failed write from raising or retrying", async () => {
	const first = setup();
	let land!: () => void;
	first.inner.record.mockReturnValueOnce(
		new Promise<void>((resolve) => {
			land = resolve;
		})
	);
	const writing = first.wrapper.record('leg', 'Refused');
	first.wrapper.dispose();
	const restarted = setup(first.deps.holds);
	let fail!: (error: Error) => void;
	restarted.inner.record.mockReturnValueOnce(
		new Promise<void>((_resolve, reject) => {
			fail = reject;
		})
	);
	await restarted.wrapper.read('leg');
	land();
	await writing;
	fail(failure);
	await jest.advanceTimersByTimeAsync(0);
	expect(restarted.deps.onUnpersisted).not.toHaveBeenCalled();
	await jest.advanceTimersByTimeAsync(5000);
	expect(restarted.inner.record).toHaveBeenCalledTimes(1);
});
