import type { CashierResetCollection } from '@wcpos/query';

import type { CapabilityResets } from '../../contexts/permissions/capability-resets';

export interface CapabilityResetPlan {
	targets: CashierResetCollection[];
	withheld: ReadonlySet<string>;
}

type Snapshot = ReadonlyMap<string, boolean>;

/**
 * Re-pulls a row's collections once when the signed-in cashier's capability for that row flips.
 *
 * - An unknown snapshot (failed read) is ignored: it says nothing about the data, and a reset
 *   while the store is unreachable would empty the till of data it cannot refill.
 * - The first known snapshot is the baseline, not a flip: login writes the list before the
 *   layout mounts. At the baseline, rows not held whose data still carries a withheld key are
 *   reset (a loss while the app was closed). There is no gain reconcile: a key absent for
 *   everyone (COGS off) would reset on every mount.
 * - One run at a time. Snapshots during a run only mark it dirty; one follow-up then diffs the
 *   baseline against the latest snapshot. Success advances the baseline; failure keeps it, so
 *   the next differing snapshot or the next mount retries. No timers and no retries of its own.
 */
export function createCapabilityResetTrigger(deps: {
	resets: CapabilityResets;
	reset: (plan: CapabilityResetPlan) => Promise<void>;
	/** True if the scope's `collection` still carries `field` (D5). */
	holds: (
		collection: CashierResetCollection,
		field: string,
		options?: { syncedOnly?: boolean }
	) => Promise<boolean>;
	logger: { warn: (message: string, context?: Record<string, unknown>) => void };
}): {
	observe(held: ReadonlyMap<string, boolean> | undefined): void;
	/** Resolves when no run is in flight and none is queued (tests, unmount). */
	idle(): Promise<void>;
	dispose(): void;
} {
	const { resets, logger } = deps;
	let baseline: Snapshot | undefined;
	let latest: Snapshot | undefined;
	let dirty = false;
	let disposed = false;
	let active = false;
	let running: Promise<void> = Promise.resolve();

	const differs = (a: Snapshot, b: Snapshot) =>
		Object.keys(resets).filter((capability) => a.get(capability) !== b.get(capability));

	// Withheld is every not-held row's keys, not only the flipped ones: the restore must not copy
	// back a key that another, unchanged row still withholds.
	function plan(rows: string[], target: Snapshot): CapabilityResetPlan {
		const targets = new Set(rows.flatMap((capability) => resets[capability].targets));
		const withheld = new Set(
			Object.keys(resets)
				.filter((capability) => target.get(capability) === false)
				.flatMap((capability) => resets[capability].withheld ?? [])
		);
		return { targets: [...targets], withheld };
	}

	async function run(rows: string[], target: Snapshot): Promise<boolean> {
		if (rows.length === 0 || disposed) return true;
		const next = plan(rows, target);
		try {
			await deps.reset(next);
			return true;
		} catch (error) {
			logger.warn('Capability reset failed; the next permissions change retries it', {
				context: {
					capabilities: rows,
					targets: next.targets,
					error: error instanceof Error ? error.message : String(error),
				},
			});
			return false;
		}
	}

	async function carries(row: CapabilityResets[string]): Promise<boolean> {
		const targets = new Set(row.targets);
		// The reset re-pulls variations with products, so their data is checked too.
		if (targets.has('products')) targets.add('variations');
		for (const collection of targets) {
			for (const field of row.withheld ?? [])
				if (!disposed && (await deps.holds(collection, field))) return true;
			for (const field of row.withheldOnceSent ?? [])
				if (!disposed && (await deps.holds(collection, field, { syncedOnly: true }))) return true;
		}
		return false;
	}

	async function reconcile(target: Snapshot): Promise<void> {
		const stale: string[] = [];
		try {
			for (const [capability, row] of Object.entries(resets))
				if (target.get(capability) === false && (await carries(row))) stale.push(capability);
		} catch (error) {
			logger.warn('Capability reset check failed; the next mount retries it', {
				context: { error: error instanceof Error ? error.message : String(error) },
			});
			return;
		}
		await run(stale, target);
	}

	async function drain(): Promise<void> {
		try {
			do {
				dirty = false;
				const target = latest!;
				if (baseline === undefined) {
					baseline = target;
					await reconcile(target);
				} else if (await run(differs(baseline, target), target)) {
					baseline = target;
				}
			} while (dirty && !disposed);
		} finally {
			// Cleared in the same tick as the last dirty check, so no snapshot falls between them.
			active = false;
		}
	}

	return {
		observe(held) {
			if (disposed || held === undefined) return;
			latest = held;
			if (active) {
				dirty = true;
				return;
			}
			if (baseline !== undefined && differs(baseline, held).length === 0) return;
			active = true;
			running = drain();
		},
		async idle() {
			let seen: Promise<void>;
			do {
				seen = running;
				await seen;
			} while (seen !== running);
		},
		dispose() {
			disposed = true;
		},
	};
}
