import * as React from 'react';

import { useObservableState } from 'observable-hooks';
import { catchError, map, of } from 'rxjs';

import { observeQueueRows, TERMINAL_QUEUE_STATUSES, useQueryRuntime } from '@wcpos/query';

const EMPTY: ReadonlySet<string> = new Set();

/** The same list of refused orders shown in Store health → Database. */
export function useRefusedOrderIds(): ReadonlySet<string> {
	const runtime = useQueryRuntime();
	const source = React.useMemo(
		() =>
			observeQueueRows(runtime.engine, {
				statuses: TERMINAL_QUEUE_STATUSES,
				collectionName: 'orders',
			}).pipe(
				map((rows) => new Set(rows.map((row) => row.recordId))),
				catchError(() => of(EMPTY))
			),
		[runtime.engine]
	);
	return useObservableState(source, EMPTY);
}
