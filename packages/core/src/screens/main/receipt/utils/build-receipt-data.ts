/**
 * Builds the canonical receipt_data object from local RxDB documents.
 * Used for offline Mustache template rendering when the receipts API is unavailable.
 *
 * Matches the shape returned by GET /wcpos/v2/receipts/{order_id} → data field.
 * See field-picker.tsx for the full field reference.
 */

import { getI18n } from 'react-i18next';

import { isCompletingStatus } from '@wcpos/order-math';
import { POS_META_KEYS, wooMetaCarrier } from '@wcpos/sync-core';
import { AppInfo } from '@wcpos/utils/app-info';
import type { TaxId } from '@wcpos/database';
import type { RegisterDocument } from '@wcpos/query/register-session';

import { orderStoredValue } from '../../pos/checkout/payments/stored-value/order-stored-value';
import {
	decimalSeparatorFormatter,
	quickDiscountLabel,
	readQuickDiscountIntent,
	readRefusedCouponCode,
} from '../../pos/hooks/quick-discount';

interface ReceiptOrder {
	id: number;
	number: string;
	currency: string;
	customer_note: string;
	wc_status: string;
	status_label: string;
	needs_payment: boolean;
	payment_url: string;
	created: { datetime: string };
	/**
	 * Render-time print timestamp. Refreshed on every buildReceiptData call so
	 * reprints reflect the actual print time rather than persisted order
	 * metadata. Formatted in the store's IANA timezone when configured.
	 */
	printed: { datetime: string };
}

interface ReceiptStore {
	name: string;
	logo: string;
	price_decimals?: number;
	address: string;
	phone: string;
	email: string;
	tax_id?: string;
	tax_ids?: { type: string; value: string; country?: string; label?: string }[];
	// The store's receipt texts, as the server receipt data carries them.
	personal_notes: string;
	policies_and_conditions: string;
	footer_imprint: string;
}

interface ReceiptCustomer {
	/**
	 * WooCommerce customer id; null for a guest sale. Mirrors the PHP
	 * Receipt_Data_Builder so templates can key on `customer.id` (the guest
	 * customer carries a real billing name, so `name` cannot tell them apart).
	 */
	id: number | null;
	name: string;
	first_name: string;
	email: string;
	phone: string;
	billing_address: string;
	shipping_address: string;
	/**
	 * Legacy single-string tax ID (kept for templates pre-dating the structured
	 * tax_ids field). Populated from the first entry of `tax_ids` when present.
	 */
	tax_id: string;
	tax_ids: TaxId[];
}

interface ReceiptLine {
	name: string;
	quantity: number;
	price: number;
	total: string;
	sku: string;
	regular_price: string | null;
	regular_price_incl: string | null;
	regular_price_excl: string | null;
	selling_price: string | null;
	selling_price_incl: string | null;
	selling_price_excl: string | null;
	unit_savings: string | null;
	unit_savings_incl: string | null;
	unit_savings_excl: string | null;
	line_regular_total: string | null;
	line_regular_total_incl: string | null;
	line_regular_total_excl: string | null;
	line_selling_total: string | null;
	line_selling_total_incl: string | null;
	line_selling_total_excl: string | null;
	line_savings: string | null;
	line_savings_incl: string | null;
	line_savings_excl: string | null;
	savings_in_discounts: boolean;
	unit_price: string;
	unit_price_incl: string;
	unit_price_excl: string;
	line_subtotal: string;
	line_subtotal_incl: string;
	line_subtotal_excl: string;
	discounts: string;
	discounts_incl: string;
	discounts_excl: string;
	line_total: string;
	line_total_incl: string;
	line_total_excl: string;
	meta: { key: string; value: string }[];
}

interface ReceiptTotals {
	subtotal: string;
	subtotal_incl: string;
	subtotal_excl: string;
	tax_total: string;
	discount_total: string;
	discount_total_incl: string;
	discount_total_excl: string;
	sale_savings_total: string | null;
	sale_savings_total_incl: string | null;
	sale_savings_total_excl: string | null;
	total_saved: string | null;
	total_saved_incl: string | null;
	total_saved_excl: string | null;
	total_saved_complete: boolean;
	total: string;
	total_incl: string;
	total_excl: string;
	total_qty: number;
	line_count: number;
}

interface ReceiptAdjustment {
	label: string;
	stored_value?: true;
	balance_after?: string;
	total: string;
	total_incl: string;
	total_excl: string;
	/** Discount rows only: set together on a store-named row, which every template prints alone. */
	code?: string;
	cashier_label?: string;
}

interface ReceiptPayment {
	method: string;
	amount: string;
	transaction_id: string;
}

interface ReceiptFiscal {
	document_type: 'sale';
	sale_time: ReceiptOrder['printed'] | null;
	sale_tz: string;
	sale_counter: number | null;
	received_at: null;
	corrects: string;
	is_reprint: boolean;
	reprint_count: number;
	submission_status: string;
	fiscal_id: string;
}

interface ReceiptPresentationHints {
	display_tax: 'incl' | 'excl' | 'hidden';
	prices_entered_with_tax: boolean;
	rounding_mode: string;
	locale: string;
}

interface ReceiptTaxSummaryItem {
	code: string;
	rate: number | null;
	label: string;
	compound: boolean;
	taxable_amount_excl: number | null;
	tax_amount: number;
	taxable_amount_incl: number | null;
}

interface ReceiptTaxSection {
	display: 'incl' | 'excl';
	display_incl: boolean;
	display_excl: boolean;
	breakdown: 'hidden' | 'single' | 'itemized';
	breakdown_hidden: boolean;
	breakdown_single: boolean;
	breakdown_itemized: boolean;
}

export interface ReceiptData {
	software: { name: string; plugin_version: string; app_version: string; app_build: string };
	register: Pick<RegisterDocument, 'id' | 'name'>;
	i18n?: Record<string, string>;
	order: ReceiptOrder;
	store: ReceiptStore;
	customer: ReceiptCustomer;
	lines: ReceiptLine[];
	fees: ReceiptAdjustment[];
	shipping: ReceiptAdjustment[];
	discounts: ReceiptAdjustment[];
	totals: ReceiptTotals;
	tax: ReceiptTaxSection;
	tax_summary: ReceiptTaxSummaryItem[];
	has_tax_summary: boolean;
	payments: ReceiptPayment[];
	fiscal: ReceiptFiscal;
	presentation_hints: ReceiptPresentationHints;
}

function formatAddress(addr: Record<string, string | undefined>): string {
	const parts = [
		addr.address_1,
		addr.address_2,
		addr.city,
		[addr.state, addr.postcode].filter(Boolean).join(' '),
		addr.country,
	].filter(Boolean);
	return parts.join(', ');
}

function toNum(value: unknown): number {
	const n = typeof value === 'string' ? parseFloat(value) : Number(value);
	return Number.isFinite(n) ? n : 0;
}

function toNullableNum(value: unknown): number | null {
	if (value == null) return null;
	const n = typeof value === 'string' ? parseFloat(value) : Number(value);
	return Number.isFinite(n) ? n : null;
}

function roundToPrecision(value: number, precision: number): number {
	const factor = 10 ** precision;
	return Math.round(value * factor) / factor;
}

function formatNullableMoney(value: number | null, dp: number): string | null {
	return value === null ? null : value.toFixed(dp);
}

type TaxBasis = 'incl' | 'excl';

interface PosPriceData {
	price: number;
	regularPrice: number;
	taxStatus: 'none' | 'taxable' | 'shipping';
}

function isNumeric(value: unknown): boolean {
	if (typeof value === 'number') return Number.isFinite(value);
	if (typeof value !== 'string') return false;
	const normalized = value.trim();
	return (
		normalized !== '' &&
		/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(normalized) &&
		Number.isFinite(Number(normalized))
	);
}

/** Meta text for a receipt line: strings and numbers only, never a typed object. */
function metaText(value: unknown): string {
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	return '';
}

function getPosPriceData(item: Record<string, any>): PosPriceData | null {
	const entry = Array.isArray(item.meta_data)
		? item.meta_data.find((meta: Record<string, any>) => meta?.key === POS_META_KEYS.posData)
		: undefined;
	// next speaks typed meta: the local write path stores this value as an
	// OBJECT (pos/hooks/utils.ts), while server round-trips may still deliver
	// the stringified form — a string-only guard blanked the savings row on
	// fresh/offline receipts.
	if (
		entry?.value == null ||
		(typeof entry.value !== 'string' && typeof entry.value !== 'object') ||
		entry.value === ''
	) {
		return null;
	}

	try {
		const data = (
			typeof entry.value === 'string' ? JSON.parse(entry.value) : entry.value
		) as Record<string, unknown>;
		if (
			!data ||
			typeof data !== 'object' ||
			!Object.prototype.hasOwnProperty.call(data, 'price') ||
			!Object.prototype.hasOwnProperty.call(data, 'regular_price') ||
			!Object.prototype.hasOwnProperty.call(data, 'tax_status') ||
			!isNumeric(data.price) ||
			!isNumeric(data.regular_price) ||
			(data.tax_status !== 'none' &&
				data.tax_status !== 'taxable' &&
				data.tax_status !== 'shipping')
		) {
			return null;
		}

		return {
			price: Number(data.price),
			regularPrice: Number(data.regular_price),
			taxStatus: data.tax_status,
		};
	} catch {
		return null;
	}
}

function convertRecordedPriceBases({
	value,
	taxStatus,
	pricesIncludeTax,
	subtotalIncl,
	subtotalExcl,
}: {
	value: number;
	taxStatus: PosPriceData['taxStatus'];
	pricesIncludeTax: boolean;
	subtotalIncl: number;
	subtotalExcl: number;
}): Record<TaxBasis, number | null> {
	if (taxStatus === 'none' || value === 0) {
		return { incl: value, excl: value };
	}

	if (pricesIncludeTax) {
		return {
			incl: value,
			excl: subtotalIncl !== 0 ? (value * subtotalExcl) / subtotalIncl : null,
		};
	}

	return {
		incl: subtotalExcl !== 0 ? (value * subtotalIncl) / subtotalExcl : null,
		excl: value,
	};
}

function getLinePriceConvenienceFields({
	item,
	displayTax,
	pricesIncludeTax,
	quantity,
	unitSubtotalIncl,
	unitSubtotalExcl,
	subtotalIncl,
	subtotalExcl,
	totalIncl,
	totalExcl,
	dp,
}: {
	item: Record<string, any>;
	displayTax: 'incl' | 'excl';
	pricesIncludeTax: boolean;
	quantity: number;
	unitSubtotalIncl: number;
	unitSubtotalExcl: number;
	subtotalIncl: number;
	subtotalExcl: number;
	totalIncl: number;
	totalExcl: number;
	dp: number;
}) {
	const posData = getPosPriceData(item);
	const selling: Record<TaxBasis, number> = {
		incl: unitSubtotalIncl,
		excl: unitSubtotalExcl,
	};
	let regular: Record<TaxBasis, number | null> = { incl: null, excl: null };

	if (posData) {
		const recordedSelling = convertRecordedPriceBases({
			value: posData.price,
			taxStatus: posData.taxStatus,
			pricesIncludeTax,
			subtotalIncl,
			subtotalExcl,
		});
		regular = convertRecordedPriceBases({
			value: posData.regularPrice,
			taxStatus: posData.taxStatus,
			pricesIncludeTax,
			subtotalIncl,
			subtotalExcl,
		});
		for (const basis of ['incl', 'excl'] as const) {
			if (recordedSelling[basis] !== null) selling[basis] = recordedSelling[basis];
		}
	}

	// A returned line (a negative quantity) carries no savings fields, as the plugin's receipt
	// (#2684): giving money back saved the customer nothing, and the totals skip it.
	const returned = quantity < 0;
	const none: Record<TaxBasis, number | null> = { incl: null, excl: null };
	const unitSavings: Record<TaxBasis, number | null> = returned
		? none
		: {
				incl: regular.incl !== null ? Math.max(0, regular.incl - selling.incl) : null,
				excl: regular.excl !== null ? Math.max(0, regular.excl - selling.excl) : null,
			};
	const multiply = (value: number | null): number | null =>
		value === null || returned ? null : value * quantity;
	const lineRegular = { incl: multiply(regular.incl), excl: multiply(regular.excl) };
	const lineSelling = { incl: multiply(selling.incl), excl: multiply(selling.excl) };
	const lineSavings = { incl: multiply(unitSavings.incl), excl: multiply(unitSavings.excl) };
	const stored = {
		incl: { subtotal: subtotalIncl, total: totalIncl },
		excl: { subtotal: subtotalExcl, total: totalExcl },
	};
	const basisOrder: TaxBasis[] = pricesIncludeTax ? ['incl', 'excl'] : ['excl', 'incl'];
	let savingsInDiscounts = false;
	for (const basis of basisOrder) {
		const savings = lineSavings[basis];
		if (savings === null || savings <= 0) continue;

		const distanceToRegular = roundToPrecision(
			Math.abs(stored[basis].subtotal - (lineRegular[basis] ?? 0)),
			dp
		);
		const distanceToSelling = roundToPrecision(
			Math.abs(stored[basis].subtotal - (lineSelling[basis] ?? 0)),
			dp
		);
		const storedDiscount = roundToPrecision(
			Math.max(0, stored[basis].subtotal - stored[basis].total),
			dp
		);
		const recordedSavings = roundToPrecision(savings, dp);
		savingsInDiscounts = distanceToRegular < distanceToSelling && storedDiscount >= recordedSavings;
		break;
	}

	const select = (values: Record<TaxBasis, number | null>) => values[displayTax];
	return {
		regular_price: formatNullableMoney(select(regular), dp),
		regular_price_incl: formatNullableMoney(regular.incl, dp),
		regular_price_excl: formatNullableMoney(regular.excl, dp),
		selling_price: formatNullableMoney(select(selling), dp),
		selling_price_incl: formatNullableMoney(selling.incl, dp),
		selling_price_excl: formatNullableMoney(selling.excl, dp),
		unit_savings: formatNullableMoney(select(unitSavings), dp),
		unit_savings_incl: formatNullableMoney(unitSavings.incl, dp),
		unit_savings_excl: formatNullableMoney(unitSavings.excl, dp),
		line_regular_total: formatNullableMoney(select(lineRegular), dp),
		line_regular_total_incl: formatNullableMoney(lineRegular.incl, dp),
		line_regular_total_excl: formatNullableMoney(lineRegular.excl, dp),
		line_selling_total: formatNullableMoney(select(lineSelling), dp),
		line_selling_total_incl: formatNullableMoney(lineSelling.incl, dp),
		line_selling_total_excl: formatNullableMoney(lineSelling.excl, dp),
		line_savings: formatNullableMoney(select(lineSavings), dp),
		line_savings_incl: formatNullableMoney(lineSavings.incl, dp),
		line_savings_excl: formatNullableMoney(lineSavings.excl, dp),
		savings_in_discounts: savingsInDiscounts,
		// Raw (unrounded) values for totals aggregation — the PHP sums floats
		// and rounds once, so summing the rounded strings above would drift.
		raw: { lineSavings, lineSelling, savingsInDiscounts, returned },
	};
}

function getDisplayValue({
	incl,
	excl,
	displayTax,
}: {
	incl: number;
	excl: number;
	displayTax: 'incl' | 'excl';
}) {
	return displayTax === 'incl' ? incl : excl;
}

function mapAdjustment(
	label: string,
	excl: number,
	tax: number,
	displayTax: 'incl' | 'excl',
	dp: number
): ReceiptAdjustment {
	const incl = excl + tax;

	return {
		label,
		total: getDisplayValue({ incl, excl, displayTax }).toFixed(dp),
		total_incl: incl.toFixed(dp),
		total_excl: excl.toFixed(dp),
	};
}

/**
 * Sum post-discount pre-tax item totals by tax rate id.
 *
 * Mirrors `Receipt_Data_Builder::get_taxable_bases_by_rate_id()` — a line
 * taxed by multiple rates contributes its full net total to each applicable
 * rate, and compound rates use the pure pre-tax net base.
 */
function getTaxableBasesByRateId(order: Record<string, any>): Record<string, number> {
	const bases: Record<string, number> = {};
	const itemGroups = [order.line_items, order.fee_lines, order.shipping_lines];

	for (const group of itemGroups) {
		if (!Array.isArray(group)) continue;
		for (const item of group) {
			if (!item || typeof item !== 'object') continue;
			const taxes = Array.isArray(item.taxes) ? item.taxes : [];
			const base = toNum(item.total);

			for (const tax of taxes) {
				if (!tax || typeof tax !== 'object') continue;
				const rateId = tax.id == null ? '' : String(tax.id);
				// WooCommerce stores an empty-string total for rates that exist on
				// the order but don't apply to this line — skip those like the server.
				if (rateId === '' || tax.total == null || tax.total === '') continue;
				bases[rateId] = (bases[rateId] ?? 0) + base;
			}
		}
	}

	return bases;
}

/**
 * Build the per-rate tax breakdown from the order's tax_lines.
 * Mirrors `Receipt_Data_Builder::get_tax_summary()`.
 */
function buildTaxSummary(order: Record<string, any>): ReceiptTaxSummaryItem[] {
	const taxLines = Array.isArray(order.tax_lines) ? order.tax_lines : [];
	if (taxLines.length === 0) return [];

	const taxableBases = getTaxableBasesByRateId(order);

	return taxLines
		.filter((line: unknown): line is Record<string, any> => !!line && typeof line === 'object')
		.map((line: Record<string, any>) => {
			const taxAmount = toNum(line.tax_total) + toNum(line.shipping_tax_total);
			const rate = toNum(line.rate_percent);
			const code = line.rate_id == null ? '' : String(line.rate_id);
			const taxableExcl = code in taxableBases ? taxableBases[code] : null;

			return {
				code,
				rate: rate > 0 ? rate : null,
				// WC_Order_Item_Tax::get_label() falls back to "Tax" for unlabeled
				// rates — mirror that so unsynced local orders don't print blanks.
				label: String(line.label || line.rate_code || 'Tax'),
				compound: !!line.compound,
				taxable_amount_excl: taxableExcl,
				tax_amount: taxAmount,
				taxable_amount_incl: taxableExcl != null ? taxableExcl + taxAmount : null,
			};
		});
}

/**
 * The sale's own time in its zone, or null when the stamped value or zone cannot be
 * formatted (a bad clock or a non-IANA zone must not abort a receipt render).
 */
function formatSaleTime(
	saleTime: unknown,
	timeZone: string | undefined,
	options: Intl.DateTimeFormatOptions
): { datetime: string } | null {
	if (typeof saleTime !== 'string' || !saleTime) return null;
	const date = new Date(saleTime);
	if (Number.isNaN(date.getTime())) return null;
	try {
		return {
			datetime: new Intl.DateTimeFormat(
				'en-US',
				timeZone ? { ...options, timeZone } : options
			).format(date),
		};
	} catch {
		try {
			return { datetime: new Intl.DateTimeFormat('en-US', options).format(date) };
		} catch {
			return null;
		}
	}
}

/**
 * Build template-facing tax mode signals from store settings.
 * Mirrors `Receipt_Store_Resolver::build_tax_section()`.
 */
function buildTaxSection(
	store: Record<string, any>,
	displayTax: 'incl' | 'excl'
): ReceiptTaxSection {
	const taxEnabled = store.calc_taxes === 'yes' || store.calc_taxes === true;
	const rawBreakdown = taxEnabled ? store.tax_total_display : 'hidden';
	const breakdown =
		rawBreakdown === 'hidden' || rawBreakdown === 'single' || rawBreakdown === 'itemized'
			? rawBreakdown
			: 'itemized';

	return {
		display: displayTax,
		display_incl: 'incl' === displayTax,
		display_excl: 'excl' === displayTax,
		breakdown,
		breakdown_hidden: 'hidden' === breakdown,
		breakdown_single: 'single' === breakdown,
		breakdown_itemized: 'itemized' === breakdown,
	};
}

function derivePrimaryTaxId(taxIds: unknown): string {
	if (!Array.isArray(taxIds) || taxIds.length === 0) return '';
	const first = taxIds[0] as { value?: unknown };
	return typeof first?.value === 'string' ? first.value : '';
}

function capitalizeStatus(status: string): string {
	return status
		.split('-')
		.map((part) => (part.length === 0 ? part : part[0].toUpperCase() + part.slice(1)))
		.join(' ');
}

export interface BuildReceiptDataOptions {
	/** This till's own quote figures for its stored-value lines, keyed by line_id (#4035 row e). A line missing here prints no balance. */
	storedValueBalances?: Readonly<Record<string, string>>;
	register?: Pick<RegisterDocument, 'id' | 'name'> | null;
	pluginVersion?: string;
	printCount?: number;
	/**
	 * Resolves a raw WooCommerce order status (e.g. "completed") to its
	 * localized display label ("Completed", "Terminé", …). Pass the
	 * `getLabel` returned by `useOrderStatusLabel()` so receipts pick up
	 * translations and any custom statuses registered by extensions.
	 * Falls back to a capitalized raw status when omitted.
	 */
	getStatusLabel?: (status: string) => string;
	/**
	 * Receipt label dictionary to use instead of `store.receipt_i18n`. Pass a
	 * reactively-subscribed value (useDocField) so a store sync that delivers
	 * the dictionary mid-screen rebuilds memoized receipt data — reading it off
	 * a stable RxDocument identity inside a memo would go stale.
	 */
	receiptI18n?: Record<string, string>;
}

export function buildReceiptData(
	order: Record<string, any>,
	store: Record<string, any>,
	dp: number = 2,
	options: BuildReceiptDataOptions = {}
): ReceiptData {
	const provenance = new Map<string, unknown>(
		(order.meta_data ?? []).map((row: { key: string; value: unknown }) => [row.key, row.value])
	);
	const saleTime = provenance.get('_wcpos_sale_time');
	const saleTz = String(provenance.get('_wcpos_sale_tz') ?? '');
	const registerId = wooMetaCarrier.readIdentity(order.meta_data).registerId;
	const billing = order.billing || {};
	const shipping = order.shipping || {};
	const lineItems = order.line_items || [];
	const displayTax = store.tax_display_cart === 'incl' ? 'incl' : 'excl';
	const pricesEnteredWithTax =
		store.prices_include_tax === 'yes' || store.prices_include_tax === true;
	// Recorded POS prices live on the order's entered-price basis, which can
	// differ from the store's current setting on reprints — prefer the order.
	const orderPricesIncludeTax =
		typeof order.prices_include_tax === 'boolean' ? order.prices_include_tax : pricesEnteredWithTax;
	const locale = typeof store.locale === 'string' && store.locale ? store.locale : 'en_US';

	const rawLineSavings: {
		lineSavings: Record<TaxBasis, number | null>;
		lineSelling: Record<TaxBasis, number | null>;
		savingsInDiscounts: boolean;
		returned: boolean;
		subtotal: Record<TaxBasis, number>;
	}[] = [];
	const mappedLines: ReceiptLine[] = lineItems.map((item: Record<string, any>) => {
		const quantity = toNum(item.quantity);
		const subtotalExcl = toNum(item.subtotal);
		const subtotalIncl = subtotalExcl + toNum(item.subtotal_tax);
		const totalExcl = toNum(item.total);
		const totalIncl = totalExcl + toNum(item.total_tax);
		// A returned line (−1 × 4.00) divides to its positive unit price; only 0 has none.
		const unitPriceExcl = quantity !== 0 ? roundToPrecision(subtotalExcl / quantity, dp) : 0;
		const unitPriceIncl = quantity !== 0 ? roundToPrecision(subtotalIncl / quantity, dp) : 0;
		const discountsExcl = subtotalExcl - totalExcl;
		const discountsIncl = subtotalIncl - totalIncl;
		const meta = Array.isArray(item.meta_data)
			? item.meta_data
					.filter((entry: Record<string, unknown>) => !String(entry?.key ?? '').startsWith('_'))
					// Variation attributes are written with only display_key/display_value
					// (pos/hooks/utils.ts, the variations popover, barcode scans), and a
					// server round-trip adds display_* beside a taxonomy `key` such as
					// pa_size. Prefer the display pair, as WC's get_formatted_meta_data
					// does for the PHP builder, and drop entries with nothing to show.
					.map((entry: Record<string, unknown>) => ({
						key: metaText(entry?.display_key) || metaText(entry?.key),
						value: metaText(entry?.display_value) || metaText(entry?.value),
					}))
					.filter(({ key, value }) => key !== '' || value !== '')
			: [];

		const { raw: savingsRaw, ...priceConvenience } = getLinePriceConvenienceFields({
			item,
			displayTax,
			pricesIncludeTax: orderPricesIncludeTax,
			quantity,
			unitSubtotalIncl: unitPriceIncl,
			unitSubtotalExcl: unitPriceExcl,
			subtotalIncl,
			subtotalExcl,
			totalIncl,
			totalExcl,
			dp,
		});
		rawLineSavings.push({ ...savingsRaw, subtotal: { incl: subtotalIncl, excl: subtotalExcl } });

		return {
			name: item.name || '',
			quantity,
			price: item.price || 0,
			total: item.total || '0.00',
			sku: item.sku || '',
			...priceConvenience,
			unit_price: getDisplayValue({
				incl: unitPriceIncl,
				excl: unitPriceExcl,
				displayTax,
			}).toFixed(dp),
			unit_price_incl: unitPriceIncl.toFixed(dp),
			unit_price_excl: unitPriceExcl.toFixed(dp),
			line_subtotal: getDisplayValue({
				incl: subtotalIncl,
				excl: subtotalExcl,
				displayTax,
			}).toFixed(dp),
			line_subtotal_incl: subtotalIncl.toFixed(dp),
			line_subtotal_excl: subtotalExcl.toFixed(dp),
			discounts: getDisplayValue({
				incl: discountsIncl,
				excl: discountsExcl,
				displayTax,
			}).toFixed(dp),
			discounts_incl: discountsIncl.toFixed(dp),
			discounts_excl: discountsExcl.toFixed(dp),
			line_total: getDisplayValue({ incl: totalIncl, excl: totalExcl, displayTax }).toFixed(dp),
			line_total_incl: totalIncl.toFixed(dp),
			line_total_excl: totalExcl.toFixed(dp),
			meta,
		};
	});

	const subtotalExcl = mappedLines.reduce((sum, line) => sum + toNum(line.line_subtotal_excl), 0);
	const subtotalIncl = mappedLines.reduce((sum, line) => sum + toNum(line.line_subtotal_incl), 0);
	const lineDiscountTotalExcl = mappedLines.reduce(
		(sum, line) => sum + toNum(line.discounts_excl),
		0
	);
	const lineDiscountTotalIncl = mappedLines.reduce(
		(sum, line) => sum + toNum(line.discounts_incl),
		0
	);
	let discountTotalExcl =
		order.discount_total != null ? toNum(order.discount_total) : lineDiscountTotalExcl;
	const discountTax = toNum(order.discount_tax);
	let discountTotalIncl =
		order.discount_total != null ? discountTotalExcl + discountTax : lineDiscountTotalIncl;
	const saleSavingsTotals: Record<TaxBasis, number | null> = { incl: 0, excl: 0 };
	const additionalSavings: Record<TaxBasis, number> = { incl: 0, excl: 0 };
	const savingsComplete: Record<TaxBasis, boolean> = { incl: true, excl: true };
	for (const line of rawLineSavings) {
		if (line.returned) continue;
		for (const basis of ['incl', 'excl'] as const) {
			const lineSavings = line.lineSavings[basis];
			if (lineSavings === null || !Number.isFinite(lineSavings)) {
				savingsComplete[basis] = false;
				continue;
			}

			saleSavingsTotals[basis] = (saleSavingsTotals[basis] ?? 0) + lineSavings;
			if (!line.savingsInDiscounts) {
				const selling = line.lineSelling[basis];
				if (
					lineSavings > 0 &&
					(selling === null || roundToPrecision(Math.abs(line.subtotal[basis] - selling), dp) > 0)
				) {
					savingsComplete[basis] = false;
					continue;
				}
				additionalSavings[basis] += lineSavings;
			}
		}
	}
	// The saved total nets the lines but never reads below zero (plugin #2684).
	const totalSaved: Record<TaxBasis, number | null> = {
		incl: savingsComplete.incl ? Math.max(0, discountTotalIncl + additionalSavings.incl) : null,
		excl: savingsComplete.excl ? Math.max(0, discountTotalExcl + additionalSavings.excl) : null,
	};
	for (const basis of ['incl', 'excl'] as const) {
		if (!savingsComplete[basis]) saleSavingsTotals[basis] = null;
	}
	const grandTotalIncl = toNum(order.total);
	const grandTotalExcl = grandTotalIncl - toNum(order.total_tax);
	const mappedFees: ReceiptAdjustment[] = (order.fee_lines || []).map((line: Record<string, any>) =>
		mapAdjustment(String(line.name || ''), toNum(line.total), toNum(line.total_tax), displayTax, dp)
	);
	const mappedShipping: ReceiptAdjustment[] = (order.shipping_lines || []).map(
		(line: Record<string, any>) =>
			mapAdjustment(
				String(line.method_title || line.method_id || ''),
				toNum(line.total),
				toNum(line.total_tax),
				displayTax,
				dp
			)
	);
	const mappedDiscounts: ReceiptAdjustment[] = (order.coupon_lines || []).map(
		(line: Record<string, any>) => {
			const intent = readQuickDiscountIntent(line);
			const refusedCode = readRefusedCouponCode(line);
			// Ruled 2026-12-23: a discount naming the refused code ("Discount (SAVE10)"), never that coupon's row.
			const refused =
				refusedCode && getI18n().t('pos_cart.discount_refused_coupon', { code: refusedCode });
			const row = mapAdjustment(
				refused ??
					(intent
						? quickDiscountLabel(
								intent,
								getI18n().t,
								decimalSeparatorFormatter(store.price_decimal_sep)
							)
						: String(line.code || '')),
				toNum(line.discount),
				toNum(line.discount_tax),
				displayTax,
				dp
			);
			// The store's row for it (woocommerce-pos Receipt_Data_Builder): printed alone by every template.
			return refused ? { ...row, code: String(line.code || ''), cashier_label: refused } : row;
		}
	);

	for (const entry of orderStoredValue(order)) {
		let row: ReceiptAdjustment;
		if (entry.order_shape === 'coupon_line') {
			const couponLines: Record<string, any>[] = order.coupon_lines || [];
			let index = couponLines.findIndex(
				(line) => line.id != null && String(line.id) === entry.line_id
			);
			if (index < 0) {
				index = couponLines.findIndex(
					(line) => line.code?.toLowerCase() === entry.code.toLowerCase()
				);
			}
			if (index < 0) continue;
			row = mappedDiscounts[index]!;
			row.label = entry.display;
			if (totalSaved.incl !== null)
				totalSaved.incl = Math.max(0, totalSaved.incl - Number(row.total_incl));
			if (totalSaved.excl !== null)
				totalSaved.excl = Math.max(0, totalSaved.excl - Number(row.total_excl));
		} else {
			const amount = toNum(entry.amount).toFixed(dp);
			row = { label: entry.display, total: amount, total_incl: amount, total_excl: amount };
			mappedDiscounts.push(row);
			discountTotalIncl += Number(amount);
			discountTotalExcl += Number(amount);
		}
		row.stored_value = true;
		const balance = options.storedValueBalances?.[entry.line_id];
		if (typeof balance === 'string') row.balance_after = balance;
	}

	const taxSummary = buildTaxSummary(order);

	const rawStatus = String(order.status ?? '');
	// Mirrors WC_Order::needs_payment() (payable status, positive total); local status is fresher after offline capture and temporary carts never carry needs_payment.
	const needsPayment = !isCompletingStatus(rawStatus) && toNum(order.total) > 0;
	// `useOrderStatusLabel.getLabel` returns the raw status when the
	// orderStatuses cache hasn't loaded yet — capitalize that fall-through
	// instead of printing the lowercase identifier.
	const resolvedLabel = rawStatus ? options.getStatusLabel?.(rawStatus) : '';
	const statusLabel = rawStatus
		? resolvedLabel && resolvedLabel !== rawStatus
			? resolvedLabel
			: capitalizeStatus(rawStatus)
		: '';

	const storeTimezone =
		typeof store.timezone === 'string' && store.timezone ? store.timezone : undefined;
	// Format with explicit Intl options (en-US) so the audit string is
	// locale-agnostic, while still rendering in the store's wall-clock when
	// `store.timezone` is set.
	const printedAt = new Date();
	const printedFormatOptions: Intl.DateTimeFormatOptions = {
		year: 'numeric',
		month: 'short',
		day: 'numeric',
		hour: 'numeric',
		minute: '2-digit',
		hour12: true,
	};
	let printedDatetime: string;
	try {
		printedDatetime = new Intl.DateTimeFormat('en-US', {
			...printedFormatOptions,
			timeZone: storeTimezone,
		}).format(printedAt);
	} catch (error) {
		if (!(error instanceof RangeError)) {
			throw error;
		}
		printedDatetime = new Intl.DateTimeFormat('en-US', printedFormatOptions).format(printedAt);
	}
	const rawReceiptI18n = options.receiptI18n ?? store.receipt_i18n;
	const receiptI18n: Record<string, string> =
		rawReceiptI18n !== null && typeof rawReceiptI18n === 'object' && !Array.isArray(rawReceiptI18n)
			? Object.fromEntries(
					Object.entries(rawReceiptI18n).filter(
						// Blank values are dropped, not passed through: formatReceiptData
						// spreads this over its English defaults, so an empty string would
						// print an unlabelled row instead of falling back to the default.
						(entry): entry is [string, string] =>
							typeof entry[1] === 'string' && entry[1].trim() !== ''
					)
				)
			: {};

	return {
		...(Object.keys(receiptI18n).length > 0 ? { i18n: receiptI18n } : {}),
		order: {
			id: typeof order.id === 'number' ? order.id : Number(order.id) || 0,
			number: order.number || String(order.id || ''),
			currency: order.currency || '',
			customer_note: order.customer_note || '',
			wc_status: rawStatus,
			status_label: statusLabel,
			needs_payment: needsPayment,
			payment_url: typeof order.payment_url === 'string' ? order.payment_url : '',
			created: { datetime: order.date_created || '' },
			printed: { datetime: printedDatetime },
		},
		store: {
			name: store.name || '',
			// Always a string, like PHP's Receipt_Data_Builder; '' keeps the name fallback.
			logo: typeof store.display?.logo === 'string' && store.display.logo ? store.display.logo : '',
			price_decimals: store.wc_price_decimals,
			address: formatAddress({
				address_1: store.store_address,
				address_2: store.store_address_2,
				city: store.store_city,
				state: store.store_state,
				postcode: store.store_postcode,
				country: store.store_country,
			}),
			phone: store.phone || '',
			email: store.email || '',
			tax_id: derivePrimaryTaxId(store.tax_ids),
			tax_ids: store.tax_ids ?? [],
			personal_notes: typeof store.personal_notes === 'string' ? store.personal_notes : '',
			policies_and_conditions:
				typeof store.policies_and_conditions === 'string' ? store.policies_and_conditions : '',
			footer_imprint: typeof store.footer_imprint === 'string' ? store.footer_imprint : '',
		},
		customer: (() => {
			const rawLegacyTaxId = (order as { tax_id?: unknown }).tax_id;
			const legacyTaxId = typeof rawLegacyTaxId === 'string' ? rawLegacyTaxId : '';
			const taxIds: TaxId[] = Array.isArray(order.tax_ids)
				? (order.tax_ids as TaxId[])
				: legacyTaxId
					? [
							{
								type: 'other',
								value: legacyTaxId,
								country: null,
								label: null,
								verified: null,
							},
						]
					: [];
			const customerId = Number(order.customer_id) || 0;
			return {
				id: customerId > 0 ? customerId : null,
				name: [billing.first_name, billing.last_name].filter(Boolean).join(' '),
				first_name: billing.first_name || '',
				email: billing.email || '',
				phone: billing.phone || '',
				billing_address: formatAddress(billing),
				shipping_address: formatAddress(shipping),
				tax_id: legacyTaxId || (taxIds[0]?.value ?? ''),
				tax_ids: taxIds,
			};
		})(),
		lines: mappedLines,
		fees: mappedFees,
		shipping: mappedShipping,
		discounts: mappedDiscounts,
		totals: {
			subtotal: getDisplayValue({ incl: subtotalIncl, excl: subtotalExcl, displayTax }).toFixed(dp),
			subtotal_incl: subtotalIncl.toFixed(dp),
			subtotal_excl: subtotalExcl.toFixed(dp),
			tax_total: toNum(order.total_tax).toFixed(dp),
			discount_total: getDisplayValue({
				incl: discountTotalIncl,
				excl: discountTotalExcl,
				displayTax,
			}).toFixed(dp),
			discount_total_incl: discountTotalIncl.toFixed(dp),
			discount_total_excl: discountTotalExcl.toFixed(dp),
			sale_savings_total: formatNullableMoney(saleSavingsTotals[displayTax], dp),
			sale_savings_total_incl: formatNullableMoney(saleSavingsTotals.incl, dp),
			sale_savings_total_excl: formatNullableMoney(saleSavingsTotals.excl, dp),
			total_saved: formatNullableMoney(totalSaved[displayTax], dp),
			total_saved_incl: formatNullableMoney(totalSaved.incl, dp),
			total_saved_excl: formatNullableMoney(totalSaved.excl, dp),
			total_saved_complete: savingsComplete[displayTax],
			total: getDisplayValue({
				incl: grandTotalIncl,
				excl: grandTotalExcl,
				displayTax,
			}).toFixed(dp),
			total_incl: grandTotalIncl.toFixed(dp),
			total_excl: grandTotalExcl.toFixed(dp),
			total_qty: mappedLines.reduce((sum, line) => sum + toNum(line.quantity), 0),
			line_count: mappedLines.length,
		},
		tax: buildTaxSection(store, displayTax),
		tax_summary: taxSummary,
		has_tax_summary: taxSummary.length > 0,
		// A payable order has taken no payment; ledger-driven rows are ADR 0040 follow-up work.
		payments: needsPayment
			? []
			: [
					{
						method: order.payment_method_title || order.payment_method || '',
						amount: order.total || '0.00',
						transaction_id: order.transaction_id || '',
					},
				],
		software: {
			name: 'WCPOS',
			plugin_version: options.pluginVersion ?? '',
			app_version: AppInfo.version,
			app_build: AppInfo.buildNumber,
		},
		register: {
			id: registerId ?? options.register?.id ?? '',
			name:
				!registerId || registerId === options.register?.id ? (options.register?.name ?? '') : '',
		},
		fiscal: {
			document_type: 'sale',
			sale_time: formatSaleTime(saleTime, saleTz || storeTimezone, printedFormatOptions),
			sale_tz: saleTz,
			sale_counter: provenance.has('_wcpos_sale_counter')
				? toNum(provenance.get('_wcpos_sale_counter'))
				: null,
			received_at: null,
			corrects: '',
			is_reprint: (options.printCount ?? 0) > 1,
			reprint_count: Math.max(0, (options.printCount ?? 0) - 1),
			submission_status: '',
			fiscal_id: '',
		},
		presentation_hints: {
			display_tax: displayTax,
			prices_entered_with_tax: pricesEnteredWithTax,
			rounding_mode: 'round',
			locale,
		},
	};
}
