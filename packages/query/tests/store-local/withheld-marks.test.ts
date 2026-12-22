import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';

import { memoryEngineStorage } from '@wcpos/sync-engine/testing';

import { hasWithheldData, markWithheldData, unmarkWithheldData } from '../../src/store-local';
import {
	addUnreadCustomers,
	dropUnreadCustomers,
	readUnreadCustomers,
} from '../../src/store-local/withheld-marks';

addRxPlugin(RxDBLocalDocumentsPlugin);

it('F8 unread lists survive reopening, skip unchanged writes and clear only on their own gain', async () => {
	const options = {
		name: 'unreadmarks',
		storage: memoryEngineStorage(),
		localDocuments: true,
		multiInstance: false,
	};
	let db = await createRxDatabase(options);
	try {
		await addUnreadCustomers(db, 'a', []);
		expect(await db.getLocal('withheld-data')).toBeNull();
		await markWithheldData(db, 'a', 'contact');
		expect(await readUnreadCustomers(db, 'a')).toEqual([]);
		await addUnreadCustomers(db, 'a', ['one', 'one', 'two']);
		await addUnreadCustomers(db, 'b', ['one']);
		const doc = await db.getLocal('withheld-data');
		await addUnreadCustomers(db, 'a', ['one']);
		await dropUnreadCustomers(db, 'a', ['gone']);
		expect((await db.getLocal('withheld-data'))?.revision).toBe(doc!.revision);
		await db.close();
		db = await createRxDatabase(options);
		expect(await readUnreadCustomers(db, 'a')).toEqual(['one', 'two']);
		await dropUnreadCustomers(db, 'a', ['two']);
		expect(await readUnreadCustomers(db, 'a')).toEqual(['one']);
		await unmarkWithheldData(db, 'a', 'contact');
		expect((await db.getLocal('withheld-data'))?.toJSON(true).data).toMatchObject({
			unread: { b: ['one'] },
		});
		expect(await readUnreadCustomers(db, 'a')).toEqual([]);
	} finally {
		await db.close();
	}
});

it('E4 marks survive reopening, are scoped and write only once', async () => {
	const options = {
		name: 'withheldmarks',
		storage: memoryEngineStorage(),
		localDocuments: true,
		multiInstance: false,
	};
	let db = await createRxDatabase(options);
	try {
		expect(await hasWithheldData(db, 'a', 'contact')).toBe(false);
		await markWithheldData(db, 'a', 'contact');
		const doc = await db.getLocal('withheld-data');
		await markWithheldData(db, 'a', 'contact');
		expect((await db.getLocal('withheld-data'))?.revision).toBe(doc!.revision);
		expect(doc!.toJSON(true).data).toEqual({ scopes: { a: ['contact'] } });
		await markWithheldData(db, 'b', 'contact');
		await markWithheldData(db, 'a', 'other');
		await db.close();
		db = await createRxDatabase(options);
		expect(await hasWithheldData(db, 'a', 'contact')).toBe(true);
		await unmarkWithheldData(db, 'a', 'contact');
		expect(await hasWithheldData(db, 'a', 'contact')).toBe(false);
		expect(await hasWithheldData(db, 'a', 'other')).toBe(true);
		expect(await hasWithheldData(db, 'b', 'contact')).toBe(true);
	} finally {
		await db.close();
	}
});
