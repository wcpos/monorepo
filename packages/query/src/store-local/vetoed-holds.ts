import { ensureLocalDocument, storeDatabase } from './ensure-local-document';

import type { StoreLocalDatabase } from '../reads/store-local';

/** A vetoed capture whose card hold the till is voiding (#3893), durable across reloads, pulls and cashier switches. */
export interface VetoedHold {
	readonly rowId: string;
	/** The store's veto sentence, shown again on the resumed leg. */
	readonly message: string | null;
	readonly vetoedAt: string;
}
type Holds = { entries: Record<string, VetoedHold> };
const ID = 'vetoed-holds';

export async function recordVetoedHold(
	storeDB: StoreLocalDatabase,
	rowId: string,
	message: string | null
) {
	const doc = await ensureLocalDocument<Holds>(storeDB, ID, { entries: {} });
	await doc.incrementalModify((data) => {
		data.entries[rowId] = { rowId, message, vetoedAt: new Date().toISOString() };
		return data;
	});
}

export async function readVetoedHold(
	storeDB: StoreLocalDatabase,
	rowId: string
): Promise<VetoedHold | null> {
	const doc = await storeDatabase(storeDB).getLocal<Holds>(ID);
	return doc?.toJSON(true).data.entries[rowId] ?? null;
}

export async function clearVetoedHold(storeDB: StoreLocalDatabase, rowId: string) {
	const doc = await ensureLocalDocument<Holds>(storeDB, ID, { entries: {} });
	await doc.incrementalModify((data) => {
		delete data.entries[rowId];
		return data;
	});
}
