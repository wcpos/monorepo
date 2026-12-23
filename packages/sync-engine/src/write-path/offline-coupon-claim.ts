import { POS_META_KEYS } from '@wcpos/sync-core';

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
const metaOf = (line: Line): unknown[] => (Array.isArray(line.meta_data) ? line.meta_data : []);
const metaValue = (line: Line, key: string): unknown =>
	(metaOf(line).find((entry) => isLine(entry) && entry.key === key) as Line | undefined)?.value;

/**
 * Mark every live coupon line the row names without a server id: a line the store never accepted.
 * A line with an id, a removal (`code: null`) or a line already claimed is left as it is. With
 * `only`, a line is claimed only when its uuid is one of them.
 *
 * @returns The payload (the SAME reference when no line needed the claim) and the claimed uuids.
 */
export function claimOfflineCoupons<T extends Record<string, unknown>>(
	payload: T,
	only?: ReadonlySet<string>
): { payload: T; uuids: string[] } {
	const lines = payload.coupon_lines;
	const uuids: string[] = [];
	if (!Array.isArray(lines)) return { payload, uuids };
	const claimed = lines.map((line: unknown) => {
		if (!isLine(line) || typeof line.code !== 'string' || line.code.trim() === '') return line;
		const uuid = metaValue(line, POS_META_KEYS.lineUuid);
		if (Number(line.id) > 0 || metaValue(line, REFUSED_COUPON_CLAIM_KEY) !== undefined) return line;
		if (only && !(typeof uuid === 'string' && only.has(uuid))) return line;
		if (typeof uuid === 'string') uuids.push(uuid);
		return {
			...line,
			meta_data: [...metaOf(line), { key: REFUSED_COUPON_CLAIM_KEY, value: true }],
		};
	});
	const changed = claimed.some((line, index) => line !== lines[index]);
	return { payload: changed ? { ...payload, coupon_lines: claimed } : payload, uuids };
}
