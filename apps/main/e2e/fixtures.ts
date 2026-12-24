import * as fs from 'fs';
import * as path from 'path';

import {
	test as base,
	type BrowserContext,
	expect,
	type Locator,
	type Page,
	type TestInfo,
} from '@playwright/test';

import {
	isWcposPluginCompatible,
	MINIMUM_WCPOS_PLUGIN_VERSION,
} from '@wcpos/core/utils/wcpos-plugin-version';
import { log } from '@wcpos/utils/logger';

import {
	CATALOGUE_READY_TIMEOUT_MS,
	catalogueUnavailableMessage,
	DIAGNOSTIC_READ_TIMEOUT_MS,
	LOADED_COUNT_READY,
	LOADED_COUNT_TEST_ID,
} from './catalogue-readiness';
import { cashierAuthStateName, currentShardIndex, getE2ECashierAuth } from './cashier-slot';
import { clickPastToast } from './click-past-toast';
import { captureCreatedOrderIds, finalizeCreatedOrders } from './order-cleanup';
import { restoreOPFS } from './opfs-helpers';
import {
	resolveProbeOptions,
	type StoreAuthorization,
	TEARDOWN_CREDENTIAL_TIMEOUT_MS,
} from './probe-credential';
import { restoreLocalStorageAsClone, type SavedAuthState } from './indexeddb-helpers';
import { quarantineGate } from './quarantine';
import { trashOrdersAsWriter } from './search-probe';
import {
	assertStillBound,
	boundRegister,
	createRegisterReadRecorder,
	isSuiteRegister,
	pickSuiteRegister,
	registerIdOf,
	type RegisterName,
	type RegisterReadRecorder,
	SUITE_REGISTER_NAME,
} from './suite-register';

import type { StoreVariant, WcposTestOptions } from '../playwright.config';

/**
 * NOTE: Playwright requires object destructuring for the first argument in test callbacks.
 * Use `async ({}, testInfo) =>` NOT `async (_, testInfo) =>`.
 * Biome's noEmptyPattern rule doesn't apply here - Playwright enforces this syntax.
 * CodeRabbit incorrectly suggested using `_` which breaks all tests.
 */

export const E2E_USERNAME = process.env.E2E_USERNAME || 'demo';
export const E2E_PASSWORD = process.env.E2E_PASSWORD || 'demo';
const STUB_WCPOS_VERSION_IN_E2E = process.env.E2E_STUB_WCPOS_VERSION !== 'false';
const APP_PACKAGE_VERSION = JSON.parse(
	fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')
).version;
const VERSION_STUBBED_CONTEXTS = new WeakSet<BrowserContext>();
const AUTH_ENTRY_ATTEMPTS = 3;
const AUTH_ENTRY_RETRY_DELAY_MS = 15_000;

/**
 * The credential primitives live in `probe-credential.ts` (which the order teardown
 * below also needs, and which must not import this module back). Re-exported here so
 * every existing `from './fixtures'` importer keeps working.
 */
export { storeRequestOptions, type StoreAuthorization } from './probe-credential';

/**
 * Record the header or query-parameter authorization the app sends to the
 * store, so a spec can probe the REST API with the same credentials and
 * transport the app uses (the JWT itself lives inside OPFS, which the test
 * process cannot read).
 *
 * Attach this BEFORE the app boots — `authenticatedTest` does so by declaring
 * `storeAuthorization` as a dependency of `posPage`.
 */
export function captureStoreAuthorization(page: Page): () => StoreAuthorization | null {
	let authorization: StoreAuthorization | null = null;
	page.on('request', (request) => {
		if (!request.url().includes('/wcpos/v2/')) return;
		const header = request.headers()['authorization'];
		const query = new URL(request.url()).searchParams.get('authorization');
		if (header) authorization = { transport: 'header', value: header };
		else if (query) authorization = { transport: 'query', value: query };
	});
	return () => authorization;
}

/**
 * Shared-SKU fallback for forks that do not receive product-writer secrets.
 *
 * These specs used to add whichever product happened to render first in the
 * catalogue. When that product is stock-managed, parallel CI shards check out
 * the same inventory and a shard can fail purely because another shard drained
 * the stock. Writer-enabled CI now creates worker-private products; this
 * remains only so secretless forks keep running the former degraded path.
 *
 * `woo-belt` is WooCommerce sample data (simple, published, `manage_stock`
 * false, `stock_status` instock) and is present on the free, pro and next dev
 * stores. Override for stores with a different catalogue.
 */
export const E2E_PRODUCT_SKU = process.env.E2E_PRODUCT_SKU || 'woo-belt';

/**
 * Whether a locator becomes visible within `timeout`.
 *
 * `Locator.isVisible()` samples the DOM once and returns immediately — its
 * `timeout` option does not make it wait — so it reports "missing" for anything
 * that is merely still rendering. Use this wherever the answer decides which
 * branch a helper takes.
 */
export async function becomesVisible(locator: Locator, timeout: number): Promise<boolean> {
	return locator
		.waitFor({ state: 'visible', timeout })
		.then(() => true)
		.catch(() => false);
}

export async function openOrderSheet(page: Page): Promise<void> {
	const dialog = page.getByTestId('order-meta-dialog');
	if (!(await dialog.isVisible())) await page.getByTestId('order-meta-button').click();
	await expect(dialog).toBeVisible({ timeout: 15_000 });
}

/**
 * The order sheet is modal (a scrim covers the columns), and Save leaves it open so its
 * loading state and result stay visible. A test that goes on to press anything else closes it.
 */
export async function closeOrderSheet(page: Page): Promise<void> {
	const dialog = page.getByTestId('order-meta-dialog');
	if (!(await dialog.isVisible())) return;
	await page.keyboard.press('Escape');
	await expect(dialog).toBeHidden({ timeout: 15_000 });
}

export async function setVariationsStyle(page: Page, style: 'drill' | 'inline'): Promise<void> {
	await clickPastToast(page, page.getByTestId('products-settings-button'));
	const dialog = page
		.getByRole('dialog')
		.filter({ has: page.getByTestId(`products-variations-style-${style}`) });
	await dialog.getByTestId(`products-variations-style-${style}`).click();
	// The footer Close by id: the store's locale sets its label (dev-next reads "Cerrar"). Forced:
	// the toast host (`#error-toast`) intercepts pointer events for a while after any toast.
	await dialog.getByTestId('ui-settings-close').click({ force: true });
	await expect(dialog).toBeHidden();
}

/**
 * Pick the products stage's Browse by source in the same settings dialog. A source the store
 * has no terms for is dimmed and refuses the press, so the radio is asserted checked before the
 * dialog closes: a disabled row would otherwise leave the previous source in place silently.
 */
export async function setBrowseBy(
	page: Page,
	value: 'all' | 'categories' | 'tags' | 'brands' | 'shortcuts'
): Promise<void> {
	await clickPastToast(page, page.getByTestId('products-settings-button'));
	const dialog = page
		.getByRole('dialog')
		.filter({ has: page.getByTestId(`ui-settings-browse-by-${value}`) });
	const radio = dialog.getByTestId(`ui-settings-browse-by-${value}`);
	await radio.click();
	await expect(radio).toHaveAttribute('aria-checked', 'true');
	// Forced, as setVariationsStyle: the toast host intercepts pointer events for a while after any toast.
	await dialog.getByTestId('ui-settings-close').click({ force: true });
	await expect(dialog).toBeHidden();
}

// Another till can open the register and take the card away during any step.
const REGISTER_STEP_TIMEOUT_MS = 10_000;

/**
 * Open a real live-store session when the cart column shows the open-register
 * landing; leave it open so later runs can reuse it.
 *
 * Races the landing against the ready cart header rather than waiting a fixed
 * few seconds for the card: an already-open register resolves as soon as its
 * header renders (this runs several times per checkout), and a slow register
 * hydration still gets the normal readiness budget instead of a short timer
 * that would return just before the card appears. A store with several
 * registers asks the device which one it is at first: the suite's own row is
 * taken (`pickSuiteRegister`), and a session is never opened on a register the
 * suite did not create (`assertSuiteRegisterBound`).
 * If the card goes away before we can press Open, wait for the cart and return false.
 * Resolves true only when this call opened the session, so a caller that must
 * leave a shared store as it found it knows whether to close it again.
 */
export async function ensureRegisterOpen(
	page: Page,
	{ afterPicking }: { afterPicking?: () => Promise<void> } = {}
): Promise<boolean> {
	const card = page.getByTestId('open-register-card');
	const cartReady = page.getByTestId('add-cart-item-menu');
	const picker = page.locator('[data-testid^="register-picker-row-"]');
	await expect(card.or(cartReady).or(picker.first()).first()).toBeVisible({
		timeout: CATALOGUE_READY_TIMEOUT_MS,
	});
	if (await picker.first().isVisible()) {
		await pickSuiteRegister(page, CATALOGUE_READY_TIMEOUT_MS);
		await afterPicking?.();
		await expect(card.or(cartReady).first()).toBeVisible({ timeout: CATALOGUE_READY_TIMEOUT_MS });
	}
	if (!(await card.isVisible())) return false;
	try {
		const bound = await assertSuiteRegisterBound(page);
		const amount = page.getByTestId('open-register-amount');
		const value = await amount.inputValue({ timeout: REGISTER_STEP_TIMEOUT_MS });
		await amount.fill(value || '100', { timeout: REGISTER_STEP_TIMEOUT_MS });
		assertStillBound(bound.id, await barRegisterAttribute(page));
		await page.getByTestId('open-register-button').click({ timeout: REGISTER_STEP_TIMEOUT_MS });
	} catch (error) {
		if (await card.isVisible()) throw error;
		await expect(cartReady).toBeVisible({ timeout: 30_000 });
		return false;
	}
	await expect(card).toBeHidden({ timeout: 30_000 });
	// A healthy open register has no warning pill; its cart header is ready instead.
	await expect(page.getByTestId('add-cart-item-menu')).toBeVisible({ timeout: 30_000 });
	return true;
}

/**
 * How long the register steps wait for the binding to settle (the picker, or a bound register). The
 * catalogue is already in by then and the list is read at boot, so this is a ceiling for a store
 * that never answers it; on timeout the spec goes on as it did before the picker existed.
 */
const REGISTER_SETTLE_TIMEOUT_MS = 30_000;

/** Register names each page's app read, keyed by id across all stores. */
const registerDirectories = new WeakMap<Page, RegisterReadRecorder>();

async function barRegisterAttribute(page: Page): Promise<string | null> {
	try {
		return await page.getByTestId('register-bar-place').first().getAttribute('data-register-id');
	} catch {
		return null;
	}
}

/** Record the app's register reads; attached before boot by `hydrateAuthenticatedPage`. */
function observeRegisterDirectory(page: Page): void {
	const recorder = createRegisterReadRecorder();
	registerDirectories.set(page, recorder);
	page.on('response', (response) => {
		recorder.observe(wcposRestRoute(response.url()), () => response.json());
	});
}

/** The register the device is bound to, or null until the app's reads and the bar settle. */
async function readBoundRegister(page: Page): Promise<RegisterName | null> {
	const directory = registerDirectories.get(page)?.current();
	if (!directory) return null;
	return boundRegister(await barRegisterAttribute(page), directory.names);
}

/** Throws, before any click, unless the bound register is one the suite created (`isSuiteRegister`). */
async function assertSuiteRegisterBound(page: Page): Promise<RegisterName> {
	// A restored binding shows the card before the app's register list answers: wait for it.
	const bound = await expect
		.poll(() => readBoundRegister(page), { timeout: REGISTER_SETTLE_TIMEOUT_MS })
		.not.toBeNull()
		.then(
			() => readBoundRegister(page),
			() => null
		);
	if (bound && isSuiteRegister(bound)) return bound;
	const id = registerIdOf(await barRegisterAttribute(page));
	const unknown = `a register whose name was never read${id ? ` (bar states "${id}")` : ''}`;
	throw new Error(
		`[register] refusing to open a session on ${bound ? `"${bound.name}" (${bound.id})` : unknown}: the suite sells only on "${SUITE_REGISTER_NAME}" or the docs register`
	);
}

/** When the app asks which register this device is at, answer with the suite's; else do nothing. */
async function pickSuiteRegisterIfShown(page: Page): Promise<void> {
	const rows = page.locator('[data-testid^="register-picker-row-"]');
	const state = async () => {
		if ((await rows.count()) > 0) return 'picker';
		const directory = registerDirectories.get(page)?.current();
		return registerIdOf(await barRegisterAttribute(page)) || directory?.smallList
			? 'bound'
			: 'pending';
	};
	const settled = await expect
		.poll(state, { timeout: REGISTER_SETTLE_TIMEOUT_MS })
		.not.toBe('pending')
		.then(
			() => true,
			() => false
		);
	if (settled && (await rows.count()) > 0)
		await pickSuiteRegister(page, CATALOGUE_READY_TIMEOUT_MS);
}

/**
 * Try to add the fallback E2E product to the cart by searching for its SKU.
 *
 * Returns `added` when the product landed in the cart, `unavailable` when the
 * store cannot add the SKU directly, and `add_failed` when a simple product
 * matched but did not reach the cart.
 *
 * The search box is always left cleared so the caller sees an unfiltered POS.
 */
export async function tryAddProductBySku(
	page: Page,
	sku = E2E_PRODUCT_SKU
): Promise<'added' | 'unavailable' | 'add_failed'> {
	// `waitFor`, not `isVisible` — `isVisible()` samples the DOM once and returns
	// immediately, so it would report "missing" on anything still rendering.
	const search = page.getByTestId('search-products');
	if (!(await becomesVisible(search, 30_000))) {
		log.info('[product] search unavailable — falling back to first catalogue product');
		return 'unavailable';
	}

	// The RENDERED-count testID, not the footer sentence: a change in the sentence's
	// server-total constituent could release the gate below without the grid ever
	// re-rendering (#1345).
	const resultCount = page.getByTestId(LOADED_COUNT_TEST_ID);
	const unfilteredCount = await resultCount.textContent().catch(() => null);
	await search.fill(sku);
	// Search is debounced and resolves against the local RxDB replica.
	await page.waitForTimeout(2_000);

	// `product-tile` is the simple-product tile; variable products render as
	// `variable-product-tile` and would open a variation picker instead.
	const tiles = page.getByTestId('product-tile');
	const variableTiles = page.getByTestId('variable-product-tile');
	const rowButtons = page.getByTestId('add-to-cart-button');

	// A SKU matches exactly one product, so wait for the result count to change
	// from the unfiltered query and for every rendered product type to agree.
	// The grid keeps showing its deferred, unfiltered catalogue for a beat after
	// the query changes; counting only simple tiles can mistake that stale view
	// for a match when the remaining tiles are variable products.
	const matched = await expect
		.poll(
			async () => {
				const filteredCount = await resultCount.textContent().catch(() => null);
				if (unfilteredCount === null || filteredCount === unfilteredCount) return 0;
				return (await tiles.count()) + (await variableTiles.count()) + (await rowButtons.count());
			},
			{
				timeout: 15_000,
				intervals: [250, 500, 1_000],
			}
		)
		.toBe(1)
		.then(() => true)
		.catch(() => false);

	if (!matched) {
		log.info(`[product] SKU "${sku}" not in this store — falling back to first catalogue product`);
		await search.clear();
		await page.waitForTimeout(1_000);
		return 'unavailable';
	}

	if (await variableTiles.count()) {
		log.info(`[product] SKU "${sku}" is variable — falling back to first catalogue product`);
		await search.clear();
		await page.waitForTimeout(1_000);
		return 'unavailable';
	}

	if (await tiles.count()) {
		await tiles.first().click();
	} else {
		await rowButtons.first().click();
	}

	const inCart = await becomesVisible(page.getByTestId('checkout-button'), 15_000);

	await search.clear();
	await page.waitForTimeout(1_000);

	if (!inCart) {
		log.info(`[product] SKU "${sku}" matched but never reached the cart`);
		return 'add_failed';
	}

	log.info(`[product] added dedicated SKU "${sku}" to the cart`);
	return 'added';
}

/**
 * The `/wcpos/...` REST route a URL addresses, in EITHER permalink spelling —
 * or null when it addresses no WCPOS route at all.
 *
 * A store answers the same route two ways: `/wp-json/wcpos/v2/<route>` where
 * pretty permalinks are on, and `?rest_route=/wcpos/v2/<route>` where they are
 * not. Which one the app sends is NOT a property of the store — it is decided
 * per session, at hydration: `testAuthorizationMethod` probes the path form
 * first, and any failure to answer (a saturated store aborting the probe is
 * enough) latches `use_rest_route_param` for the rest of that session, after
 * which EVERY request goes out in the plain spelling.
 *
 * So a waiter or a stub that matches only `/wp-json/...` does not fail when the
 * store is broken — it fails when the store is merely slow, having answered
 * every request 200. That is exactly how ten pro specs failed on 2026-08-24
 * (run 32745293277) with nothing but 200s in the store's access log. Match the
 * route, never one of its spellings.
 */
export function wcposRestRoute(url: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}

	// URLSearchParams decodes, so `%2Fwcpos%2Fv2%2Fvariations` and the raw
	// `/wcpos/v2/variations` both arrive here in the same shape.
	const queryRoute = parsed.searchParams.get('rest_route');
	if (queryRoute?.startsWith('/wcpos/')) {
		return queryRoute;
	}

	const pathRoute = parsed.pathname.match(/\/wp-json(\/wcpos\/.*)$/);
	return pathRoute ? pathRoute[1] : null;
}

/** Does this URL address exactly `route` (e.g. `/wcpos/v2/variations`)? See {@link wcposRestRoute}. */
export function isWcposRestRoute(url: string, route: string): boolean {
	return wcposRestRoute(url) === route;
}

export function isRouteTeardownError(error: unknown): boolean {
	if (!(error instanceof Error)) {
		return false;
	}

	return (
		error.message.includes('Target page, context or browser has been closed') ||
		error.message.includes('Response has been disposed') ||
		error.message.includes('Test ended')
	);
}

export async function waitForAuthEntry(page: Page): Promise<void> {
	for (let attempt = 1; attempt <= AUTH_ENTRY_ATTEMPTS; attempt++) {
		await page.goto('/', { waitUntil: 'commit' });
		try {
			await page.getByTestId('enter-demo-store-button').waitFor({
				state: 'visible',
				timeout: 60_000,
			});
			return;
		} catch (error) {
			if (attempt === AUTH_ENTRY_ATTEMPTS) {
				throw error;
			}

			console.log(
				`[auth] Deployment shell unavailable (attempt ${attempt}/${AUTH_ENTRY_ATTEMPTS}), retrying...`
			);
			await page.waitForTimeout(AUTH_ENTRY_RETRY_DELAY_MS * attempt);
		}
	}
}

export async function waitForOAuthCallback(page: Page, appOrigin: string): Promise<void> {
	const callback = page.waitForURL(
		(url) =>
			url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.origin === appOrigin,
		{ timeout: 60_000 }
	);
	const logPermissionFailure = page
		.waitForFunction(
			() => {
				const text = document.body?.innerText || '';
				return text.includes('/wp-content/uploads/wc-logs/') && text.includes('Permission denied');
			},
			undefined,
			{ timeout: 60_000 }
		)
		.then(() => {
			throw new Error(
				'WordPress cannot write to wp-content/uploads/wc-logs, so OAuth callback headers cannot be sent. Restore the dev server directory ownership/permissions and rerun E2E.'
			);
		});

	await Promise.race([callback, logPermissionFailure]);
}

/**
 * Get the store URL from the project config, with env var override.
 */
export function getStoreUrl(testInfo: TestInfo): string {
	// No `E2E_STORE_URL` override here: playwright.config already folds it into the
	// project's storeUrl. Applying it a second time let globalSetup stub and bootstrap
	// one origin while authenticateWithStore connected to another — and the second
	// stubStoreVersionForE2E call cannot correct it, because the context is already in
	// VERSION_STUBBED_CONTEXTS. The project's resolved URL is the single answer.
	const opts = testInfo.project.use as WcposTestOptions;
	return opts.storeUrl || 'https://dev-free.wcpos.com';
}

/**
 * Get the store variant from the project config.
 */
export function getStoreVariant(testInfo: TestInfo): StoreVariant {
	const opts = testInfo.project.use as WcposTestOptions;
	return opts.storeVariant || 'free';
}

export async function stubStoreVersionForE2E(
	context: BrowserContext,
	storeUrl: string,
	variant: StoreVariant
): Promise<void> {
	if (!STUB_WCPOS_VERSION_IN_E2E || VERSION_STUBBED_CONTEXTS.has(context)) {
		return;
	}

	VERSION_STUBBED_CONTEXTS.add(context);
	const storeOrigin = new URL(storeUrl).origin;
	await context.route('**/wp-json**', async (route) => {
		try {
			const url = new URL(route.request().url());
			if (
				url.origin !== storeOrigin ||
				url.pathname.replace(/\/+$/, '') !== '/wp-json' ||
				!url.searchParams.has('wcpos')
			) {
				await route.fallback();
				return;
			}

			const response = await route.fetch();
			let data: Record<string, unknown>;
			try {
				data = await response.json();
			} catch {
				// Not JSON (e.g. a transient wp-env error page). Pass the original
				// response through unstubbed so only this test sees the failure.
				console.warn(
					`[stubStoreVersionForE2E] Non-JSON response (status ${response.status()}) for ${route.request().url()}; passing through unstubbed.`
				);
				await route.fulfill({ response });
				return;
			}
			// The stub exists to mask the LICENCE per variant (one next-lane site
			// serves both) and to keep the app's version string in step with the
			// store's. It must never carry the app past its own minimum-plugin
			// gate: a store older than MINIMUM_WCPOS_PLUGIN_VERSION is one this
			// app refuses in production, so a run that reaches it is pointed at
			// the wrong lane's store (roadmap#277). Pass the real response through
			// and let the connect screen refuse it with the real reason, rather
			// than run the whole suite against a plugin generation the app does
			// not support and read the first feature it lacks as a bug.
			// A missing or non-string version is the same case: the endpoint answered
			// without the plugin's discovery payload, and painting the app version
			// onto it would fabricate a plugin the store did not report.
			const realVersion = typeof data.wcpos_version === 'string' ? data.wcpos_version : undefined;
			if (!isWcposPluginCompatible(realVersion)) {
				console.error(
					`[stubStoreVersionForE2E] ${storeOrigin} ${realVersion ? `runs woocommerce-pos ${realVersion}, below this app's minimum ${MINIMUM_WCPOS_PLUGIN_VERSION}` : 'reported no wcpos_version at all'}. Leaving the discovery response unstubbed so the app refuses the store with the real reason: this run is pointed at the wrong lane's store (see the lane routing in deploy.yml).`
				);
				await route.fulfill({ response });
				return;
			}
			await route.fulfill({
				response,
				json: {
					...data,
					wcpos_version: APP_PACKAGE_VERSION,
					wcpos_pro_version: variant === 'pro' ? APP_PACKAGE_VERSION : '',
					license: variant === 'pro' ? { key: 'e2e-pro-license' } : {},
				},
			});
		} catch (error) {
			if (isRouteTeardownError(error)) {
				return;
			}
			// Throwing from a route handler surfaces as an unhandled rejection and
			// kills the whole worker process (every test in the shard fails). Log
			// and let the request continue unstubbed instead.
			console.warn('[stubStoreVersionForE2E] Route handler failed; continuing unstubbed:', error);
			await route.fallback().catch(() => {});
		}
	});
}

/**
 * Determine whether the app has left the /connect flow and reached POS.
 *
 * We cannot rely on a single selector (`search-products`) because layout/state
 * can vary between environments and hydration timing. Route transition away from
 * /connect is the most stable signal, with UI markers as a fallback.
 */
async function hasReachedPos(page: Page, timeout = 0): Promise<boolean> {
	const onPosRoute = await page
		.waitForURL((url) => !url.pathname.startsWith('/connect'), { timeout })
		.then(() => true)
		.catch(() => false);

	if (onPosRoute) return true;

	const posMarkers = [
		page.getByTestId('search-products').first(),
		page.getByTestId('data-table-count').first(),
	];
	for (const marker of posMarkers) {
		// `becomesVisible`, not `isVisible({ timeout })`: the latter samples once and
		// ignores its timeout, so a marker still rendering would read as "missing".
		const visible = await becomesVisible(marker, 500);
		if (visible) return true;
	}

	return false;
}

export async function blockScriptRequests(route: import('@playwright/test').Route) {
	try {
		if (route.request().resourceType() === 'script') {
			await route.abort();
			return;
		}
		await route.fallback();
	} catch (error) {
		if (!isRouteTeardownError(error)) {
			throw error;
		}
	}
}

/**
 * Wait for RxDB to flush pending writes to OPFS after the cashier API response.
 *
 * The OPFS worker uses createSyncAccessHandle() internally and flushes
 * asynchronously. We cannot poll OPFS files from the main thread while the
 * worker holds exclusive access, so we use a fixed wait instead.
 *
 * Polling OPFS from the main thread would block while the worker holds its
 * exclusive access handle, so persistence is allowed a fixed flush window.
 */
async function waitForOPFSPersistence(page: Page): Promise<void> {
	await page.waitForTimeout(15_000);
}

/**
 * Authenticate the current page with the test store via OAuth.
 *
 * expo-auth-session opens a popup for OAuth and uses postMessage to
 * receive the callback URL. In Playwright, popups are blocked, so we:
 * 1. Intercept window.open to capture the auth URL
 * 2. Open it in a separate page and complete login
 * 3. Capture the callback redirect URL
 * 4. Send a postMessage to the main page to simulate the popup's callback
 *
 * After the cashier API validates the credentials and stores are written
 * to OPFS, we click the wp-user-button pill to trigger login() which sets
 * the session state. Unlike the old approach (writing directly to IndexedDB),
 * this works with the OPFS storage backend.
 */
/**
 * Wait until the app stops requesting catalogue records from the store.
 *
 * "First row visible" is not "catalogue synced": the initial sync keeps
 * paginating products/variations/customers long after the first row renders.
 * Snapshotting OPFS at that point exports a sliver, and every restored test
 * then finishes the remaining sync itself — measured 2026-08-18 as a flat
 * ~75-85s tax on ~130 tests (2.5 spec-hours/run) against the Luma-scale
 * stores. Network quiescence on the catalogue endpoints is the one signal
 * that works regardless of how the table windows its rows or which
 * collections the sync scheduler decides to walk.
 *
 * The cap is a safety valve: hitting it exports whatever has synced — the
 * pre-existing behavior — rather than failing setup.
 */
async function waitForCatalogueQuiescence(
	page: Page,
	{ quietMs = 10_000, capMs = 300_000 }: { quietMs?: number; capMs?: number } = {}
): Promise<void> {
	const settled = await waitForStoreQuiescence(page, {
		quietMs,
		capMs,
		matcher:
			/(\/wcpos\/v2\/|rest_route=(%2F|\/)wcpos(%2F|\/)v2(%2F|\/))(products|variations|customers)/,
		pollMs: 1_000,
	});
	if (!settled) {
		console.warn(
			`[auth] catalogue sync still active after ${capMs}ms; exporting a partial snapshot`
		);
	}
}

/** Any request to the store's WCPOS REST namespace, under either permalink style. */
export const STORE_REQUEST = /(\/wcpos\/v2\/|rest_route=(%2F|\/)wcpos(%2F|\/)v2(%2F|\/))/;

/**
 * Wait until no request matching `matcher` is in flight AND none has started or
 * finished for `quietMs`.
 *
 * Resolves `true` once quiet, `false` if `capMs` passes first (the caller decides
 * whether a still-busy store is a failure). A latency measurement that starts while
 * the boot-time pulls (orders, coupons, taxes, categories) are still draining reads
 * their contention, not the thing it measures: the require plane serves demand
 * serially, so a search typed into that window queues behind them.
 *
 * In-flight tracking matters: a pull slower than `quietMs` emits no `request` event
 * while it runs, so start-only counting would declare quiet under it. A request that
 * was already in flight when this attached never shows a start either, but its
 * finish does, and that finish resets the quiet timer.
 *
 * `idleMainThread` also requires no Long Task (> 50 ms, Chromium) on the page's main
 * thread for the same `quietMs`. On 2026-11-08 (run 42523563380) the boot pulls had
 * finished, then a CPU-bound boot phase kept the main thread busy through 6.5 s of
 * network silence; silence alone read that as settled and the measured search queued
 * behind the phase (settle-idle.unit.spec.ts).
 */
export async function waitForStoreQuiescence(
	page: Page,
	{
		quietMs = 1_500,
		capMs = 30_000,
		matcher = STORE_REQUEST,
		pollMs = 250,
		idleMainThread = false,
	}: {
		quietMs?: number;
		capMs?: number;
		matcher?: RegExp;
		pollMs?: number;
		idleMainThread?: boolean;
	} = {}
): Promise<boolean> {
	let lastActivity = Date.now();
	let inFlight = 0;
	const onRequest = (request: { url(): string }) => {
		if (!matcher.test(request.url())) return;
		inFlight += 1;
		lastActivity = Date.now();
	};
	const onSettled = (request: { url(): string }) => {
		if (!matcher.test(request.url())) return;
		inFlight = Math.max(0, inFlight - 1);
		lastActivity = Date.now();
	};
	page.on('request', onRequest);
	page.on('requestfinished', onSettled);
	page.on('requestfailed', onSettled);
	try {
		const start = Date.now();
		for (;;) {
			if (idleMainThread) {
				// A probe that cannot answer before the cap (a page stuck in one task) is busy too.
				let timer: ReturnType<typeof setTimeout> | undefined;
				const end = await Promise.race([
					readLastLongTaskEnd(page).catch(() => null),
					new Promise<null>((resolve) => {
						timer = setTimeout(() => resolve(null), Math.max(0, capMs - (Date.now() - start)));
					}),
				]).finally(() => clearTimeout(timer));
				lastActivity = end === null ? Date.now() : Math.max(lastActivity, end);
			}
			if (inFlight === 0 && Date.now() - lastActivity >= quietMs) return true;
			if (Date.now() - start >= capMs) return false;
			await page.waitForTimeout(pollMs);
		}
	} finally {
		page.off('request', onRequest);
		page.off('requestfinished', onSettled);
		page.off('requestfailed', onSettled);
	}
}

/**
 * Wall-clock end (epoch ms) of the page's latest Long Task, 0 when none yet, or `null`
 * when the observer was missing (first call, or the page navigated) and was installed
 * now; the caller counts `null` as activity. `takeRecords()` folds in entries whose
 * observer callback has not run yet, so a task that ended just before this probe counts.
 */
function readLastLongTaskEnd(page: Page): Promise<number | null> {
	return page.evaluate(() => {
		const g = globalThis as {
			__wcposE2eLastLongTaskEnd?: number;
			__wcposE2eLongTaskObserver?: PerformanceObserver;
		};
		const fold = (entries: PerformanceEntryList) => {
			for (const entry of entries) {
				const end = performance.timeOrigin + entry.startTime + entry.duration;
				g.__wcposE2eLastLongTaskEnd = Math.max(g.__wcposE2eLastLongTaskEnd ?? 0, end);
			}
		};
		if (typeof g.__wcposE2eLastLongTaskEnd === 'number' && g.__wcposE2eLongTaskObserver) {
			fold(g.__wcposE2eLongTaskObserver.takeRecords());
			return g.__wcposE2eLastLongTaskEnd;
		}
		g.__wcposE2eLastLongTaskEnd = 0;
		g.__wcposE2eLongTaskObserver = new PerformanceObserver((list) => fold(list.getEntries()));
		g.__wcposE2eLongTaskObserver.observe({ type: 'longtask', buffered: true });
		return null;
	});
}

const ENGINE_LEDGER_PREFIX = 'WCPOS_E2E_ENGINE ';

/** The engine's `cadence.start`, as the E2E ledger (`lib/e2e-engine-ledger.ts`) prints it. */
function isCadenceStartLine(text: string): boolean {
	if (!text.startsWith(ENGINE_LEDGER_PREFIX)) return false;
	try {
		return JSON.parse(text.slice(ENGINE_LEDGER_PREFIX.length)).type === 'cadence.start';
	} catch {
		return false;
	}
}

const cadenceStarts = new WeakMap<Page, Promise<void>>();

/**
 * Arm a per-page record of the engine's first `cadence.start`. Call before the app boots:
 * the line prints once, usually before a spec gets the page, and the app keeps no global
 * a spec could query for it afterwards.
 */
function recordCadenceStart(page: Page): void {
	cadenceStarts.set(
		page,
		new Promise<void>((resolve) => {
			const onConsole = (message: { text(): string }) => {
				if (!isCadenceStartLine(message.text())) return;
				page.off('console', onConsole);
				resolve();
			};
			page.on('console', onConsole);
		})
	);
}

type RequirePlaneRecord = {
	/** Open requirements by `requirementId`; the same id can be open twice (a lane re-required). */
	inFlight: Map<string, number>;
	cadenceStarted: boolean;
	/** When the in-flight set last became empty (epoch ms); the arm time until then. */
	emptySince: number;
	detach: () => void;
};

const requirePlanes = new WeakMap<Page, RequirePlaneRecord>();

/** Exactly one of these closes a `coverage.require.started` (sync-engine require-plane.ts). */
const REQUIRE_SETTLED = new Set([
	'coverage.require.outcome',
	'coverage.require.error',
	'coverage.require.stalled',
]);

/**
 * Arm a per-page record of the require plane's open requirements and of `cadence.start`,
 * read from the E2E ledger. Call before the app boots, beside `recordCadenceStart`; a
 * second call on the same page replaces the record and detaches the old listener.
 */
export function recordRequirePlane(page: Page): void {
	requirePlanes.get(page)?.detach();
	const onConsole = (message: { text(): string }) => {
		const text = message.text();
		if (!text.startsWith(ENGINE_LEDGER_PREFIX)) return;
		if (isCadenceStartLine(text)) {
			record.cadenceStarted = true;
			return;
		}
		let event: { type?: unknown; requirementId?: unknown };
		try {
			event = JSON.parse(text.slice(ENGINE_LEDGER_PREFIX.length));
		} catch {
			return;
		}
		if (typeof event.requirementId !== 'string' || typeof event.type !== 'string') return;
		const open = record.inFlight.get(event.requirementId) ?? 0;
		if (event.type === 'coverage.require.started') {
			record.inFlight.set(event.requirementId, open + 1);
		} else if (REQUIRE_SETTLED.has(event.type)) {
			if (open > 1) record.inFlight.set(event.requirementId, open - 1);
			else record.inFlight.delete(event.requirementId);
			if (record.inFlight.size === 0) record.emptySince = Date.now();
		}
	};
	const record: RequirePlaneRecord = {
		inFlight: new Map(),
		cadenceStarted: false,
		emptySince: Date.now(),
		detach: () => page.off('console', onConsole),
	};
	requirePlanes.set(page, record);
	page.on('console', onConsole);
}

/**
 * Wait until the require plane is idle: `cadence.start` has printed AND no requirement
 * has been in flight for 1 s straight. The hold covers the pump starting the next queued
 * requirement right after an outcome, and console events arriving late.
 *
 * #3799: product-category-filter armed its 45 s filtered-window wait while the plane was
 * still serving the startup sync on dev-free (run 45271928655, job 138052074713). The
 * plane is serial and never preempts, and the in-flight `orders-browse` requirement took
 * 48 s paging ~2,700 coupons, so the category request left after the window had closed.
 * `cadence.start` alone is not the condition: it printed mid-drain, 7 s into those 48 s.
 * Without the ledger (production bundle) this falls back to network silence plus an idle
 * main thread, as `waitForCadenceStart` does.
 */
export async function waitForRequirePlaneIdle(page: Page, timeout = 90_000): Promise<void> {
	const ledgerOn = await page
		.evaluate(
			() => (globalThis as { __wcposE2eEngineLedger?: true }).__wcposE2eEngineLedger === true
		)
		.catch(() => false);
	if (!ledgerOn) {
		console.log(
			'WCPOS_E2E require plane unavailable: no engine ledger in this bundle, waiting for network silence and an idle main thread instead'
		);
		expect(
			await waitForStoreQuiescence(page, { quietMs: 1_500, capMs: timeout, idleMainThread: true }),
			'store traffic or the main thread did not settle before the filtered window'
		).toBe(true);
		return;
	}
	const record = requirePlanes.get(page);
	if (!record) {
		throw new Error('recordRequirePlane was not armed before boot on this page');
	}
	const startedAt = Date.now();
	for (;;) {
		const idle =
			record.cadenceStarted &&
			record.inFlight.size === 0 &&
			Date.now() - record.emptySince >= 1_000;
		if (idle) return;
		if (Date.now() - startedAt >= timeout) break;
		await page.waitForTimeout(250);
	}
	const open = [...record.inFlight.keys()].join(', ') || 'none';
	expect(
		false,
		`require plane not idle within ${timeout} ms: cadence.start ${record.cadenceStarted ? 'seen' : 'not seen'}; in flight: ${open}`
	).toBe(true);
}

/**
 * Wait until the sync engine has drained its startup pulls and started change-signal
 * polling (`cadence.start`). Resolves at once when that already happened on this page.
 *
 * The require plane serves one request at a time and never preempts, so an interaction
 * measured before this point measures the queued startup sync, not the interaction.
 * Needs a bundle built with `EXPO_PUBLIC_WCPOS_E2E=1`; without it the ledger is silent.
 *
 * Both paths then also wait for 1.5 s of network silence AND an idle main thread (no
 * Long Task). On 2026-11-08 main's push runs read "settled" while a CPU-bound boot phase
 * after the pulls still held the main thread; network silence alone could not see it,
 * and the search typed into it waited behind the rest of the boot (#3298).
 */
export async function waitForCadenceStart(page: Page, timeout = 60_000): Promise<void> {
	const startedAt = Date.now();
	// A production bundle (the main-push E2E target, or a local `build:web`) carries no
	// ledger, so no line can come: fall back to network silence plus an idle main thread,
	// and say so (lib/e2e-engine-ledger.ts sets the marker when the ledger is on).
	// The fallback gets the SAME allowance as the ledger path (60 s), so a slow startup
	// drain reads the same on a production bundle as on a ledger one. On 2026-11-02 the
	// two paths disagreed: PR runs (ledger, 60 s) passed search-walk and search-latency,
	// main's push runs (production, 30 s cap) failed both every attempt on a lone run
	// (41536443936) — the drain was paging 4,068 coupons, 3,990 of them leaked E2E probes
	// (swept 2026-11-03; #3212 adds the sweep). Once drained, the steady state is the
	// change-signal cadence (tens of seconds between polls, cadence-controller.ts), so
	// 1.5 s of silence comes.
	const ledgerOn = await page
		.evaluate(
			() => (globalThis as { __wcposE2eEngineLedger?: true }).__wcposE2eEngineLedger === true
		)
		.catch(() => false);
	if (!ledgerOn) {
		console.log(
			'WCPOS_E2E cadence.start unavailable: no engine ledger in this bundle, waiting for network silence and an idle main thread instead'
		);
		expect(
			await waitForStoreQuiescence(page, { quietMs: 1_500, capMs: timeout, idleMainThread: true }),
			'store traffic or the main thread did not settle before the measured interaction'
		).toBe(true);
		return;
	}
	const started =
		cadenceStarts.get(page) ??
		page
			.waitForEvent('console', { predicate: (m) => isCadenceStartLine(m.text()), timeout })
			.then(() => undefined);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			started,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new Error(
								`no ${ENGINE_LEDGER_PREFIX}cadence.start within ${timeout} ms: the startup sync is still draining, or the bundle lacks EXPO_PUBLIC_WCPOS_E2E=1`
							)
						),
					timeout
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
	const capMs = Math.max(0, timeout - (Date.now() - startedAt));
	expect(
		await waitForStoreQuiescence(page, { quietMs: 1_500, capMs, idleMainThread: true }),
		`cadence.start came, but store traffic or the main thread did not settle within the remaining ${capMs} ms of ${timeout} ms`
	).toBe(true);
}

/**
 * The store row `authenticateWithStore` presses on the connect screen's picker:
 * the requested WooCommerce store, or the first offered when none is named.
 *
 * Addressed by the store rows' own testIDs, never by radio role: the users above the
 * stores are a radio group too (#2703), so "the first radio" is the cashier's row, and
 * pressing it re-selects the user and clears the store choice (store-pick.unit.spec.ts).
 */
export function storePickLocator(page: Page, storeId?: number | string): Locator {
	return storeId != null
		? page.getByTestId(`store-option-${storeId}`)
		: page.locator('[data-testid^="store-option-"]').first();
}

export async function authenticateWithStore(
	page: Page,
	testInfo: TestInfo,
	options: {
		waitForCatalogue?: boolean;
		/**
		 * Also wait for catalogue sync traffic to go quiet before returning.
		 * globalSetup turns this on so the OPFS snapshot it exports contains the
		 * FULL catalogue: waitForCatalogue alone returns at the first synced row,
		 * and a partial snapshot makes every restored test finish the remaining
		 * sync itself (~75s/test against a Luma-scale store, measured 2026-08-18).
		 */
		waitForFullCatalogue?: boolean;
		credentials?: { username: string; password: string };
		/**
		 * WooCommerce store id to open the POS against. Omit for "whichever store
		 * the picker lists first" — fine for specs that genuinely don't care, wrong
		 * for anything asserting tax behaviour, which depends entirely on WHICH
		 * store's rate set is in play.
		 */
		storeId?: number | string;
	} = {}
) {
	const { waitForCatalogue = true, waitForFullCatalogue = false, storeId } = options;
	let discoveredStoreIds: string[] = [];
	const storeUrl = getStoreUrl(testInfo);
	const context = page.context();
	await stubStoreVersionForE2E(context, storeUrl, getStoreVariant(testInfo));

	// Intercept window.open: capture the URL, return fake window to prevent
	// expo-auth-session from falling back to a page redirect.
	await page.addInitScript(() => {
		(window as any).__capturedAuthUrl = null;
		const origOpen = window.open;
		window.open = (url?: string | URL, ...args: any[]) => {
			if (url && url.toString().includes('wcpos')) {
				(window as any).__capturedAuthUrl = url.toString();
				return {
					closed: false,
					close: () => {},
					location: { href: '' },
				} as any;
			}
			return origOpen.call(window, url, ...args);
		};
	});

	console.log('[auth] Navigating to /');
	await waitForAuthEntry(page);
	console.log('[auth] Enter Demo Store button visible');

	// Type the store URL and connect
	if (await page.getByTestId('connect-another-store').isVisible())
		await page.getByTestId('connect-another-store').click();
	const urlInput = page.getByTestId('store-url-input');
	await urlInput.click();
	await urlInput.fill(storeUrl);
	await page.waitForTimeout(1_000);

	const connectButton = page.getByTestId('connect-store-button');
	await expect(connectButton).toBeEnabled({ timeout: 10_000 });
	await connectButton.click();
	console.log('[auth] Connect button clicked');

	// Wait for the store to be discovered
	await expect(page.getByTestId('logged-in-users-label')).toBeVisible({
		timeout: 60_000,
	});
	console.log('[auth] logged-in-users-label visible');

	// Click the + button to trigger OAuth
	const addUserButton = page.getByTestId('add-user-button');
	await addUserButton.click();
	console.log('[auth] Add user button clicked');

	// Wait for the auth URL to be captured
	let authUrl: string | null = null;
	for (let i = 0; i < 30; i++) {
		authUrl = await page.evaluate(() => (window as any).__capturedAuthUrl);
		if (authUrl) break;
		await page.waitForTimeout(1_000);
	}

	if (!authUrl) {
		throw new Error('Failed to capture OAuth URL from window.open');
	}
	console.log('[auth] Captured OAuth URL');

	// Get the localStorage handle for postMessage verification
	const handle = await page.evaluate(() =>
		window.localStorage.getItem('ExpoWebBrowserRedirectHandle')
	);
	console.log(`[auth] ExpoWebBrowserRedirectHandle: ${handle}`);

	// Open the auth URL in a new page and complete login
	const loginPage = await context.newPage();
	await loginPage.goto(authUrl);
	await loginPage.waitForLoadState('networkidle');

	// Fill in credentials
	const usernameInput = loginPage.locator('#user_login, #wcpos-user-login');
	const passwordInput = loginPage.locator('#user_pass, #wcpos-user-pass');

	// `becomesVisible` waits for the field to render — `isVisible({ timeout })`
	// ignores its timeout and would skip filling a slow-rendering login form.
	if (await becomesVisible(usernameInput.first(), 5_000)) {
		await usernameInput.first().fill(options.credentials?.username ?? E2E_USERNAME);
	}
	if (await becomesVisible(passwordInput.first(), 5_000)) {
		await passwordInput.first().fill(options.credentials?.password ?? E2E_PASSWORD);
	}

	// Submit login form
	const logInButton = loginPage.locator('#wp-submit, #wcpos-submit');
	await expect(logInButton.first()).toBeVisible({ timeout: 15_000 });
	await logInButton.first().click();

	// After login, the page redirects back with auth tokens.
	// Locally this goes to localhost; in CI it redirects to the Expo deployment URL.
	const appOrigin = new URL(page.url()).origin;
	await waitForOAuthCallback(loginPage, appOrigin);

	const callbackUrl = loginPage.url();
	// Log only the origin to avoid exposing tokens in CI logs
	console.log(`[auth] Callback received from: ${new URL(callbackUrl).origin}`);
	await loginPage.close();

	// The cashier validation API must complete before the user button works —
	// it populates stores in the local DB, which gives storeID to handleLogin.
	// Set up the response listener BEFORE sending postMessage so we don't miss it.
	const cashierApiPromise = page
		.waitForResponse((response) => response.url().includes('/cashier/') && response.ok(), {
			timeout: 60_000,
		})
		.catch(() => null);

	// Simulate the postMessage that the popup would normally send
	await page.evaluate(
		({ url, handle }) => {
			window.postMessage({ url, expoSender: handle }, window.location.origin);
		},
		{ url: callbackUrl, handle }
	);
	console.log('[auth] postMessage sent, waiting for cashier validation API...');

	// Wait for the cashier validation API to complete — this is what populates
	// the stores array that the user button needs to call login().
	const cashierResponse = await cashierApiPromise;
	if (cashierResponse) {
		const body = await cashierResponse.json().catch(() => null);
		const storeCount = Array.isArray(body?.stores) ? body.stores.length : 'N/A';
		console.log(
			`[auth] Cashier API completed: ${cashierResponse.status()} — stores: ${storeCount}, keys: ${body ? Object.keys(body).join(',') : 'null'}`
		);
		if (body?.stores) {
			console.log(`[auth] Stores data: ${JSON.stringify(body.stores).substring(0, 200)}`);
		}
	} else {
		console.log('[auth] Cashier API call not detected within timeout, proceeding anyway...');
	}

	// Give RxDB time to flush pending writes to OPFS after the cashier API response.
	await waitForOPFSPersistence(page);
	console.log(`[auth] Page URL after auth: ${page.url()}`);

	// The redesigned connect screen splits login into two steps:
	//   1. Click wp-user-button (ListItem) — selects the user, which mounts
	//      StoreSelect below with a RadioGroup of stores + an "Open POS" button.
	//      Single-store users have their store auto-selected; multi-store users
	//      pick a store-option-* row (handled below by storePickLocator).
	//   2. Click open-pos-button — this is what actually calls login() and
	//      transitions the router out of /connect.
	let loginSuccess = await hasReachedPos(page, 3_000);
	if (loginSuccess) {
		console.log('[auth] POS already visible after auth callback, skipping auth UI.');
	}

	const userButton = page.getByTestId('wp-user-button').first();
	const openPosButton = page.getByTestId('open-pos-button').first();
	for (let attempt = 1; attempt <= 5 && !loginSuccess; attempt++) {
		const reachedPosBeforeClick = await hasReachedPos(page, 1_000);
		if (reachedPosBeforeClick) {
			console.log('[auth] POS became visible before click, continuing...');
			loginSuccess = true;
			break;
		}

		// Step 1: select the wp-user (no-op if already selected/visible).
		const userButtonVisible = await becomesVisible(userButton, 5_000);
		if (!userButtonVisible) {
			console.log(`[auth] wp-user-button not visible (attempt ${attempt}), waiting for POS...`);
			const reachedPosWithoutClick = await hasReachedPos(page, 5_000);
			if (reachedPosWithoutClick) {
				loginSuccess = true;
				break;
			}
			continue;
		}

		console.log(`[auth] Clicking wp-user-button to select user (attempt ${attempt})...`);
		const userClicked = await userButton
			.click({ timeout: 5_000 })
			.then(() => true)
			.catch((error) => {
				console.log(
					`[auth] wp-user-button click failed (attempt ${attempt}): ${error instanceof Error ? error.message : String(error)}`
				);
				return false;
			});
		if (!userClicked) {
			continue;
		}

		// Step 2: wait for the Open POS button to become enabled. It is gated
		// on: stores resolved + store selected + user validation passed.
		// Single-store users have the store auto-selected; for multi-store
		// variants, pick the first store-option-* row to satisfy the store gate.
		const openPosVisible = await becomesVisible(openPosButton, 10_000);
		if (!openPosVisible) {
			console.log(`[auth] open-pos-button not visible (attempt ${attempt}), retrying...`);
			await page.waitForTimeout(2_000);
			continue;
		}

		// Record every store this user is offered, while the picker is still on
		// screen. globalSetup uses this to capture one auth state PER store, which
		// is what lets a spec target the store its assertions actually need
		// instead of accepting whichever one it is handed. Empty for single-store
		// users — the app auto-selects and never renders the picker.
		discoveredStoreIds = await page
			.locator('[data-testid^="store-option-"]')
			.evaluateAll((nodes) =>
				nodes
					.map((node) => node.getAttribute('data-testid')?.replace('store-option-', '') ?? '')
					.filter((id) => id !== '')
			)
			.catch(() => discoveredStoreIds);

		const openPosEnabled = await openPosButton.isEnabled({ timeout: 2_000 }).catch(() => false);
		if (!openPosEnabled) {
			// Multi-store: no auto-selection. Pick the REQUESTED store when the caller
			// named one, otherwise fall back to the first option.
			//
			// A spec that cares which store it runs against (the tax-parity ones do —
			// a single-rate store cannot exercise compound sequencing at all) must be
			// able to ask for one. Before `store-option-<id>` existed the only handle
			// was a localID hash, so "first" was the only reachable choice and tax
			// coverage was whatever the render order happened to give (see
			// woocommerce-pos#1548).
			const storeOption = storePickLocator(page, storeId);
			const hasOption = await becomesVisible(storeOption, storeId != null ? 10_000 : 2_000);
			if (hasOption) {
				console.log(
					storeId != null
						? `[auth] Selecting requested store ${storeId}...`
						: '[auth] Selecting the first store-option-* row...'
				);
				await storeOption.click().catch(() => null);
			} else if (storeId != null) {
				// An explicitly requested store that never appears is a broken
				// environment, not something to silently paper over by taking a
				// different store and reporting a pass for it.
				throw new Error(
					`[auth] requested store ${storeId} not offered to this user — available: ${(
						await page
							.locator('[data-testid^="store-option-"]')
							.evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-testid')))
					).join(', ')}`
				);
			} else {
				console.log(
					'[auth] open-pos-button still disabled and no store-option-* row found, waiting...'
				);
				await page.waitForTimeout(2_000);
				continue;
			}
		}

		// Wait for the enabled state to settle, then click Open POS.
		await expect(openPosButton).toBeEnabled({ timeout: 10_000 });
		console.log(`[auth] Clicking open-pos-button (attempt ${attempt})...`);
		const openClicked = await openPosButton
			.click({ timeout: 5_000 })
			.then(() => true)
			.catch((error) => {
				console.log(
					`[auth] open-pos-button click failed (attempt ${attempt}): ${error instanceof Error ? error.message : String(error)}`
				);
				return false;
			});
		if (!openClicked) {
			continue;
		}

		const reachedPos = await hasReachedPos(page, 15_000);
		if (reachedPos) {
			loginSuccess = true;
			break;
		}

		console.log(`[auth] Login attempt ${attempt} did not reach POS, retrying...`);
		await page.waitForTimeout(2_000);
	}

	if (!loginSuccess) {
		throw new Error('Failed to reach POS during auth bootstrap (wp-user-button/open-pos-button)');
	}

	// Wait for products to sync (use testID to avoid locale-dependent text).
	// The cold-start profile (e2e/cold-start.ts) keeps the catalogue empty on
	// purpose, so it opts out of this wait rather than burning its timeout.
	if (waitForCatalogue) {
		// The LOCAL count, not the footer sentence — "Showing 0 of 27" matches a
		// bare /[1-9]/ on the server total and passed this assertion with an
		// empty grid, which is why globalSetup did not abort on 2026-08-19.
		const countMarker = page.getByTestId(LOADED_COUNT_TEST_ID);
		const startedAtMs = Date.now();
		try {
			await expect(countMarker).toHaveText(LOADED_COUNT_READY, { timeout: 120_000 });
		} catch (error) {
			// Throw the ACTIONABLE message, not Playwright's generic matcher error —
			// this is the run-level verdict (globalSetup runs this path before any
			// test), so it is the one line a CI reader will see first. The matcher
			// error is preserved as `cause` rather than discarded.
			throw new Error(
				catalogueUnavailableMessage({
					countText: await countMarker
						.textContent({ timeout: DIAGNOSTIC_READ_TIMEOUT_MS })
						.catch(() => null),
					elapsedMs: Date.now() - startedAtMs,
				}),
				{ cause: error }
			);
		}
		if (waitForFullCatalogue) {
			await waitForCatalogueQuiescence(page);
		}
	} else {
		await expect(page.getByTestId('search-products')).toBeVisible({ timeout: 120_000 });
	}
	// Persist the inline alternative in the auth snapshot, after catalogue readiness. And the
	// product grid: a till that never chose browses by categories, and every spec that reads
	// the grid at the root (tiles, headers, scroll, the cold profile's `no-data-message`) wants
	// All products. Set here, in the one path every authenticated page takes — a snapshot's
	// export, a lazy per-test login, a snapshot that would not restore — not only on export.
	if (await becomesVisible(page.getByTestId('products-settings-button'), 5_000)) {
		await setVariationsStyle(page, 'inline');
		await setBrowseBy(page, 'all');
	}
	await waitForOPFSPersistence(page);

	return { storeIds: discoveredStoreIds };
}

/**
 * Navigate to a drawer page by its stable, language-agnostic test ID.
 */
export async function navigateToPage(
	page: Page,
	route:
		| 'pos'
		| 'products'
		| 'orders'
		| 'coupons'
		| 'customers'
		| 'reports'
		| 'health'
		| 'settings'
		| 'support'
) {
	const drawerItem = page.getByTestId(`drawer-item-${route}`);
	await expect(drawerItem).toBeVisible({ timeout: 10_000 });
	await drawerItem.click();
	await page.waitForTimeout(2_000);
}

/**
 * Pin THIS device's app language to English through the General settings combobox,
 * then return to POS. `locale` is server-owned but app-editable: the edit stays in the
 * local database and never syncs, so the store's own language is never changed.
 * Only for specs whose referent is a status sentence with no value-bearing testID.
 */
export async function pinAppLanguageToEnglish(page: Page): Promise<void> {
	await navigateToPage(page, 'settings');
	await expect(page.getByTestId('screen-settings-general')).toBeVisible({ timeout: 10_000 });
	await selectEnglishLanguage(page);
	await navigateToPage(page, 'pos');
	await expect(page.getByTestId('search-products')).toBeVisible({ timeout: 15_000 });
}

/** Choose English in the language combobox of the open General settings screen. */
export async function selectEnglishLanguage(page: Page): Promise<void> {
	await page.getByTestId('language-select').click();
	const combobox = page.getByTestId('language-select-content');
	await expect(combobox).toBeVisible({ timeout: 10_000 });
	await page.getByTestId('combobox-search').fill('en_US');
	const option = combobox.getByTestId('language-select-option-en_US');
	await expect(option).toBeVisible({ timeout: 10_000 });
	await option.click();
	await expect(combobox).toBeHidden({ timeout: 10_000 });
}

export interface HydrateAuthenticatedPageOptions {
	/** Saved-state basename under e2e/.auth-state (default: the store variant). */
	stateName?: string;
	/**
	 * Store to open when no saved state exists and the OAuth fallback runs.
	 * Without it the fallback would silently authenticate into a DIFFERENT store
	 * than the test asked for and report a pass for it.
	 */
	storeId?: string;
	/**
	 * Skip the saved state and sign in fresh. A saved state belongs to the store it was captured
	 * on and carries no store tag, so a spec whose store can be overridden must not restore it.
	 */
	ignoreSavedState?: boolean;
	/**
	 * Wait for a product marker once the app boots. The cold-start profile
	 * turns this off — its catalogue is empty by design.
	 */
	waitForCatalogue?: boolean;
	/**
	 * Runs before the page loads anything — the hook the cold-start profile
	 * uses to install its bulk-sync route stubs.
	 */
	beforeBoot?: (page: Page) => Promise<void>;
}

/**
 * Extended test fixture that provides an authenticated POS page.
 *
 * Instead of running the full OAuth flow per test, restores OPFS state
 * (+ localStorage) that was exported during globalSetup. This takes ~5s
 * instead of ~2-5 minutes per test.
 *
 * How it works:
 *   1. Block all JS so the OPFS worker never starts.
 *   2. Navigate to the origin so OPFS is scoped correctly.
 *   3. Restore OPFS files from the on-disk snapshot — no worker is running
 *      so there are no exclusive createSyncAccessHandle locks to contend with.
 *   4. Restore localStorage.
 *   5. Unblock JS and reload — the app starts fresh, the OPFS worker reads
 *      the restored files, and the app hydrates the saved session.
 *
 * Falls back to the full OAuth flow if no saved state exists (e.g. when
 * running individual tests locally without globalSetup).
 */
export async function hydrateAuthenticatedPage(
	page: Page,
	testInfo: TestInfo,
	options: HydrateAuthenticatedPageOptions = {}
): Promise<void> {
	const { waitForCatalogue = true, beforeBoot } = options;
	// Before anything boots, so a spec can wait on a cadence.start that already printed.
	recordCadenceStart(page);
	recordRequirePlane(page);
	observeRegisterDirectory(page);
	const variant = getStoreVariant(testInfo);
	const cashierAuth = getE2ECashierAuth(variant, currentShardIndex(testInfo.config));
	await stubStoreVersionForE2E(page.context(), getStoreUrl(testInfo), variant);
	if (beforeBoot) await beforeBoot(page);
	const stateName = cashierAuthStateName(options.stateName ?? variant, cashierAuth);
	const statePath = path.join(__dirname, '.auth-state', `${stateName}.json`);

	let state: SavedAuthState | null = null;
	if (!options.ignoreSavedState && fs.existsSync(statePath)) {
		try {
			state = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
		} catch (e) {
			console.warn(`[posPage] Failed to parse saved state, falling back to OAuth:`, e);
		}
	}

	if (state) {
		try {
			// Block JavaScript so the OPFS worker never starts — createSyncAccessHandle
			// grants exclusive access, so we must restore files before any worker runs.
			await page.route('**/*', blockScriptRequests);
			await page.goto('/', { waitUntil: 'commit' });

			// Restore OPFS and localStorage while JS is blocked (no worker running).
			// Every test is a copy of the login's database, register document (till id +
			// sale counters) included; restored as a clone, each re-mints its own till
			// before it sells, or Store health on the dev stores would list one
			// "duplicate counter" row per CI run.
			await restoreOPFS(page, state.opfs);
			await restoreLocalStorageAsClone(page, state.localStorage);

			// Unblock JS and reload so the app picks up the restored OPFS state
			await page.unroute('**/*', blockScriptRequests);
			await page.reload({ waitUntil: 'commit' });

			// App should skip auth and go straight to POS. The product catalog can be
			// empty or still syncing, so the search UI is the readiness marker. If a
			// product marker appears quickly, wait for it to settle without making an
			// empty catalog fail authentication bootstrap. Give product-backed tests a
			// chance to start after the initial sync, but do not make auth depend on it.
			await expect(page.getByTestId('search-products')).toBeVisible({
				timeout: 60_000,
			});
			const appError = page
				.locator('[data-testid="error-boundary-fallback"], [data-testid="error-boundary-screen"]')
				.first();
			// Intentional one-shot: `search-products` is already visible above, so if the
			// restored state faulted the error boundary has already rendered. A waiting
			// check would add its full timeout to every happy-path hydration for a
			// belt-and-suspenders guard, so we sample once. (`isVisible`'s `timeout` is a
			// no-op regardless.)
			if (await appError.isVisible().catch(() => false)) {
				throw new Error('Saved auth state restored into an app error; falling back to OAuth.');
			}
			if (waitForCatalogue) {
				// Readiness is `data-table-count` going non-zero — the SAME signal the
				// OAuth path below already asserts on. The previous tile-shaped marker
				// could drift from it (it missed variable-product tiles and burned its
				// whole timeout on a Luma catalogue) and, worse, its failure was
				// swallowed: see catalogue-readiness.ts for what that cost.
				const countMarker = page.getByTestId(LOADED_COUNT_TEST_ID);
				const startedAtMs = Date.now();
				try {
					await expect(countMarker).toHaveText(LOADED_COUNT_READY, {
						timeout: CATALOGUE_READY_TIMEOUT_MS,
					});
				} catch {
					// Never swallowed: falling through to OAuth is fine, silently paying
					// the timeout on every test is not.
					throw new Error(
						catalogueUnavailableMessage({
							countText: await countMarker
								.textContent({ timeout: DIAGNOSTIC_READ_TIMEOUT_MS })
								.catch(() => null),
							elapsedMs: Date.now() - startedAtMs,
						})
					);
				}
			}
		} catch (e) {
			// Ensure the JS-blocking route is removed so the fallback can load scripts
			await page.unroute('**/*', blockScriptRequests).catch(() => {});
			console.warn('[posPage] Saved state invalid/expired; falling back to OAuth.', e);

			// The OPFS worker is running and holds exclusive createSyncAccessHandle()
			// locks. Block JS and reload to terminate it before clearing state.
			await page.route('**/*', blockScriptRequests);
			await page.reload({ waitUntil: 'commit' });

			// Clear all persisted state so authenticateWithStore sees first-launch
			await page
				.evaluate(async () => {
					// Clear localStorage first — it's synchronous and must happen even
					// if OPFS cleanup throws (stale auth keys block the fallback).
					localStorage.clear();
					const root = await navigator.storage.getDirectory();
					const errors: string[] = [];
					// @ts-expect-error — FileSystemDirectoryHandle.entries() async iterable not typed in lib.dom
					for await (const [name] of root.entries()) {
						try {
							await root.removeEntry(name, { recursive: true });
						} catch (err) {
							errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
						}
					}
					if (errors.length) {
						throw new Error(`Failed to remove OPFS entries: ${errors.join('; ')}`);
					}
				})
				.catch((err) => {
					console.warn('[posPage] Failed to clear OPFS/localStorage:', err);
				});

			// Unblock JS before re-authenticating
			await page.unroute('**/*', blockScriptRequests).catch(() => {});
			// Re-arm: a cadence.start from the abandoned restored boot is not this session's.
			recordCadenceStart(page);
			recordRequirePlane(page);
			await authenticateWithStore(page, testInfo, {
				waitForCatalogue,
				credentials: cashierAuth ?? undefined,
				storeId: options.storeId,
			});
		}
	} else {
		// No saved state — full OAuth. For a store-targeted run this is the normal
		// path, not an error: globalSetup captures ONLY the default store's state,
		// so the extra logins are paid lazily by the one shard that actually runs a
		// store-targeted test rather than eagerly by all six.
		await authenticateWithStore(page, testInfo, {
			waitForCatalogue,
			credentials: cashierAuth ?? undefined,
			storeId: options.storeId,
		});
	}
}

/**
 * The stores globalSetup found for this variant, in picker order.
 *
 * Empty when globalSetup has not run (a single spec run locally) or the user has
 * one store — callers must treat "no list" as "cannot parameterize", not as an
 * assertion about the environment.
 */
export function listStoreIds(variant: StoreVariant = 'pro'): string[] {
	const listPath = path.join(__dirname, '.auth-state', `stores-${variant}.json`);
	if (!fs.existsSync(listPath)) return [];
	try {
		const parsed = JSON.parse(fs.readFileSync(listPath, 'utf-8')) as { storeIds?: string[] };
		return Array.isArray(parsed.storeIds) ? parsed.storeIds : [];
	} catch {
		return [];
	}
}

/**
 * The store id a variant may open. Specs that build their describes from `listStoreIds('pro')` at
 * module scope (the coupon specs) run on the free project too, with pro store ids that dev-free
 * does not have: the store pick then throws "requested store … not offered" whenever Open POS is
 * still disabled after 2 s. Only the pro project takes a target store.
 */
export function storeIdForVariant(
	variant: StoreVariant,
	targetStoreId: string | null
): string | null {
	return variant === 'pro' ? targetStoreId : null;
}

export const authenticatedTest = base.extend<{
	quarantineGate: void;
	posPage: Page;
	storeAuthorization: () => StoreAuthorization | null;
	/**
	 * WooCommerce store id to open the POS against, via `test.use({ targetStoreId })`.
	 *
	 * Null means "whichever store globalSetup's default bootstrap opened". Set it
	 * in any spec whose assertions depend on WHICH store is in play — tax parity
	 * above all, since a single-rate store cannot exercise compound sequencing and
	 * will pass the same assertions without testing them (woocommerce-pos#1548).
	 * Requires globalSetup to have captured that store's state; see `listStoreIds`.
	 */
	targetStoreId: string | null;
	/** Sign in fresh via OAuth instead of restoring the saved state (`ignoreSavedState`). */
	freshLogin: boolean;
}>({
	quarantineGate,
	targetStoreId: [null, { option: true }],
	freshLogin: [false, { option: true }],
	storeAuthorization: async ({ page }, use) => {
		// eslint-disable-next-line react-hooks/rules-of-hooks -- Playwright fixture API, not a React hook
		await use(captureStoreAuthorization(page));
	},
	posPage: async (
		{ page, storeAuthorization, request, targetStoreId, freshLogin },
		use,
		testInfo
	) => {
		// `storeAuthorization` is a declared dependency so its request listener is
		// attached before the app boots and sends its first authenticated request.
		storeAuthorization();
		// Record the server id of every order this spec pushes, so teardown can
		// finalize the ones left as lingering pos-open carts.
		const orderCapture = captureCreatedOrderIds(page);
		const variant = getStoreVariant(testInfo);
		const storeId = storeIdForVariant(variant, targetStoreId);
		await hydrateAuthenticatedPage(page, testInfo, {
			stateName: storeId ? `${variant}-store-${storeId}` : undefined,
			storeId: storeId ?? undefined,
			ignoreSavedState: freshLogin,
		});

		// Layout-drift pin (#1106): every POS interaction scopes under screen-pos,
		// and its absence fails as opaque 30s tile timeouts spec-by-spec. Assert it
		// once, here, so a layout/testID rename fails instantly with a clear cause.
		// Both POS layouts must carry it: (tabs)/_layout.tsx AND (pos)/(columns)/index.tsx.
		await expect(
			page.getByTestId('screen-pos').filter({ visible: true }).first(),
			'testID="screen-pos" is missing from the rendered POS layout — see #1106'
		).toBeVisible({ timeout: 30_000 });
		// A store with several registers asks an unbound device which one it is at: answer with the
		// suite's, so the spec lands on a bound device as on a one-register store. No session opens.
		await pickSuiteRegisterIfShown(page);

		try {
			// eslint-disable-next-line react-hooks/rules-of-hooks -- Playwright fixture API, not a React hook
			await use(page);
		} finally {
			// Best-effort: transition any still-open carts this spec created to a
			// terminal status (cancelled) so they don't pile up on the shared dev
			// store. Reuses the app's own credentials/transport — but RESOLVED, not
			// taken on trust: the captured value is the last credential the app was
			// seen sending, and on a restored session that is routinely an expired
			// token. Replaying it makes every finalize 401 and the carts pile up
			// anyway, silently, because teardown swallows its failures. This must
			// never fail the test — finalizeCreatedOrders swallows all errors, but
			// we guard the settle()+resolve+call as well (route-handler-never-rethrow, #997).
			try {
				await orderCapture.settle();
				// Most authenticated specs create no orders at all. `finalizeCreatedOrders`
				// already returns immediately on an empty set, but an awaited argument is
				// evaluated BEFORE it can — so without this guard every such teardown would
				// pay a REST round trip, or a whole credential ladder during a stale-auth
				// incident, against stores that are deliberately concurrency-limited.
				if (orderCapture.createdOrderIds.size > 0) {
					await finalizeCreatedOrders(
						request,
						getStoreUrl(testInfo),
						orderCapture.createdOrderIds,
						await resolveProbeOptions(request, getStoreUrl(testInfo), storeAuthorization, {
							route: '/wcpos/v1/orders',
							timeoutMs: TEARDOWN_CREDENTIAL_TIMEOUT_MS,
						}),
						{ trash: (ids) => trashOrdersAsWriter(request, getStoreUrl(testInfo), ids) }
					);
				}
			} catch (error) {
				log.warn(
					`[order-cleanup] teardown failed: ${error instanceof Error ? error.message : String(error)}`
				);
			}
		}
	},
});
