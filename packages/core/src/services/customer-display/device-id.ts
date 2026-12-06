import { uuid } from './envelope';
import { DISPLAY_KEY_PATTERN, makeDisplayKey } from './signaling-client';

const DISPLAY_DEVICE_ID_KEY = 'wcpos_display_device_id';
const DISPLAY_POS_KEY = 'wcpos_display_pos_key';

let deviceId: Promise<string> | undefined;
let displayPosKey: Promise<string> | undefined;

export function getDeviceId(): Promise<string> {
	deviceId ??= Promise.resolve()
		.then(() => {
			const browser = window as typeof window & { electron?: { installId?: unknown } };
			if (typeof browser.electron?.installId === 'string' && browser.electron.installId.trim()) {
				return browser.electron.installId;
			}
			const stored = browser.localStorage.getItem(DISPLAY_DEVICE_ID_KEY);
			if (stored) return stored;
			const created = uuid();
			browser.localStorage.setItem(DISPLAY_DEVICE_ID_KEY, created);
			return created;
		})
		.catch((error) => {
			deviceId = undefined;
			throw error;
		});
	return deviceId;
}

export function getDisplayPosKey(): Promise<string> {
	displayPosKey ??= (async () => {
		const storage = window.localStorage;
		const stored = storage.getItem(DISPLAY_POS_KEY);
		if (stored !== null) {
			if (typeof stored === 'string' && DISPLAY_KEY_PATTERN.test(stored)) return stored;
			throw new Error('Customer display key in storage is not valid');
		}
		const created = makeDisplayKey(globalThis.crypto.getRandomValues(new Uint8Array(43)));
		storage.setItem(DISPLAY_POS_KEY, created);
		if (storage.getItem(DISPLAY_POS_KEY) !== created)
			throw new Error('Customer display key could not be stored');
		return created;
	})().catch((error) => {
		displayPosKey = undefined;
		throw error;
	});
	return displayPosKey;
}
