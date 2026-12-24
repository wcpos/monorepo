import toNumber from 'lodash/toNumber';

import { getLogger } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';
import {
	calculateDefaultAmount,
	extractFeeLineData,
	extractLineItemData,
	extractLineItemPrices,
	extractShippingLineData,
	getLineItemTaxStatus,
	getMetaDataValueByKey,
	getUuidFromLineItem,
	getUuidFromLineItemMetaData,
	parsePosData,
	sanitizePrice,
	updatePosDataMeta,
} from '@wcpos/order-math/internal';
import { MISC_PRODUCT_ID, NO_STORE, POS_META_KEYS, wooMetaCarrier } from '@wcpos/sync-core';
import type { OrderFeeLine, OrderLineItem, OrderShippingLine } from '@wcpos/query';

import { resolveImageEntry } from '../../components/product/resolve-image-src';
import { dropWithheldBlanks } from '../../hooks/withheld-contact-details';

/**
 * A cart line as the order record stores it. order-math's own `CartLine` is its structural
 * `*Input` union, which does not model `id`; the cart table keys rows on it.
 */
export type CartLine = OrderLineItem | OrderFeeLine | OrderShippingLine;

// Local barrel: the POS cart's line vocabulary in one import. These are pure
// functions owned by @wcpos/order-math/internal, re-exported alongside the
// cart-local helpers below so a call site needing both takes one import.
// Deliberate, not transitional — @wcpos/order-math/internal stays the owner.
export {
	sanitizePrice,
	parsePosData,
	updatePosDataMeta,
	getUuidFromLineItem,
	getUuidFromLineItemMetaData,
	getMetaDataValueByKey,
	getLineItemTaxStatus,
	extractLineItemPrices,
	extractLineItemData,
	extractFeeLineData,
	extractShippingLineData,
	calculateDefaultAmount,
};

const posLogger = getLogger(['wcpos', 'pos', 'utils']);

/**
 * A cart line wrapped with the display metadata the cart table renders from.
 */
export interface CartLineRow {
	item: CartLine;
	uuid: string;
	type: 'line_items' | 'fee_lines' | 'shipping_lines';
}

/**
 * Diff two snapshots of the cart's rows and return the uuids that should
 * receive an add pulse: rows that are new, plus line items whose quantity
 * changed (adding an existing product bumps its quantity rather than adding
 * a row).
 */
export function detectNewCartLines(prev: CartLineRow[], next: CartLineRow[]): string[] {
	return next.reduce<string[]>((acc, newItem) => {
		const prevItem = prev.find((candidate) => candidate.uuid === newItem.uuid);

		if (!prevItem) {
			acc.push(newItem.uuid);
		} else if (
			newItem.type === 'line_items' &&
			(newItem.item as NonNullable<CartLineRow['item']> & { quantity?: number }).quantity !==
				(prevItem.item as NonNullable<CartLineRow['item']> & { quantity?: number }).quantity
		) {
			acc.push(newItem.uuid);
		}

		return acc;
	}, []);
}

type LineItem = import('@wcpos/query').OrderLineItem;
type LineItemImage = LineItem['image'];
type OrderMetaData = import('@wcpos/query').OrderMetaData;

/**
 * Adds missing POS identity entries, rebinding the register only for an empty cart.
 *
 * @param metaData - Existing order metadata, or undefined for a new order.
 * @param identity - Identity values to add to the order.
 * @param identity.userId - The cashier's WordPress user ID.
 * @param identity.storeId - The store ID; zero omits the store entry.
 * @param identity.taxBasedOn - The tax-address basis, when available.
 * @param rebindRegister - Use the current binding when starting an empty cart.
 * @returns A new metadata array containing every applicable identity entry.
 */
export function ensurePosOrderIdentityMeta(
	metaData: OrderMetaData | undefined,
	identity: {
		userId: number | string;
		storeId: number;
		taxBasedOn?: string;
		registerId?: string;
		tillId?: string;
	},
	rebindRegister = false
): OrderMetaData {
	const existing = wooMetaCarrier.readIdentity(metaData);
	let ensured = wooMetaCarrier.stampIdentity(metaData, {
		userId: existing.cashierId ?? identity.userId,
		registerId: rebindRegister
			? (identity.registerId ?? existing.registerId)
			: (existing.registerId ?? identity.registerId),
		tillId: existing.tillId ?? identity.tillId,
		storeId: existing.storeId ?? identity.storeId,
	}) as OrderMetaData;
	if (identity.storeId === NO_STORE && existing.storeId === null) {
		ensured = ensured.filter((entry) => entry.key !== POS_META_KEYS.store);
	}
	if (identity.taxBasedOn && wooMetaCarrier.taxBasedOnOverride(ensured) === null) {
		ensured.push({ key: POS_META_KEYS.taxBasedOn, value: identity.taxBasedOn });
	}
	return ensured;
}

const normalizeLineItemImage = (
	image?: { id?: number | string | null; src?: string | null } | null
): LineItemImage => {
	const src = image?.src;

	if (!src) {
		return undefined;
	}

	const normalizedId =
		typeof image?.id === 'number'
			? image.id
			: image?.id != null && image.id !== ''
				? toNumber(image.id)
				: undefined;

	return {
		src,
		...(Number.isFinite(normalizedId) ? { id: normalizedId } : {}),
	};
};

/**
 * Counts the occurrences of a product variation in the order's line items.
 */
export const findByProductVariationID = (
	lineItems: LineItem[],
	productId: number,
	variationId = 0
) => {
	if (!Array.isArray(lineItems)) {
		// An invariant break, not a checkout outcome: no "do not re-charge" advice.
		posLogger.error('lineItems is not an array', {
			code: ERROR_CODES.UNEXPECTED_ERROR,
			context: {
				lineItems,
				productId,
				variationId,
			},
		});
		return;
	}
	const matchingItems = lineItems.filter(
		(item) => item.product_id === productId && (item.variation_id ?? 0) === variationId
	);

	return matchingItems;
};

/**
 * @NOTE - we have to be careful here because if a property is undefined or null, it will be ingnored when
 * we send the data to the server.
 * The copy omits missing contact keys and counts the account email as a billing email.
 */
type CustomerJSON = import('@wcpos/query').CustomerPayload;
export const transformCustomerJSONToOrderJSON = (
	customer: CustomerJSON,
	defaultCountry: string,
	/** `contactDetails: false` (a cashier without them, roadmap#633) leaves out every blank withheld key. */
	options?: { contactDetails?: boolean }
) => {
	const result = {
		customer_id: customer.id,
		billing: {
			first_name: customer?.billing?.first_name || customer.first_name || customer?.username || '',
			last_name: customer?.billing?.last_name || customer?.last_name || '',
			company: customer?.billing?.company || '',
			address_1: customer?.billing?.address_1 || '',
			address_2: customer?.billing?.address_2 || '',
			city: customer?.billing?.city || '',
			state: customer?.billing?.state || '',
			postcode: customer?.billing?.postcode || '',
			country: customer?.billing?.country || defaultCountry,
			email: customer?.billing?.email || customer?.email || '',
			phone: customer?.billing?.phone || '',
		},
		shipping: {
			first_name: customer?.shipping?.first_name || '',
			last_name: customer?.shipping?.last_name || '',
			company: customer?.shipping?.company || '',
			address_1: customer?.shipping?.address_1 || '',
			address_2: customer?.shipping?.address_2 || '',
			city: customer?.shipping?.city || '',
			state: customer?.shipping?.state || '',
			postcode: customer?.shipping?.postcode || '',
			country: customer?.shipping?.country || '',
		},
		tax_ids: snapshotCustomerTaxIds(customer),
	};
	const { billing, email, shipping } = customer;
	const carried = 'email' in customer ? { billing: { email, ...billing }, shipping } : customer;
	return dropWithheldBlanks(result, options?.contactDetails === false ? undefined : carried);
};

/**
 * The order's own copy of a customer's tax IDs, taken when the customer is attached: by
 * the picker (through `transformCustomerJSONToOrderJSON`) and by the cart's new-customer
 * form alike. The order owns the copy so post-sale edits don't leak back to the customer
 * record (and customer-record edits don't retroactively change historical orders). Empty
 * array when the customer has none, which overrides any prior snapshot if the cashier
 * swaps customers.
 */
export const snapshotCustomerTaxIds = (
	customer: Pick<CustomerJSON, 'tax_ids'> | null | undefined
): NonNullable<CustomerJSON['tax_ids']> =>
	Array.isArray(customer?.tax_ids)
		? customer.tax_ids.map((taxId) => ({
				...taxId,
				verified: taxId.verified ? { ...taxId.verified } : null,
			}))
		: [];

/**
 * Convert a product to the format expected by OrderDocument['line_items']
 */
type Product = import('@wcpos/query').ProductPayload;
export const convertProductToLineItemWithoutTax = (
	product: Product,
	metaDataKeys?: string[]
): LineItem => {
	const price = sanitizePrice(product.price);
	const regular_price = sanitizePrice(product.regular_price);
	const tax_status = product.tax_status || 'taxable'; // is this correct? default to 'taxable'?

	/**
	 * Transfer meta_data from product to line item, allowed keys are set in UI Settings
	 * - this allows users to choose which meta data to transfer, allowing all would be too much
	 */
	const meta_data = (product.meta_data || [])
		.filter((item) => item.key && (metaDataKeys || []).includes(item.key))
		.map(({ key, value }) => ({ key, value }));

	/**
	 * NOTE: be careful not to mutate the data object passed in, especially the meta_data array.
	 */
	const new_meta_data = [...meta_data];

	const posData: Record<string, unknown> = { price, regular_price, tax_status };

	// Include misc product fields in pos_data (only for misc products, id === 0)
	if (product.id === MISC_PRODUCT_ID) {
		posData.virtual = product.virtual ?? false;
		posData.downloadable = product.downloadable ?? false;
		if ((product as any)._pos_categories != null) {
			posData.categories = (product as any)._pos_categories;
		}
	}

	new_meta_data.push({
		key: POS_META_KEYS.posData,
		value: posData,
	});

	/**
	 * NOTE: uuid, price and totals will be added later in the process
	 */
	return {
		product_id: product.id,
		name: product.name,
		quantity: 1,
		sku: product.sku,
		tax_class: product.tax_class,
		image: normalizeLineItemImage(product.images?.[0]),
		meta_data: new_meta_data,
	};
};

/**
 * Convert a variation to the format expected by OrderDocument['line_items']
 */
type Variation = import('@wcpos/query').VariationPayload;
type MetaData = NonNullable<LineItem['meta_data']>;
export const convertVariationToLineItemWithoutTax = (
	variation: Variation,
	parent: Product,
	metaData?: MetaData,
	metaDataKeys?: string[]
): LineItem => {
	const price = sanitizePrice(variation.price);
	const regular_price = sanitizePrice(variation.regular_price);
	const tax_status = variation.tax_status || 'taxable'; // is this correct? default to 'taxable'?
	let attributes = metaData;

	/**
	 * Get attributes from variation if not passed in
	 */
	if (!attributes) {
		attributes = (variation.attributes || []).map((attr) => ({
			key: attr.name,
			value: attr.option,
			attr_id: attr.id,
			display_key: attr.name,
			display_value: attr.option,
		}));
	}

	/**
	 * Transfer meta_data from product to line item, allowed keys are set in UI Settings
	 * - this allows users to choose which meta data to transfer, allowing all would be too much
	 */
	const meta_data = (variation.meta_data || [])
		.filter((item) => item.key && (metaDataKeys || []).includes(item.key))
		.map(({ key, value }) => ({ key, value }));

	/**
	 * NOTE: be careful not to mutate the data object passed in, especially the meta_data array.
	 */
	const new_meta_data: MetaData = [...meta_data];

	new_meta_data.push({
		key: POS_META_KEYS.posData,
		value: { price, regular_price, tax_status },
	});

	new_meta_data.push(...attributes);

	/**
	 * NOTE: uuid, price and totals will be added later in the process
	 */
	return {
		product_id: parent.id,
		name: parent.name,
		variation_id: variation.id,
		quantity: 1,
		sku: variation.sku,
		tax_class: variation.tax_class,
		/*
		 * The variation's own picture, then the parent's. This one is persisted: it is written
		 * onto the order line and shows in the order view and on receipts (#1577).
		 */
		image:
			normalizeLineItemImage(resolveImageEntry(variation)) ||
			normalizeLineItemImage(parent.images?.[0]),
		meta_data: new_meta_data,
	};
};

/**
 * A line's meta rows as the writer applies them: the supplied rows without a row the cashier has
 * only just added (no id, no key, no attribute, no value: it is not an edit and would be pushed as
 * blank meta; a variation's attribute row has `attr_id`/`display_key` and no key, and stays), and
 * with the line's CURRENT `_woocommerce_pos_data` row in place of the supplied copy. A sheet holds
 * its own draft, so after an autosave of price, a flag or a category its copy of that row is
 * stale, and `applyLineItemChanges` keeps whatever pos_data the supplied meta holds for the keys
 * the write does not name — a meta-only edit would otherwise revert them. Called inside the
 * order's mutation queue, where `line` is the line as it stands.
 */
export function lineMetaForWrite<
	Row extends {
		id?: number;
		key?: string;
		value?: unknown;
		attr_id?: number;
		display_key?: string;
	},
>(supplied: readonly Row[], line: { meta_data?: readonly Row[] | null } | undefined): Row[] {
	const current = line?.meta_data?.find((row) => row.key === POS_META_KEYS.posData);
	const blank = (row: Row) =>
		row.id == null &&
		!row.key &&
		row.attr_id == null &&
		!row.display_key &&
		(row.value == null || row.value === '');
	const rows = supplied.filter((row) => row.key !== POS_META_KEYS.posData && !blank(row));
	return current ? [...rows, current] : rows;
}
