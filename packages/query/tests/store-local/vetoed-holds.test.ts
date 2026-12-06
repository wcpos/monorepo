import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBDevModePlugin } from 'rxdb/plugins/dev-mode';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateZSchemaStorage } from 'rxdb/plugins/validate-z-schema';

import type { StoreDatabase } from '@wcpos/database';

import { clearVetoedHold, readVetoedHold, recordVetoedHold } from '../../src/store-local';

import type { RxDatabase } from 'rxdb';

addRxPlugin(RxDBDevModePlugin);
addRxPlugin(RxDBLocalDocumentsPlugin);

let name: string;
let handles: RxDatabase[];
let db: StoreDatabase;
const open = async () => {
	const handle = await createRxDatabase({
		name,
		storage: wrappedValidateZSchemaStorage({ storage: getRxStorageMemory() }),
		localDocuments: true,
		multiInstance: false,
		ignoreDuplicate: true,
	});
	handles.push(handle);
	return handle as unknown as StoreDatabase;
};
beforeEach(async () => {
	name = `vetoholds${Math.random().toString(36).slice(2)}`;
	handles = [];
	db = await open();
});
afterEach(async () => {
	for (const handle of handles.reverse()) if (!handle.closed) await handle.close();
});

it('VH1 reads null for a row never vetoed', async () => {
	expect(await readVetoedHold(db, 'leg')).toBeNull();
});

it('VH2 a recorded hold reads back with its message after a reload', async () => {
	await recordVetoedHold(db, 'leg', 'Store said no');
	await handles[0].close();
	expect(await readVetoedHold(await open(), 'leg')).toEqual({
		rowId: 'leg',
		message: 'Store said no',
		vetoedAt: expect.stringMatching(/^\d{4}-.*Z$/),
	});
});

it("VH3 a cleared hold reads null and leaves other rows' holds", async () => {
	await recordVetoedHold(db, 'leg', 'Store said no');
	await recordVetoedHold(db, 'other', null);
	const other = await readVetoedHold(db, 'other');
	expect(other).toMatchObject({ rowId: 'other', message: null });
	await clearVetoedHold(db, 'leg');
	expect(await readVetoedHold(db, 'leg')).toBeNull();
	expect(await readVetoedHold(db, 'other')).toEqual(other);
});
