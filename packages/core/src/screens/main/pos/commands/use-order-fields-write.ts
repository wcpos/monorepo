import * as React from 'react';

import type { PayloadChanges } from '@wcpos/query/mutations';
import { getLogger } from '@wcpos/utils/logger';

import { useLocalMutation } from '../../hooks/mutations/use-local-mutation';
import { enqueueOrderMutation } from '../hooks/order-mutation-queue';
import { useT } from '../../../../contexts/translations';
import { storedValueLocks } from '../checkout/payments/stored-value/order-stored-value';

import type { CurrentOrderRecord } from '../contexts/current-order';

/** Keep field resolvers inside the queued write so the adapter can rerun them on retries. */
export function useOrderFieldsWrite() {
	const { localPatch } = useLocalMutation();
	const t = useT();
	const writeOrderFields = React.useCallback(
		async (order: CurrentOrderRecord, changes: PayloadChanges | Record<string, unknown>) => {
			let refused = false;
			const resolve: PayloadChanges = (payload, document) => {
				const patch = typeof changes === 'function' ? changes(payload, document) : changes;
				refused = storedValueLocks(payload, patch);
				return refused ? {} : patch;
			};
			const result = await enqueueOrderMutation(order.uuid, () =>
				localPatch({ document: order, changes: resolve })
			);
			if (refused)
				getLogger(['wcpos', 'orders']).warn(t('pos_cart.stored_value_locked'), {
					showToast: true,
					context: { orderId: order.uuid },
				});
			return !refused && !!result;
		},
		[localPatch, t]
	);
	return { writeOrderFields };
}
