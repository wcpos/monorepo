/**
 * Construct the app's `RxdbSyncEngine` (ADR 0023 increment 1b).
 *
 * The engine serves core's reads through `@wcpos/query`'s adapter. It is bound
 * to a single site; store/cashier are scopes within it. This helper wires
 * the engine's ports to the host:
 *  - `site`     — derived through the single {@link deriveSyncSite} function,
 *  - `storage`  — the app's platform storage (the same one `createStoreDB` uses),
 *  - `fetcher`  — a fetch wrapper carrying the site's JWT the way the wc/v3 http
 *                 client does (Bearer header, or `authorization` param when the
 *                 site is configured for JWT-as-param).
 *
 * NOT LIVE-VERIFIED: this construction typechecks and follows the engine's ports
 * shape, but the store-swap → `scope.switch()` lifecycle and headed auth behavior
 * still need a live pass on the device/web hosts.
 */

import { createRefreshHttpClient } from '@wcpos/core/screens/main/hooks/use-rest-http-client/refresh-http-client';
import { reportPermissionsSignal } from '@wcpos/core/services/permissions-refresh/signal';
import {
	refreshAccessToken,
	type RefreshAccessTokenConfig,
} from '@wcpos/hooks/use-http-client/refresh-access-token';
import { getInstanceId } from '@wcpos/utils/get-instance-id';
import { bareAuthParamSupported } from '@wcpos/utils/auth-param';
import { type SiteTransport, siteTransportOf } from '@wcpos/utils/request-preamble';
import { resolveRestTransport } from '@wcpos/utils/rest-transport';
import { armScannerResetNotice } from '@wcpos/utils/scanner-reset-notice';
import { purgeLegacyDatabases } from '@wcpos/database/purge-legacy-db';
import { scopeDatabaseFiles } from '@wcpos/database/scope-database-files';
import { defaultConfig } from '@wcpos/database/adapters/default';
import { forceFreeDatabaseRegistration } from '@wcpos/database/plugins/rx-database-registry';
import { markStorageTerminallyFailed } from '@wcpos/database/plugins/wrapped-error-handler-storage';
import { reportNetworkResponse } from '@wcpos/hooks';
import { requestStateManager } from '@wcpos/hooks/use-http-client';
import { readOfflineManualLeg } from '@wcpos/order-math';
import { readUnansweredOfflinePayments } from '@wcpos/query/store-local';
import { taxIdMetaKeys } from '@wcpos/query/user-db';
import {
	composeObservers,
	DRAINABLE_SCOPE_DATABASE_GENERATION,
	scopeDatabaseName,
	type SyncEvent,
} from '@wcpos/sync-core';
import {
	createRxdbSyncEngine,
	drainLegacyScopeDatabase,
	type LegacyScopeDrainPorts,
	type RxdbSyncEngine,
	setSyncEngineLogger,
	type StoreScopeIdentity,
} from '@wcpos/sync-engine';
import {
	REQUIRED_WEB_MULTI_INSTANCE_BY_ENGINE,
	WEB_STORAGE_ENGINE,
} from '@wcpos/database/adapters/storage/storage-engines';
// Deep import ON PURPOSE: the ui-settings barrel carries the React provider
// graph, which jest-expo's winter runtime refuses to require from this host
// module. The helper file itself is dependency-light (JSON + @wcpos/query).
import { defaultProductBrowseSort } from '@wcpos/core/screens/main/contexts/ui-settings/default-product-browse-sort';
import { getLogger } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';
import { hostIsVisible, onHostVisibilityChange } from '@wcpos/utils/host-visibility';
import { Platform } from '@wcpos/utils/platform';
import { lastUserActivityMs, onUserActivity } from '@wcpos/utils/user-activity';
import { markLegacyDrainPending } from '@wcpos/utils/unsent-changes';

import { getEngineConnectivity } from './connectivity';
import { getPullsPaused, setPullsPaused } from './pulls-paused';
import { getStoreCalculatedCouponTypes } from './store-calculated-coupon-types';
import { createE2eEngineLedgerObserver } from './e2e-engine-ledger';
import {
	createEngineFetcher,
	type EngineFetcherAuth,
	type EngineFetcherScope,
	fetchWooQueryTotal,
} from './engine-fetcher';
import { platformEngineFetch } from './engine-platform-fetch';
import { appMetricsObserver } from './metrics';
import {
	LEGACY_INVENTORY_PENDING,
	legacyDrainsStarted,
	legacyInventoryCompleted,
	legacyInventoryFailed,
	logLegacyDrainOutcome,
	releaseLegacyDrainMark,
	reportLegacyDrain,
} from './legacy-scope-inventory';
import { createSyncLogObserver } from './sync-log-observer';
import { deriveSyncSite } from './sync-site';
import { markSyncStatusStale, syncStatusObserver } from './sync-status';
import { clearUpdateRequired, reportUpdateRequired } from './update-required-gate';

const engineLogger = getLogger(['wcpos', 'sync', 'engine']);
// The engine is published without @wcpos/utils, so it no longer imports the app
// logger itself; route its process-wide warnings to the category it used before.
setSyncEngineLogger({
	warn: (message, meta) => getLogger(['wcpos', 'sync', 'orders']).warn(message, meta),
});
const isWeb = Platform.isWeb;
// Below the successor's 15s readiness-watchdog first report; orders of magnitude above a healthy close.
const ENGINE_DISPOSAL_DEADLINE_MS = 10_000;

export interface CreateAppSyncEngineOptions {
	/** The site's wp-json root (`site.wp_api_url`). */
	wpApiUrl: string;
	/**
	 * The credentials document; the JWT is read FRESH at request time via
	 * getLatest() (never captured — mirrors the http client). Reading here, in
	 * a plain module at fetch time, keeps ref/latest access out of React render
	 * scope (react-compiler forbids it in components).
	 */
	credentials: { getLatest: () => { access_token?: string } };
	/**
	 * The stable site document; the plugin version is read fresh via getLatest()
	 * at request time, mirroring credentials. This keeps latest/ref access out of
	 * React render scope and lets version changes apply without recreating the engine.
	 */
	siteDocument?: { uuid?: string; getLatest: () => { wcpos_version?: string } };
	/** The site's transport profile, `use_rest_route_param` pre-resolved (no `wp_api_url` downstream). */
	transport: SiteTransport;
	/** Whether the server accepts a bare token in query-param auth. */
	bareAuthParam?: boolean;
	/**
	 * Refresh an expired access token after an unauthorized response. The driving
	 * request's arc id is passed so the refresh layer's "Session renewed
	 * automatically" breadcrumb chains to the absorbed 401 attempt (#899).
	 */
	refreshAuth?: (context?: { operationId?: string }) => Promise<string | null>;
	/** The initial store/cashier scope. */
	scope: StoreScopeIdentity;
	/** Non-web RxDB override. Web uses the storage engine’s required value. */
	multiInstance?: boolean;
}

// One engine per scope, cached at module scope. The engine's factory opens an
// RxDatabase keyed by scope, so constructing a second engine in the same runtime
// for the SAME scope collides on the already-open database and its scope never
// becomes ready — which is exactly what happens when a boot-time remount of the
// engine-owning subtree (a compat-gate toggle, a Stack.Protected guard flip during
// hydration) runs the construction twice. Caching by scope makes construction
// idempotent: the same scope returns the identical live engine no matter how many
// times React re-invokes the factory. Same-site scope changes reuse the live engine;
// cross-site changes dispose it. Reopening a recently-used scope waits for that
// scope's close to settle.
type MutableFetcherOptions = Pick<
	CreateAppSyncEngineOptions,
	'credentials' | 'refreshAuth' | 'transport' | 'bareAuthParam'
>;
type CachedEngine = {
	renderKey: string | null;
	site: string;
	allocationKey: string;
	requests: { key: string; options?: MutableFetcherOptions; settled: Promise<unknown> }[];
	/** Every scope database this engine opened (same-site switches retain the
	 * prior scope's database) — a timed-out disposal must terminally fail ALL
	 * of them, not just the last active one. */
	databaseNames: Set<string>;
	engine: RxdbSyncEngine;
	fetcherOptions: MutableFetcherOptions;
	/**
	 * Shared with the fetcher so every sync request carries the till's store
	 * scope (pro#425). Mutated in place — the fetcher holds this exact object
	 * and reads it per attempt, so a scope move retargets in-flight lanes.
	 */
	fetcherScope: EngineFetcherScope;
	/** Shared with the fetcher so a response can prove it belongs to the active scope activation. */
	clockSkew: { generation: number; evaluated: boolean };
	/** Drain the scope's previous-generation database once it is this engine's active scope. */
	drainLegacyScope: (scope: StoreScopeIdentity) => Promise<void>;
};

let cachedEngine: CachedEngine | null = null;
let legacyPurgeStarted = false;
/**
 * Bumped each time the cashier's render intent moves to a new scope on an entry, so a
 * failing switch can tell whether it is still the switch the cashier asked for (a
 * rejected latest request rewinds `renderKey`, so the key alone cannot say).
 */
const renderIntentSeq = new WeakMap<CachedEngine, number>();

const pendingDisposals = new Map<string, Promise<void>>();

function canonicalSite(site: string): string {
	let canonical = site.trim().toLowerCase();
	if (canonical.startsWith('https://')) canonical = canonical.slice('https://'.length);
	else if (canonical.startsWith('http://')) canonical = canonical.slice('http://'.length);
	while (canonical.endsWith('/')) canonical = canonical.slice(0, -1);
	return canonical;
}

function canonicalScopeComponent(value: number | string): string {
	return typeof value === 'number' ? String(value) : value.trim().toLowerCase();
}

function scopeCacheKey(scope: StoreScopeIdentity): string {
	return JSON.stringify([
		canonicalSite(scope.site),
		canonicalScopeComponent(scope.storeId),
		canonicalScopeComponent(scope.cashierId),
	]);
}

/** Shared by render and awaited session commits, including the incoming cashier's refresh. */
export function createSessionFetcherOptions(
	site: RefreshAccessTokenConfig['site'],
	wpCredentials: RefreshAccessTokenConfig['wpUser'] & CreateAppSyncEngineOptions['credentials'],
	sessionRenewedMessage: string
): MutableFetcherOptions {
	return {
		credentials: wpCredentials,
		transport: {
			...siteTransportOf(site),
			use_rest_route_param: resolveRestTransport(site) === 'query',
		},
		bareAuthParam: bareAuthParamSupported(site.wcpos_version),
		refreshAuth: (context) =>
			refreshAccessToken({
				site: {
					wcpos_api_url: site.wcpos_api_url,
					wp_api_url: site.wp_api_url,
					...siteTransportOf(site),
				},
				wpUser: wpCredentials,
				getHttpClient: createRefreshHttpClient,
				sessionRenewedMessage,
				operationId: context?.operationId,
			}),
	};
}

function projectFetcherOptions(options: MutableFetcherOptions): MutableFetcherOptions {
	return {
		credentials: options.credentials,
		refreshAuth: options.refreshAuth,
		transport: options.transport,
		bareAuthParam: options.bareAuthParam,
	};
}

async function requestScope(
	entry: CachedEngine,
	scope: StoreScopeIdentity,
	options?: MutableFetcherOptions
): Promise<void> {
	entry.databaseNames.add(scopeDatabaseName(scope));
	// Registered BEFORE the engine is asked: activation can be published synchronously inside
	// scope.switch, and the subscriber must find the request (and its staged auth) already there.
	const request: CachedEngine['requests'][number] = {
		key: scopeCacheKey(scope),
		options,
		settled: Promise.resolve(),
	};
	entry.requests.push(request);
	request.settled = entry.engine.scope.switch(scope);
	try {
		await request.settled;
	} finally {
		const latest = entry.requests.at(-1) === request;
		const index = entry.requests.indexOf(request);
		if (index >= 0) entry.requests.splice(index, 1);
		if (latest) {
			const active = entry.engine.active();
			entry.renderKey = active ? scopeCacheKey(active.identity) : null;
		}
	}
	// Maintenance, not part of the switch: the awaited store-switch flow never waits on it.
	void entry.drainLegacyScope(scope);
}

/**
 * True while `engine` is still the app's engine and `scope` its active scope — when a line about
 * that scope's previous-version database belongs in the log the app is writing to now. A store
 * or site switch rebinds that log to the NEW store's database; a late line about the old scope
 * would land in the new store's Health log, so it is dropped instead (as `diagnostics` does for a
 * superseded engine).
 */
function stillLoggingFor(engine: RxdbSyncEngine, scope: StoreScopeIdentity): boolean {
	if (cachedEngine?.engine !== engine) return false;
	const active = engine.active();
	return active !== null && scopeCacheKey(active.identity) === scopeCacheKey(scope);
}

async function drainLegacyScopeOnce(
	engine: RxdbSyncEngine,
	scope: StoreScopeIdentity,
	ports: () => LegacyScopeDrainPorts
): Promise<void> {
	const key = scopeCacheKey(scope);
	if (legacyDrainsStarted.has(key)) return;
	const databaseName = scopeDatabaseName(scope, {
		generation: DRAINABLE_SCOPE_DATABASE_GENERATION,
	});
	const active = engine.active();
	if (!active || scopeCacheKey(active.identity) !== key) {
		// Not draining it now (switched away first): a mark must not outlive a drain that will not
		// run — release its waiters as "uncountable". Returning to the scope drains and re-marks.
		releaseLegacyDrainMark(databaseName);
		return;
	}
	// Until the drain reports, a previous-generation database MAY hold unsent work (usually
	// already marked at engine construction; a switched-to scope is marked here).
	markLegacyDrainPending(databaseName);
	legacyDrainsStarted.add(key);
	try {
		const outcome = await drainLegacyScopeDatabase(ports(), scope);
		if (stillLoggingFor(engine, scope)) logLegacyDrainOutcome(outcome);
		if (outcome.status === 'absent' || outcome.status === 'drained') {
			reportLegacyDrain(databaseName, 0);
		} else if (outcome.status === 'failed') {
			// Reported, but uncountable: a wipe stays "unknown", and nothing waits on it any longer.
			reportLegacyDrain(databaseName, null);
		} else {
			reportLegacyDrain(databaseName, outcome.remaining, outcome.keptOrderUuids);
		}
	} catch (error) {
		// The drain itself never throws; this is the host failing to build its ports.
		reportLegacyDrain(databaseName, null);
		engineLogger.error('Failed to start draining the previous database version', {
			code: ERROR_CODES.SYNC_UNEXPECTED,
			context: { scopeKey: key, error: error instanceof Error ? error.message : String(error) },
		});
	}
}

function disposeCachedEngine(entry: CachedEngine): void {
	const active = entry.engine.active();
	const disposalKey = active ? scopeCacheKey(active.identity) : entry.allocationKey;
	const disposalKeys = new Set([disposalKey, ...entry.requests.map((request) => request.key)]);
	if (entry.renderKey) disposalKeys.add(entry.renderKey);
	const priorDisposals = new Set(
		[...disposalKeys]
			.map((key) => pendingDisposals.get(key))
			.filter((pending): pending is Promise<void> => pending !== undefined)
	);
	let disposal: Promise<void>;
	try {
		disposal =
			priorDisposals.size > 0
				? Promise.allSettled(priorDisposals).then(() => entry.engine.dispose())
				: entry.engine.dispose();
	} catch {
		disposal = Promise.resolve();
	}
	const settled = disposal.catch(() => undefined);
	const bounded = new Promise<void>((resolve) => {
		const timer = setTimeout(() => {
			// The engine retains every scope database it opened across same-site
			// switches; a wedged close can be in flight on ANY of them, so all must
			// be terminally failed before the barrier releases successors.
			for (const databaseName of entry.databaseNames) {
				markStorageTerminallyFailed(
					databaseName,
					`Engine disposal exceeded ${ENGINE_DISPOSAL_DEADLINE_MS}ms`
				);
			}
			// A close wedged before rxdb's onClosed ran leaves the database name
			// registered, so releasing the barrier alone would fail the successor's
			// open with rxdb DB8 ("already open"). Freeing the registration is safe:
			// every predecessor storage instance was terminally failed above, before
			// the successor can exist.
			for (const databaseName of entry.databaseNames) {
				forceFreeDatabaseRegistration(databaseName);
			}
			// The app force-releases and carries on, so this is SYNC181 (slow storage,
			// outcome not yet known) at warn — not a red "syncing hit a problem".
			engineLogger.warn('ENGINE DISPOSAL TIMED OUT; force-releasing the database-open barrier', {
				code: ERROR_CODES.LOCAL_DB_STALLED,
				context: {
					scopeKey: disposalKey,
					databaseNames: [...entry.databaseNames],
				},
			});
			resolve();
		}, ENGINE_DISPOSAL_DEADLINE_MS);
		void settled.then(() => {
			// A late deadline could mark storage instances already opened by the successor.
			clearTimeout(timer);
			resolve();
		});
	});
	for (const key of disposalKeys) pendingDisposals.set(key, bounded);
	void bounded.then(() => {
		for (const key of disposalKeys) {
			if (pendingDisposals.get(key) === bounded) pendingDisposals.delete(key);
		}
	});
}

/** Reuse the existing bounded disposal before the live-tab owner closes its pool. */
export async function disposeAppSyncEngine(): Promise<void> {
	const entry = cachedEngine;
	cachedEngine = null;
	if (entry) disposeCachedEngine(entry);
	await Promise.all(pendingDisposals.values());
}

/**
 * Awaited scope transition for the store-switch flow (issue #876). Called by
 * the app-state layer (via the core engine-scope port) AFTER the new store's
 * session hydrated and BEFORE the session is committed: a rejection here
 * aborts the switch with durable state untouched. Active scope is published by
 * the activation subscriber, not by this promise settling.
 *
 * Cross-site sessions and sessions without a full scope identity resolve as
 * no-ops — engine creation/disposal for those is owned by the render path in
 * createAppSyncEngine. Relies on the AppStack invariant that the engine's
 * scope.site IS the site's wp_api_url.
 */
export async function switchAppEngineScope(
	session: {
		site?: { wp_api_url?: string } | null;
		wpCredentials?: { id?: number | string } | null;
		store?: { id?: number | string } | null;
	},
	options?: MutableFetcherOptions
): Promise<void> {
	const entry = cachedEngine;
	if (!entry) return;
	const site = session.site?.wp_api_url;
	const storeId = session.store?.id;
	const cashierId = session.wpCredentials?.id;
	if (!site || storeId == null || cashierId == null) return;
	if (canonicalSite(site) !== entry.site) return;
	const scope: StoreScopeIdentity = { site, storeId, cashierId };
	const active = entry.engine.active();
	const key = scopeCacheKey(scope);
	const latest = entry.requests.at(-1);
	if (latest?.key === key) {
		await latest.settled;
		return;
	}
	if (!latest && (active ? scopeCacheKey(active.identity) : entry.allocationKey) === key) return;
	await requestScope(entry, scope, options && projectFetcherOptions(options));
}

/** Create or reuse the app sync engine for the requested store scope. */
export function createAppSyncEngine(options: CreateAppSyncEngineOptions): RxdbSyncEngine {
	// A store is being opened: a new engine's cold-start seeds must not meet a pause left by sign-out.
	setPullsPaused(false);
	const cacheKey = scopeCacheKey(options.scope);
	const siteKey = canonicalSite(options.scope.site);
	if (cachedEngine && cachedEngine.site === siteKey) {
		const entry = cachedEngine;
		const active = entry.engine.active();
		const activeKey = active ? scopeCacheKey(active.identity) : null;
		const latest = entry.requests.at(-1);
		const pending = entry.requests.filter((request) => request.key === cacheKey).at(-1);
		const projected = projectFetcherOptions(options);
		if (pending) pending.options = projected;
		if (
			activeKey === cacheKey ||
			(activeKey === null && cacheKey === entry.allocationKey && !latest)
		) {
			Object.assign(entry.fetcherOptions, projected);
		}
		// Unchanged render intent stays inert during an awaited switch or initial open.
		// B → C → B still enqueues the return because renderKey has moved to C.
		if (
			latest?.key === cacheKey ||
			entry.renderKey === cacheKey ||
			(!latest && activeKey === cacheKey)
		) {
			return entry.engine;
		}
		entry.renderKey = cacheKey;
		const intent = (renderIntentSeq.get(entry) ?? 0) + 1;
		renderIntentSeq.set(entry, intent);
		void requestScope(entry, options.scope, projected).catch((error) => {
			// The cashier is left on a stuck or previous store: say so, and what to do —
			// but only while this request is still what they asked for. A switch the
			// cashier has since superseded (another store picked, a new engine cached)
			// keeps its row and gets no "reload" toast against the store they are on.
			const current = cachedEngine === entry && renderIntentSeq.get(entry) === intent;
			engineLogger.error('ENGINE SCOPE SWITCH FAILED', {
				code: ERROR_CODES.STORE_SWITCH_FAILED,
				showToast: current,
				context: {
					superseded: !current,
					scopeKey: cacheKey,
					error: error instanceof Error ? error.message : String(error),
				},
			});
		});
		return entry.engine;
	}
	const supersedesCachedEngine = cachedEngine !== null;
	// A genuine scope change has a different database name, so its construction can
	// overlap the old scope's close. A later return to the old scope receives the
	// disposal promise below as its engine-level database-open barrier.
	if (cachedEngine) {
		const previous = cachedEngine;
		cachedEngine = null;
		disposeCachedEngine(previous);
	}

	const site = deriveSyncSite(options.wpApiUrl);
	const databaseOpenBarrier = pendingDisposals.get(cacheKey);
	let authExhaustedToken: string | null = null;
	const fetcherOptions: MutableFetcherOptions & Pick<EngineFetcherAuth, 'onAuthExhausted'> = {
		...projectFetcherOptions(options),
		onAuthExhausted: (token) => {
			if (authExhaustedToken === token) return;
			// The latch is this engine's own state and stays unguarded: a superseded
			// engine must still hold its lanes. The TOAST is global, so it takes the
			// same cache-identity guard as guardedDiagnostics — a late 401 from a
			// disposed engine must not tell the cashier to sign in to the store they
			// just switched TO.
			authExhaustedToken = token;
			if (engineSelf !== null && cachedEngine?.engine !== engineSelf) return;
			engineLogger.error(
				'Sync paused: the store rejected the renewed session — sign in again to resume',
				{
					code: ERROR_CODES.SESSION_EXPIRED,
					showToast: true,
				}
			);
		},
	};
	const fetcherScope: EngineFetcherScope = { storeId: options.scope.storeId };
	const clockSkew = { generation: 0, evaluated: false };
	const e2eEngineLedgerObserver = createE2eEngineLedgerObserver();

	const emitTransport = (event: SyncEvent, durable = true): void => {
		if (event.type === 'transport.request') {
			const status = event.fields?.status;
			if (status !== undefined && status >= 1 && status < 500) {
				const durationMs = event.fields?.durationMs;
				// Missing `at` or `durationMs` falls back to the response time, so the
				// pulse is trusted. The only producer (engine-fetcher's response path)
				// always sets both.
				const startedAt =
					typeof event.at === 'number' &&
					Number.isFinite(event.at) &&
					typeof durationMs === 'number' &&
					Number.isFinite(durationMs)
						? event.at - durationMs
						: undefined;
				reportNetworkResponse(site.wpJsonRoot, event.at, startedAt);
			}
		}
		try {
			appMetricsObserver(event);
		} catch (error) {
			console.error('Metrics observer threw on a transport event', error);
		}
		e2eEngineLedgerObserver?.(event);
		if (!durable) return;
		try {
			guardedDiagnostics(event);
		} catch (error) {
			console.error('Log observer threw on a transport event', error);
		}
	};

	const fetcher = createEngineFetcher({
		onPermissionsSignal: reportPermissionsSignal,
		auth: fetcherOptions,
		clockSkew,
		scope: fetcherScope,
		emitTransport,
		wpJsonRoot: site.wpJsonRoot,
		...(platformEngineFetch ? { fetch: platformEngineFetch } : {}),
	});

	// Per-engine so late events from a superseded engine can be dropped: a scope
	// change disposes the previous engine, but its initial-open chain can settle
	// afterward, and a late `engine.ready-failed` must not be saved into the
	// INCOMING store's health log. Guarded by cache identity rather than a
	// captured database epoch — the engine is constructed during render, before
	// the effect that rebinds the logger database runs, so an epoch captured
	// here could be permanently stale.
	const syncLogObserver = createSyncLogObserver({
		persist: (level, message, context, terminal, toast, code) => {
			const options = {
				context,
				terminal,
				...(toast
					? {
							showToast: true,
							toast: {
								// The persisted message is forensic (record id, HTTP code); the
								// snackbar gets the cashier-readable sentence instead.
								title: toast.title,
								...(toast.description !== undefined ? { text2: toast.description } : {}),
							},
						}
					: {}),
			};
			if (level === 'error') {
				engineLogger.error(message, {
					...options,
					code: code ?? ERROR_CODES.SYNC_UNEXPECTED,
				});
			} else {
				engineLogger[level](message, { ...options, ...(code ? { code } : {}) });
			}
		},
	});

	let engineSelf: RxdbSyncEngine | null = null;
	const guardedDiagnostics = (event: SyncEvent): void => {
		if (engineSelf !== null && cachedEngine?.engine !== engineSelf) return;
		syncLogObserver.observe(event);
		syncStatusObserver(event);
	};

	if (supersedesCachedEngine) {
		// Defer the sync-status wipe instead of doing it now: this construction runs
		// during render, but the outgoing store's persistence bridge flushes its final
		// snapshot on effect cleanup — AFTER this render. An eager reset would make that
		// flush persist an empty snapshot into the outgoing store's doc, destroying its
		// history. Marking stale defers the wipe to the new engine's first observed
		// event, which is always after commit (engine I/O is async). On a genuine store
		// switch the incoming bridge's own reset-before-hydrate clears the flag first, so
		// the lazy reset can never wipe freshly hydrated history.
		markSyncStatusStale();
	}

	const multiInstance = isWeb
		? REQUIRED_WEB_MULTI_INSTANCE_BY_ENGINE[WEB_STORAGE_ENGINE]
		: (options.multiInstance ?? false);
	const hostDefaultProductBrowseSort = defaultProductBrowseSort();
	// A fresh engine re-probes the store, so its construction clears any
	// standing update-required gate for the site (the latch itself lives on the
	// engine instance and died with the previous one).
	clearUpdateRequired(options.scope.site);
	// Marked now, during render — before any readiness callback or store-session effect — so a
	// reader that waits on the drain's report (the completion journal) can never ask before the
	// drain is known to be coming.
	if (!legacyDrainsStarted.has(cacheKey)) {
		markLegacyDrainPending(
			scopeDatabaseName(options.scope, { generation: DRAINABLE_SCOPE_DATABASE_GENERATION })
		);
	}
	// …and the inventory of every other one, until its discovery completes.
	if (!legacyInventoryCompleted && !legacyInventoryFailed) {
		markLegacyDrainPending(LEGACY_INVENTORY_PENDING);
	}
	const engine = createRxdbSyncEngine(
		{
			site: {
				...site,
				wcposVersion: () => options.siteDocument?.getLatest().wcpos_version,
			},
			taxIdMetaKeys: () => taxIdMetaKeys(options.siteDocument?.uuid),
			storage: defaultConfig.storage,
			getInstanceId,
			fetcher,
			onUpdateRequired: (details) => {
				reportUpdateRequired(options.scope.site, details);
				// Row + docs page; no toast — the blocking UpdateRequired screen is
				// the cashier-facing surface.
				engineLogger.error('Server refused sync: this app is older than the store requires', {
					code: ERROR_CODES.APP_UPDATE_REQUIRED,
					context: { ...details },
				});
			},
			queryTotal: {
				// The engine's request carries the query-total lane and its one deadline.
				fetchWooQueryTotal: ({ engineRequest, ...input }) =>
					fetchWooQueryTotal(input, engineRequest, site.wpJsonRoot),
			},
			connectivity: getEngineConnectivity,
			holdAutomaticTicks: () =>
				requestStateManager.isAuthFailed() ||
				(authExhaustedToken !== null &&
					authExhaustedToken === fetcherOptions.credentials.getLatest().access_token),
			// The one authored product default (initial-settings) — the engine's
			// boot seed and trickle fallback derive from it, never restate it.
			...(hostDefaultProductBrowseSort
				? { defaultProductBrowseSort: hostDefaultProductBrowseSort }
				: {}),
			lastUserActivityMs,
			onUserActivity,
			hostVisible: hostIsVisible,
			pullsPaused: getPullsPaused,
			storeCalculatedCouponTypes: getStoreCalculatedCouponTypes,
			offlineManualLeg: (order) => readOfflineManualLeg(order.meta_data as never),
			unansweredOfflinePayments: readUnansweredOfflinePayments,
			onHostVisibilityChange,
			diagnostics: composeObservers(
				appMetricsObserver,
				guardedDiagnostics,
				e2eEngineLedgerObserver
			),
			multiInstance,
			...(databaseOpenBarrier ? { databaseOpenBarrier } : {}),
		},
		options.scope
	);
	engineSelf = engine;
	const legacyDrainPorts = (): LegacyScopeDrainPorts => {
		return {
			storage: defaultConfig.storage,
			multiInstance,
			// Native lists and deletes files; web and Electron cannot (null): open-to-check there.
			databaseFiles: scopeDatabaseFiles,
			liveEngine: engine,
		};
	};
	const drainLegacyScope = (scope: StoreScopeIdentity): Promise<void> =>
		drainLegacyScopeOnce(engine, scope, legacyDrainPorts);
	// Draining and purging are session maintenance, not part of opening a store.
	// Failed opens leave legacy data alone; neither ever rejects engine.ready.
	void engine.ready.then(
		async () => {
			await drainLegacyScope(options.scope);
			if (legacyPurgeStarted) return;
			legacyPurgeStarted = true;
			try {
				// A retired user database held this till's scanner settings: tell the cashier once.
				// Read defensively: the Electron purge answers with its main process's own shape.
				const result = (await purgeLegacyDatabases()) as
					{ legacyUserDatabaseFound?: unknown } | null | undefined;
				if (result?.legacyUserDatabaseFound === true) armScannerResetNotice();
			} catch (error) {
				engineLogger.error('Failed to purge legacy databases', {
					code: ERROR_CODES.LOCAL_DB_SETUP_FAILED,
					context: { error: error instanceof Error ? error.message : String(error) },
				});
			}
		},
		() => {
			// The scope never opened, so its drain never runs: release the construction-time mark.
			if (!legacyDrainsStarted.has(cacheKey)) {
				releaseLegacyDrainMark(
					scopeDatabaseName(options.scope, { generation: DRAINABLE_SCOPE_DATABASE_GENERATION })
				);
			}
		}
	);
	// The store header follows the ENGINE's active scope, never the app's
	// intent. The engine flips scopes after it has aborted the outgoing scope's
	// ticket and before the incoming open's barcode hydrate, bootstrap seed and
	// change-signal prime run, so this is the one point at which neither an
	// outgoing lane nor an incoming open can fetch under the other store's
	// header. Committing it before an awaited switch mis-scoped outgoing ticks
	// during a slow open; committing it after mis-scoped the open itself.
	const entry: CachedEngine = {
		renderKey: cacheKey,
		site: siteKey,
		allocationKey: cacheKey,
		requests: [],
		databaseNames: new Set([scopeDatabaseName(options.scope)]),
		engine,
		fetcherOptions,
		fetcherScope,
		clockSkew,
		drainLegacyScope,
	};
	cachedEngine = entry;
	let publishedKey: string | null = cacheKey;
	let hasActivated = false;
	engine.db$(() => {
		if (cachedEngine !== entry) return;
		const active = engine.active();
		// db$ immediately emits null during boot; retain the allocation's seed.
		if (!active && !hasActivated) return;
		hasActivated = true;
		const key = active ? scopeCacheKey(active.identity) : null;
		const pending = entry.requests.find((request) => request.key === key);
		if (pending?.options) Object.assign(fetcherOptions, pending.options);
		if (key === publishedKey) return;
		fetcherScope.storeId = active?.identity.storeId ?? null;
		clockSkew.generation += 1;
		clockSkew.evaluated = false;
		publishedKey = key;
	});
	return engine;
}
