import * as fs from 'fs';
import * as path from 'path';

import { chromium, expect, type FullConfig, request as playwrightRequest } from '@playwright/test';

import {
	CATALOGUE_READY_TIMEOUT_MS,
	LOADED_COUNT_READY,
	LOADED_COUNT_TEST_ID,
} from './catalogue-readiness';
import {
	ALL_E2E_CASHIER_USERNAMES,
	cashierAuthStateName,
	currentShardIndex,
	getE2ECashierAuth,
} from './cashier-slot';
import {
	COLD_START_ENABLED,
	COLD_START_STATE_NAME,
	installThinCatalogueRoutes,
} from './cold-start';
import {
	authenticateWithStore,
	E2E_PASSWORD,
	E2E_USERNAME,
	stubStoreVersionForE2E,
} from './fixtures';
import { hasTillAnchor, restoreLocalStorageAsClone } from './indexeddb-helpers';
import { exportOPFS, restoreOPFS } from './opfs-helpers';
import { sweepOrphanedProbeCoupons, sweepsProbeCoupons } from './coupon-probe';
import { closeStaleRegisterSessions } from './register-session-cleanup';
import { errorText, requestPath, withoutQueries } from './request-text';
import { productWriterAuthorization, startWriterLoginHolder } from './search-probe';
import { isStoreUnreachable, loginRetryDelaysMs, setupStaggerMs } from './store-login-retry';
// Resolved by playwright.config, never re-derived here: these used to be two
// independent copies with different fallbacks, so a lane could bootstrap against
// one store and then run its specs against another.
import { assertLaneStoresConfigured, FREE_STORE_URL, PRO_STORE_URL } from '../playwright.config';

import type { StoreVariant, WcposTestOptions } from '../playwright.config';

const AUTH_STATE_DIR = path.join(__dirname, '.auth-state');

// What the latest setupVariant attempt saw (console warnings/errors, the thrown
// message, the visible text). Module-level so setupVariantWithRetry can tell a
// store outage from a real login failure without changing setupVariant's shape.
let lastSetupEvidence = '';

// These answer 2xx without a valid credential, so a dead restored session would pass.
// CI run 37281168136, token minted 2026-09-03.
const PUBLIC_WCPOS_V2_ROUTES = ['echo', 'ping', 'site', 'auth/test'];

const STUB_UPLOADS_IN_CROSS_ORIGIN_E2E = process.env.E2E_STUB_UPLOADS !== 'false';
const TRANSPARENT_PNG_BASE64 =
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9sM7nDUAAAAASUVORK5CYII=';

async function blockScriptRequests(route: import('@playwright/test').Route) {
	if (route.request().resourceType() === 'script') {
		await route.abort();
		return;
	}
	await route.fallback();
}

export function shouldStubCrossOriginStoreRequests(storeUrl: string, baseURL: string): boolean {
	try {
		const storeOrigin = new URL(storeUrl).origin;
		const appOrigin = new URL(baseURL).origin;
		return STUB_UPLOADS_IN_CROSS_ORIGIN_E2E && storeOrigin !== appOrigin;
	} catch {
		return false;
	}
}

export function isAuthenticatedStoreApiResponse(
	responseUrl: string,
	storeUrl: string,
	responseOk: boolean
): boolean {
	const url = new URL(responseUrl);
	const store = new URL(storeUrl);
	const storePath = store.pathname.replace(/\/+$/, '');
	const apiPath = `${storePath}/wp-json/wcpos/v2/`;
	const restRoute = url.searchParams.get('rest_route');
	return (
		responseOk &&
		url.origin === store.origin &&
		((url.pathname.startsWith(apiPath) &&
			!PUBLIC_WCPOS_V2_ROUTES.includes(url.pathname.slice(apiPath.length).replace(/\/$/, ''))) ||
			(url.pathname.replace(/\/+$/, '') === storePath &&
				restRoute?.startsWith('/wcpos/v2/') === true &&
				!PUBLIC_WCPOS_V2_ROUTES.includes(restRoute.slice('/wcpos/v2/'.length).replace(/\/$/, ''))))
	);
}

export async function stubCrossOriginStoreDiscovery(
	context: import('@playwright/test').BrowserContext,
	storeUrl: string
): Promise<void> {
	const storeOrigin = new URL(storeUrl).origin;
	await context.route('**/*', async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		const normalizedPath = url.pathname.replace(/\/+$/, '') || '/';
		const isDiscoveryHead =
			request.method() === 'HEAD' &&
			url.origin === storeOrigin &&
			(normalizedPath === '/' || normalizedPath === '/wp-json');

		if (!isDiscoveryHead) {
			await route.fallback();
			return;
		}

		await route.fulfill({
			status: 200,
			headers: {
				'Access-Control-Allow-Origin': '*',
				'Access-Control-Expose-Headers': 'Link, Content-Type',
				'Content-Type': 'application/json; charset=UTF-8',
				Link: `<${storeOrigin}/wp-json/>; rel="https://api.w.org/"`,
			},
		});
	});
}

/**
 * Product-image attachment fetches fail CORS when the app origin differs from the
 * store's; the images are non-critical, so answer them with a tiny PNG. Shared with
 * the standalone soak configs, which have no globalSetup of their own.
 */
export async function stubCrossOriginStoreUploads(
	context: import('@playwright/test').BrowserContext
): Promise<void> {
	await context.route('**/wp-content/uploads/**', async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'image/png',
			headers: {
				'Access-Control-Allow-Origin': '*',
				'Cache-Control': 'public, max-age=60',
			},
			body: Buffer.from(TRANSPARENT_PNG_BASE64, 'base64'),
		});
	});
}

/**
 * Export localStorage from the page.
 */
async function exportLocalStorage(
	page: import('@playwright/test').Page
): Promise<Record<string, string>> {
	return page.evaluate(() => {
		const data: Record<string, string> = {};
		for (let i = 0; i < localStorage.length; i++) {
			const key = localStorage.key(i);
			if (key) {
				data[key] = localStorage.getItem(key) || '';
			}
		}
		return data;
	});
}

/**
 * Reuse a cached auth state (restored by the CI cache) when it still boots.
 *
 * globalSetup costs ~60s per variant per shard — login plus a full catalogue
 * sync — and its output is deterministic per store. CI caches
 * e2e/.auth-state across runs; this validates a restored state by actually
 * booting the app from it (restore OPFS + localStorage, reload, POS search
 * visible, no error boundary). Anything stale — expired JWT, wiped store,
 * schema change — fails the boot and falls through to the normal full auth,
 * so a bad cache costs one ~30s probe, never a red run. Cold-start states
 * are excluded: theirs is deliberately a PRE-sync snapshot.
 */
async function reuseValidAuthState(
	stateName: string,
	variant: StoreVariant,
	storeUrl: string,
	baseURL: string,
	trust = false
): Promise<string[] | null> {
	const statePath = path.join(AUTH_STATE_DIR, `${stateName}.json`);
	if (!fs.existsSync(statePath)) return null;
	let state: { opfs?: unknown; localStorage?: unknown; storeIds?: unknown };
	try {
		state = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
	} catch {
		// Delete on EVERY invalid path — a bad file that survives one rejection
		// would be retried by the next shard/setup for nothing (review on #1297).
		fs.rmSync(statePath, { force: true });
		return null;
	}
	// Old snapshots without storeIds cannot satisfy the caller; treat as absent.
	if (!state.opfs || !state.localStorage || !Array.isArray(state.storeIds)) {
		fs.rmSync(statePath, { force: true });
		return null;
	}
	// Its register was never anchored, so every restore would adopt the old till
	// instead of re-minting its own.
	if (!hasTillAnchor(state.localStorage as Record<string, string>)) {
		console.log(
			`[global-setup] ${stateName}: cached auth state predates the till anchor; logging in again`
		);
		fs.rmSync(statePath, { force: true });
		return null;
	}
	if (trust) {
		console.log(`[global-setup] Reusing ${stateName} state from this run's shared setup`);
		return state.storeIds as string[];
	}

	const browser = await chromium.launch();
	try {
		const context = await browser.newContext({
			baseURL,
			viewport: { width: 1280, height: 720 },
		});
		if (shouldStubCrossOriginStoreRequests(storeUrl, baseURL)) {
			await stubCrossOriginStoreDiscovery(context, storeUrl);
		}
		await stubStoreVersionForE2E(context, storeUrl, variant);
		const page = await context.newPage();
		// Local render alone cannot validate the snapshot: an expired or revoked
		// JWT still boots the offline-capable app from restored OPFS data
		// (review on #1297). Demand proof the STORE still accepts the session —
		// the booted app immediately talks wcpos/v2 (census, open-orders poll),
		// so an authenticated 2xx arrives within seconds when the token lives
		// and never arrives when it is dead.
		// Public probes (echo, ping, site, auth/test) do not count.
		let sawAuthenticatedOk = false;
		page.on('response', (response) => {
			if (isAuthenticatedStoreApiResponse(response.url(), storeUrl, response.ok())) {
				sawAuthenticatedOk = true;
			}
		});
		await page.route('**/*', blockScriptRequests);
		await page.goto(baseURL, { waitUntil: 'commit' });
		await restoreOPFS(page, state.opfs as never);
		await restoreLocalStorageAsClone(page, state.localStorage as Record<string, string>);
		await page.unroute('**/*', blockScriptRequests);
		await page.reload({ waitUntil: 'commit' });
		await page.getByTestId('search-products').waitFor({ state: 'visible', timeout: 30_000 });
		const serverDeadline = Date.now() + 20_000;
		while (!sawAuthenticatedOk) {
			if (Date.now() > serverDeadline) {
				throw new Error('restored session never produced an authenticated server response');
			}
			await page.waitForTimeout(500);
		}
		if (
			await page
				.locator('[data-testid="error-boundary-fallback"], [data-testid="error-boundary-screen"]')
				.first()
				.isVisible()
				.catch(() => false)
		) {
			throw new Error('restored state faulted the error boundary');
		}
		// A restored database can be structurally unusable while the shell renders
		// perfectly: RxDB's DB6 (schema-hash mismatch) fails the DATABASE without
		// touching the React tree, so `search-products`, an authenticated 2xx and a
		// clean error boundary all pass above with zero rows behind them. That is
		// precisely what happened on 2026-08-19 — a cached state captured under an
		// older product schema was reused, every collection was empty, and CI spent
		// an hour reporting it as slowness (this PR; root cause #1337).
		//
		// Validating what the tests actually need makes the cache SELF-HEALING for
		// any cause, not just schema drift: the catch below deletes the state file
		// and re-authenticates, so a run pays one login instead of a red day. Only
		// reached when !coldStart (see caller), where an empty catalogue is never
		// legitimate.
		await expect(page.getByTestId(LOADED_COUNT_TEST_ID)).toHaveText(LOADED_COUNT_READY, {
			timeout: CATALOGUE_READY_TIMEOUT_MS,
		});
		// The category root passes the count check too (its footer carries the catalogue total),
		// so a snapshot whose till browses by categories — one exported before setup chose All
		// products — would be reused and every product-root spec would open on term tiles.
		// The product grid is what the specs need; a browse root is a stale snapshot.
		if (
			await page
				.getByTestId('browse-root')
				.first()
				.isVisible()
				.catch(() => false)
		) {
			throw new Error('restored state browses by a taxonomy, not All products');
		}
		console.log(`[global-setup] Reusing cached ${stateName} state (validated boot + catalogue)`);
		return state.storeIds as string[];
	} catch (error) {
		console.log(
			`[global-setup] Cached ${stateName} state invalid, re-authenticating: ${errorText(error)}`
		);
		fs.rmSync(statePath, { force: true });
		return null;
	} finally {
		await browser.close();
	}
}

// The e2e-setup job (#2321) makes every shard's states once per run. Only the run
// attempt that made them skips the validating boot; a re-run's tokens may have aged.
const SHARED_SETUP_MARKER = path.join(AUTH_STATE_DIR, 'shared-setup-run.txt');
const RUN_ATTEMPT = `${process.env.GITHUB_RUN_ID}#${process.env.GITHUB_RUN_ATTEMPT}`;
const sharedStateIsFromThisAttempt = () =>
	!!process.env.GITHUB_RUN_ID &&
	fs.existsSync(SHARED_SETUP_MARKER) &&
	fs.readFileSync(SHARED_SETUP_MARKER, 'utf-8') === RUN_ATTEMPT;

/**
 * Run auth for a single store variant, export state, and save to disk.
 *
 * After authenticateWithStore completes (POS visible, products loaded), we
 * need to export the OPFS files that RxDB has written. The OPFS storage uses
 * createSyncAccessHandle() for exclusive file access, so we cannot read the
 * files while the app's OPFS worker is running.
 *
 * Strategy:
 *   1. Close the auth page — this terminates the OPFS worker, releasing all
 *      exclusive file handles.
 *   2. Open a new page in the SAME browser context with JS blocked — the OPFS
 *      partition is tied to the browser context + origin, so OPFS files from
 *      step 1 are still accessible, but no new worker will start.
 *   3. Navigate to the origin to establish the correct OPFS scope.
 *   4. Read OPFS files from the main thread (no worker = no exclusive handles).
 *   5. Read localStorage (shared across pages in the same context + origin).
 */
async function setupVariant(
	variant: StoreVariant,
	storeUrl: string,
	baseURL: string,
	options: {
		stateName?: string;
		coldStart?: boolean;
		shardIndex?: number;
		/** Open the POS against THIS store rather than whichever lists first. */
		storeId?: string;
		/** Take a well-formed saved state as is, without the validating boot. */
		trust?: boolean;
	} = {}
): Promise<string[]> {
	const cashierAuth = getE2ECashierAuth(variant, options.shardIndex ?? 0);
	const stateName = cashierAuthStateName(options.stateName ?? variant, cashierAuth);
	lastSetupEvidence = '';

	if (!options.coldStart) {
		const reused = await reuseValidAuthState(stateName, variant, storeUrl, baseURL, options.trust);
		if (reused) return reused;
	}
	// After the reuse checks, so in CI only the e2e-setup job logs it (#2321).
	console.log(
		`[global-setup] Authenticating with ${variant} store: ${storeUrl}` +
			(options.coldStart ? ' (cold start — bulk catalogue sync blocked)' : '')
	);

	let discoveredStoreIds: string[] = [];
	const browser = await chromium.launch();
	const context = await browser.newContext({
		baseURL,
		viewport: { width: 1280, height: 720 },
	});

	// In CI preview deployments, app origin differs from dev-* store origins.
	// Product-image attachment fetches then fail CORS and spam errors. For auth
	// bootstrap, those uploads are non-critical, so fulfill them with a tiny
	// image payload to keep bootstrap deterministic across environments.
	if (shouldStubCrossOriginStoreRequests(storeUrl, baseURL)) {
		console.log(
			`[global-setup] Installing cross-origin store stubs for auth bootstrap (${new URL(storeUrl).origin} -> ${new URL(baseURL).origin})`
		);
		await stubCrossOriginStoreDiscovery(context, storeUrl);
		await stubCrossOriginStoreUploads(context);
	}
	await stubStoreVersionForE2E(context, storeUrl, variant);
	const authPage = await context.newPage();
	if (options.coldStart) {
		await installThinCatalogueRoutes(authPage);
	}
	authPage.on('response', (response) => {
		if (response.status() >= 400) {
			console.log(
				`[global-setup] [${variant}] HTTP ${response.status()}: ${response.request().method()} ${requestPath(response.url())}`
			);
		}
	});

	// Capture console output for debugging
	authPage.on('console', (msg) => {
		if (msg.type() === 'error' || msg.type() === 'warning') {
			const text = withoutQueries(msg.text());
			console.log(`[global-setup] [${variant}] ${msg.type()}: ${text}`);
			lastSetupEvidence += `${text}\n`;
		}
	});
	authPage.on('pageerror', (err) => {
		console.log(`[global-setup] [${variant}] PAGE ERROR: ${errorText(err)}`);
	});

	// Create a mock testInfo that provides the store config
	const testInfo = {
		project: {
			use: {
				storeVariant: variant,
				storeUrl,
			} as WcposTestOptions,
		},
	};

	try {
		const { storeIds } = await authenticateWithStore(authPage, testInfo as any, {
			waitForCatalogue: !options.coldStart,
			// Snapshot the FULL catalogue: a partial export makes every restored
			// test finish the sync itself (~75s/test — see waitForCatalogueQuiescence).
			waitForFullCatalogue: !options.coldStart,
			credentials: cashierAuth ?? undefined,
			storeId: options.storeId,
		});
		discoveredStoreIds = storeIds;

		// `authenticateWithStore` set All products (a till that never chose browses by
		// categories; the specs read the product grid at the root), but it returns when the
		// dialog has closed, and the form's string values are debounced with the RxState write
		// un-awaited, so closing the page here could terminate the OPFS worker before `all` is
		// committed and export a snapshot that still browses by categories (Codex, #2415). Read
		// it back from a fresh boot before exporting: no browse root is the persisted setting.
		// The warm snapshot also needs the catalogue count ready; the cold one has no rows.
		await authPage.reload({ waitUntil: 'commit' });
		await authPage.getByTestId('search-products').waitFor({ state: 'visible', timeout: 30_000 });
		if (!options.coldStart) {
			await expect(authPage.getByTestId(LOADED_COUNT_TEST_ID)).toHaveText(LOADED_COUNT_READY, {
				timeout: CATALOGUE_READY_TIMEOUT_MS,
			});
		}
		await expect(authPage.getByTestId('browse-root')).toHaveCount(0);

		console.log(`[global-setup] Auth complete for ${stateName}, exporting state...`);

		// Close the auth page so the OPFS worker terminates and releases all
		// exclusive file handles (createSyncAccessHandle). We keep the browser
		// context open so the OPFS partition (tied to context+origin) persists.
		await authPage.close();

		// Open a new page with JS blocked so no OPFS worker starts, then
		// navigate to the origin to scope OPFS access correctly.
		const exportPage = await context.newPage();
		await exportPage.route('**/*', blockScriptRequests);
		await exportPage.goto(baseURL);

		// Export OPFS files and localStorage from the main thread.
		// No worker is running, so exclusive handles have been released.
		const opfs = await exportOPFS(exportPage);
		const localStorage = await exportLocalStorage(exportPage);

		const state = { opfs, localStorage, storeIds: discoveredStoreIds };
		const statePath = path.join(AUTH_STATE_DIR, `${stateName}.json`);
		fs.writeFileSync(statePath, JSON.stringify(state));

		console.log(`[global-setup] Saved ${stateName} state (${Object.keys(opfs).length} OPFS files)`);
	} catch (error) {
		lastSetupEvidence += `${errorText(error)}\n`;
		// Capture screenshot for debugging — use the auth page if still open
		const screenshotPage = context.pages().at(-1);
		if (screenshotPage) {
			const screenshotPath = path.join(AUTH_STATE_DIR, `${stateName}-failure.png`);
			await screenshotPage.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
			console.log(`[global-setup] Screenshot saved to ${screenshotPath}`);
			console.log(`[global-setup] Page URL at failure: ${withoutQueries(screenshotPage.url())}`);
			console.log(
				`[global-setup] Page title: ${await screenshotPage.title().catch(() => 'unknown')}`
			);
			const bodyText = await screenshotPage
				.evaluate(() => document.body?.innerText?.substring(0, 500) || '')
				.catch(() => '');
			const text = withoutQueries(bodyText);
			console.log(`[global-setup] Visible text: ${text}`);
			lastSetupEvidence += `${text}\n`;
		}
		throw error;
	} finally {
		await context.close();
		await browser.close();
	}

	return discoveredStoreIds;
}

/**
 * setupVariant, retried with backoff only when the store itself was unreachable.
 * Each attempt launches a fresh browser and context; any other failure rethrows.
 */
async function setupVariantWithRetry(...args: Parameters<typeof setupVariant>): Promise<string[]> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await setupVariant(...args);
		} catch (error) {
			const delay = loginRetryDelaysMs[attempt - 1];
			if (delay === undefined || !isStoreUnreachable(lastSetupEvidence)) throw error;
			console.log(
				`[global-setup] [${args[0]}] store unreachable (attempt ${attempt}/${loginRetryDelaysMs.length + 1}); retrying in ${delay / 1000}s`
			);
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
	}
}

/**
 * Playwright globalSetup: authenticate once per store variant and save state.
 */
async function globalSetup(config: FullConfig) {
	// Before anything authenticates: a CI lane that never named its pro store must
	// stop here rather than fall back to a plausible-looking wrong one.
	assertLaneStoresConfigured();
	const baseURL = process.env.BASE_URL || 'http://localhost:8081';
	// Normalize Playwright's 1-based shard number to the 0-based index used
	// within the PR (1..8) or non-PR/local (9..16) cashier band.
	const shardIndex = currentShardIndex(config);
	const staggerMs = setupStaggerMs(shardIndex, !!process.env.CI);
	if (staggerMs > 0) {
		console.log(`[global-setup] Staggering shard ${shardIndex} start by ${staggerMs / 1000}s`);
		await new Promise((resolve) => setTimeout(resolve, staggerMs));
	}

	// Create the state directory
	fs.mkdirSync(AUTH_STATE_DIR, { recursive: true });

	// The e2e-setup job (no E2E_SHARD_INDEX, so no stagger): every shard in turn.
	// Trusting what it just saved syncs the free user once, each pro cashier once.
	const sharedShards = Number(process.env.E2E_SHARED_SETUP_SHARDS);
	if (Number.isInteger(sharedShards) && sharedShards > 0) {
		// Before any shard sells: close the stale register sessions the run's cashiers left open.
		await closeStaleRegisterSessions(runCashierLogins(sharedShards));
		for (let index = 0; index < sharedShards; index++) await setupShard(baseURL, index, true);
		fs.writeFileSync(SHARED_SETUP_MARKER, RUN_ATTEMPT);
		return;
	}
	const trust = sharedStateIsFromThisAttempt();
	if (process.env.CI && !trust) {
		console.log('[global-setup] WARNING: no shared e2e-setup state (#2321); this shard logs in');
	}
	await setupShard(baseURL, shardIndex, trust);
	// One writer login holder per shard; workers never log in: concurrent logins on the shared writer row
	// revoke each other (~/agent/research/dev-sites-e2e-red-2026-11-09/report.md §3, dev-pro 2026-11-12).
	// Playwright runs the returned function as this setup's teardown.
	const stopWriterHolder = await startWriterLoginHolder([FREE_STORE_URL, PRO_STORE_URL]);
	if (sweepsProbeCoupons(shardIndex, process.env.CI)) {
		await sweepProbeCouponsAtSetup([FREE_STORE_URL, PRO_STORE_URL]);
	}
	return stopWriterHolder;
}

/** Sweeps the previous runs' orphaned probe coupons on each store, once per run. Never throws. */
async function sweepProbeCouponsAtSetup(storeUrls: string[]): Promise<void> {
	const request = await playwrightRequest.newContext();
	try {
		for (const storeUrl of storeUrls) {
			if (!storeUrl) continue;
			try {
				const authorization = await productWriterAuthorization(request, storeUrl);
				if (!authorization) return;
				await sweepOrphanedProbeCoupons({ request, storeUrl, authorization });
			} catch (error) {
				const message = (error instanceof Error ? error.message : String(error))
					.split('\n')[0]
					.replace(/https?:\/\/\S+/g, '[request]');
				console.log(`[coupon-sweep] ${new URL(storeUrl).host} setup sweep skipped: ${message}`);
			}
		}
	} finally {
		await request.dispose();
	}
}

/** Per store: one cashier login to close with, and every shard's cashier as an opener. */
function runCashierLogins(shards: number) {
	const variants: [StoreVariant, string][] = FREE_STORE_URL ? [['free', FREE_STORE_URL]] : [];
	return [...variants, ['pro', PRO_STORE_URL] as [StoreVariant, string]].map(
		([variant, storeUrl]) => {
			const cashiers = Array.from({ length: shards }, (_, index) =>
				getE2ECashierAuth(variant, index)
			);
			const login = cashiers[0] ?? { username: E2E_USERNAME, password: E2E_PASSWORD };
			const openers = cashiers.map((cashier) => cashier?.username ?? E2E_USERNAME);
			return {
				storeUrl,
				username: login.username,
				password: login.password,
				// Every band's cashiers too: a PR run cleans a stray a push run left, and back.
				// And the fallback login: it opens sessions the cashiers then sell on (11-09 to 12-08, ~18,500 sales).
				openers: [...new Set([...openers, ...ALL_E2E_CASHIER_USERNAMES, E2E_USERNAME])],
			};
		}
	);
}

async function setupShard(baseURL: string, shardIndex: number, trust: boolean) {
	const opts = { shardIndex, trust };
	// Auth both variants in sequence (parallel would contend on the same stores)
	// Naming a free store is what turns the free matrix on, so it is also exactly
	// when the free bootstrap is worth paying for — an OAuth plus catalogue sync.
	if (FREE_STORE_URL) {
		await setupVariantWithRetry('free', FREE_STORE_URL, baseURL, opts);
	}
	const proStoreIds = await setupVariantWithRetry('pro', PRO_STORE_URL, baseURL, opts);

	// One auth state PER store, so a spec can target the store its assertions
	// need. The tax-parity specs are the reason this exists: a store's rate set
	// decides whether a run exercises compound sequencing at all, and picking
	// "whichever store listed first" meant those specs sampled a different store
	// per run and could go green having tested nothing (woocommerce-pos#1548).
	//
	// The default bootstrap already opened the FIRST store, so copy that state
	// under its per-store name — free. The OTHER stores are deliberately NOT
	// authenticated here: globalSetup runs in EVERY shard, so an eager loop would
	// pay (stores - 1) extra OAuths six times over for tests that live in one
	// shard. `hydrateAuthenticatedPage` logs into a missing store on demand, so
	// the cost lands once, in the shard that actually runs a store-targeted test.
	if (proStoreIds.length > 1) {
		console.log(`[global-setup] User has ${proStoreIds.length} stores: ${proStoreIds.join(', ')}`);
		const cashierAuth = getE2ECashierAuth('pro', shardIndex);
		const defaultState = path.join(
			AUTH_STATE_DIR,
			`${cashierAuthStateName('pro', cashierAuth)}.json`
		);
		const firstStoreState = path.join(
			AUTH_STATE_DIR,
			`${cashierAuthStateName(`pro-store-${proStoreIds[0]}`, cashierAuth)}.json`
		);
		if (fs.existsSync(defaultState)) fs.copyFileSync(defaultState, firstStoreState);
	}

	// Let specs enumerate the stores without re-authenticating. Written even for
	// a single-store user so "the file is missing" means globalSetup did not run,
	// never "this user has one store".
	fs.writeFileSync(
		path.join(AUTH_STATE_DIR, 'stores-pro.json'),
		JSON.stringify({ storeIds: proStoreIds })
	);

	// The cold-start profile (#991) needs its own bootstrap: the same login, but
	// captured BEFORE steady-state sync fills the catalogue. Opt-in — it costs a
	// second full OAuth round.
	if (COLD_START_ENABLED) {
		await setupVariantWithRetry('pro', PRO_STORE_URL, baseURL, {
			stateName: COLD_START_STATE_NAME,
			coldStart: true,
			shardIndex,
		});
	}

	console.log('[global-setup] All variants authenticated and saved.');
}

export default globalSetup;
