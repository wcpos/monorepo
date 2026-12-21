import { hasPendingLocalWork, ordersAwaitingRepull } from '@wcpos/sync-engine';

import { ordersWithQueuedWrite } from '../reads/queued-delete';
import { readOrdersAwaitingAnswer } from '../store-local/money-commands';

import type { ClosureIncomplete, ReleasedPayment } from './drawer-rules';
import type { RegisterStoreDatabase } from './store-database';
import type { EngineRecord } from '../records/engine-record';

export type ClosureWait = 'sale' | 'payment';

export async function readOrderWaits(
	database: Parameters<typeof ordersWithQueuedWrite>[0],
	storeDB: RegisterStoreDatabase
) {
	// Read the queue first because discard records the repull task before removing the queued write.
	const queued = await ordersWithQueuedWrite(database);
	const [awaiting, repulls] = await Promise.all([
		readOrdersAwaitingAnswer(storeDB),
		ordersAwaitingRepull(database),
	]);
	return { queued, awaiting, repulls };
}

export function closureWait(
	orderIds: readonly string[],
	residents: readonly (EngineRecord<'orders'> | null)[],
	released: ReleasedPayment[],
	...waits: Awaited<ReturnType<typeof readOrderWaits>>[]
): ClosureWait | null {
	if (
		residents.some(hasPendingLocalWork) ||
		orderIds.some((id, index) => {
			const remoteId = residents[index]?.remoteId;
			return waits.some(
				({ queued, repulls }) =>
					queued === null ||
					queued.has(id) ||
					repulls === null ||
					(remoteId != null && repulls.has(remoteId))
			);
		})
	)
		return 'sale';
	return orderIds.some(
		(id, index) =>
			residents[index] &&
			waits.some(({ awaiting }) =>
				awaiting.some(
					(command) =>
						command.orderUuid === id && !released.some((r) => r.command_id === command.id)
				)
			)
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
