import { getErrorMessage, getLogger } from '@wcpos/utils/logger';

import type { VetoedHolds } from '../../screens/main/pos/checkout/payments/server/server-leg';

/** A failed durable veto write is re-tried this often until it lands, is cleared, or the service stops (#3902). */
export const HOLD_WRITE_RETRY_MS = 5000;

type SessionHold = { message: string | null; persisted: boolean; attention: boolean };
/** The app session's memory of recorded vetoed holds, by row id: read before the durable store. */
export type SessionVetoedHolds = Map<string, SessionHold>;

export interface RetryingVetoedHoldsDeps {
	setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
	/** Called on failed hold writes until the attention write lands; returns `false` when it started no attention write. */
	onUnpersisted?: (rowId: string) => void | false | Promise<unknown>;
	/** Defaults to the module's single session map (module-level `const`). */
	holds?: SessionVetoedHolds;
}

// A full app reload during a lasting storage failure loses an unpersisted hold; the store's capture_veto mark (2.0.8) covers it only once replicated.
const sessionHolds: SessionVetoedHolds = new Map();
const raisingAttention = new Set<string>();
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
	function startWrite(id: string, hold: SessionHold, firstAttempt: boolean) {
		const current = ++generation;
		pending.set(id, { generation: current });
		async function write(first: boolean): Promise<void> {
			try {
				await inner.record(id, hold.message);
			} catch (error) {
				if (!first)
					logger.warn('Vetoed hold write failed; retrying', {
						context: { rowId: id, error: getErrorMessage(error) },
					});
				if (
					!hold.persisted &&
					holds.get(id) === hold &&
					!hold.attention &&
					!raisingAttention.has(id)
				) {
					raisingAttention.add(id);
					void Promise.resolve()
						.then(() => deps.onUnpersisted?.(id))
						.then((started) => {
							if (started !== false) hold.attention = true;
						})
						.catch(() => undefined)
						.finally(() => raisingAttention.delete(id));
				}
				const entry = pending.get(id);
				if (!disposed && !hold.persisted && entry?.generation === current) {
					entry.timer = deps.setTimeout(() => void write(false), HOLD_WRITE_RETRY_MS);
				} else if (hold.persisted && entry?.generation === current) {
					pending.delete(id);
				}
				if (first) throw error;
				return;
			}
			hold.persisted = true;
			if (pending.get(id)?.generation === current) pending.delete(id);
			if (!holds.has(id)) void inner.clear(id).catch(() => undefined);
		}
		return write(firstAttempt);
	}
	return {
		read(id) {
			const hold = holds.get(id);
			if (!hold) return inner.read(id);
			if (!hold.persisted && !disposed && !pending.has(id)) void startWrite(id, hold, false);
			return Promise.resolve({ message: hold.message });
		},
		record(id, message) {
			cancel(id);
			const hold = { message, persisted: false, attention: false };
			holds.set(id, hold);
			return startWrite(id, hold, true);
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
