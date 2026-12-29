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

/**
 * The order update without the header fields it sends exactly as the store last had them. An
 * address goes per key (wc/v3 sets only the address keys posted): a key the store's copy left out
 * (withheld contact details, kept locally) is sent as before, so a retained value never makes the
 * rest of the address read as edited.
 */
export function withoutStoreHeader(
	payload: Record<string, unknown>,
	header: StoreHeader | undefined
): Record<string, unknown> {
	if (!header) return payload;
	const recalculates = LINE_ARRAYS.some((name) => name in payload);
	const same = (value: unknown, stored: unknown) => canonical(value) === canonical(stored);
	const body = { ...payload };
	let left = false;
	for (const field of HEADER_FIELDS) {
		const value = payload[field];
		const stored = header[field];
		if (!(field in payload) || !(field in header)) continue;
		if (!ADDRESS_FIELDS.includes(field)) {
			if (same(value, stored)) left = delete body[field];
			continue;
		}
		if (!recalculates || !isRecord(value) || !isRecord(stored)) continue;
		const sent = Object.entries(value).filter(
			([key, v]) => !(key in stored && same(v, stored[key]))
		);
		if (sent.length === Object.keys(value).length) continue;
		left = true;
		if (sent.length === 0) delete body[field];
		else body[field] = Object.fromEntries(sent);
	}
	return left ? body : payload;
}

/**
 * An acknowledged update: the store now holds the header keys the till sent (an address per key),
 * so a later save of the same order is compared with them, not with the last whole adoption.
 */
export function withSentHeader(header: StoreHeader, sent: Record<string, unknown>): StoreHeader {
	const next: StoreHeader = { ...header };
	for (const field of HEADER_FIELDS) {
		if (!(field in sent)) continue;
		const value = sent[field];
		const stored = header[field];
		next[field] = isRecord(value) && isRecord(stored) ? { ...stored, ...value } : value;
	}
	return next;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);
