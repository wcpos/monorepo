import * as React from 'react';

import { readStoredValueSales } from '@wcpos/query/store-local';

import { useStoreSession } from '../../../../../../contexts/app-state';
import { useStoredValueContract } from '../../../../hooks/use-pos-contract';

/** This till's quote balances for the order's confirmed stored-value lines, keyed by line_id; undefined when the contract is off or there are none (#4035 row e). */
export function useStoredValueBalances(
	orderUuid: string
): Readonly<Record<string, string>> | undefined {
	const enabled = useStoredValueContract() !== null;
	const { storeDB } = useStoreSession();
	const [result, setResult] = React.useState<{
		orderUuid: string;
		storeDB: typeof storeDB;
		balances: Record<string, string>;
	}>();
	React.useEffect(() => {
		if (!enabled) return;
		let active = true;
		void readStoredValueSales(storeDB, orderUuid).then((sales) => {
			if (!active) return;
			const balances: Record<string, string> = {};
			for (const { state, lineId, balanceAfter } of sales) {
				if (
					state === 'confirmed' &&
					typeof lineId === 'string' &&
					typeof balanceAfter === 'string'
				) {
					balances[lineId] = balanceAfter;
				}
			}
			setResult(Object.keys(balances).length ? { orderUuid, storeDB, balances } : undefined);
		});
		return () => {
			active = false;
		};
	}, [enabled, storeDB, orderUuid]);
	return enabled && result?.orderUuid === orderUuid && result.storeDB === storeDB
		? result.balances
		: undefined;
}
