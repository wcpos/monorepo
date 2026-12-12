import { decode } from 'html-entities';
import { ObservableResource, useObservableSuspense } from 'observable-hooks';
import useDeepCompareEffect from 'use-deep-compare-effect';

import { getErrorMessage, getLogger } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';
import { useDocField } from '@wcpos/query';
import { boundRegisterIdOf } from '@wcpos/query/register-session';
import { newOrder$, patchTemporaryOrderPayload } from '@wcpos/query/temporary-order';

import { useRegister } from '../../../../../services/register/use-register';
import { useStoreSession } from '../../../../../contexts/app-state';
import allCurrencies from '../../../../../contexts/currencies/currencies.json';
import { useDefaultCustomer } from '../../../hooks/use-default-customer';
import { useUserCapabilities } from '../../../hooks/use-user-capabilities';
import { ensurePosOrderIdentityMeta, transformCustomerJSONToOrderJSON } from '../../hooks/utils';

const newOrderLogger = getLogger(['wcpos', 'pos', 'new-order']);

/**
 * @FIXME: This will subscribe and emit a new order on app load, I should be careful about
 * global subscriptions like this.
 */
const newOrderResource = new ObservableResource(newOrder$);

/** What `useDefaultCustomer` hands back, taken as a prop rather than built here. */
export type DefaultCustomerResource = ReturnType<
	typeof useDefaultCustomer
>['defaultCustomerResource'];

/**
 * Provides the temporary (engine-shaped) order populated from the current customer and
 * store state. The returned document is the RAW temp record — the current-order provider
 * wraps it for the legacy face; all seeding writes here go through the temp-order
 * repository's payload merge.
 *
 * The default-customer resource is a PARAMETER, not something this hook builds, and that is
 * load-bearing. Its only caller, `CurrentOrderProvider`, renders inside the `Suspense` that
 * `(pos)/_layout.tsx` puts around it — so a resource built here would be discarded with the
 * aborted render and rebuilt by every retry, which never ends (#1707). Built in the layout,
 * which commits alongside the fallback, the retry reads back the same resource. The layout
 * owns the open-orders handle (`useOpenOrdersHandle`) above the same boundary, for the same reason.
 */
export const useNewOrder = (defaultCustomerResource: DefaultCustomerResource) => {
	const { store, wpCredentials, site } = useStoreSession();
	const register = useRegister();
	const { canViewCustomerDetails } = useUserCapabilities().caps;

	const defaultCustomer = useObservableSuspense(defaultCustomerResource);
	const currency = useDocField(store, (value) => value.currency);
	const prices_include_tax = useDocField(store, (value) => value.prices_include_tax);
	const tax_based_on = useDocField(store, (value) => value.tax_based_on);
	const country = useDocField(store, (value) => value.store_country);

	const newOrder = useObservableSuspense(newOrderResource);

	/**
	 *
	 */
	useDeepCompareEffect(() => {
		const customer =
			'getLatest' in defaultCustomer ? defaultCustomer.toMutableJSON().payload : defaultCustomer;
		const baseData = transformCustomerJSONToOrderJSON(
			customer as import('@wcpos/query').CustomerPayload,
			country as string,
			{ contactDetails: canViewCustomerDetails }
		);
		const data: Record<string, unknown> = { ...baseData };
		data.currency = currency;
		const currencyData = allCurrencies.find((c) => c.code === currency) ?? { symbol: '' };
		data.currency_symbol = decode(currencyData.symbol || '');
		data.prices_include_tax = prices_include_tax === 'yes';
		data.meta_data = ensurePosOrderIdentityMeta(undefined, {
			userId: wpCredentials.id!,
			tillId: register?.id,
			registerId: boundRegisterIdOf(register, site.uuid!, store.id) ?? undefined,
			storeId: store.id!,
			taxBasedOn: typeof tax_based_on === 'string' ? tax_based_on : undefined,
		});

		patchTemporaryOrderPayload(newOrder.uuid, data)
			.then((patched) => {
				// null = the template this effect captured is gone: it was replaced before
				// the seed landed, and the replacement seeds itself. Nothing is lost.
				if (!patched) {
					newOrderLogger.debug('New-cart template was replaced before it was seeded', {
						context: { orderUUID: newOrder.uuid },
					});
				}
			})
			.catch((error) => {
				// A local write, not a checkout: no money is involved.
				newOrderLogger.error('New cart could not be prepared on this device', {
					code: ERROR_CODES.LOCAL_DB_WRITE_FAILED,
					context: { orderUUID: newOrder.uuid, error: getErrorMessage(error) },
				});
			});
	}, [
		newOrder,
		defaultCustomer,
		currency,
		prices_include_tax,
		tax_based_on,
		country,
		register,
		site.uuid,
		canViewCustomerDetails,
	]);

	return { newOrder };
};
