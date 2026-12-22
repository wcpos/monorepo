import { ensureLocalDocument, storeDatabase } from './ensure-local-document';

import type { StoreLocalDatabase } from '../reads/store-local';

type Marks = { scopes: Record<string, string[]> };
const ID = 'withheld-data';

export async function hasWithheldData(db: StoreLocalDatabase, scopeId: string, key: string) {
	const doc = await storeDatabase(db).getLocal<Marks>(ID);
	return doc?.toJSON(true).data.scopes[scopeId]?.includes(key) ?? false;
}

export async function markWithheldData(db: StoreLocalDatabase, scopeId: string, key: string) {
	const doc = await ensureLocalDocument<Marks>(db, ID, { scopes: {} });
	if (doc.toJSON(true).data.scopes[scopeId]?.includes(key)) return;
	await doc.incrementalModify((data) => {
		const marked = (data.scopes[scopeId] ??= []);
		if (!marked.includes(key)) marked.push(key);
		return data;
	});
}

export async function unmarkWithheldData(db: StoreLocalDatabase, scopeId: string, key: string) {
	const doc = await storeDatabase(db).getLocal<Marks>(ID);
	if (!doc?.toJSON(true).data.scopes[scopeId]?.includes(key)) return;
	await doc.incrementalModify((data) => {
		data.scopes[scopeId] = data.scopes[scopeId].filter((entry) => entry !== key);
		return data;
	});
}
