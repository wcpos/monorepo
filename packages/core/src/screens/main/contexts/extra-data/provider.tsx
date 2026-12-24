import * as React from 'react';

import { isExpectedPreflightBlock } from '@wcpos/hooks/use-http-client/is-expected-preflight-block';
import { useQueryRuntime } from '@wcpos/query';
import { setExtraData } from '@wcpos/query/user-db';
import { getErrorMessage, getLogger } from '@wcpos/utils/logger';

import { useStoreSession } from '../../../../contexts/app-state';
import { useRestHttpClient } from '../../hooks/use-rest-http-client';
import { ExtraDataContext } from './context';

const extraDataLogger = getLogger(['wcpos', 'extra-data']);

/**
 * The one record of a failed store-data refresh (the HTTP transport row is forensic).
 * The last saved copy stays in use, so this is lifecycle, not a problem — offline,
 * nothing was attempted at all.
 */
function noteRefreshFailure(what: string) {
	return (error: unknown) =>
		extraDataLogger[isExpectedPreflightBlock(error) ? 'debug' : 'info'](
			`Store ${what} not refreshed; using the saved copy`,
			{ context: { error: getErrorMessage(error) } }
		);
}

function isMissing(value: unknown): boolean {
	return value == null;
}

/**
 * WooCommerce has a lot of extra data that we need, we'll bring it all together here.
 * - Tax classes
 * - Shipping methods
 * - Order statuses
 * - Payment methods
 * - Coupon types
 * - POS contract (stored value)
 * @TODO - we should move country codes to here too, and currency codes
 * @TODO - there must be a smarter way to only fetch data on chnages
 */
export function ExtraDataProvider({ children }: { children: React.ReactNode }) {
	const http = useRestHttpClient();
	const { extraData, storeDB } = useStoreSession();
	const runtime = useQueryRuntime();

	React.useEffect(() => {
		// Store-scoped bridge from the sync engine's public event stream to persisted RxState.
		let refreshGeneration = 0;
		const fetchTaxClasses = (generation: number) =>
			void http
				.get('/taxes/classes')
				.then((response) => {
					if (generation === refreshGeneration && response?.status === 200) {
						void setExtraData(storeDB, 'taxClasses', response.data);
					}
				})
				.catch(noteRefreshFailure('tax classes'));
		const fetchShippingMethods = (generation: number) =>
			void http
				.get('/shipping_methods')
				.then((response) => {
					if (generation === refreshGeneration && response?.status === 200) {
						void setExtraData(storeDB, 'shippingMethods', response.data);
					}
				})
				.catch(noteRefreshFailure('shipping methods'));
		const fetchOrderStatuses = (generation: number) =>
			void http
				.get('/data/order_statuses')
				.then((response) => {
					if (generation === refreshGeneration && response?.status === 200) {
						void setExtraData(storeDB, 'orderStatuses', response.data);
					}
				})
				.catch(noteRefreshFailure('order statuses'));
		// This descriptor is the checkout-mode gate (`usePaymentMethods` → `CheckoutDocument`),
		// so unlike its three neighbours it is re-fetched on every start rather than only when
		// missing: a store that rolls the plugin back must stop being handed the tender flow.
		// A 404 is the store ANSWERING that it no longer serves the payments contract, so the
		// cached descriptor is dropped and the till falls back to the gateway checkout. Every
		// other failure — offline, timeout, a 500 — proves nothing about the store, and the
		// cached descriptor stands: an offline till keeps the tender flow it was working with,
		// which is the whole point of `capabilities.offline` and the "works offline" tile badge.
		const fetchPaymentMethods = (generation: number) =>
			void http
				.get('/payment-methods', { quietErrors: true })
				.then((response) => {
					if (generation === refreshGeneration && response?.status === 200) {
						return setExtraData(storeDB, 'paymentMethods', response.data);
					}
					return undefined;
				})
				.catch((error: { response?: { status?: number } }) => {
					if (generation === refreshGeneration && error?.response?.status === 404) {
						return setExtraData(storeDB, 'paymentMethods', null);
					}
					return undefined;
				})
				// A failed persistence write leaves the cached descriptor stale, which is
				// tolerable; an unhandled rejection at app level is not.
				.catch(() => undefined);
		const fetchCouponTypes = (generation: number) =>
			void http
				.get('/coupon-types', { quietErrors: true })
				.then((response) => {
					if (generation === refreshGeneration && response?.status === 200) {
						return setExtraData(storeDB, 'couponTypes', response.data);
					}
					return undefined;
				})
				.catch((error: { response?: { status?: number } }) => {
					if (generation === refreshGeneration && error?.response?.status === 404) {
						return setExtraData(storeDB, 'couponTypes', null);
					}
					return undefined;
				})
				.catch(() => undefined);
		const fetchPosContract = (generation: number) =>
			void http
				.get('/pos/contract', { quietErrors: true })
				.then((response) => {
					if (generation === refreshGeneration && response?.status === 200) {
						return setExtraData(storeDB, 'posContract', response.data);
					}
					return undefined;
				})
				.catch((error: { response?: { status?: number } }) => {
					if (generation === refreshGeneration && error?.response?.status === 404) {
						return setExtraData(storeDB, 'posContract', null);
					}
					return undefined;
				})
				.catch(() => undefined);
		const fetchAll = () => {
			const generation = ++refreshGeneration;
			fetchTaxClasses(generation);
			fetchShippingMethods(generation);
			fetchOrderStatuses(generation);
			fetchPaymentMethods(generation);
			fetchCouponTypes(generation);
			fetchPosContract(generation);
		};

		const coldStartGeneration = ++refreshGeneration;
		if (isMissing(extraData.get('taxClasses'))) fetchTaxClasses(coldStartGeneration);
		if (isMissing(extraData.get('shippingMethods'))) fetchShippingMethods(coldStartGeneration);
		if (isMissing(extraData.get('orderStatuses'))) fetchOrderStatuses(coldStartGeneration);
		fetchPaymentMethods(coldStartGeneration);
		fetchCouponTypes(coldStartGeneration);
		fetchPosContract(coldStartGeneration);

		const unsubscribeEvents = runtime.engine.events((event) => {
			if (event.type === 'config-changed') fetchAll();
		});

		return () => {
			refreshGeneration += 1;
			unsubscribeEvents();
		};
	}, [runtime.engine, extraData, storeDB, http]);

	return <ExtraDataContext.Provider value={{ extraData }}>{children}</ExtraDataContext.Provider>;
}
