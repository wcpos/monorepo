import * as React from 'react';

import { calculateCartLine, type EngineWarning } from '@wcpos/order-math';
import { useQueryRuntime } from '@wcpos/query';
import { wooMetaCarrier } from '@wcpos/sync-core';
import { getLogger } from '@wcpos/utils/logger';

import { reportStaleCartLine } from './cart-failure';
import { type IncrementFold, incrementFolds } from './increment-folds';
import { allowedLineQuantity } from './stock-guard-hook';
import { useCartConfigReader } from './use-cart-config';
import { withCatalogTaxStatus } from './use-coupon-context';
import { extractLineItemData, lineMetaForWrite } from './utils';
import {
	type ActionContext,
	type ActionRefusal,
	isActionRefusal,
} from '../../../../extensions/actions';
import { useCartCommand } from '../commands/use-cart-command';
import { useCurrentOrderActions } from '../contexts/current-order';
import { useReportEngineWarnings } from '../contexts/order-engine-warnings';

import type { SlotWrite } from '../commands/cart-command';
import type { CurrentOrderRecord } from '../contexts/current-order';

export { resetIncrementFolds } from './increment-folds';

type OrderDocument = import('@wcpos/query').OrderPayload;
type LineItem = NonNullable<OrderDocument['line_items']>[number];
type FeeLine = NonNullable<OrderDocument['fee_lines']>[number];
type ShippingLine = NonNullable<OrderDocument['shipping_lines']>[number];

interface LineItemChanges extends Partial<Omit<LineItem, 'price'>> {
	price?: number;
	regular_price?: number;
	tax_status?: 'taxable' | 'none';
	virtual?: boolean;
	downloadable?: boolean;
	categories?: { id: number; name: string }[];
}
interface FeeLineChanges extends Partial<FeeLine> {
	amount?: string;
	percent?: boolean;
	prices_include_tax?: boolean;
	percent_of_cart_total_with_tax?: boolean;
}
interface ShippingLineChanges extends Partial<ShippingLine> {
	amount?: number;
	prices_include_tax?: boolean;
	tax_status?: 'taxable' | 'none';
}
export interface CartLineChanges {
	line_items: LineItemChanges;
	fee_lines: FeeLineChanges;
	shipping_lines: ShippingLineChanges;
}
type EditableLineType = keyof CartLineChanges;
export interface UpdateCartLineOptions {
	skipStockGuard?: boolean;
	/**
	 * The order the edit belongs to, when the caller is not the cashier's press on the current
	 * cart: a sheet's debounced autosave can land after the sheet closed and another order was
	 * selected, and must still reach the order it was typed into.
	 */
	record?: CurrentOrderRecord;
}
const lineInfo = {
	line_items: {
		logger: getLogger(['wcpos', 'pos', 'cart', 'line-item']),
		label: 'Line item',
		site: 'useUpdateCartLine:line_items',
		stale: (t: ActionContext['t']) => t('pos_cart.update_line_not_found'),
	},
	fee_lines: {
		logger: getLogger(['wcpos', 'pos', 'cart', 'fee-line']),
		label: 'Fee line',
		site: 'useUpdateCartLine:fee_lines',
		stale: (t: ActionContext['t']) => t('pos_cart.update_fee_not_found'),
	},
	shipping_lines: {
		logger: getLogger(['wcpos', 'pos', 'cart', 'shipping-line']),
		label: 'Shipping line',
		site: 'useUpdateCartLine:shipping_lines',
		stale: (t: ActionContext['t']) => t('pos_cart.update_shipping_not_found'),
	},
} as const;

// WooCommerce rejects fee names that pass PHP's empty($posted['name']) check.
function withFeeName(type: EditableLineType, edit: Record<string, unknown>, t: ActionContext['t']) {
	const { name } = edit;
	return type === 'fee_lines' && typeof name === 'string' && (name.trim() === '' || name === '0')
		? { ...edit, name: t('pos_cart.fee') }
		: edit;
}

/**
 * The bottom handler for cart.line.update takes the order it must operate on rather than
 * resolving the CURRENT one.
 *
 * These mutations are queued, so execution can be arbitrarily later than the press. If
 * this resolved `getCurrentOrderRecord()` at execution time, a cashier who switched order tabs
 * while a mutation was still queued would have it applied to the wrong order: the queue is
 * keyed by the order that was selected at enqueue time, so the edit either lands in the
 * new order or is silently dropped when its line is not found there.
 *
 * The cart command captures the order at press time and threads it through. `getLatest()`
 * still gets the freshest revision — of that order.
 */
export const useUpdateCartLine = () => {
	const command = useCartCommand('cart.line.update');
	const { getCurrentOrderRecord } = useCurrentOrderActions();
	const configForOrder = useCartConfigReader();
	const runtime = useQueryRuntime();
	const reportEngineWarnings = useReportEngineWarnings();
	const write = React.useCallback(
		async (
			record: CurrentOrderRecord,
			type: EditableLineType,
			uuid: string,
			changes: Record<string, unknown>,
			settledWrite: SlotWrite
		) => {
			const order = record.getLatest();
			const json = order.toMutableJSON().payload;
			let cartConfig = configForOrder(json);
			let updated = false;
			let warnings: readonly EngineWarning[] = [];
			const previous = json[type]?.find((line) => wooMetaCarrier.lineUuid(line) === uuid);
			if (type === 'line_items' && previous)
				cartConfig = await withCatalogTaxStatus(runtime.engine, cartConfig, [previous as LineItem]);
			const updatedLines = json[type]?.map((line) => {
				if (updated || wooMetaCarrier.lineUuid(line) !== uuid) return line;
				// A supplied meta_data is reconciled with the line AS IT STANDS here, inside the
				// queue: the sheet's draft copy of the pos_data row is stale after an earlier
				// autosave, and a just-added blank row is not an edit (see lineMetaForWrite).
				if (Array.isArray(changes.meta_data)) {
					changes = {
						...changes,
						meta_data: lineMetaForWrite(
							changes.meta_data as { key?: string }[],
							line as { meta_data?: { key?: string }[] }
						),
					};
				}
				// Fee basis and shipping inheritance come from the SAME snapshot being patched.
				// Product lines must not receive cartLineItems: these are distinct engine inputs.
				const calculated =
					type === 'line_items'
						? calculateCartLine(
								{ kind: 'line_item', line: line as LineItem, changes: changes as LineItemChanges },
								cartConfig
							)
						: type === 'fee_lines'
							? calculateCartLine(
									{
										kind: 'fee',
										line: line as FeeLine,
										changes: changes as FeeLineChanges,
										cartLineItems: json.line_items ?? [],
									},
									cartConfig
								)
							: calculateCartLine(
									{
										kind: 'shipping',
										line: line as ShippingLine,
										changes: changes as ShippingLineChanges,
										cartLineItems: json.line_items ?? [],
									},
									cartConfig
								);
				updated = true;
				warnings = calculated.warnings;
				return calculated.line;
			});
			reportEngineWarnings(warnings, { orderId: order.uuid, site: lineInfo[type].site });
			if (!updated || !updatedLines) return;
			const result = await settledWrite({ [type]: updatedLines }, order);
			if (result && !isActionRefusal(result) && type === 'line_items' && previous) {
				const line = previous as LineItem;
				lineInfo[type].logger.info('Cart line item updated', {
					context: {
						event: 'cart.line-item.updated',
						orderId: order.uuid ?? order.payload.id,
						productName: line.name,
						previousQuantity: line.quantity,
						quantity: changes.quantity,
						previousPrice: extractLineItemData(line, cartConfig.pricesIncludeTax).price,
						price: changes.price,
					},
				});
			}
			return result;
		},
		[configForOrder, runtime, reportEngineWarnings]
	);
	const apply = React.useCallback(
		(
			type: EditableLineType,
			uuid: string,
			changes: Record<string, unknown> | number,
			options?: UpdateCartLineOptions
		) =>
			command(
				async ({ target, ctx, dispatch }) => {
					const order = target.getLatest();
					const json = order.toMutableJSON().payload;
					const line = json[type]?.find((item) => wooMetaCarrier.lineUuid(item) === uuid);
					if (!line) {
						if (typeof changes === 'number') return;
						const info = lineInfo[type];
						reportStaleCartLine(
							info.logger,
							`${info.label} update targeted a line that is no longer in the cart`,
							{
								toastTitle: info.stale(ctx.t),
								context: { uuid, orderId: order.payload.id },
							}
						);
						return;
					}
					return dispatch(
						{
							type,
							lineUuid: uuid,
							changes:
								typeof changes === 'number'
									? { quantity: ((line as LineItem).quantity ?? 0) + changes }
									: changes,
							line,
							lineItems: json.line_items ?? [],
							options:
								options?.skipStockGuard === undefined
									? {}
									: { skipStockGuard: options.skipStockGuard },
						},
						({ payload: { changes } }, settledWrite) =>
							write(target, type, uuid, withFeeName(type, { ...changes }, ctx.t), settledWrite)
					) as Promise<Awaited<ReturnType<SlotWrite>> | undefined | ActionRefusal>;
				},
				(record) => ({ orderId: record.uuid, uuid }),
				options?.record
			),
		[command, write]
	);
	const updateCartLine = React.useCallback(
		<T extends EditableLineType>(
			type: T,
			uuid: string,
			changes: CartLineChanges[T],
			options?: UpdateCartLineOptions
		) => apply(type, uuid, { ...changes }, options),
		[apply]
	);
	const incrementLineItem = React.useCallback(
		(uuid: string, by: number) => {
			if (by <= 0) return apply('line_items', uuid, by);
			const record = getCurrentOrderRecord();
			const key = `${record.uuid}:${uuid}`;
			const open = incrementFolds.get(key);
			const fold: IncrementFold = open ?? {
				delta: 0,
				applied: 0,
				outcome: Promise.resolve(undefined),
			};
			fold.delta += by;
			const end = fold.delta;
			if (!open) {
				fold.outcome = command(
					async ({ target, ctx, dispatch }) => {
						if (incrementFolds.get(key) === fold) incrementFolds.delete(key);
						const order = target.getLatest();
						const json = order.toMutableJSON().payload;
						const lineItems = json.line_items ?? [];
						const line = lineItems.find((item) => wooMetaCarrier.lineUuid(item) === uuid);
						if (!line) return;
						const quantity = line.quantity ?? 0;
						const payload = {
							type: 'line_items' as const,
							lineUuid: uuid,
							changes: { quantity: quantity + fold.delta },
							line,
							lineItems,
							options: {},
						};
						let result = await dispatch(payload, (e, settledWrite) =>
							write(target, 'line_items', uuid, { ...e.payload.changes }, settledWrite)
						);
						if (!isActionRefusal(result)) fold.applied = fold.delta;
						else if (
							result.deny.reasonKey === 'pos_cart.only_n_available' &&
							fold.delta > by &&
							ctx.store.preventOverselling
						) {
							const max = await allowedLineQuantity(ctx, { lineItems, lineUuid: uuid, line });
							const units = Math.min(
								fold.delta,
								max === null ? 0 : Math.floor(max - quantity + 1e-9)
							);
							if (units >= 1) {
								result = await dispatch(
									{ ...payload, changes: { quantity: quantity + units } },
									(e, settledWrite) =>
										write(target, 'line_items', uuid, { ...e.payload.changes }, settledWrite)
								);
								fold.applied = units;
							}
						}
						return result as Awaited<ReturnType<SlotWrite>> | undefined | ActionRefusal;
					},
					(record) => ({ orderId: record.uuid, uuid }),
					record
				);
				incrementFolds.set(key, fold);
			}
			return fold.outcome.then((v) =>
				v === false || v === undefined ? v : end <= fold.applied ? v : false
			);
		},
		[apply, command, getCurrentOrderRecord, write]
	);
	return { updateCartLine, incrementLineItem };
};
