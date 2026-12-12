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

function withoutBlanks(source: Record<string, unknown>, keys: readonly string[]) {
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
export function dropWithheldBlanks<T extends Record<string, unknown>>(payload: T): T {
	const result: Record<string, unknown> = withoutBlanks(payload, WITHHELD_CUSTOMER_KEYS);
	if (isObject(payload.billing))
		result.billing = withoutBlanks(payload.billing, WITHHELD_BILLING_KEYS);
	if (isObject(payload.shipping))
		result.shipping = withoutBlanks(payload.shipping, WITHHELD_SHIPPING_KEYS);
	return result as T;
}
