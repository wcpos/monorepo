import * as React from 'react';

import { taxIdMetaKeys } from '@wcpos/query/user-db';
import { isTaxIdMeta } from '@wcpos/sync-core';

import { useAppState } from '../../../contexts/app-state';

/** The form keeps the site's tax ID keys it opened with because autosave fixes deletable keys then. */
export function useTaxIdMeta(collection: 'orders' | 'customers'): (key: unknown) => boolean {
	const { site } = useAppState();
	return React.useState(() => isTaxIdMeta(collection, taxIdMetaKeys(site?.uuid)))[0];
}
