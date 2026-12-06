import * as Crypto from 'expo-crypto';
import * as FileSystem from 'expo-file-system/legacy';

import { DISPLAY_KEY_PATTERN, makeDisplayKey } from './signaling-client';

const INSTALL_ID_FILE = `${FileSystem.documentDirectory}wcpos_install_id`;
const KEY_FILE = `${FileSystem.documentDirectory}wcpos_display_pos_key`;

let deviceId: Promise<string> | undefined;
let displayPosKey: Promise<string> | undefined;

export function getDeviceId(): Promise<string> {
	deviceId ??= FileSystem.readAsStringAsync(INSTALL_ID_FILE).catch(async () => {
		const created = Crypto.randomUUID();
		await FileSystem.writeAsStringAsync(INSTALL_ID_FILE, created);
		return created;
	});
	return deviceId;
}

export function getDisplayPosKey(): Promise<string> {
	displayPosKey ??= (async () => {
		if ((await FileSystem.getInfoAsync(KEY_FILE)).exists) {
			const stored = await FileSystem.readAsStringAsync(KEY_FILE);
			if (DISPLAY_KEY_PATTERN.test(stored)) return stored;
			throw new Error('Customer display key in storage is not valid');
		}
		const created = makeDisplayKey(Crypto.getRandomValues(new Uint8Array(43)));
		await FileSystem.writeAsStringAsync(KEY_FILE, created);
		if ((await FileSystem.readAsStringAsync(KEY_FILE)) !== created)
			throw new Error('Customer display key could not be stored');
		return created;
	})().catch((error) => {
		displayPosKey = undefined;
		throw error;
	});
	return displayPosKey;
}
