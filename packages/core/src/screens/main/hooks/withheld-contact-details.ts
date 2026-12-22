/** Contact keys a store withholds without view_woocommerce_pos_customer_details (contract §1). Shipping has no email. */
export const WITHHELD_CUSTOMER_KEYS = ['email'] as const;
export const WITHHELD_BILLING_KEYS = [
	'email',
	'phone',
	'company',
	'address_1',
	'address_2',
] as const;
export const WITHHELD_SHIPPING_KEYS = ['phone', 'company', 'address_1', 'address_2'] as const;

const isBlank = (value: unknown) =>
	value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

type Plain = Record<string, unknown>;
type Contact = { id?: number; customer_id?: number; billing?: Plain; shipping?: Plain };

function withoutBlanks(source: Plain, keys: readonly string[], carried?: unknown) {
	if (isObject(carried)) keys = keys.filter((key) => !(key in carried));
	const copy = { ...source };
	for (const key of keys) if (key in copy && isBlank(copy[key])) delete copy[key];
	return copy;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A copy of a customer or order payload (or a partial one) with every withheld key whose value is
 * '', null or undefined removed: at the top level, in `billing` and in `shipping`. A non-empty
 * value is kept (the cashier typed it). Kept keys are untouched even when blank. Never adds a
 * `billing` or `shipping` the input did not carry; never mutates the input.
 */
export function dropWithheldBlanks<T extends Plain>(payload: T, carried?: Contact): T {
	const result: Record<string, unknown> = withoutBlanks(payload, WITHHELD_CUSTOMER_KEYS);
	if (isObject(payload.billing))
		result.billing = withoutBlanks(payload.billing, WITHHELD_BILLING_KEYS, carried?.billing);
	if (isObject(payload.shipping))
		result.shipping = withoutBlanks(payload.shipping, WITHHELD_SHIPPING_KEYS, carried?.shipping);
	return result as T;
}

/** A stored order may still hold the previous customer's value when the till lacks the key. Omitting the key leaves that value there. */
export function blankLeftOut(address: Contact, order: Contact, customer: Contact) {
	if (customer.id && customer.id === order.customer_id) return address;
	const result = { billing: { ...address.billing }, shipping: { ...address.shipping } };
	for (const side of ['billing', 'shipping'] as const) {
		for (const key of side === 'billing' ? WITHHELD_BILLING_KEYS : WITHHELD_SHIPPING_KEYS) {
			if (key in result[side] || key in (customer[side] ?? {})) continue;
			if (order.id || !isBlank(order[side]?.[key])) result[side][key] = '';
		}
	}
	return result;
}
