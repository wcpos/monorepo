import * as React from 'react';

import { firstValueFrom } from 'rxjs';

import {
	type EngineRecord,
	observeCatalogByWooIds,
	readCouponCatalog,
	useQueryRuntime,
} from '@wcpos/query';
import { wooIdOf } from '@wcpos/sync-core';
import {
	type CartConfig,
	type CouponContext,
	type CouponInput,
	createCartConfig,
	type LineItemInput,
	type TaxStatus,
} from '@wcpos/order-math';
import { parsePosData } from '@wcpos/order-math/internal';

import { quickDiscountCouponInput, readQuickDiscountIntent } from './quick-discount';
import { useStoreCalculatedCouponTypes } from '../../hooks/use-coupon-types';
type QueryRuntime = ReturnType<typeof useQueryRuntime>;
type CouponLine = import('@wcpos/query').OrderCouponLine;

export async function readCatalogTaxStatuses(
	engine: QueryRuntime['engine'],
	lines: readonly LineItemInput[]
): Promise<(line: LineItemInput) => TaxStatus | undefined> {
	// Before the first scope opens the database observable emits null; a one-shot read waits for it.
	await engine.ready;
	const { products, variations, available } = await firstValueFrom(
		observeCatalogByWooIds(engine, {
			productIds: lines.map((line) => line.product_id),
			variationIds: lines.map((line) => line.variation_id),
		})
	);
	const key = (line: LineItemInput) =>
		JSON.stringify([line.product_id ?? 0, line.variation_id ?? 0]);
	const statuses = new Map<string, TaxStatus | undefined>();
	const status = (
		records: readonly (EngineRecord<'products'> | EngineRecord<'variations'>)[],
		id: number | null | undefined
	): TaxStatus | undefined =>
		(records.find((record) => record.remoteId !== null && wooIdOf(record.remoteId) === id)?.payload
			.tax_status as TaxStatus | '' | undefined) || undefined;
	if (available)
		for (const line of lines) {
			// A variation inherits its parent's status when it has none or is not resident yet.
			const own = (line.variation_id ?? 0) > 0 ? status(variations, line.variation_id) : undefined;
			statuses.set(key(line), own ?? status(products, line.product_id));
		}
	return (line) => statuses.get(key(line));
}

/** Reading statuses for other bare lines is local and only happens on a reopened web order. */
export async function latestWithCatalogTaxStatus<
	R extends { getLatest(): { payload: { line_items?: readonly LineItemInput[] } } },
>(
	engine: QueryRuntime['engine'],
	record: R,
	enabled = true
): Promise<{ latest: ReturnType<R['getLatest']>; withStatus: (config: CartConfig) => CartConfig }> {
	const first = record.getLatest() as ReturnType<R['getLatest']>;
	const bare = enabled
		? first.payload.line_items?.filter((line) => parsePosData(line) == null)
		: undefined;
	if (!bare?.length) return { latest: first, withStatus: (config) => config };
	const taxStatusFor = await readCatalogTaxStatuses(engine, bare);
	return {
		latest: record.getLatest() as ReturnType<R['getLatest']>,
		withStatus: (config) => createCartConfig({ ...config, taxStatusFor }),
	};
}

function isDiscountType(value: unknown): value is CouponInput['discount_type'] {
	return value === 'percent' || value === 'fixed_cart' || value === 'fixed_product';
}

/** Build settle's raw category_id -> parent_id map from engine-backed adapter proxies. */
function buildCategoryParents(
	categoryDocuments: EngineRecord<'categories'>[]
): Map<number, number> {
	const categoryParentMap = new Map<number, number>();
	for (const document of categoryDocuments) {
		if (document.remoteId !== null && document.payload.parent != null) {
			categoryParentMap.set(wooIdOf(document.remoteId), document.payload.parent);
		}
	}
	return categoryParentMap;
}

/**
 * The coupon context plus the codes whose type the POS can't apply (store credit, gift cards…),
 * keyed by lower-cased code with the raw `discount_type`, so a refusal can say why.
 */
export type PosCouponContext = CouponContext & {
	unsupportedTypes: ReadonlyMap<string, string>;
	/** The store prices these lines; the till writes them at 0. */
	storeCalculated: ReadonlyMap<string, string>;
};

/** Read raw CouponContext inputs; order-math owns eligibility and ancestry. */
export async function readCouponContext(
	runtime: QueryRuntime,
	{
		lineItems,
		couponLines,
		storeCalculatedTypes = new Set<string>(),
	}: {
		lineItems: readonly LineItemInput[];
		couponLines: readonly CouponLine[];
		storeCalculatedTypes?: ReadonlySet<string>;
	}
): Promise<PosCouponContext> {
	const productIds = lineItems
		.map((item) => item.product_id)
		.filter((id): id is number => id != null && id > 0);
	const {
		coupons: couponRecords,
		products: productRecords,
		categories: categoryRecords,
	} = await readCouponCatalog(runtime.engine, productIds);

	const coupons = new Map<string, CouponInput>();
	const unsupportedTypes = new Map<string, string>();
	const storeCalculated = new Map<string, string>();
	for (const record of couponRecords) {
		const payload = record.payload;
		if (typeof payload.code !== 'string') continue;
		if (!isDiscountType(payload.discount_type)) {
			const type: unknown = payload.discount_type;
			if (typeof type === 'string' && type !== '') {
				const code = payload.code.toLowerCase();
				if (storeCalculatedTypes.has(type)) {
					coupons.set(code, {
						...payload,
						code: payload.code,
						discount_type: 'fixed_cart',
						amount: '0',
					});
					storeCalculated.set(code, type);
				} else {
					unsupportedTypes.set(code, type);
				}
			}
			continue;
		}
		coupons.set(payload.code.toLowerCase(), {
			...payload,
			code: payload.code,
			discount_type: payload.discount_type,
			amount: payload.amount || '0',
		});
	}

	for (const line of couponLines) {
		const intent = readQuickDiscountIntent(line);
		if (line.code != null && intent) {
			coupons.set(line.code.toLowerCase(), quickDiscountCouponInput(line.code, intent));
		}
	}

	const productCategories = new Map<number, { id: number }[]>();
	for (const record of productRecords) {
		if (record.remoteId === null) continue;
		const categories = (record.payload.categories || [])
			.map((category) => category.id)
			.filter((id): id is number => typeof id === 'number')
			.map((id) => ({ id }));
		productCategories.set(wooIdOf(record.remoteId), categories);
	}

	const categoryParents = buildCategoryParents(categoryRecords);

	return {
		coupons,
		productCategories,
		categoryParents,
		taxStatusFor: await readCatalogTaxStatuses(runtime.engine, lineItems),
		unsupportedTypes,
		storeCalculated,
	};
}

export const useCouponContext = () => {
	const runtime = useQueryRuntime();
	const storeCalculatedTypes = useStoreCalculatedCouponTypes();
	const getCouponContext = React.useCallback(
		(lineItems: readonly LineItemInput[], couponLines: readonly CouponLine[] = []) =>
			readCouponContext(runtime, { lineItems, couponLines, storeCalculatedTypes }),
		[runtime, storeCalculatedTypes]
	);
	return { getCouponContext };
};
