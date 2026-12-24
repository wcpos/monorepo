import type { UserDatabase } from '@wcpos/database';

/** Reads a device-local RxDB local document (never replicated, no schema); null when absent. */
export async function readOfflinePinDocument<T>(
	userDB: UserDatabase,
	key: string
): Promise<T | null> {
	return ((await userDB.getLocal<T>(key))?.toJSON(true).data as T | undefined) ?? null;
}

/** Writes a device-local RxDB local document (never replicated, no schema). */
export async function writeOfflinePinDocument<T>(
	userDB: UserDatabase,
	key: string,
	data: T
): Promise<void> {
	await userDB.upsertLocal<T>(key, data);
}

/** Removes a device-local RxDB local document (never replicated, no schema) when present. */
export async function removeOfflinePinDocument(userDB: UserDatabase, key: string): Promise<void> {
	const doc = await userDB.getLocal(key);
	if (doc) await doc.remove();
}
