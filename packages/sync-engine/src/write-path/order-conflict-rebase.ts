/**
 * An order 409 recovery keeps the store's value for every field the till did not edit (amends
 * the 2026-08-14 ruling, #1204; owner's word 2026-12-29 after orders 392327/392303 lost a
 * customer note set in wp-admin while the till was offline).
 *
 * "Edited by the till" is read against the store's document as the till last adopted it whole:
 * a print per top-level field and per meta key of what the STORE sent, before any local intent is
 * layered on (`sync.adopted.fields`), so a layered value reads as the till's. A field the resident
 * still holds as printed, and the row sends as the resident holds it, is left out of the re-push and
 * the resident takes the 409's value. A missing print, a resident edit, or a row the resident does
 * not match (queued without a local patch) keeps the till's value, as before.
 */
import { type MetaDataEntry, PROTECTED_ORDER_META_KEYS } from '@wcpos/sync-core';

import { sanitizeOutboundOrderPayload } from '../materialization/sanitize-outbound-order-payload';
import { canonical } from './order-till-aggregate';

type Payload = Record<string, unknown>;
export type FieldPrints = Record<string, string>;

const metaPrintKey = (key: unknown) => `meta_data.${String(key)}`;
const metaOf = (payload: Payload): MetaDataEntry[] =>
	Array.isArray(payload.meta_data) ? (payload.meta_data as MetaDataEntry[]) : [];
const metaValues = (payload: Payload, key: unknown) =>
	metaOf(payload).flatMap((entry) => (entry?.key === key ? [entry.value] : []));

/** cyrb53: a collision would read a till edit as untouched, at odds of about 2^-53. */
function print(value: unknown): string {
	const text = canonical(value);
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let index = 0; index < text.length; index += 1) {
		const code = text.charCodeAt(index);
		h1 = Math.imul(h1 ^ code, 2654435761);
		h2 = Math.imul(h2 ^ code, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** The prints an adoption stores: one per top-level field, one per meta key (its values). */
export function fieldPrints(payload: Payload): FieldPrints {
	const prints: FieldPrints = {};
	for (const [key, value] of Object.entries(payload)) {
		if (key !== 'meta_data') prints[key] = print(value);
	}
	for (const { key } of metaOf(payload))
		prints[metaPrintKey(key)] = print(metaValues(payload, key));
	return prints;
}

/**
 * The re-push body and the resident after a 409, or null when the resident holds no prints.
 *
 * `store` is the 409's document in the resident's stored shape; null when it could not be
 * projected (the body still leaves untouched fields out; the resident keeps its values).
 */
export function rebaseOnStore(input: {
	payload: Payload;
	resident: Payload;
	prints: FieldPrints | undefined;
	store: Payload | null;
}): { payload: Payload; resident: Payload; prints: FieldPrints } | null {
	const { payload, resident, prints, store } = input;
	if (!prints) return null;
	const wire = sanitizeOutboundOrderPayload(resident);
	const untouched = (printKey: string, held: unknown, sent: unknown, sendable: unknown) =>
		print(held) === prints[printKey] && print(sent) === print(sendable);
	const body: Payload = {};
	const next: Payload = { ...resident };
	const nextPrints: FieldPrints = { ...prints };
	for (const [key, value] of Object.entries(payload)) {
		if (key === 'id' || key === 'meta_data' || !untouched(key, resident[key], value, wire[key])) {
			body[key] = value;
		} else if (store && key in store) {
			next[key] = store[key];
			nextPrints[key] = print(store[key]);
		}
	}
	if (!Array.isArray(payload.meta_data))
		return { payload: body, resident: next, prints: nextPrints };
	// Meta merges by key on the store; the protected keys (identity, the till's stamps, the
	// server-owned ledger and #4414's unanswered offline rows) stay exactly as before.
	const keeps = (key: unknown) =>
		PROTECTED_ORDER_META_KEYS.includes(String(key)) ||
		!untouched(
			metaPrintKey(key),
			metaValues(resident, key),
			metaValues(payload, key),
			metaValues(wire, key)
		);
	body.meta_data = metaOf(payload).filter((entry) => keeps(entry?.key));
	const adopted = new Set(
		metaOf(payload)
			.map((entry) => entry?.key)
			.filter((key) => !keeps(key))
	);
	if (store && adopted.size > 0) {
		next.meta_data = [
			...metaOf(resident).filter((entry) => !adopted.has(entry?.key)),
			...metaOf(store).filter((entry) => adopted.has(entry?.key)),
		];
		for (const key of adopted) nextPrints[metaPrintKey(key)] = print(metaValues(store, key));
	}
	return { payload: body, resident: next, prints: nextPrints };
}
