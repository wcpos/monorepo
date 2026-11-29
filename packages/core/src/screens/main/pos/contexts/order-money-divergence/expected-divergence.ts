import { toMinor } from '@wcpos/order-math';
import { getUuidFromLineItemMetaData } from '@wcpos/order-math/internal';
import type { OrderCouponLine, useQueryRuntime } from '@wcpos/query';

type Field = { field: string; expected: string; got: string; decimals?: number | null };
const couponField = /^coupon_lines\[([^\]]+)\]\.(discount|discount_tax)$/;

/** Coupon-line uuids named by `fields`, or null when the shape cannot be an expected divergence. */
export function declaredLineCandidates(fields: readonly Field[]): ReadonlySet<string> | null {
	const uuids = new Set<string>();
	for (const { field, decimals } of fields) {
		if (typeof decimals !== 'number') return null;
		const match = couponField.exec(field);
		if (match) uuids.add(match[1]);
		else if (!['total', 'discount_total', 'discount_tax'].includes(field)) return null;
	}
	return uuids.size ? uuids : null;
}

/** CONTRACT T5 / R6: true only when every difference is explained by the declared lines. */
export function isExpectedDivergence(
	fields: readonly Field[],
	declaredUuids: ReadonlySet<string>
): boolean {
	const candidates = declaredLineCandidates(fields);
	if (!candidates || [...candidates].some((uuid) => !declaredUuids.has(uuid))) return false;
	const widths = fields.map(({ decimals }) => decimals!);
	const scale = Math.max(...widths);
	const tolerance = 10 ** (scale - Math.min(...widths));
	let lineRise = 0;
	let totalDrop: number | undefined;
	let discountRise: number | undefined;
	for (const { field, expected, got } of fields) {
		const delta = toMinor(got, scale) - toMinor(expected, scale);
		if (field === 'total') totalDrop = -delta;
		else if (couponField.test(field)) lineRise += delta;
		else discountRise = (discountRise ?? 0) + delta;
	}
	if (totalDrop === undefined && discountRise === undefined) return true;
	return (
		Math.abs((totalDrop ?? 0) - lineRise) <= tolerance &&
		(discountRise === undefined || Math.abs(discountRise - lineRise) <= tolerance)
	);
}

/** Uuids of the resident order's coupon lines whose catalog type is declared. Never throws: any failure is the empty set. */
export async function readDeclaredCouponLineUuids(
	runtime: ReturnType<typeof useQueryRuntime>,
	orderId: string,
	storeCalculatedTypes: ReadonlySet<string>
): Promise<ReadonlySet<string>> {
	try {
		if (!storeCalculatedTypes.size) return new Set();
		const { findEngineResident } = await import('@wcpos/query/mutations');
		const { readCouponContext } = await import('../../hooks/use-coupon-context');
		const resident = await findEngineResident(runtime, 'orders', orderId);
		if (!resident) return new Set();
		const { payload } = resident.toJSON() as { payload?: { coupon_lines?: OrderCouponLine[] } };
		const couponLines = (payload?.coupon_lines ?? []).filter(
			(line): line is OrderCouponLine & { code: string } =>
				typeof line.code === 'string' && line.code !== ''
		);
		const { storeCalculated } = await readCouponContext(runtime, {
			lineItems: [],
			couponLines,
			storeCalculatedTypes,
		});
		const uuids = new Set<string>();
		for (const line of couponLines) {
			const uuid = getUuidFromLineItemMetaData(line.meta_data);
			if (uuid && storeCalculated.has(line.code.toLowerCase())) uuids.add(uuid);
		}
		return uuids;
	} catch {
		return new Set();
	}
}
