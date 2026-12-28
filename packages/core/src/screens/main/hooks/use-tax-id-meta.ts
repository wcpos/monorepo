import * as React from 'react';

import { taxIdMetaKeys } from '@wcpos/query/user-db';

import { useAppState } from '../../../contexts/app-state';

/** The form keeps the site's tax ID keys it opened with because autosave fixes deletable keys then. */
export function useTaxIdMeta(record: 'order' | 'customer'): {
	isTaxIdKey: (key: unknown) => boolean;
	withoutTaxIds: <R extends { key?: string }>(rows: R[]) => R[];
} {
	const { site } = useAppState();
	const normalize = (key: string) => (record === 'customer' ? key.replace(/^_+/, '') : key);
	const [keys] = React.useState(() => new Set(taxIdMetaKeys(site?.uuid).map(normalize)));
	const isTaxIdKey = (key: unknown) => typeof key === 'string' && keys.has(normalize(key));
	return { isTaxIdKey, withoutTaxIds: (rows) => rows.filter((row) => !isTaxIdKey(row?.key)) };
}
