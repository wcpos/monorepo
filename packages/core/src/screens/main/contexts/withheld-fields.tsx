import * as React from 'react';

import type { UserCapabilities } from '../hooks/user-capabilities';

/** The payload key the store omits for a role without `view_woocommerce_pos_costs`. */
export const COST_FIELD = 'cost_of_goods_sold';
const empty = Object.freeze(new Set<string>());

/** The display keys withheld from this cashier: a missing permission withholds its fields. */
export function withheldFieldKeys(
	caps: Pick<UserCapabilities, 'canViewCosts'>
): ReadonlySet<string> {
	return caps.canViewCosts ? empty : new Set([COST_FIELD]);
}

/** The context itself, exported for tests. Its default is an empty set: outside the provider nothing is withheld. */
export const WithheldFieldsContext = React.createContext<ReadonlySet<string>>(empty);

export function useWithheldFields(): ReadonlySet<string> {
	return React.useContext(WithheldFieldsContext);
}

/** `gridFields` with every withheld key forced off. Returns the same object when nothing it holds is withheld. */
export function withholdGridFields<T extends object>(
	gridFields: T,
	withheld: ReadonlySet<string>
): T {
	let fields = gridFields;
	for (const key of withheld) {
		if (gridFields[key as keyof T]) {
			if (fields === gridFields) fields = { ...gridFields };
			Object.assign(fields, { [key]: false });
		}
	}
	return fields;
}
