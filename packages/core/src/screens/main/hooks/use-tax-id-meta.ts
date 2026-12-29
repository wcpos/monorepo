import * as React from 'react';

import { taxIdMetaKeys } from '@wcpos/query/user-db';
import { isTaxIdMeta } from '@wcpos/sync-core';

import { useAppState } from '../../../contexts/app-state';

/** Which custom fields a form locks; it keeps the list it opened with. The filter is in the write drain. */
export function useTaxIdMeta(collection: 'orders' | 'customers'): (key: unknown) => boolean {
	const { site } = useAppState();
	return React.useState(() => isTaxIdMeta(collection, taxIdMetaKeys(site?.uuid)))[0];
}
