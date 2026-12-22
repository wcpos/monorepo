import { ensureLocalDocument, storeDatabase } from './ensure-local-document';

import type { StoreLocalDatabase } from '../reads/store-local';

type Marks = {
	scopes: Record<string, string[]>;
	unread?: Record<string, string[]>;
	receipts?: Record<string, string[]>;
};
type List = 'unread' | 'receipts';
const ID = 'withheld-data';

async function readIds(list: List, db: StoreLocalDatabase, scopeId: string) {
	const doc = await storeDatabase(db).getLocal<Marks>(ID);
	return doc?.toJSON(true).data[list]?.[scopeId] ?? [];
}

async function addIds(list: List, db: StoreLocalDatabase, scopeId: string, ids: string[]) {
	if (!ids.length) return;
	const doc = await ensureLocalDocument<Marks>(db, ID, { scopes: {} });
	const listed = new Set(doc.toJSON(true).data[list]?.[scopeId]);
	if (ids.every((id) => listed.has(id))) return;
	await doc.incrementalModify((data) => {
		const scopes = (data[list] ??= {});
		scopes[scopeId] = [...new Set([...(scopes[scopeId] ?? []), ...ids])];
		return data;
	});
}

async function dropIds(list: List, db: StoreLocalDatabase, scopeId: string, ids: string[]) {
	if (!ids.length) return;
	const doc = await storeDatabase(db).getLocal<Marks>(ID);
	const remove = new Set(ids);
	if (!doc?.toJSON(true).data[list]?.[scopeId]?.some((id) => remove.has(id))) return;
	await doc.incrementalModify((data) => {
		const scopes = data[list];
		if (scopes?.[scopeId]) scopes[scopeId] = scopes[scopeId].filter((id) => !remove.has(id));
		return data;
	});
}

export const readUnreadCustomers = readIds.bind(null, 'unread');
export const addUnreadCustomers = addIds.bind(null, 'unread');
export const dropUnreadCustomers = dropIds.bind(null, 'unread');
export const readReceiptRows = readIds.bind(null, 'receipts');
export const addReceiptRows = addIds.bind(null, 'receipts');
export const dropReceiptRows = dropIds.bind(null, 'receipts');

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
	if (
		!doc ||
		(!marks?.scopes[scopeId]?.includes(key) &&
			!marks?.unread?.[scopeId] &&
			!marks?.receipts?.[scopeId])
	)
		return;
	await doc.incrementalModify((data) => {
		delete data.unread?.[scopeId];
		delete data.receipts?.[scopeId];
		if (data.scopes[scopeId])
			data.scopes[scopeId] = data.scopes[scopeId].filter((entry) => entry !== key);
		return data;
	});
}
