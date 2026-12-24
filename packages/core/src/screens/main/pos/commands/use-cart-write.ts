import * as React from 'react';

import { useBoundaryCommit } from './use-boundary-commit';
import { settleCartWrite } from './settle-cart-write';
import { useUnsettledSale } from './use-unsettled-stored-value';
import { STORED_VALUE_CHECKING } from '../checkout/payments/stored-value/order-stored-value';
import { useLocalMutation } from '../../hooks/mutations/use-local-mutation';
import { useCartConfigReader } from '../hooks/use-cart-config';
import { useServerOwnsMoneyReader } from '../contexts/order-money-divergence';

import type { CartWriteCoupons } from './settle-cart-write';
import type { OrderMutationContext } from '../hooks/order-mutation-queue';
import type { CurrentOrderRecord } from '../contexts/current-order/context';

/**
 * `settledWrite`: the cart write settled for money and ownership, inside the order's held queue
 * slot (it needs `queue`), answering the patch or the refusal that stopped it.
 */
export function useCartWrite() {
	const { localPatch } = useLocalMutation();
	const commitAtBoundary = useBoundaryCommit(localPatch);
	const configForOrder = useCartConfigReader();
	const serverOwnsMoney = useServerOwnsMoneyReader();
	const unsettled = useUnsettledSale();
	const write = React.useCallback(
		(input: {
			document: CurrentOrderRecord;
			data: object;
			queue: OrderMutationContext;
			coupons?: CartWriteCoupons;
		}) => {
			const settle = () =>
				settleCartWrite(input, {
					localPatch,
					commitAtBoundary,
					configForOrder,
					serverOwnsMoney,
				});
			const pending = unsettled(input.document);
			return pending
				? pending.then((locked) => (locked ? STORED_VALUE_CHECKING : settle()))
				: settle();
		},
		[localPatch, configForOrder, serverOwnsMoney, commitAtBoundary, unsettled]
	);
	// Birth writes use the same settlement/ownership guard before inserting their resident.
	const settleIntent = React.useCallback(
		(document: CurrentOrderRecord, data: object) =>
			settleCartWrite(
				{ document, data },
				{
					localPatch: ({ changes }) => changes(document.getLatest().payload),
					// The birth runs after its dispatch hooks settle: read the config current then.
					configForOrder,
					serverOwnsMoney,
				}
			),
		[configForOrder, serverOwnsMoney]
	);
	return { settledWrite: write, settleIntent };
}
