import * as React from 'react';

import { OPEN_ORDER_STATUSES } from '@wcpos/query';

import { useStoreSession } from '../../../../contexts/app-state';
import { useStoredValueContract } from '../../hooks/use-pos-contract';
import { storedValueUnsettled } from '../checkout/payments/stored-value/order-stored-value';

type Payload = Parameters<typeof storedValueUnsettled>[2];

export function useUnsettledSale() {
	const enabled = useStoredValueContract() !== null;
	const { storeDB } = useStoreSession();
	return React.useCallback(
		(order: { uuid: string; getLatest(): { payload: Payload } }) => {
			const payload = enabled && order.getLatest().payload;
			const open = payload && OPEN_ORDER_STATUSES.some((status) => status === payload.status);
			return open && storedValueUnsettled(storeDB, order.uuid, payload);
		},
		[enabled, storeDB]
	);
}
