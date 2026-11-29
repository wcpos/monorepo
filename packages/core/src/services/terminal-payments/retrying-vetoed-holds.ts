import type {
	ServerLegDeps,
	VetoedHolds,
} from '../../screens/main/pos/checkout/payments/server/server-leg';

// This is a local write, not a network call, so retry on a short fixed cadence.
export const HOLD_WRITE_RETRY_MS = 5000;

export function createRetryingVetoedHolds(
	inner: VetoedHolds,
	timers: Pick<ServerLegDeps, 'setTimeout' | 'clearTimeout'>
): VetoedHolds & { dispose(): void } {
	type Hold = { message: string | null; generation: number; timer?: ReturnType<typeof setTimeout> };
	const holds = new Map<string, Hold>();
	let generation = 0;
	let disposed = false;
	function cancel(hold?: Hold) {
		if (hold?.timer !== undefined) timers.clearTimeout(hold.timer);
	}
	return {
		async read(id) {
			const hold = holds.get(id);
			return hold ? { message: hold.message } : inner.read(id);
		},
		record(id, message) {
			cancel(holds.get(id));
			const hold: Hold = { message, generation: ++generation };
			holds.set(id, hold);
			async function attempt() {
				try {
					await inner.record(id, message);
				} catch (error) {
					if (!disposed && holds.get(id)?.generation === hold.generation) {
						hold.timer = timers.setTimeout(() => {
							hold.timer = undefined;
							void attempt().catch(() => undefined);
						}, HOLD_WRITE_RETRY_MS);
					}
					throw error;
				}
				if (!holds.has(id)) void inner.clear(id).catch(() => undefined);
			}
			return attempt();
		},
		clear(id) {
			cancel(holds.get(id));
			holds.delete(id);
			return inner.clear(id);
		},
		dispose() {
			disposed = true;
			holds.forEach(cancel);
		},
	};
}
