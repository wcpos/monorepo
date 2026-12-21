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
	cap_a: { targets: ['products'], withheld: ['secret_a'] },
	cap_b: { targets: ['orders'] },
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

it('CAPABILITY_RESETS holds the cost and contact rows', () => {
	expect(CAPABILITY_RESETS).toEqual({
		view_woocommerce_pos_costs: {
			targets: ['products', 'orders', 'refunds'],
			withheld: [COST_FIELD],
		},
		view_woocommerce_pos_customer_details: {
			targets: ['customers', 'orders'],
			withheldOnceSent: ['billing.email'],
		},
	});
	const row = CAPABILITY_RESETS.view_woocommerce_pos_costs;
	expect(Object.isFrozen(CAPABILITY_RESETS)).toBe(true);
	expect(Object.isFrozen(row)).toBe(true);
	expect(Object.isFrozen(row.targets)).toBe(true);
	expect(Object.isFrozen(row.withheld)).toBe(true);
	const contact = CAPABILITY_RESETS.view_woocommerce_pos_customer_details;
	expect(Object.isFrozen(contact)).toBe(true);
	expect(Object.isFrozen(contact.targets)).toBe(true);
	expect(Object.isFrozen(contact.withheldOnceSent)).toBe(true);
});

it('requiredWithheldKeys: the shipped table is safe for the real engine schemas', () => {
	expect(requiredWithheldKeys(CAPABILITY_RESETS, engineSchemas())).toEqual([]);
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
			{ cost: { targets: ['products', 'orders'], withheld: [COST_FIELD] } },
			engineSchemas()
		)
	).toEqual([]);
});

it('requiredWithheldKeys: flags a withheld key that a schema requires', () => {
	expect(
		requiredWithheldKeys({ total: { targets: ['orders'], withheld: ['total'] } }, engineSchemas())
	).toEqual(['total']);
});
