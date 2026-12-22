import { ensureLocalDocument, storeDatabase } from './ensure-local-document';

import type { StoreLocalDatabase } from '../reads/store-local';

type Marks = { scopes: Record<string, string[]>; unread?: Record<string, string[]> };
const ID = 'withheld-data';

export async function readUnreadCustomers(db: StoreLocalDatabase, scopeId: string) {
	const doc = await storeDatabase(db).getLocal<Marks>(ID);
	return doc?.toJSON(true).data.unread?.[scopeId] ?? [];
}

export async function addUnreadCustomers(db: StoreLocalDatabase, scopeId: string, ids: string[]) {
	if (!ids.length) return;
	const doc = await ensureLocalDocument<Marks>(db, ID, { scopes: {} });
	const listed = new Set(doc.toJSON(true).data.unread?.[scopeId]);
	if (ids.every((id) => listed.has(id))) return;
	await doc.incrementalModify((data) => {
		const unread = (data.unread ??= {});
		unread[scopeId] = [...new Set([...(unread[scopeId] ?? []), ...ids])];
		return data;
	});
}

export async function dropUnreadCustomers(db: StoreLocalDatabase, scopeId: string, ids: string[]) {
	if (!ids.length) return;
	const doc = await storeDatabase(db).getLocal<Marks>(ID);
	const remove = new Set(ids);
	if (!doc?.toJSON(true).data.unread?.[scopeId]?.some((id) => remove.has(id))) return;
	await doc.incrementalModify((data) => {
		if (data.unread?.[scopeId])
			data.unread[scopeId] = data.unread[scopeId].filter((id) => !remove.has(id));
		return data;
	});
}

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
	const marks = doc?.toJSON(true).data;
	if (!doc || (!marks?.scopes[scopeId]?.includes(key) && !marks?.unread?.[scopeId])) return;
	await doc.incrementalModify((data) => {
		delete data.unread?.[scopeId];
		if (data.scopes[scopeId])
			data.scopes[scopeId] = data.scopes[scopeId].filter((entry) => entry !== key);
		return data;
	});
}
