/**
 * The till's claim on a coupon it applied offline and took cash for (ruled 2026-12-11 "Keep the
 * discount, name it"; 2026-12-23: the store records what the till applied). Free's
 * `Refused_Coupon` acts only on a coupon line carrying this item meta as `true`, with the line's
 * uuid, `discount` and `discount_tax`; anything else keeps the store's refusal (400).
 */
export const REFUSED_COUPON_CLAIM_KEY = '_wcpos_taken_offline';

type Line = Record<string, unknown>;
const isLine = (value: unknown): value is Line =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Mark every live coupon line the row names without a server id: a line the store never accepted.
 * A line with an id, a removal (`code: null`) or a line already claimed is left as it is.
 *
 * @returns The SAME reference when no line needed the claim.
 */
export function claimOfflineCoupons<T extends Record<string, unknown>>(payload: T): T {
	const lines = payload.coupon_lines;
	if (!Array.isArray(lines)) return payload;
	let changed = false;
	const claimed = lines.map((line: unknown) => {
		if (!isLine(line) || typeof line.code !== 'string' || line.code.trim() === '') return line;
		if (Number(line.id) > 0) return line;
		const meta = Array.isArray(line.meta_data) ? (line.meta_data as unknown[]) : [];
		if (meta.some((entry) => isLine(entry) && entry.key === REFUSED_COUPON_CLAIM_KEY)) return line;
		changed = true;
		return { ...line, meta_data: [...meta, { key: REFUSED_COUPON_CLAIM_KEY, value: true }] };
	});
	return changed ? { ...payload, coupon_lines: claimed } : payload;
}
