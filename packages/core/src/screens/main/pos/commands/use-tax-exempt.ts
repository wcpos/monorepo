import * as React from 'react';

import { useObservableState } from 'observable-hooks';
import { catchError, from, map, of } from 'rxjs';

import { type EngineRecord, useDocField, useQueryRuntime } from '@wcpos/query';

import { setTaxExempt, type TaxExemptDeps } from './tax-exempt';
import { waitForCouponReferences } from './coupon-continuation';
import { useBoundaryCommit } from './use-boundary-commit';
import { useBoundaryCommitter } from './use-boundary-committer';
import { useOrderLockReaders } from './use-order-lock-readers';
import { useUnsettledSale } from './use-unsettled-stored-value';
import { STORED_VALUE_CHECKING } from '../checkout/payments/stored-value/order-stored-value';
import { orderLocked } from './paid-balance-boundary';
import { writeOrderChanges } from './write-order-changes';
import { useLocalMutation } from '../../hooks/mutations/use-local-mutation';
import { useStoreCalculatedCouponTypes } from '../../hooks/use-coupon-types';
import { useCartConfigReader } from '../hooks/use-cart-config';
import { useActionContext } from '../hooks/use-action-context';
import { useReportEngineWarnings } from '../contexts/order-engine-warnings';
import { readCatalogTaxStatuses, readCouponContext } from '../hooks/use-coupon-context';
import { isActionRefusal } from '../../../../extensions/actions';
import { presentActionRefusal } from '../../../../extensions/actions/present';
import { useStoreSession } from '../../../../contexts/app-state';
import { useBoundRegisterReader } from '../../../../services/register/use-register-binding';

import type { CurrentOrderRecord } from '../contexts/current-order/context';
import type { OrderPayload } from './cart-config-for-order';

const NO_STORE_CALCULATED: ReadonlyMap<string, string> = new Map();
/** Contract T6 (D1): the store-calculated codes the Tax exempt row locks by, read as `setTaxExempt` reads them. */
export function useStoreCalculatedCodes(
	couponLines: OrderPayload['coupon_lines']
): ReadonlyMap<string, string> {
	const runtime = useQueryRuntime();
	const storeCalculatedTypes = useStoreCalculatedCouponTypes();
	const key = JSON.stringify(
		couponLines?.flatMap(({ code }) => (code != null ? [code] : [])) ?? []
	);
	const observable = React.useMemo(() => {
		const codes: string[] = JSON.parse(key);
		if (!storeCalculatedTypes.size || !codes.length) return of(NO_STORE_CALCULATED);
		const lines = codes.map((code) => ({ code }));
		return from(
			readCouponContext(runtime, { lineItems: [], couponLines: lines, storeCalculatedTypes })
		).pipe(
			map(({ storeCalculated }) => storeCalculated),
			catchError(() => of(NO_STORE_CALCULATED))
		);
	}, [runtime, storeCalculatedTypes, key]);
	return useObservableState(observable, NO_STORE_CALCULATED);
}

export function useWcVersion() {
	const { site } = useStoreSession();
	const wcVersion = useDocField(site, (v) => v.wc_version);
	const ref = React.useRef(wcVersion);
	// Queued commands read the version from the latest committed render.
	React.useLayoutEffect(() => {
		ref.current = wcVersion;
	}, [wcVersion]);
	return React.useCallback(() => ref.current ?? '', []);
}

export function useTaxExemptDeps(): TaxExemptDeps {
	const storeCalculatedTypes = useStoreCalculatedCouponTypes();
	const { localPatch } = useLocalMutation();
	const commitAtBoundary = useBoundaryCommit(localPatch);
	const configForOrder = useCartConfigReader();
	const locks = useOrderLockReaders();
	const { ctx, actor } = useActionContext();
	const reportEngineWarnings = useReportEngineWarnings();
	const runtime = useQueryRuntime();
	const wcVersion = useWcVersion();
	return React.useMemo(
		() => ({
			localPatch,
			commitAtBoundary,
			configForOrder,
			...locks,
			ctx,
			actor,
			reportEngineWarnings,
			wcVersion,
			readCoupons: (payload) =>
				readCouponContext(runtime, {
					lineItems: payload.line_items ?? [],
					couponLines: payload.coupon_lines ?? [],
					storeCalculatedTypes,
				}),
			references: () => waitForCouponReferences(runtime.engine),
			readTaxStatuses: (lines) => readCatalogTaxStatuses(runtime.engine, lines),
		}),
		[
			localPatch,
			commitAtBoundary,
			configForOrder,
			locks,
			ctx,
			actor,
			reportEngineWarnings,
			runtime,
			storeCalculatedTypes,
			wcVersion,
		]
	);
}

export function useSetTaxExempt() {
	const deps = useTaxExemptDeps();
	const unsettled = useUnsettledSale();
	return React.useCallback(
		async (order: CurrentOrderRecord, exempt: boolean) => {
			const pending = unsettled(order);
			const outcome =
				pending && (await pending)
					? STORED_VALUE_CHECKING
					: await setTaxExempt(deps, order, { exempt, source: 'user' });
			if (isActionRefusal(outcome))
				presentActionRefusal(deps.ctx, outcome, { orderId: order.uuid });
			return outcome;
		},
		[deps, unsettled]
	);
}

/** A repair runs with nobody at the till: the system boundary commit, never the cashier's. */
export function useRepairTaxExempt() {
	const deps = useTaxExemptDeps();
	const unsettled = useUnsettledSale();
	const commit = useBoundaryCommitter('system');
	const runtime = useQueryRuntime();
	const readRegisterId = useBoundRegisterReader();
	return React.useCallback(
		(record: CurrentOrderRecord, exempt: boolean, valid: () => boolean = () => true) => {
			const repair = () =>
				setTaxExempt(
					{
						...deps,
						commitAtBoundary: (order, queue, coupons) =>
							commit({
								order: order as EngineRecord<'orders'>,
								queue,
								write: (changes) =>
									writeOrderChanges(runtime, {
										document: order,
										changes,
										registerId: readRegisterId(),
									}),
								coupons: coupons && {
									...coupons.context,
									taxStatusFor: coupons.taxStatusFor ?? coupons.context.taxStatusFor,
								},
								allowed: (payload, ignoreCheckout) =>
									valid() &&
									!orderLocked(payload, order, deps, deps.configForOrder(payload).dp, {
										ignoreCheckout,
									}),
							}),
					},
					record,
					{ exempt, source: 'repair', valid }
				);
			const pending = unsettled(record);
			return pending
				? pending.then((locked) => (locked ? STORED_VALUE_CHECKING : repair()))
				: repair();
		},
		[deps, commit, runtime, unsettled, readRegisterId]
	);
}
