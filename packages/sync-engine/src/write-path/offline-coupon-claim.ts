import { POS_META_KEYS } from '@wcpos/sync-core';

/**
 * The till's claim on a coupon it applied offline and took money for (ruled 2026-12-11 "Keep the
 * discount, name it"; 2026-12-23: the store records what the till applied). Free's
 * `Refused_Coupon` acts only on a coupon line carrying this item meta as `true`, with the line's
 * uuid, `discount` and `discount_tax`; anything else keeps the store's refusal (400).
 */
export const REFUSED_COUPON_CLAIM_KEY = '_wcpos_taken_offline';

/** The order's offline manual money: taken, recorded then voided/reversed/refused, or none known. */
export type OfflineManualLeg = 'taken' | 'revoked' | null;

type Line = Record<string, unknown>;
const isLine = (value: unknown): value is Line =>
	typeof value === 'object' && value !== null && !Array.isArray(value);
const metaOf = (line: Line): unknown[] => (Array.isArray(line.meta_data) ? line.meta_data : []);
const isClaim = (entry: unknown) => isLine(entry) && entry.key === REFUSED_COUPON_CLAIM_KEY;
const isLive = (line: Line) => typeof line.code === 'string' && line.code.trim() !== '';
const uuidOf = (line: Line): unknown =>
	(
		metaOf(line).find((entry) => isLine(entry) && entry.key === POS_META_KEYS.lineUuid) as
			Line | undefined
	)?.value;

/** The uuids of the order's live coupon lines that carry the claim. */
export function claimedCouponUuids(payload: Record<string, unknown>): Set<string> {
	const lines = Array.isArray(payload.coupon_lines) ? payload.coupon_lines : [];
	return new Set(
		lines
			.filter((line): line is Line => isLine(line) && isLive(line) && metaOf(line).some(isClaim))
			.map(uuidOf)
			.filter((uuid): uuid is string => typeof uuid === 'string')
	);
}

/**
 * Set the claim on the coupon lines the store never accepted (live, no server id): `'all'` claims
 * each, a set claims exactly those whose uuid it holds and takes it off the rest, `'none'` takes
 * the claim off each. A removed line (`code: null`) never keeps it; a line with a server id is left
 * as it is, except that `'none'` takes the claim off it too: the store ignores a claim on a code it
 * holds, and a revoked leg must leave no stamp to vouch for a later id-less copy of that line.
 *
 * @returns The SAME reference when no line changed.
 */
export function claimOfflineCoupons<T extends Record<string, unknown>>(
	payload: T,
	claim: 'all' | 'none' | ReadonlySet<string>
): T {
	const lines = payload.coupon_lines;
	if (!Array.isArray(lines)) return payload;
	const next = lines.map((line: unknown) => {
		if (!isLine(line) || (isLive(line) && Number(line.id) > 0 && claim !== 'none')) return line;
		const uuid = uuidOf(line);
		const wanted =
			isLive(line) &&
			(claim === 'all' || (claim !== 'none' && typeof uuid === 'string' && claim.has(uuid)));
		const held = metaOf(line).some(isClaim);
		if (wanted && !held)
			return {
				...line,
				meta_data: [...metaOf(line), { key: REFUSED_COUPON_CLAIM_KEY, value: true }],
			};
		return held && !wanted ? { ...line, meta_data: metaOf(line).filter((e) => !isClaim(e)) } : line;
	});
	return next.some((line, index) => line !== lines[index])
		? { ...payload, coupon_lines: next }
		: payload;
}

/**
 * The resident's stamp settled against its ledger: taken stamps each id-less coupon line, revoked
 * takes the stamp off, none leaves it as the proof. Pure, so it runs INSIDE every write that can
 * replace the ledger (a row's send, its whole-order answer, a conflict's re-anchor or rebase), on
 * the document that write reads: a void is never dropped with the ledger while the stamp survives.
 */
export function settledStamp(
	order: Record<string, unknown>,
	offlineManualLeg: (order: Record<string, unknown>) => OfflineManualLeg
): Record<string, unknown> {
	const leg = offlineManualLeg(order);
	return leg === null ? order : claimOfflineCoupons(order, leg === 'taken' ? 'all' : 'none');
}
