import * as React from 'react';

import { useObservableState } from 'observable-hooks';
import { catchError, of } from 'rxjs';

import { observeOrdersAwaitingAnswer } from '@wcpos/query/store-local';

import { useStoreSession } from '../../contexts/app-state';

const EMPTY: ReadonlyMap<string, 'unanswered' | 'refused'> = new Map();

export function useUnansweredOrderIds(): typeof EMPTY {
	const { storeDB } = useStoreSession();
	const source = React.useMemo(
		() =>
			storeDB ? observeOrdersAwaitingAnswer(storeDB).pipe(catchError(() => of(EMPTY))) : of(EMPTY),
		[storeDB]
	);
	return useObservableState(source, EMPTY);
}
