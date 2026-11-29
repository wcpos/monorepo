import type { VetoedHolds } from './server/server-leg';

// Desk ruling: about three reads over five seconds before voiding an unreadable hold.
export const HOLD_READ_ATTEMPTS = 3;
export const HOLD_READ_RETRY_MS = 2500;

export async function readVetoedHoldWithRetry(
	holds: VetoedHolds,
	rowId: string,
	wait: (ms: number) => Promise<void>,
	active: () => boolean
): Promise<{ kind: 'hold'; message: string | null } | { kind: 'none' } | { kind: 'unreadable' }> {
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
