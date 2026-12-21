import { hasPendingLocalWork } from '@wcpos/sync-engine';

import { ordersWithQueuedWrite } from '../reads/queued-delete';
import { readOrdersAwaitingAnswer } from '../store-local/money-commands';

import type { ClosureIncomplete } from './drawer-rules';
import type { RegisterStoreDatabase } from './store-database';
import type { EngineRecord } from '../records/engine-record';

export type ClosureWait = 'sale' | 'payment';

export async function readOrderWaits(
	database: Parameters<typeof ordersWithQueuedWrite>[0],
	storeDB: RegisterStoreDatabase
) {
	const [queued, awaiting] = await Promise.all([
		ordersWithQueuedWrite(database),
		readOrdersAwaitingAnswer(storeDB),
	]);
	return { queued, awaiting };
}

export function closureWait(
	orderIds: readonly string[],
	residents: readonly (EngineRecord<'orders'> | null)[],
	...waits: Awaited<ReturnType<typeof readOrderWaits>>[]
): ClosureWait | null {
	if (
		residents.some(hasPendingLocalWork) ||
		orderIds.some((id) => waits.some(({ queued }) => queued === null || queued.has(id)))
	)
		return 'sale';
	return orderIds.some(
		(id, index) =>
			residents[index] &&
			waits.some(({ awaiting }) => awaiting.some(({ orderUuid }) => orderUuid === id))
	)
		? 'payment'
		: null;
}

export function waitingMark(
	reason: ClosureWait,
	previous: ClosureIncomplete | null
): ClosureIncomplete {
	return {
		reason,
		order_ids: [],
		refund_ids: [],
		ledger_row_ids: [],
		tries: previous?.tries ?? 0,
		next_try_at: null,
		final: false,
	};
}
