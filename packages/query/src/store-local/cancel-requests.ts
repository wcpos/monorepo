import { ensureLocalDocument, storeDatabase } from './ensure-local-document';

import type { StoreLocalDatabase } from '../reads/store-local';

/** A cashier's cancel of a terminal payment (#4015), durable across reloads: a resumed leg voids it, never captures. */
export interface CancelRequest {
	readonly rowId: string;
	readonly requestedAt: string;
}
type Requests = { entries: Record<string, CancelRequest> };
const ID = 'terminal-cancel-requests';

export async function recordCancelRequest(
	storeDB: StoreLocalDatabase,
	rowId: string
): Promise<void> {
	const doc = await ensureLocalDocument<Requests>(storeDB, ID, { entries: {} });
	await doc.incrementalModify((data) => {
		data.entries[rowId] = { rowId, requestedAt: new Date().toISOString() };
		return data;
	});
}

export async function readCancelRequest(
	storeDB: StoreLocalDatabase,
	rowId: string
): Promise<CancelRequest | null> {
	const doc = await storeDatabase(storeDB).getLocal<Requests>(ID);
	return doc?.toJSON(true).data.entries[rowId] ?? null;
}

export async function clearCancelRequest(
	storeDB: StoreLocalDatabase,
	rowId: string
): Promise<void> {
	const doc = await ensureLocalDocument<Requests>(storeDB, ID, { entries: {} });
	await doc.incrementalModify((data) => {
		delete data.entries[rowId];
		return data;
	});
}
