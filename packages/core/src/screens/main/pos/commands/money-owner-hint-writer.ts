import type { useQueryRuntime } from '@wcpos/query';
import type { MetaDataEntry } from '@wcpos/order-math';
import { getLogger } from '@wcpos/utils/logger';

import { enqueueOrderMutation } from '../hooks/order-mutation-queue';

import type { WriteTarget } from '../../hooks/mutations/use-local-mutation';

const logger = getLogger(['wcpos', 'pos', 'money-owner']);

/** Persist ownership even when no POS screen is mounted; `readRegisterId` reads the store session's binding. */
export function createMoneyOwnerHintWriter(
	manager: ReturnType<typeof useQueryRuntime>,
	readRegisterId: () => string | null
) {
	let pending = new Set<string>();
	const unsubscribe = manager.engine.events((event) => {
		if (event.type === 'scope-switched') {
			pending = new Set();
			return;
		}
		if (event.type !== 'order-money-divergence') return;
		const orderId = event.recordId;
		if (!orderId || pending.has(orderId)) return;
		const pendingOwnership = pending;
		pending.add(orderId);
		void enqueueOrderMutation(orderId, async () => {
			if (pending !== pendingOwnership) return;
			// Lazy: `write-order-changes` reaches `uuid` (ESM-only), which jest cannot require from
			// the many suites that import this bridge; the write is rare and already async.
			const { findEngineResident, writeOrderChanges } = await import('./write-order-changes');
			const document = await findEngineResident(manager, 'orders', orderId);
			if (!document) return;
			await writeOrderChanges(manager, {
				document: document as unknown as WriteTarget,
				registerId: readRegisterId(),
				changes: (payload) => {
					if (pending !== pendingOwnership) return {};
					const meta = (payload.meta_data ?? []) as MetaDataEntry[];
					const hint = meta.find(({ key }) => key === '_wcpos_money_owner_hint');
					if (hint?.value === 'server') return {};
					return {
						meta_data: hint
							? meta.map((entry) => (entry === hint ? { ...entry, value: 'server' } : entry))
							: [...meta, { key: '_wcpos_money_owner_hint', value: 'server' }],
					};
				},
			});
		})
			.catch((error) =>
				logger.warn('Failed to persist server money ownership', { context: { orderId, error } })
			)
			.finally(() => pendingOwnership.delete(orderId));
	});
	return () => {
		pending = new Set();
		unsubscribe();
	};
}
