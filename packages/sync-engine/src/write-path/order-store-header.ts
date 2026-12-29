/**
 * A store-side edit to an order's note, customer or addresses survives the till's saves (amends
 * the 2026-08-14 ruling, #1204, on the owner's word of 2026-12-29: orders 392327/392303 lost a
 * customer note set in wp-admin while the till held an unsent change, because the till pushes its
 * whole order and the 409 recovery re-pushed it).
 *
 * Each whole adoption keeps these fields as the STORE sent them (`sync.adopted.header`, wire
 * form, before any local layering). An order update that sends one of them exactly as the store
 * last had it asserts nothing about it, so it is left out and the store's current value stands,
 * on a first push, a 409 re-push or a row queued behind either. Line lists, meta, money and
 * status are sent as before; an order with no baseline yet is sent as before.
 */
import { sanitizeOutboundOrderPayload } from '../materialization/sanitize-outbound-order-payload';
import { canonical } from './order-till-aggregate';

const HEADER_FIELDS = ['customer_note', 'customer_id', 'billing', 'shipping'] as const;
/**
 * wc/v3 recalculates an update's totals when an address or a line array is posted
 * (`WC_REST_Orders_V2_Controller::save_object`), so an address is left out only beside a line
 * array: whether the store recalculates never depends on this rule.
 */
const ADDRESS_FIELDS: readonly string[] = ['billing', 'shipping'];
const LINE_ARRAYS = ['line_items', 'shipping_lines', 'fee_lines', 'coupon_lines'];

export type StoreHeader = Partial<Record<(typeof HEADER_FIELDS)[number], unknown>>;

/** The header fields of the store's own document, in the form a push sends them. */
export function storeHeader(document: Record<string, unknown>): StoreHeader {
	const wire = sanitizeOutboundOrderPayload(document);
	return Object.fromEntries(
		HEADER_FIELDS.filter((field) => field in wire).map((f) => [f, wire[f]])
	);
}

/** The order update without the header fields it sends exactly as the store last had them. */
export function withoutStoreHeader(
	payload: Record<string, unknown>,
	header: StoreHeader | undefined
): Record<string, unknown> {
	if (!header) return payload;
	const recalculates = LINE_ARRAYS.some((name) => name in payload);
	const unchanged = HEADER_FIELDS.filter(
		(field) =>
			field in payload &&
			field in header &&
			(recalculates || !ADDRESS_FIELDS.includes(field)) &&
			canonical(payload[field]) === canonical(header[field])
	);
	if (unchanged.length === 0) return payload;
	const body = { ...payload };
	for (const field of unchanged) delete body[field];
	return body;
}
