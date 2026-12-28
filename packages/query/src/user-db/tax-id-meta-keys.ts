import type { UserDatabase } from '@wcpos/database';

// A patch release cannot change the sites schema, so each list lives in a local document.
// We also keep it in memory because a form fixes the keys it may delete when it opens.
const lists = new Map<string, string[]>();
const documentId = (siteUuid: string) => `tax-id-meta-keys:${siteUuid}`;

/** The custom field keys this site keeps tax IDs in, in the order spelling; empty until the store has named them. */
export const taxIdMetaKeys = (siteUuid: string | undefined): readonly string[] =>
	siteUuid ? (lists.get(siteUuid) ?? []) : [];

export async function loadTaxIdMetaKeys(userDB: UserDatabase, siteUuid: string): Promise<void> {
	const doc = await userDB.getLocal<{ keys: string[] }>(documentId(siteUuid));
	lists.set(siteUuid, doc ? [...doc.toJSON(true).data.keys] : []);
}

export async function saveTaxIdMetaKeys(
	userDB: UserDatabase,
	siteUuid: string,
	value: unknown
): Promise<void> {
	const keys = Array.isArray(value) ? value.filter((key) => typeof key === 'string') : [];
	await userDB.upsertLocal(documentId(siteUuid), { keys });
	lists.set(siteUuid, keys);
}

export async function removeTaxIdMetaKeys(userDB: UserDatabase, siteUuid: string): Promise<void> {
	await (await userDB.getLocal(documentId(siteUuid)))?.remove();
	lists.delete(siteUuid);
}
