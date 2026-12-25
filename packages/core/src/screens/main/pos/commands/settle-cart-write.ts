import cloneDeep from 'lodash/cloneDeep';

import { OPEN_ORDER_STATUSES } from '@wcpos/query';
import type { CartConfig, CouponContext, SettleOptions } from '@wcpos/order-math';

import { type SettleOutcome, settlePayload } from './settle-payload';
import { type ActionRefusal, isActionRefusal } from '../../../../extensions/actions';
import * as storedValue from '../checkout/payments/stored-value/order-stored-value';

import type { BoundaryOutcome } from './boundary-commit';
import type { PayloadChanges } from '../../hooks/mutations/use-local-mutation';
import type { CurrentOrderRecord } from '../contexts/current-order/context';
import type { OrderPayload } from './cart-config-for-order';
import type { OrderMutationContext } from '../hooks/order-mutation-queue';

type Input = {
	document: CurrentOrderRecord;
	data: object | ((currentPayload: OrderPayload) => object | ActionRefusal);
	coupons?: {
		taxStatusFor?: SettleOptions['taxStatusFor'];
		context: CouponContext;
		missing: ActionRefusal;
		boundary?: ActionRefusal;
	};
	queue?: OrderMutationContext;
};
export type CartWriteCoupons = NonNullable<Input['coupons']>;
/** The context a coupon write prices with; its boundary commit must settle with the same one. */
export const settleCouponContext = (coupons: CartWriteCoupons): CouponContext => ({
	...coupons.context,
	taxStatusFor: coupons.taxStatusFor ?? coupons.context.taxStatusFor,
});
export type Deps<T> = {
	localPatch: (input: { document: CurrentOrderRecord; changes: PayloadChanges }) => T;
	configForOrder: (order: OrderPayload) => CartConfig;
	serverOwnsMoney: (uuid: string) => boolean;
};
export type BoundaryCommit = (
	order: CurrentOrderRecord,
	queue: OrderMutationContext,
	coupons?: Input['coupons']
) => Promise<BoundaryOutcome>;

// Birth intents remain synchronous; persisted cart commands await completion in their held slot.
export function settleCartWrite<T>(
	input: Input & { queue: OrderMutationContext },
	deps: Deps<T> & { commitAtBoundary: BoundaryCommit }
): Promise<Awaited<T> | ActionRefusal>;
export function settleCartWrite<T>(
	input: Omit<Input, 'data' | 'coupons'> & { data: object },
	deps: Deps<T>
): T;
/** Called only inside the command's existing per-order mutation slot. */
export function settleCartWrite<T>(
	input: Input,
	deps: Deps<T> & { commitAtBoundary?: BoundaryCommit }
): T | Promise<unknown> {
	let boundary = false;
	let closed = false;
	let refusal: ActionRefusal | undefined;
	const document = input.document.getLatest();
	const written = deps.localPatch({
		document,
		changes: (currentPayload) => {
			closed = !OPEN_ORDER_STATUSES.some((status) => status === currentPayload.status);
			boundary = false;
			refusal = undefined;
			if (deps.commitAtBoundary && !closed) {
				if (storedValue.orderStoredValue(currentPayload).length)
					refusal = storedValue.STORED_VALUE_LOCKED;
				else if (storedValue.storedValuePaying(input.document.uuid))
					refusal = storedValue.STORED_VALUE_CHECKING;
				if (refusal) return {};
			}
			const data = typeof input.data === 'function' ? input.data(currentPayload) : input.data;
			if (isActionRefusal(data)) {
				refusal = data;
				return {};
			}
			if (closed) return {};
			const payload = cloneDeep(currentPayload) as OrderPayload;
			// localPatch omits undefined fields; settle what it will actually persist.
			const intent = Object.fromEntries(
				Object.entries(data).filter(([, value]) => value !== undefined)
			);
			const hint = payload.meta_data?.find((entry) => entry.key === '_wcpos_money_owner_hint');
			if (
				hint &&
				Array.isArray(intent.meta_data) &&
				!intent.meta_data.some((entry) => entry.key === hint.key)
			) {
				intent.meta_data = [...intent.meta_data, hint];
			}
			const after = { ...payload, ...intent };
			const hasCoupons = after.coupon_lines?.some((line) => line.code != null);
			// Without an explicit context, coupon continuation still owns redistribution.
			const outcome: SettleOutcome =
				hasCoupons && !input.coupons
					? { kind: 'owned' }
					: settlePayload({
							payload: after,
							config: deps.configForOrder(after),
							coupons: hasCoupons ? settleCouponContext(input.coupons!) : undefined,
							owner: { uuid: document.uuid, serverOwnsMoney: deps.serverOwnsMoney },
						});
			if (outcome.kind === 'error') {
				refusal = input.coupons!.missing;
				return {};
			}
			boundary = outcome.kind === 'boundary';
			if (boundary && hasCoupons && input.coupons!.boundary) {
				refusal = input.coupons!.boundary;
				return {};
			}
			if (boundary && (!deps.commitAtBoundary || !input.queue))
				throw new Error('boundary_commit_requires_queue');
			return {
				...data,
				...intent,
				...(outcome.kind === 'patch' ? outcome.changes : {}),
			};
		},
	});
	if (!deps.commitAtBoundary) return written;
	return Promise.resolve(written)
		.then(async (value) => {
			if (refusal) return refusal;
			if (closed) return { deny: { reasonKey: 'pos_checkout.order_changed_retry' } };
			if (boundary && value) {
				const outcome = await deps.commitAtBoundary!(document, input.queue!, input.coupons);
				if (outcome.kind === 'refused') return outcome.refusal;
			}
			return value;
		})
		.catch((error: unknown) => {
			// Sentry POS-32T: an order queued for deletion refuses the edit instead of throwing.
			if ((error as { code?: unknown })?.code === 'write-superseded-by-delete')
				return { deny: { reasonKey: 'pos_cart.order_being_removed' } };
			throw error;
		});
}
