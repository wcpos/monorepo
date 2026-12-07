/** @jest-environment node */

test('persists one native device id and remains stable across calls', async () => {
	jest.resetModules();
	const read = jest.fn().mockRejectedValue(new Error('missing'));
	const write = jest.fn().mockResolvedValue(undefined);
	jest.doMock('expo-file-system/legacy', () => ({
		documentDirectory: 'file:///documents/',
		readAsStringAsync: read,
		writeAsStringAsync: write,
	}));
	jest.doMock('expo-crypto', () => ({ randomUUID: () => 'native-install-id' }));
	const { getDeviceId } = await import('./device-id.native');

	await expect(getDeviceId()).resolves.toBe('native-install-id');
	await expect(getDeviceId()).resolves.toBe('native-install-id');
	expect(read).toHaveBeenCalledTimes(1);
	expect(write).toHaveBeenCalledWith('file:///documents/wcpos_install_id', 'native-install-id');
});

describe('getDisplayPosKey', () => {
	const file = 'file:///documents/wcpos_display_pos_key';
	const getInfoAsync = jest.fn();
	const read = jest.fn();
	const write = jest.fn();
	const getRandomValues = jest.fn((bytes: Uint8Array) => bytes.fill(63));
	let getDisplayPosKey: typeof import('./device-id.native').getDisplayPosKey;
	beforeEach(async () => {
		jest.resetModules();
		getInfoAsync.mockReset().mockResolvedValue({ exists: true });
		read.mockReset();
		write.mockReset().mockImplementation(async (_file, value) => read.mockResolvedValue(value));
		getRandomValues.mockClear();
		jest.doMock('expo-file-system/legacy', () => ({
			documentDirectory: 'file:///documents/',
			getInfoAsync,
			readAsStringAsync: read,
			writeAsStringAsync: write,
		}));
		jest.doMock('expo-crypto', () => ({ getRandomValues }));
		({ getDisplayPosKey } = await import('./device-id.native'));
	});

	test('creates the native key file once and reads it back', async () => {
		getInfoAsync.mockResolvedValue({ exists: false });
		const key = '_'.repeat(43);
		await expect(Promise.all([getDisplayPosKey(), getDisplayPosKey()])).resolves.toEqual([
			key,
			key,
		]);
		expect(getInfoAsync).toHaveBeenCalledWith(file);
		expect(write.mock.calls).toEqual([[file, key]]);
		expect(read.mock.calls).toEqual([[file]]);
	});

	test('reuses an existing native key without writing', async () => {
		read.mockResolvedValue('k'.repeat(43));
		await expect(getDisplayPosKey()).resolves.toBe('k'.repeat(43));
		expect(write).not.toHaveBeenCalled();
	});

	test('rejects when the native key file cannot be read, without creating a key', async () => {
		read.mockRejectedValue(new Error('read refused'));
		await expect(getDisplayPosKey()).rejects.toThrow('read refused');
		expect(getRandomValues).not.toHaveBeenCalled();
		expect(write).not.toHaveBeenCalled();
	});

	test('rejects when the native key file cannot be written', async () => {
		getInfoAsync.mockResolvedValue({ exists: false });
		write.mockRejectedValue(new Error('write refused'));
		await expect(getDisplayPosKey()).rejects.toThrow('write refused');
	});

	test('rejects a stored native value that is not a key', async () => {
		read.mockResolvedValue('invalid-secret');
		await expect(getDisplayPosKey()).rejects.toThrow(
			/^Customer display key in storage is not valid$/
		);
		expect(write).not.toHaveBeenCalled();
	});
});
