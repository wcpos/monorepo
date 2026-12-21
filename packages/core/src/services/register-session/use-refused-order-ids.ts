import * as React from 'react';

import { useObservableState } from 'observable-hooks';
import { catchError, map, of } from 'rxjs';

import { observeDescribedQueueRows, TERMINAL_QUEUE_STATUSES, useQueryRuntime } from '@wcpos/query';

const EMPTY: ReadonlySet<string> = new Set();

/** Orders whose refused write holds a closure. */
export function useRefusedOrderIds(): ReadonlySet<string> {
	const runtime = useQueryRuntime();
	const source = React.useMemo(
		() =>
			observeDescribedQueueRows(runtime.engine, {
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
