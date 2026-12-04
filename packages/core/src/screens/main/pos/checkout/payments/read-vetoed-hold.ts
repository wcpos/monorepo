import type { VetoedHolds } from './server/server-leg';

/** A rejected hold read is re-read this many times, this far apart, before the leg voids unconfirmed (#3903, desk ruling). */
export const HOLD_READ_ATTEMPTS = 3;
export const HOLD_READ_RETRY_MS = 2500;

export type HoldReadResult =
	{ kind: 'hold'; message: string | null } | { kind: 'none' } | { kind: 'unreadable' };

export async function readVetoedHoldWithRetry(
	holds: VetoedHolds,
	rowId: string,
	wait: (ms: number) => Promise<void>,
	active: () => boolean
): Promise<HoldReadResult> {
	for (let attempt = 1; attempt <= HOLD_READ_ATTEMPTS; attempt++) {
		try {
			const hold = await holds.read(rowId);
			return hold ? { kind: 'hold', message: hold.message } : { kind: 'none' };
		} catch {
			if (attempt === HOLD_READ_ATTEMPTS || !active()) break;
			await wait(HOLD_READ_RETRY_MS);
			if (!active()) break;
		}
	}
	return { kind: 'unreadable' };
}
