import type { CashierResetCollection } from '@wcpos/query';
import { engineSyncCollectionCreators } from '@wcpos/sync-engine/testing';

import { COST_FIELD } from '../../screens/main/contexts/withheld-fields';
import {
	CAPABILITY_RESETS,
	type CapabilityResets,
	heldResetCapabilities,
	requiredWithheldKeys,
} from './capability-resets';

const resets: CapabilityResets = {
	cap_a: { collections: ['products'], withheld: ['secret_a'] },
	cap_b: { collections: ['orders'] },
};

function engineSchemas(): Record<CashierResetCollection, unknown> {
	const creators = engineSyncCollectionCreators();
	const names: CashierResetCollection[] = [
		'products',
		'variations',
		'orders',
		'refunds',
		'customers',
	];
	return Object.fromEntries(names.map((name) => [name, creators[name].schema])) as Record<
		CashierResetCollection,
		unknown
	>;
}

it('CAPABILITY_RESETS ships with no rows in this PR', () => {
	expect(CAPABILITY_RESETS).toEqual({});
	expect(Object.isFrozen(CAPABILITY_RESETS)).toBe(true);
});

it('heldResetCapabilities: pre-registry store holds every row', () => {
	const expected = new Map([
		['cap_a', true],
		['cap_b', true],
	]);
	expect(heldResetCapabilities([], { registry: false }, resets)).toEqual(expected);
	expect(heldResetCapabilities(undefined, { registry: false }, resets)).toEqual(expected);
});

it('heldResetCapabilities: registry store holds only granted rows', () => {
	expect(heldResetCapabilities(['cap_b'], { registry: true }, resets)).toEqual(
		new Map([
			['cap_a', false],
			['cap_b', true],
		])
	);
});

it('heldResetCapabilities: unknown list on a registry store is no snapshot', () => {
	expect(heldResetCapabilities(undefined, { registry: true }, resets)).toBeUndefined();
});

it('heldResetCapabilities: capabilities outside the map are ignored', () => {
	const held = heldResetCapabilities(
		['cap_a', 'edit_products', 'manage_woocommerce'],
		{
			registry: true,
		},
		resets
	);
	expect([...held!.keys()]).toEqual(['cap_a', 'cap_b']);
	expect(held).toEqual(heldResetCapabilities(['cap_a'], { registry: true }, resets));
});

it('requiredWithheldKeys: real engine schemas accept the cost key', () => {
	expect(
		requiredWithheldKeys(
			{ cost: { collections: ['products', 'orders'], withheld: [COST_FIELD] } },
			engineSchemas()
		)
	).toEqual([]);
});

it('requiredWithheldKeys: flags a withheld key that a schema requires', () => {
	expect(
		requiredWithheldKeys(
			{ total: { collections: ['orders'], withheld: ['total'] } },
			engineSchemas()
		)
	).toEqual(['total']);
});
