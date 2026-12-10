import { createRxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateZSchemaStorage } from 'rxdb/plugins/validate-z-schema';

import type { UserDatabase } from '@wcpos/database';
import '@wcpos/database/plugins';

import {
	readOfflinePinDocument,
	removeOfflinePinDocument,
	writeOfflinePinDocument,
} from '../../src/user-db/offline-pin-records';

jest.mock('uuid', () => ({
	v4: () => `uuid-${Math.random().toString(36).slice(2)}`,
}));

jest.setTimeout(30000);

let db: UserDatabase;

beforeEach(async () => {
	db = (await createRxDatabase({
		name: `offline_pin_records_${Date.now()}_${Math.random().toString(36).slice(2)}`,
		storage: wrappedValidateZSchemaStorage({ storage: getRxStorageMemory() }),
		localDocuments: true,
		ignoreDuplicate: true,
	})) as unknown as UserDatabase;
});

afterEach(async () => {
	await db.close();
});

it('writes, reads back, removes and then reads null on real memory storage', async () => {
	const key = 'offline-pin:site-1:7';
	const record = { verifier: { alg: 'pbkdf2-sha256', iterations: 100000 }, tries: 2 };
	await expect(readOfflinePinDocument(db, key)).resolves.toBeNull();
	await writeOfflinePinDocument(db, key, record);
	await expect(readOfflinePinDocument(db, key)).resolves.toEqual(record);
	await writeOfflinePinDocument(db, key, { ...record, tries: 3 });
	await expect(readOfflinePinDocument(db, key)).resolves.toEqual({ ...record, tries: 3 });
	await removeOfflinePinDocument(db, key);
	await expect(readOfflinePinDocument(db, key)).resolves.toBeNull();
	// Removing an absent document is a no-op.
	await expect(removeOfflinePinDocument(db, key)).resolves.toBeUndefined();
});
