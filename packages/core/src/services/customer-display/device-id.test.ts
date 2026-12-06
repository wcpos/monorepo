/** @jest-environment node */

describe('getDeviceId', () => {
	beforeEach(() => {
		jest.resetModules();
	});

	test('reuses the display device id and is stable across calls', async () => {
		const getItem = jest.fn(() => 'existing-install');
		Object.assign(globalThis, {
			window: {
				localStorage: { getItem, setItem: jest.fn() },
				crypto: { randomUUID: jest.fn(() => 'new-install') },
			},
		});
		const { getDeviceId } = await import('./device-id');

		await expect(getDeviceId()).resolves.toBe('existing-install');
		await expect(getDeviceId()).resolves.toBe('existing-install');
		expect(getItem).toHaveBeenCalledWith('wcpos_display_device_id');
		expect(getItem).toHaveBeenCalledTimes(1);
	});

	test('persists a fallback v4 id under the display-specific key without randomUUID', async () => {
		const setItem = jest.fn();
		Object.assign(globalThis, {
			crypto: {
				getRandomValues: (array: Uint8Array) => {
					for (let i = 0; i < array.length; i += 1) array[i] = (i * 37 + 11) % 256;
					return array;
				},
			},
			window: {
				localStorage: { getItem: () => null, setItem },
				crypto: {},
			},
		});
		const { getDeviceId } = await import('./device-id');

		const id = await getDeviceId();
		expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(setItem).toHaveBeenCalledWith('wcpos_display_device_id', id);
	});

	test('retries after device id storage fails', async () => {
		const getItem = jest.fn().mockImplementationOnce(() => {
			throw new Error('storage unavailable');
		});
		Object.assign(globalThis, {
			crypto: { randomUUID: () => 'new-display-id' },
			window: {
				localStorage: { getItem, setItem: jest.fn() },
				crypto: { randomUUID: () => 'new-display-id' },
			},
		});
		const { getDeviceId } = await import('./device-id');

		await expect(getDeviceId()).rejects.toThrow('storage unavailable');
		await expect(getDeviceId()).resolves.toBe('new-display-id');
		expect(getItem).toHaveBeenCalledTimes(2);
	});
});

describe('getDisplayPosKey', () => {
	const key = 'k'.repeat(43);
	const getItem = jest.fn();
	const setItem = jest.fn();
	let getDisplayPosKey: typeof import('./device-id').getDisplayPosKey;
	beforeEach(async () => {
		jest.resetModules();
		getItem.mockReset().mockReturnValue(null);
		setItem.mockReset().mockImplementation((_name, value) => getItem.mockReturnValue(value));
		Object.assign(globalThis, {
			window: { localStorage: { getItem, setItem } },
			crypto: { getRandomValues: (bytes: Uint8Array) => bytes.fill(255) },
		});
		({ getDisplayPosKey } = await import('./device-id'));
	});

	test('creates the key once, stores it and reads it back', async () => {
		const [created, reused] = await Promise.all([getDisplayPosKey(), getDisplayPosKey()]);
		expect(created).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(created).toBe('_'.repeat(43));
		expect(reused).toBe(created);
		expect(setItem).toHaveBeenCalledTimes(1);
		expect(setItem).toHaveBeenCalledWith('wcpos_display_pos_key', created);
		expect(getItem.mock.calls).toEqual([['wcpos_display_pos_key'], ['wcpos_display_pos_key']]);
	});

	test('reuses a stored key without writing', async () => {
		getItem.mockReturnValue(key);
		await expect(getDisplayPosKey()).resolves.toBe(key);
		expect(setItem).not.toHaveBeenCalled();
	});

	test('rejects when storage refuses the read, and retries storage on the next call', async () => {
		getItem.mockReturnValue(key).mockImplementationOnce(() => {
			throw new Error('read refused');
		});
		await expect(getDisplayPosKey()).rejects.toThrow('read refused');
		await expect(getDisplayPosKey()).resolves.toBe(key);
		expect(setItem).not.toHaveBeenCalled();
	});

	test('rejects when storage refuses the write', async () => {
		setItem.mockImplementation(() => {
			throw new Error('write refused');
		});
		await expect(getDisplayPosKey()).rejects.toThrow('write refused');
	});

	test('rejects when the stored key does not read back', async () => {
		setItem.mockImplementation(() => undefined);
		await expect(getDisplayPosKey()).rejects.toThrow('could not be stored');
	});

	test('rejects a stored value that is not a key, without overwriting or echoing it', async () => {
		getItem.mockReturnValue('invalid-secret');
		await expect(getDisplayPosKey()).rejects.toThrow(
			/^Customer display key in storage is not valid$/
		);
		expect(setItem).not.toHaveBeenCalled();
	});
});
