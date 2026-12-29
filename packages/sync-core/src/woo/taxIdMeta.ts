import type { RecordMutation } from '../recordMutation';

const OWN_TAX_ID_META_KEYS = [
	'_wcpos_tax_ids',
	'_wcpos_tax_ids_owned_keys',
	'_wcpos_tax_ids_verified',
];

export function isTaxIdMeta(collection: string, siteKeys: readonly string[] = []) {
	const applies = siteKeys.length > 0 && (collection === 'orders' || collection === 'customers');
	const normalize = (key: string) => (collection === 'customers' ? key.replace(/^_+/, '') : key);
	const keys = new Set(applies ? [...siteKeys, ...OWN_TAX_ID_META_KEYS].map(normalize) : []);
	return (key: unknown) => typeof key === 'string' && keys.has(normalize(key));
}

/** An update's `tax_ids` alone carry its tax IDs; an old row beside them brings a removed number back. */
export function withoutTaxIdMeta<T extends RecordMutation>(
	row: T,
	siteKeys?: readonly string[]
): T {
	if (row.operation !== 'update' || !Array.isArray(row.payload.meta_data)) return row;
	const matches = isTaxIdMeta(row.collectionName, siteKeys);
	const meta_data = row.payload.meta_data.filter((entry) => !matches(entry?.key));
	return { ...row, payload: { ...row.payload, meta_data } };
}
