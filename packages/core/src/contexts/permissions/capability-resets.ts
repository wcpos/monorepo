import type { CashierResetCollection } from '@wcpos/query';

import { COST_FIELD } from '../../screens/main/contexts/withheld-fields';

/**
 * Which synced collections a change of one capability invalidates. Data pulled under the old
 * permission set is re-pulled under the new one, in either direction: a loss must drop what the
 * store no longer sends, a gain must fetch what it used to withhold.
 *
 * Reconcile at mount (when the app was closed across the change) covers rows that list
 * `withheld` or `withheldOnceSent`. A row without either (a scope row) is re-pulled only
 * on a change seen while the app runs.
 */
export interface CapabilityResetRow {
	/** Collections re-pulled when the capability flips, either direction. */
	readonly targets: readonly CashierResetCollection[];
	/** Payload keys absent from this scope's data while the capability is not held. */
	readonly withheld?: readonly string[];
	/** Payload paths absent from this scope's sent records while the capability is not held.
	 *  The cashier can type these too, so unsent work keeps them and they are never stripped. */
	readonly withheldOnceSent?: readonly string[];
}
export type CapabilityResets = Readonly<Record<string, CapabilityResetRow>>;

/** Collections to refresh and fields to strip from local work when permission is lost. */
export const CAPABILITY_RESETS: CapabilityResets = Object.freeze({
	view_woocommerce_pos_costs: Object.freeze({
		// The trigger and reset add variations with products. WooCommerce also puts cost on
		// refunds, and an orders reset keeps POS-stamped refunds.
		targets: Object.freeze(['products', 'orders', 'refunds'] as const),
		withheld: Object.freeze([COST_FIELD]),
	}),
	view_woocommerce_pos_customer_details: Object.freeze({
		// The store removes email, phone, company and street address together. Otherwise it
		// always sends billing.email, even blank, so one path covers both collections.
		targets: Object.freeze(['customers', 'orders'] as const),
		withheldOnceSent: Object.freeze(['billing.email']),
	}),
});

/**
 * Map capability → held, for the map's keys only; undefined when the list is unknown on a
 * registry store. Held is the UI's rule (`user-capabilities.ts`): a pre-registry plugin withholds
 * nothing, so an upgrade with the capability granted is not a change. An unknown list on a
 * registry store is no snapshot rather than "nothing held": a failed read says nothing about
 * what the data contains.
 */
export function heldResetCapabilities(
	capabilities: readonly string[] | undefined,
	options: { registry: boolean },
	resets: CapabilityResets = CAPABILITY_RESETS
): ReadonlyMap<string, boolean> | undefined {
	if (options.registry && capabilities === undefined) return undefined;
	const granted = new Set(capabilities);
	return new Map(
		Object.keys(resets).map((capability) => [
			capability,
			!options.registry || granted.has(capability),
		])
	);
}

/**
 * Every engine-schema `required` property name (any depth) that a row withholds; empty means
 * safe. Kept local work is restored with every withheld key stripped at any depth, so a withheld
 * key that a schema requires would make the restore insert fail. No production caller: rows
 * assert it from their tests.
 */
export function requiredWithheldKeys(
	resets: CapabilityResets,
	schemas: Readonly<Record<CashierResetCollection, unknown>>
): string[] {
	const found = new Set<string>();
	const walk = (node: unknown, withheld: ReadonlySet<string>): void => {
		if (node === null || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const item of node) walk(item, withheld);
			return;
		}
		const { required } = node as { required?: unknown };
		if (Array.isArray(required))
			for (const name of required) if (withheld.has(name)) found.add(name);
		for (const value of Object.values(node)) walk(value, withheld);
	};
	for (const row of Object.values(resets)) {
		const withheld = new Set(row.withheld ?? []);
		if (withheld.size === 0) continue;
		const targets = new Set(row.targets);
		// The reset re-pulls variations with products, so their schema restores the same work.
		if (targets.has('products')) targets.add('variations');
		for (const collection of targets) walk(schemas[collection], withheld);
	}
	return [...found];
}
