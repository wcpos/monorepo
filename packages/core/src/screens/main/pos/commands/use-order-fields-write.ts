import * as React from 'react';

import type { PayloadChanges } from '@wcpos/query/mutations';
import { getLogger } from '@wcpos/utils/logger';

import { useLocalMutation } from '../../hooks/mutations/use-local-mutation';
import { enqueueOrderMutation } from '../hooks/order-mutation-queue';
import { useT } from '../../../../contexts/translations';
import { useUnsettledSale } from './use-unsettled-stored-value';
import * as storedValue from '../checkout/payments/stored-value/order-stored-value';

import type { CurrentOrderRecord } from '../contexts/current-order';

/** Keep field resolvers inside the queued write so the adapter can rerun them on retries. */
export function useOrderFieldsWrite() {
	const { localPatch } = useLocalMutation();
	const t = useT();
	const readUnsettled = useUnsettledSale();
	const writeOrderFields = React.useCallback(
		async (order: CurrentOrderRecord, changes: PayloadChanges | Record<string, unknown>) => {
			let refused = false;
			let key: ReturnType<typeof storedValue.storedValueLockKey> = 'pos_cart.stored_value_locked';
			const resolve =
				(unsettled: boolean): PayloadChanges =>
				(payload, document) => {
					const patch = typeof changes === 'function' ? changes(payload, document) : changes;
					refused = storedValue.storedValueLocks(
						payload,
						patch,
						unsettled || storedValue.storedValuePaying(order.uuid)
					);
					if (refused) key = storedValue.storedValueLockKey(payload);
					return refused ? {} : patch;
				};
			const result = await enqueueOrderMutation(order.uuid, () => {
				const pending = readUnsettled(order);
				const write = (unsettled: boolean) =>
					localPatch({ document: order, changes: resolve(unsettled) });
				return pending ? pending.then(write) : write(false);
			});
			if (refused)
				getLogger(['wcpos', 'orders']).warn(storedValue.storedValueLockText(t, key), {
					showToast: true,
					context: { orderId: order.uuid },
				});
			return !refused && !!result;
		},
		[localPatch, t, readUnsettled]
	);
	return { writeOrderFields };
}
