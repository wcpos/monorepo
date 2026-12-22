import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';

import { memoryEngineStorage } from '@wcpos/sync-engine/testing';

import { hasWithheldData, markWithheldData, unmarkWithheldData } from '../../src/store-local';

addRxPlugin(RxDBLocalDocumentsPlugin);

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
