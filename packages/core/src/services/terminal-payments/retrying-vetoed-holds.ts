import { getErrorMessage, getLogger } from '@wcpos/utils/logger';

import type { VetoedHolds } from '../../screens/main/pos/checkout/payments/server/server-leg';

/** A failed durable veto write is re-tried this often until it lands, is cleared, or the service stops (#3902). */
export const HOLD_WRITE_RETRY_MS = 5000;

/** The app session's memory of recorded vetoed holds, by row id: read before the durable store. */
export type SessionVetoedHolds = Map<string, { message: string | null }>;

export interface RetryingVetoedHoldsDeps {
	setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
	/** Called once per `record` call, the first time that record's durable write fails. */
	onUnpersisted?: (rowId: string) => void;
	/** Defaults to the module's single session map (module-level `const`). */
	holds?: SessionVetoedHolds;
}

const sessionHolds: SessionVetoedHolds = new Map();
const logger = getLogger(['wcpos', 'terminal-payments']);

export function createRetryingVetoedHolds(
	inner: VetoedHolds,
	deps: RetryingVetoedHoldsDeps
): VetoedHolds & { dispose(): void } {
	const holds = deps.holds ?? sessionHolds;
	const pending = new Map<string, { generation: number; timer?: ReturnType<typeof setTimeout> }>();
	let generation = 0;
	let disposed = false;
	function cancel(id: string) {
		const timer = pending.get(id)?.timer;
		if (timer !== undefined) deps.clearTimeout(timer);
	}
	return {
		read: (id) => (holds.has(id) ? Promise.resolve(holds.get(id)!) : inner.read(id)),
		record(id, message) {
			cancel(id);
			holds.set(id, { message });
			const current = ++generation;
			pending.set(id, { generation: current });
			async function write(first: boolean): Promise<void> {
				try {
					await inner.record(id, message);
				} catch (error) {
					if (first) deps.onUnpersisted?.(id);
					else
						logger.warn('Vetoed hold write failed; retrying', {
							context: { rowId: id, error: getErrorMessage(error) },
						});
					const entry = pending.get(id);
					if (!disposed && entry?.generation === current) {
						entry.timer = deps.setTimeout(() => void write(false), HOLD_WRITE_RETRY_MS);
					}
					if (first) throw error;
					return;
				}
				if (pending.get(id)?.generation === current) pending.delete(id);
				if (!holds.has(id)) void inner.clear(id).catch(() => undefined);
			}
			return write(true);
		},
		clear(id) {
			cancel(id);
			pending.delete(id);
			holds.delete(id);
			return inner.clear(id);
		},
		dispose() {
			disposed = true;
			for (const id of pending.keys()) cancel(id);
		},
	};
}
