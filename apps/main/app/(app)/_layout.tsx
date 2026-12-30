import * as React from 'react';
import { Platform, View } from 'react-native';

import { Stack } from 'expo-router';

import { ErrorBoundary } from '@wcpos/components/error-boundary';
import { FallbackScreen } from '@wcpos/components/error-boundary/fallback-screen';
import { PortalHost } from '@wcpos/components/portal';
import { useStoreSession } from '@wcpos/core/contexts/app-state';
import { useT } from '@wcpos/core/contexts/translations';
import { registerEngineScopeSwitcher } from '@wcpos/core/contexts/app-state/engine-scope-port';
import { useLocale } from '@wcpos/core/hooks/use-locale';
import { useSiteInfo } from '@wcpos/core/hooks/use-site-info';
import { useSiteTransport } from '@wcpos/core/hooks/use-site-transport';
import { useUpdateRequired } from '@wcpos/core/hooks/use-update-required';
import { useUserValidation } from '@wcpos/core/hooks/use-user-validation';
import { OnlineStatusLogger } from '@wcpos/core/screens/main/components/online-status/online-status-logger';
import { SearchMetaKeysBridge } from '@wcpos/core/screens/main/components/search-meta-keys-bridge';
import { SearchWarmupBridge } from '@wcpos/core/screens/main/components/search-warmup-bridge';
import { MoneyOwnerHintBridge } from '@wcpos/core/screens/main/components/money-owner-hint-bridge';
import { UnsentChangesBridge } from '@wcpos/core/screens/main/components/unsent-changes-bridge';
import { VariationParentBridge } from '@wcpos/core/screens/main/components/variation-parent-bridge';
import { RestWarmupBridge } from '@wcpos/core/screens/main/rest/warmup-bridge';
import { RegisterSessionBridge } from '@wcpos/core/services/register-session/bridge';
import { PermissionsRefreshBridge } from '@wcpos/core/services/permissions-refresh/bridge';
import { CapabilityResetBridge } from '@wcpos/core/services/permissions-refresh/capability-reset-bridge';
import { TillLockBridge } from '@wcpos/core/services/till-lock/till-lock-bridge';
import { ReceiptEmailQueueBridge } from '@wcpos/core/screens/main/receipt/email-queue/bridge';
import { ExtraDataProvider } from '@wcpos/core/screens/main/contexts/extra-data';
import { UISettingsProvider } from '@wcpos/core/screens/main/contexts/ui-settings';
import { WithheldFieldsProvider } from '@wcpos/core/screens/main/contexts/withheld-fields-provider';
import { SaleCompletionBridge } from '@wcpos/core/screens/main/pos/checkout/completion-journal-bridge';
import { NewCustomerLinkBridge } from '@wcpos/core/screens/main/pos/cart/new-customer-link-bridge';
import { TaxLocationLockedBridge } from '@wcpos/core/screens/main/orders/tax-location-locked-bridge';
import { PermissionRefusedBridge } from '@wcpos/core/screens/main/orders/permission-refused-bridge';
import { TerminalPaymentsBridge } from '@wcpos/core/screens/main/pos/checkout/payments/server/terminal-payments-bridge';
import { ScanHubProvider } from '@wcpos/core/screens/main/hooks/barcodes/scan-hub-context';
import { useStoreCalculatedCouponTypes } from '@wcpos/core/screens/main/hooks/use-coupon-types';
import { UpdateRequired } from '@wcpos/core/screens/main/update-required';
import { CompatGate } from '@wcpos/core/screens/main/compat-gate';
import { OnlineStatusProvider, useOnlineStatus } from '@wcpos/hooks/use-online-status';
import { useCustomerDisplayService } from '@wcpos/core/screens/main/pos/customer-display/use-customer-display-service';
import { RasterizeProvider } from '@wcpos/printer';
import { QueryProvider, useDocField, useFollowedCollection } from '@wcpos/query';
import { credentialsTokenOwner } from '@wcpos/query/user-db';
import { setHostVisible } from '@wcpos/utils/host-visibility';
import { getLogger, setDatabase } from '@wcpos/utils/logger';
import { markUserActivity } from '@wcpos/utils/user-activity';

import { StripeTerminalDriverRegistration } from '../../lib/payment-drivers';
import { SyncConfigBridge } from '../../components/sync-config-bridge';
import { useNavigationBackground } from '../../components/use-navigation-background';
import { setAppOnlineStatus } from '../../lib/connectivity';
import { setPullsPaused } from '../../lib/pulls-paused';
import { setStoreCalculatedCouponTypes } from '../../lib/store-calculated-coupon-types';
import {
	createAppSyncEngine,
	createSessionFetcherOptions,
	switchAppEngineScope,
} from '../../lib/create-app-engine';
import { recordScopeOpened, type ScopeHistoryDatabase } from '../../lib/legacy-scope-history';
import { runLegacyInventory } from '../../lib/legacy-scope-inventory';
import {
	registryScopeIdentities,
	type ScopeRegistryDatabase,
} from '../../lib/legacy-scope-registry';
import {
	getMetricsBuckets,
	hydrateMetricsBuckets,
	type MetricsBucket,
	resetMetricsBuckets,
} from '../../lib/metrics';
import { SyncStatusPersistenceBridge } from '../../lib/sync-status-persistence-bridge';
import {
	startStorageTimingReporter,
	STORAGE_TIMING_PROBE_ENABLED,
} from '../../lib/storage-timing-report';

const METRICS_PERSIST_INTERVAL_MS = 5 * 60 * 1000;
const metricsLogger = getLogger(['wcpos', 'sync', 'host-metrics']);
const captureUserActivity = (): false => {
	markUserActivity();
	return false;
};

export const unstable_settings = {
	// Ensure that reloading on `/modal` keeps a back button present.
	anchor: '(drawer)',
};

function StoreCalculatedCouponTypesBridge() {
	const types = useStoreCalculatedCouponTypes();
	React.useEffect(() => {
		setStoreCalculatedCouponTypes(types);
		return () => setStoreCalculatedCouponTypes(null);
	}, [types]);
	return null;
}

function AppStack() {
	// Signing out unmounts this stack, but the cached engine must keep sending sales.
	React.useEffect(() => {
		setPullsPaused(false);
		return () => setPullsPaused(true);
	}, []);

	const screenBackgroundColor = useNavigationBackground();
	const { storeDB, site, wpCredentials, store, userDB } = useStoreSession();
	const { locale } = useLocale();
	const t = useT();

	React.useEffect(() => {
		// The diagnostic timers belong to the app lifecycle and must stop on unmount. Every
		// platform reports: the storage boundary is a worker on web, IPC on Electron and the
		// JS thread on native, and the same probe puts a number on each (wayfinder #2141).
		if (!STORAGE_TIMING_PROBE_ENABLED) return;
		return startStorageTimingReporter();
	}, []);

	React.useEffect(() => {
		// React Native Web does not route browser activity or visibility through responders.
		if (Platform.OS !== 'web') return;
		const markActivity = () => markUserActivity();
		const events = ['keydown', 'pointerdown'] as const;
		events.forEach((event) => window.addEventListener(event, markActivity));
		const updateHostVisibility = () => setHostVisible(document.visibilityState === 'visible');
		if (typeof document !== 'undefined') {
			updateHostVisibility();
			document.addEventListener('visibilitychange', updateHostVisibility);
		}
		return () => {
			events.forEach((event) => window.removeEventListener(event, markActivity));
			if (typeof document !== 'undefined') {
				document.removeEventListener('visibilitychange', updateHostVisibility);
			}
		};
	}, []);

	/**
	 * The sync engine every fluent read is served from (ADR 0023 increment 1b).
	 * Bound to the site; store/cashier are scopes within it. Memoized on the
	 * site + scope identity — same-site switches reuse the engine through
	 * `scope.switch()`; cross-site changes dispose and recreate it.
	 */
	const wpApiUrl = useDocField(site, (value) => value.wp_api_url) as string;
	const wcposApiUrl = useDocField(site, (value) => value.wcpos_api_url) as string;
	const storeID = useDocField(store, (value) => value.id) as number;
	const cashierID = useDocField(wpCredentials, (value) => value.id) as number;
	const transport = useSiteTransport(site);
	const wcposVersion = useDocField(site, (value) => value.wcpos_version) as string;

	// The credentials DOCUMENT is a stable identity; the engine reads the JWT
	// fresh at request time via getLatest() inside the lib module, so token
	// refreshes never recreate the engine and no ref is touched in render.
	// Construction is idempotent per scope (createAppSyncEngine caches by scope at
	// module level), so even if this memo re-runs — or the whole subtree remounts —
	// the same live engine is returned and its RxDatabase is never opened twice.
	// The store-switch flow awaits the engine's scope transition through this
	// port BEFORE committing the session (see switchAppEngineScope). Registered
	// here because AppStack owns the engine's lifecycle.
	React.useEffect(() => {
		registerEngineScopeSwitcher(async (session) => {
			if (!session.site || !session.wpCredentials) return;
			await switchAppEngineScope(session, {
				...createSessionFetcherOptions(
					session.site.getLatest(),
					credentialsTokenOwner(session.wpCredentials),
					t('auth.session_renewed_automatically')
				),
			});
		});
		return () => registerEngineScopeSwitcher(null);
	}, [t]);

	const engine = React.useMemo(
		() =>
			createAppSyncEngine({
				wpApiUrl,
				siteDocument: site,
				...createSessionFetcherOptions(
					{
						wcpos_api_url: wcposApiUrl,
						wp_api_url: wpApiUrl,
						wcpos_version: wcposVersion,
						...transport,
					},
					credentialsTokenOwner(wpCredentials),
					t('auth.session_renewed_automatically')
				),
				scope: { site: wpApiUrl, storeId: storeID, cashierId: cashierID },
			}),
		[site, wpApiUrl, wcposApiUrl, storeID, cashierID, transport, wcposVersion, wpCredentials, t]
	);

	React.useEffect(() => {
		// Every previous-generation scope database the till may hold — not only the ones it
		// visits — keeps "Clear all local data" from stating an exact count until it reports.
		// This scope joins the till's history first (web/Electron read it; native lists its files).
		const scope = { site: wpApiUrl, storeId: storeID, cashierId: cashierID };
		void runLegacyInventory(async () => {
			const history = await recordScopeOpened(userDB as unknown as ScopeHistoryDatabase, scope);
			const { scopes, unresolved } = await registryScopeIdentities(
				userDB as unknown as ScopeRegistryDatabase
			);
			return { registry: scopes, unresolvedReferences: unresolved, history };
		});
	}, [userDB, wpApiUrl, storeID, cashierID]);

	return (
		<QueryProvider localDB={storeDB} engine={engine} locale={locale}>
			<ExtraDataProvider>
				<StoreCalculatedCouponTypesBridge />
				<SyncConfigBridge />
				{/* Under BOTH providers on purpose. The online-status provider: a REST client
				    rendered above it reads the context default ("offline") and sets the
				    app-wide request block — every request then fails "No internet connection"
				    while the site is reachable (Pixel 10, 2026-10-13, found mid-sale). The
				    query provider: the client's re-login path reads the query runtime
				    (useSessionLoginFlow, #2629), and above the provider that throws at render
				    on every fresh load (dev-next, 2026-10-17). */}
				<CustomerDisplayServiceController />
				{/* Keeps the "changes that never reached your server" count current for
				    the root error boundary, which renders above every provider and so
				    cannot ask the engine itself (#1098). */}
				<UnsentChangesBridge />
				<MoneyOwnerHintBridge />
				{/* Receipt emails queued while offline drain from here (#165) — above the
			    screens, because the promise made at the Send button has to be kept
			    whether or not the receipt modal is still open. */}
				<ReceiptEmailQueueBridge />
				<RegisterSessionBridge />
				<PermissionsRefreshBridge />
				<CapabilityResetBridge
					key={`${wpApiUrl}:${storeID}:${cashierID}`}
					storeId={storeID}
					cashierId={cashierID}
				/>
				<TillLockBridge />
				{/* Terminal payment legs poll from here, not from the checkout screen, so
				    a tab chip can say "Waiting for terminal" while another order is on
				    screen and a finished leg reaches its receipt unattended (#154). */}
				<StripeTerminalDriverRegistration key={`${wpApiUrl}:${storeID}:${cashierID}`} />
				<TerminalPaymentsBridge />
				<SaleCompletionBridge />
				{/* A customer created from the cart offline is attached as a guest with
				    their addresses; its Woo id is stamped onto the order whenever the
				    create is acknowledged, which can be after a relaunch (#1523). */}
				<NewCustomerLinkBridge />
				{/* A queued address change can reach the store after a refund. Drop the refused
				    write and take the store's order even if the cashier has left the cart. */}
				<TaxLocationLockedBridge />
				{/* A 200 order push can carry the store's refused list (roadmap#627 B). */}
				<PermissionRefusedBridge />
				{/* A variable product's price range is recomputed from its children on
				    every read, so an acknowledged variation write leaves the parent's row
				    stale with nothing to pull it (#1495). Here, not on the Products
				    screen: an offline edit is acknowledged whenever it drains, routinely
				    after the cashier has navigated away. */}
				<VariationParentBridge />
				{/* Search must answer from the moment the till opens: build the product
				    and variation search blobs now, not on the first keystroke (#1733). */}
				{/* The store's filter-added meta keys reach the local fold before the blobs warm. */}
				<SearchMetaKeysBridge />
				<SearchWarmupBridge />
				{/* Downloads the screens outside the POS once the till has rendered (web only). */}
				<RestWarmupBridge />
				{/* The screens' own last resort, BELOW the bridges above. A screen that throws
				    (a route chunk that cannot be fetched offline) used to reach the boundary
				    in HydrationProviders, which unmounted this whole stack: the payment taken
				    offline was not re-sent on reconnect until a reload (dev-pro 393429,
				    2026-12-29). Same fallback as that boundary, so the cashier sees the same
				    screen; a bridge's own throw still reaches it. */}
				<ErrorBoundary FallbackComponent={FallbackScreen}>
					<UISettingsProvider>
						{/* Cost and other withheld fields leave every table, tile and report here (roadmap#624). */}
						<WithheldFieldsProvider>
							<CompatGate site={site}>
								<UpdateRequiredGate site={wpApiUrl}>
									<ScanHubProvider>
										<View
											className="bg-background flex-1"
											onStartShouldSetResponderCapture={captureUserActivity}
										>
											<Stack
												screenOptions={{
													headerShown: false,
													contentStyle: { backgroundColor: screenBackgroundColor },
												}}
											>
												<Stack.Screen name="(drawer)" />
												<Stack.Screen
													name="(modals)/tax-rates"
													options={{
														presentation: 'containedTransparentModal',
														animation: 'fade',
														contentStyle: { backgroundColor: 'transparent' },
													}}
												/>
												<Stack.Screen
													name="(modals)/filter-bar"
													options={{
														presentation: 'containedTransparentModal',
														animation: 'fade',
														contentStyle: { backgroundColor: 'transparent' },
													}}
												/>
											</Stack>
											{/**
											 * We need to have a PortalHost inside the UISettingsProvider
											 */}
											<ErrorBoundary>
												<PortalHost />
											</ErrorBoundary>
										</View>
									</ScanHubProvider>
								</UpdateRequiredGate>
							</CompatGate>
						</WithheldFieldsProvider>
					</UISettingsProvider>
				</ErrorBoundary>
			</ExtraDataProvider>
		</QueryProvider>
	);
}

/**
 * The mirror of CompatGate: the server's protocol-gate refusal
 * (wcpos_update_required — this APP is older than the store's plugin
 * requires). Same placement rule: below the engine + QueryProvider, so
 * toggling swaps only the gated content and never unmounts the engine. The
 * engine's transport has already latched sync shut; this renders the matching
 * blocking screen until the app is updated (reload on web, restart on native)
 * or a fresh engine construction clears the gate.
 */
function UpdateRequiredGate({ site, children }: { site: string; children: React.ReactNode }) {
	const state = useUpdateRequired(site);
	if (state) {
		return <UpdateRequired />;
	}
	return <>{children}</>;
}

function EngineConnectivityBridge() {
	const { status } = useOnlineStatus();

	// Keep the sync engine's non-React connectivity port aligned with the provider.
	React.useEffect(() => {
		setAppOnlineStatus(status);
		// Signed out, the provider is gone: the engine falls back to the platform's own reading.
		return () => setAppOnlineStatus(null);
	}, [status]);

	return null;
}

function MetricsPersistenceBridge() {
	const { storeDB } = useStoreSession();

	// Bridge the module-level metrics store to the active per-store RxDB lifecycle.
	React.useEffect(() => {
		if (!storeDB) return;

		// Tracks whether this store is still the active one. A store switch tears the
		// effect down (setting this) before the incoming store resets the module map;
		// a hydrate that resolves after that point belongs to the outgoing store and
		// must be dropped, or it would fold this store's counts into the new store.
		let cancelled = false;

		// Each store owns its host metrics. Drop any prior store's in-memory buckets
		// before hydrating this store so one store never displays or re-persists
		// another store's metrics. Safe against the outgoing store's final persist
		// below, which snapshots synchronously before this reset can run.
		resetMetricsBuckets();

		// Hydration is async, but the engine (constructed during AppStack render) can
		// fire startup ticks that open the current hour before this resolves. That is
		// safe: hydrateMetricsBuckets folds persisted counts into any already-open
		// bucket instead of skipping it, so no earlier-in-the-hour counts are lost.
		const statePromise = storeDB.addState<MetricsBucket[]>('host_metrics_v1');
		void statePromise
			.then((state) => {
				if (cancelled) return;
				hydrateMetricsBuckets(state.get());
			})
			.catch((error: unknown) => {
				metricsLogger.debug('Failed to hydrate host sync metrics', {
					context: { error: String(error) },
				});
			});

		const persist = async (buckets: MetricsBucket[]): Promise<void> => {
			try {
				const state = await statePromise;
				await state.set('', () => buckets);
			} catch (error) {
				metricsLogger.debug('Failed to persist host sync metrics', {
					context: { error: String(error) },
				});
			}
		};
		const interval = setInterval(
			() => void persist(getMetricsBuckets()),
			METRICS_PERSIST_INTERVAL_MS
		);

		return () => {
			cancelled = true;
			clearInterval(interval);
			// Snapshot this store's buckets synchronously so the next store's
			// resetMetricsBuckets() can't blank them before the write lands.
			void persist(getMetricsBuckets());
		};
	}, [storeDB]);

	return null;
}

export default function AppLayout() {
	const { site, wpCredentials, storeDB } = useStoreSession();
	const wpAPIURL = useDocField(site, (value) => value.wp_api_url) as string;
	const logCollection = useFollowedCollection(storeDB, 'logs');
	useUserValidation({ site, wpUser: wpCredentials });

	// The logger holds its collection outside React, so release the outgoing store on unmount.
	React.useEffect(() => {
		setDatabase(logCollection);
		return () => setDatabase(null);
	}, [logCollection]);

	// Fetch fresh site data (versions, license) on mount
	useSiteInfo({ site });

	// The plugin-version compatibility gate moved INTO AppStack (CompatGate), below
	// the engine + QueryProvider, so its transient boot-time toggling no longer
	// remounts the engine-owning subtree. See CompatGate.

	if (!wpAPIURL) {
		throw new Error('No WP API URL');
	}

	return (
		<OnlineStatusProvider wpAPIURL={wpAPIURL}>
			<OnlineStatusLogger />
			<EngineConnectivityBridge />
			<MetricsPersistenceBridge />
			<SyncStatusPersistenceBridge />
			<RasterizeProvider>
				<AppStack />
			</RasterizeProvider>
		</OnlineStatusProvider>
	);
}

function CustomerDisplayServiceController(): null {
	useCustomerDisplayService();
	return null;
}
