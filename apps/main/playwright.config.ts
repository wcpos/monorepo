import { defineConfig, devices } from '@playwright/test';

process.env.E2E_RUN_ID ??= process.env.GITHUB_RUN_ID ?? `local-${process.pid}`;

/**
 * Custom test options passed to each project.
 */
export type StoreVariant = 'free' | 'pro';

export interface WcposTestOptions {
	storeVariant: StoreVariant;
	storeUrl: string;
	/** Cold-start profile: thin local catalogue, bulk sync starved (#991). */
	coldStart?: boolean;
}

/**
 * Lane → store. The lane owns this decision and passes it in; nothing here may
 * invent a store.
 *
 * A store URL is NEVER defaulted in CI. `E2E_STORE_URL_PRO` used to fall back to
 * dev-next, and since the workflow never set it, the whole main lane silently
 * gated 1.9.x client code against the 1.10 store for weeks, while dev-free
 * coverage vanished because its own default was the empty string. A wrong store
 * answers every request happily, so this surfaces as unrelated flaky specs
 * rather than as a configuration error — hence, fail loudly instead.
 *
 * Allowed stores per lane (owner ruling, 2026-08-18):
 * - main → dev-free (free) + dev-pro (pro), and NOTHING else.
 * - next → dev-next only. One site runs the next branch of BOTH plugins, so it
 *   serves both variants: the free projects point at it too and take the free
 *   path because `stubStoreVersionForE2E` masks the licence per variant (it
 *   already does this on every lane — see fixtures.ts).
 */
const LOCAL_DEFAULT_PRO_STORE_URL = 'https://dev-pro.wcpos.com';

/**
 * `E2E_STORE_URL` points BOTH variants at one store (e2e-native.yml). Resolved
 * here so this module is the single resolver — fixtures used to apply it again
 * downstream, which let a run bootstrap against one origin and connect to another.
 */
function configuredStoreUrl(envValue: string | undefined): string {
	return (envValue || process.env.E2E_STORE_URL || '').trim();
}

/**
 * The free matrix runs ONLY when a free store is named.
 *
 * This is a declaration, not a guess. Playwright's `FullConfig.projects` is the
 * full configured list even under `--project=` (verified 2026-08-18), so
 * globalSetup cannot ask which projects were selected — an earlier attempt to
 * infer it made a pro-only run demand and bootstrap a free store it never opens,
 * which is exactly what breaks the cold-start workflow.
 *
 * Naming the store is therefore what turns the variant on: a run that wants free
 * coverage says so, and one that does not (cold-start; a local pro-only run) pays
 * nothing for it. The risk this reopens — a lane silently losing free coverage,
 * which is how dev-free vanished for weeks — is closed where it belongs, by a
 * contract test pinning deploy.yml's store per lane: main names both, next names
 * pro only (owner ruling 2026-10-19), so an empty free store there is deliberate.
 */
export const FREE_STORE_URL = configuredStoreUrl(process.env.E2E_STORE_URL_FREE);
export const PRO_STORE_URL =
	configuredStoreUrl(process.env.E2E_STORE_URL_PRO) ||
	// Local runs default to the stable trunk's pro store; CI must name it (below).
	(process.env.CI ? '' : LOCAL_DEFAULT_PRO_STORE_URL);

/**
 * Fail a CI run whose lane never named its stores.
 *
 * Deliberately NOT enforced while this module loads: the config is imported by
 * unit tests and by the sibling one-off configs, none of which touch a store, and
 * a module-load throw would fail them for a rule that does not apply. globalSetup
 * is the honest seam — it runs only when a real E2E run is about to authenticate.
 */
export function assertLaneStoresConfigured(): void {
	if (!process.env.CI) return;
	if (PRO_STORE_URL) return;
	throw new Error(
		'E2E_STORE_URL_PRO is not set. Every lane runs the pro matrix, so the workflow ' +
			'must name its store (main → dev-pro, next → dev-next); the config will not ' +
			'guess one. An EMPTY value in CI usually means the run belongs to neither ' +
			'trunk (a PR based on a feature branch, or a dispatch without the lane input): ' +
			'retarget it or name the lane. The free matrix is opt-in: name E2E_STORE_URL_FREE to run it.'
	);
}
const FREE_PROJECT_ENABLED = FREE_STORE_URL.length > 0;

// Cold-start profile (#991): a thin-local-DB variant that runs only the
// `*.cold.spec.ts` subset. Opt-in — it needs a second OAuth bootstrap in
// globalSetup. Keep this check in sync with COLD_START_ENABLED in
// e2e/cold-start.ts (the config must not import the test fixtures).
const COLD_START_ENABLED = /^(1|true)$/i.test(process.env.E2E_COLD_START || '');
const COLD_SPEC = /\.cold\.spec\.ts$/;
const LIVE_SPEC = /\.live\.spec\.ts$/;
// The e2e job's timeout-minutes is 60; stopping Playwright at 50 leaves setup and teardown room so it can write the blob, html and json reports before GitHub kills the job (#2253: every shard was cut off at 60 min and uploaded nothing).
const CI_GLOBAL_TIMEOUT_MS = 50 * 60 * 1000;

/**
 * Playwright configuration for WCPOS E2E tests
 *
 * Run tests against:
 * - Local dev server: npx playwright test
 * - Preview deployment: BASE_URL=https://preview-xxx.expo.app npx playwright test
 * - Production: BASE_URL=https://wcpos.expo.app npx playwright test
 *
 * Run a single variant:
 * - npx playwright test --project=free-authenticated
 * - npx playwright test --project=pro-authenticated
 */
export default defineConfig<WcposTestOptions>({
	globalSetup: './e2e/global-setup.ts',
	testDir: './e2e',
	// Frame budgets run alone, without competing suites (playwright.search-performance.config.ts).
	testIgnore: /\.perf\.spec\.ts$/,
	fullyParallel: true,
	forbidOnly: !!process.env.CI,
	// One retry on next: run 36682500606 had ~60 hard-failing specs x 3 attempts
	// capping 4 of 6 shards at the 50-min globalTimeout, and next is where #2284's
	// reds live. main keeps 2, because that is its release gate.
	retries: process.env.CI ? (process.env.E2E_LANE === 'next' ? 1 : 2) : 0,
	// Total store load is runs x shards x workers. With 4 shards and a deep PR
	// queue, 4 workers/shard put ~100 concurrent browser sessions on one dev
	// store and saturated its PHP pool (2026-08-19: every main-lane gate failed
	// at global-setup while the store timed out). The dev stores are deliberately
	// sized like a normal shop, so CI is what gives — 2 workers/shard keeps the
	// shard parallelism that makes runs fast while halving the concurrent load.
	// Override with E2E_WORKERS for a deliberate experiment.
	workers: process.env.E2E_WORKERS ? Number(process.env.E2E_WORKERS) : process.env.CI ? 2 : 1,
	reporter: process.env.CI
		? [
				// Must stay first because the following reporters read the text it rewrites.
				['./e2e/request-text-reporter.ts'],
				['github'],
				['list'],
				['html', { open: 'never' }],
				['json', { outputFile: 'test-results.json' }],
				['blob'],
			]
		: 'html',
	timeout: 180_000,
	globalTimeout: process.env.CI ? CI_GLOBAL_TIMEOUT_MS : undefined,

	use: {
		baseURL: process.env.BASE_URL || 'http://localhost:8081',
		// CI test reports carry no traces; a local retry still records one.
		trace: process.env.CI ? 'off' : 'on-first-retry',
		screenshot: 'only-on-failure',
		video: 'retain-on-failure',
	},

	projects: [
		// Free store — only when an explicit free next-train target exists (see above).
		...(FREE_PROJECT_ENABLED
			? [
					{
						name: 'free-unauthenticated',
						testMatch: [
							/auth\.spec\.ts/,
							/rest-route-transport\.spec\.ts/,
							/host-blocked-errors\.spec\.ts/,
						],
						use: {
							...devices['Desktop Chrome'],
							storeVariant: 'free' as const,
							storeUrl: FREE_STORE_URL,
						},
					},
					{
						name: 'free-authenticated',
						testIgnore: [
							/auth\.spec\.ts/,
							/rest-route-transport\.spec\.ts/,
							/host-blocked-errors\.spec\.ts/,
							// Pro-only end to end: every test skips on Free, but only AFTER the
							// posPage fixture has hydrated a context (three hydrations per shard
							// for three skips, run 33617749219). Exclude at collection instead.
							/server-created-visibility\.spec\.ts/,
							/checkout-tender\.spec\.ts/,
							/checkout-device\.spec\.ts/,
							// Their fixtures mint a probe coupon before the body's free skip.
							/pos-coupon-apply\.spec\.ts/,
							/pos-coupon-checkout\.spec\.ts/,
							/\.perf\.spec\.ts$/,
							COLD_SPEC,
							LIVE_SPEC,
						],
						use: {
							...devices['Desktop Chrome'],
							storeVariant: 'free' as const,
							storeUrl: FREE_STORE_URL,
						},
					},
					{
						name: 'free-hostile',
						testMatch: /hostile-headers\.ts/,
						use: {
							...devices['Desktop Chrome'],
							storeVariant: 'free' as const,
							storeUrl: FREE_STORE_URL,
						},
					},
				]
			: []),
		// Pro store
		{
			name: 'pro-unauthenticated',
			testMatch: /auth\.spec\.ts/,
			use: {
				...devices['Desktop Chrome'],
				storeVariant: 'pro',
				storeUrl: PRO_STORE_URL,
			},
		},
		{
			name: 'pro-authenticated',
			testIgnore: [
				/auth\.spec\.ts/,
				/rest-route-transport\.spec\.ts/,
				/host-blocked-errors\.spec\.ts/,
				/\.perf\.spec\.ts$/,
				COLD_SPEC,
				LIVE_SPEC,
			],
			use: {
				...devices['Desktop Chrome'],
				storeVariant: 'pro',
				storeUrl: PRO_STORE_URL,
			},
		},
		// Cold start: thin local catalogue (#991). Runs the `*.cold.spec.ts`
		// subset only — see e2e/cold-start.ts for the mechanism.
		...(COLD_START_ENABLED
			? [
					{
						name: 'pro-cold-start',
						testMatch: COLD_SPEC,
						use: {
							...devices['Desktop Chrome'],
							storeVariant: 'pro' as const,
							storeUrl: PRO_STORE_URL,
							coldStart: true,
						},
					},
				]
			: []),
	],

	/* Build and serve web app locally before tests (only when not testing against deployed URL) */
	webServer: process.env.BASE_URL
		? undefined
		: {
				command: 'pnpm run build:web && npx --no-install serve web-build -p 8081 -s',
				url: 'http://localhost:8081',
				reuseExistingServer: !process.env.CI,
				// This budget covers a full cold `build:web`, not just `serve`
				// coming up. On a warm CI runner that export takes ~120 s, so the
				// old 180 s left ~60 s of headroom and the cold-start nightly blew
				// through it on 2026-08-22 when GitHub's cache service was
				// answering 400 and every cache missed. A stuck build is still
				// bounded by the job's own timeout-minutes.
				timeout: 7 * 60 * 1000,
			},
});
