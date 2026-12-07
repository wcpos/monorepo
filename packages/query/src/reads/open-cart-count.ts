import { map, type Observable } from 'rxjs';

import { identityColumnFilter, NO_STORE, wooMetaCarrier } from '@wcpos/sync-core';
import type { RxdbSyncEngine } from '@wcpos/sync-engine';

import { observeEngineQuery } from '../engine-query';
import {
	isSentAwayFromTill,
	OPEN_ORDER_STATUSES,
	type OpenOrdersScope,
} from '../open-orders-scope';

/** A cashier's open carts on this store and register (`openOrdersSelector`'s scope); local only, no demand. */
export function observeOpenCartCount(
	engine: RxdbSyncEngine,
	{ cashierId, storeId, registerId }: OpenOrdersScope
): Observable<number> {
	return observeEngineQuery(engine, {
		collection: 'orders',
		limit: Number.MAX_SAFE_INTEGER,
		selector: {
			status: { $in: [...OPEN_ORDER_STATUSES] },
			...identityColumnFilter({
				cashierId: String(cashierId),
				...(storeId !== undefined && storeId !== NO_STORE ? { storeId: String(storeId) } : {}),
			}),
			...(typeof registerId === 'string' && registerId !== ''
				? wooMetaCarrier.identityFilter({ registerId })
				: {}),
		},
	}).pipe(
		// A sent invoice has left the till (#3999): the cashier's open carts do not count it.
		map(
			(result) =>
				result.hits.filter(
					(hit) =>
						!isSentAwayFromTill(hit.record.payload as Parameters<typeof isSentAwayFromTill>[0])
				).length
		)
	);
}
