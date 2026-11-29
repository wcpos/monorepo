import { createRetryingVetoedHolds, HOLD_WRITE_RETRY_MS } from './retrying-vetoed-holds';

function setup() {
	const entries = new Map<string, { message: string | null }>();
	const inner = {
		read: jest.fn(async (id: string) => entries.get(id) ?? null),
		record: jest.fn(async (id: string, message: string | null) => {
			entries.set(id, { message });
		}),
		clear: jest.fn(async (id: string) => {
			entries.delete(id);
		}),
	};
	const holds = createRetryingVetoedHolds(inner, { setTimeout, clearTimeout });
	return { entries, inner, holds };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

it('H1 a rejected write is retried until it lands, then stops', async () => {
	const { entries, inner, holds } = setup();
	inner.record.mockRejectedValueOnce(new Error('write failed'));
	await expect(holds.record('leg', 'm')).rejects.toThrow('write failed');
	await jest.advanceTimersByTimeAsync(HOLD_WRITE_RETRY_MS);
	expect(inner.record).toHaveBeenCalledTimes(2);
	expect(entries.get('leg')).toEqual({ message: 'm' });
	await jest.advanceTimersByTimeAsync(10 * HOLD_WRITE_RETRY_MS);
	expect(inner.record).toHaveBeenCalledTimes(2);
});

it('H2 while the write keeps failing, read returns the hold and retries continue', async () => {
	const { inner, holds } = setup();
	inner.record.mockRejectedValue(new Error('write failed'));
	await expect(holds.record('leg', 'm')).rejects.toThrow('write failed');
	await jest.advanceTimersByTimeAsync(3 * HOLD_WRITE_RETRY_MS);
	await expect(holds.read('leg')).resolves.toEqual({ message: 'm' });
	expect(inner.read).not.toHaveBeenCalled();
	expect(inner.record).toHaveBeenCalledTimes(4);
});

it('H3 clear cancels a pending retry', async () => {
	const { inner, holds } = setup();
	inner.record.mockRejectedValue(new Error('write failed'));
	await expect(holds.record('leg', 'm')).rejects.toThrow('write failed');
	await holds.clear('leg');
	await jest.advanceTimersByTimeAsync(3 * HOLD_WRITE_RETRY_MS);
	expect(inner.record).toHaveBeenCalledTimes(1);
	expect(inner.clear.mock.calls).toEqual([['leg']]);
	await expect(holds.read('leg')).resolves.toBeNull();
	expect(inner.read).toHaveBeenCalledWith('leg');
});

it('H4 a write that lands after clear is cleared again', async () => {
	const { entries, inner, holds } = setup();
	let land!: () => void;
	const deferred = new Promise<void>((resolve) => {
		land = resolve;
	});
	inner.record.mockImplementationOnce(async (id, message) => {
		await deferred;
		entries.set(id, { message });
	});
	const writing = holds.record('leg', 'm');
	await holds.clear('leg');
	land();
	await writing;
	expect(inner.clear.mock.calls).toEqual([['leg'], ['leg']]);
	expect(inner.clear.mock.invocationCallOrder[1]).toBeGreaterThan(
		inner.record.mock.invocationCallOrder[0]
	);
	expect(entries.has('leg')).toBe(false);
});

it('H5 dispose cancels pending retries', async () => {
	const { inner, holds } = setup();
	inner.record.mockRejectedValue(new Error('write failed'));
	await expect(holds.record('leg', 'm')).rejects.toThrow('write failed');
	holds.dispose();
	await jest.advanceTimersByTimeAsync(3 * HOLD_WRITE_RETRY_MS);
	expect(inner.record).toHaveBeenCalledTimes(1);
});

it("H6 record rejects with the first attempt's error", async () => {
	const { inner, holds } = setup();
	const error = new Error('write failed');
	inner.record.mockRejectedValueOnce(error);
	await expect(holds.record('leg', 'm')).rejects.toBe(error);
});
