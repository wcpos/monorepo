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
 * - An unknown snapshot stops clearing but keeps the baseline: it says nothing about the data, and a reset
 *   while the store is unreachable would empty the till of data it cannot refill.
 * - The first known snapshot is the baseline, not a flip: login writes the list before the
 *   layout mounts. At the baseline, rows not held whose data still carries a withheld key are
 *   reset (a loss while the app was closed). Only a durable mark can establish
 *   a gain at start: a missing key alone (COGS off) would reset on every mount.
 * - One run at a time. Snapshots during a run only mark it dirty; one follow-up then diffs the
 *   baseline against the latest snapshot. Success advances the baseline; failure keeps it, so
 *   the next differing snapshot or the next mount retries. No timers and no retries of its own.
 */
export function createCapabilityResetTrigger(deps: {
	resets: CapabilityResets;
	reset: (plan: CapabilityResetPlan) => Promise<void>;
	/** True if the scope's `collection` still carries `field` (D5). */
	holds: (collection: CashierResetCollection, field: string) => Promise<boolean>;
	marks: {
		mark(capability: string): Promise<void>;
		unmark(capability: string): Promise<void>;
		has(capability: string): Promise<boolean>;
	};
	contacts: { start(): Promise<void>; stop(): Promise<void>; remember(): Promise<void> };
	logger: { warn: (message: string, context?: Record<string, unknown>) => void };
}): {
	observe(held: ReadonlyMap<string, boolean> | undefined, confirmed: boolean): void;
	/** Resolves when no run is in flight and none is queued (tests, unmount). */
	idle(): Promise<void>;
	dispose(): void;
} {
	const { resets, logger, contacts, marks } = deps;
	const inPlace = Object.keys(resets).filter((key) => resets[key].clearedInPlace);
	let confirmed = false;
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

	async function run(rows: string[], target: Snapshot, gains: string[]): Promise<boolean> {
		if ((!rows.length && !gains.length) || disposed) return true;
		try {
			await contacts.stop();
			if (disposed) return false;
			if (confirmed && latest === target) rows.push(...gains);
			if (!rows.length) return true;
			if (inPlace.some((key) => target.get(key) === false)) await contacts.remember();
			await deps.reset(plan(rows, target));
			for (const key of inPlace) if (rows.includes(key) && target.get(key)) await marks.unmark(key);
			return true;
		} catch (error) {
			logger.warn('Capability reset failed; the next permissions change retries it', {
				context: {
					capabilities: rows,
					targets: plan(rows, target).targets,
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
		}
		return false;
	}

	async function reconcile(target: Snapshot): Promise<string[]> {
		const stale: string[] = [];
		try {
			for (const [capability, row] of Object.entries(resets))
				if (target.get(capability) === false && (await carries(row))) stale.push(capability);
		} catch (error) {
			logger.warn('Capability reset check failed; the next mount retries it', {
				context: { error: error instanceof Error ? error.message : String(error) },
			});
			return [];
		}
		return stale;
	}

	async function drain(): Promise<void> {
		try {
			do {
				dirty = false;
				const target = latest;
				if (!target) continue;
				const answered = confirmed;
				const absent = inPlace.filter((key) => target.get(key) === false);
				try {
					for (const key of absent) await marks.mark(key);
					const rows = baseline ? differs(baseline, target) : await reconcile(target);
					baseline ??= target;
					const gains: string[] = [];
					if (answered) {
						for (const key of inPlace)
							if (target.get(key) && !rows.includes(key) && (await marks.has(key))) gains.push(key);
					}
					if (await run(rows, target, gains)) baseline = target;
					if (!disposed && latest === target && confirmed && absent.length) await contacts.start();
				} catch (error) {
					logger.warn('Capability reconciliation failed', { context: { error: String(error) } });
				}
			} while (dirty && !disposed);
		} finally {
			// Cleared in the same tick as the last dirty check, so no snapshot falls between them.
			active = false;
		}
	}

	return {
		observe(held, answered) {
			if (disposed || (held && latest && confirmed === answered && !differs(latest, held).length))
				return;
			latest = held;
			confirmed = answered;
			if (!held || !answered || inPlace.some((key) => held.get(key))) void contacts.stop();
			if (!held) return;
			if (active) {
				dirty = true;
				return;
			}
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
			void contacts.stop();
		},
	};
}
