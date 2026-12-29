import {
	type APIRequestContext,
	expect,
	type Locator,
	type Page,
	request as playwrightRequest,
	type WorkerInfo,
} from '@playwright/test';

import { log } from '@wcpos/utils/logger';

import { authenticatedTest, ensureRegisterOpen, tryAddProductBySku } from './fixtures';
import {
	createRunPrivateProduct,
	createVariationMatrixProduct,
	deleteSearchProbe,
	productWriterAuthorization,
	productWriterCredentialsConfigured,
	renewProductWriterIfExpiring,
	type RunPrivateProductProbe,
	searchAndWaitForServer,
	type SearchProbe,
	sweepOrphanedProductProbes,
	type VariationMatrixProbe,
	type WriterAuthorization,
} from './search-probe';

import type { WcposTestOptions } from '../playwright.config';

type ProductProbeWorkerFixtures = {
	productProbeRequest: APIRequestContext;
	productWriter: WriterAuthorization | null;
};

type ProductWriterRenewalFixtures = { productWriterRenewal: void };

type SimpleProductProbeWorkerFixtures = {
	runPrivateSimpleProducts: SearchProbe[] | null;
};

type VariableProductProbeWorkerFixtures = {
	runPrivateVariableProduct: SearchProbe | null;
};

type VariationMatrixWorkerFixtures = {
	runPrivateVariationMatrix: VariationMatrixProbe | null;
};

// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- no new test-scoped fixtures.
type ProductProbeTestFixtures = {};

const simpleProbesByPage = new WeakMap<Page, SearchProbe[] | null>();
const variableProbeByPage = new WeakMap<Page, RunPrivateProductProbe | null>();
const matrixProbeByPage = new WeakMap<Page, VariationMatrixProbe | null>();

export function workerStoreUrl(workerInfo: WorkerInfo): string {
	if (process.env.E2E_STORE_URL) return process.env.E2E_STORE_URL;
	return (workerInfo.project.use as WcposTestOptions).storeUrl || 'https://dev-free.wcpos.com';
}

async function renewWriterForTeardown(
	request: APIRequestContext,
	storeUrl: string,
	writer: WriterAuthorization
): Promise<void> {
	try {
		await renewProductWriterIfExpiring(request, storeUrl, writer);
	} catch {
		log.warn('[checkout-probe] writer renewal before teardown failed');
	}
}

/**
 * Worker-private products are reused by that worker's serial test executions,
 * but their random tokens keep concurrent workers and CI runs disjoint.
 */
const productProbeTest = authenticatedTest.extend<
	ProductWriterRenewalFixtures,
	ProductProbeWorkerFixtures
>({
	productProbeRequest: [
		// eslint-disable-next-line no-empty-pattern -- Playwright requires object destructuring for fixtures.
		async ({}, use) => {
			const request = await playwrightRequest.newContext();
			try {
				// eslint-disable-next-line react-hooks/rules-of-hooks -- Playwright fixture API, not a React hook.
				await use(request);
			} finally {
				await request.dispose();
			}
		},
		{ scope: 'worker' },
	],
	productWriter: [
		async ({ productProbeRequest }, use, workerInfo) => {
			if (!productWriterCredentialsConfigured()) {
				await use(null);
				return;
			}
			const writer = await productWriterAuthorization(
				productProbeRequest,
				workerStoreUrl(workerInfo)
			);
			try {
				// eslint-disable-next-line react-hooks/rules-of-hooks -- Playwright fixture API, not a React hook.
				await use(writer);
			} finally {
				if (writer) {
					await renewWriterForTeardown(productProbeRequest, workerStoreUrl(workerInfo), writer);
				}
				await sweepOrphanedProductProbes({
					request: productProbeRequest,
					storeUrl: workerStoreUrl(workerInfo),
					authorization: writer,
				});
			}
		},
		{ scope: 'worker' },
	],
	// Renew the worker's writer before each test so none starts with less than WRITER_RENEW_MARGIN_MS of life.
	productWriterRenewal: [
		async ({ productProbeRequest, productWriter }, use, testInfo) => {
			if (productWriter) {
				await renewProductWriterIfExpiring(
					productProbeRequest,
					workerStoreUrl(testInfo),
					productWriter
				);
			}
			await use();
		},
		{ auto: true },
	],
});

/** Simple-product suites provision only their two checkout products. */
export const isolatedProductTest = productProbeTest.extend<
	ProductProbeTestFixtures,
	SimpleProductProbeWorkerFixtures
>({
	runPrivateSimpleProducts: [
		async ({ productProbeRequest, productWriter }, use, workerInfo) => {
			if (!productWriter) {
				await use(null);
				return;
			}
			const probes: SearchProbe[] = [];
			try {
				for (let index = 0; index < 2; index += 1) {
					probes.push(
						await createRunPrivateProduct({
							request: productProbeRequest,
							storeUrl: workerStoreUrl(workerInfo),
							authorization: productWriter,
							kind: 'simple',
							workerIndex: workerInfo.workerIndex,
						})
					);
				}
				// eslint-disable-next-line react-hooks/rules-of-hooks -- Playwright fixture API, not a React hook.
				await use(probes);
			} finally {
				await renewWriterForTeardown(
					productProbeRequest,
					workerStoreUrl(workerInfo),
					productWriter
				);
				for (const probe of probes) {
					await deleteSearchProbe({
						request: productProbeRequest,
						storeUrl: workerStoreUrl(workerInfo),
						authorization: productWriter,
						collection: 'products',
						id: probe.id,
					});
				}
			}
		},
		{ scope: 'worker', auto: true },
	],
	posPage: async ({ posPage, runPrivateSimpleProducts }, use) => {
		simpleProbesByPage.set(posPage, runPrivateSimpleProducts);
		try {
			// eslint-disable-next-line react-hooks/rules-of-hooks -- Playwright fixture API, not a React hook.
			await use(posPage);
		} finally {
			simpleProbesByPage.delete(posPage);
		}
	},
});

/** Give a page that is not `posPage` (a second till) the run's simple products. */
export function registerSimpleProducts(page: Page, products: SearchProbe[] | null): void {
	simpleProbesByPage.set(page, products);
}

/** Variable-product suites opt into variation provisioning without coupling checkout-only suites. */
export const isolatedVariableProductTest = productProbeTest.extend<
	ProductProbeTestFixtures,
	VariableProductProbeWorkerFixtures
>({
	runPrivateVariableProduct: [
		async ({ productProbeRequest, productWriter }, use, workerInfo) => {
			if (!productWriter) {
				await use(null);
				return;
			}
			const probe = await createRunPrivateProduct({
				request: productProbeRequest,
				storeUrl: workerStoreUrl(workerInfo),
				authorization: productWriter,
				kind: 'variable',
				workerIndex: workerInfo.workerIndex,
			});
			try {
				// eslint-disable-next-line react-hooks/rules-of-hooks -- Playwright fixture API, not a React hook.
				await use(probe);
			} finally {
				await renewWriterForTeardown(
					productProbeRequest,
					workerStoreUrl(workerInfo),
					productWriter
				);
				await deleteSearchProbe({
					request: productProbeRequest,
					storeUrl: workerStoreUrl(workerInfo),
					authorization: productWriter,
					collection: 'products',
					id: probe.id,
				});
			}
		},
		{ scope: 'worker', auto: true },
	],
	posPage: async ({ posPage, runPrivateVariableProduct }, use) => {
		variableProbeByPage.set(posPage, runPrivateVariableProduct);
		try {
			// eslint-disable-next-line react-hooks/rules-of-hooks -- Playwright fixture API, not a React hook.
			await use(posPage);
		} finally {
			variableProbeByPage.delete(posPage);
		}
	},
});

/**
 * Two attributes, a missing combination, and three stock statuses — the shape the popover's two
 * greying rules need. See `createVariationMatrixProduct` for why each cell is what it is.
 */
export const isolatedVariationMatrixTest = productProbeTest.extend<
	ProductProbeTestFixtures,
	VariationMatrixWorkerFixtures
>({
	runPrivateVariationMatrix: [
		async ({ productProbeRequest, productWriter }, use, workerInfo) => {
			if (!productWriter) {
				await use(null);
				return;
			}
			const probe = await createVariationMatrixProduct({
				request: productProbeRequest,
				storeUrl: workerStoreUrl(workerInfo),
				authorization: productWriter,
				workerIndex: workerInfo.workerIndex,
			});
			try {
				// eslint-disable-next-line react-hooks/rules-of-hooks -- Playwright fixture API, not a React hook.
				await use(probe);
			} finally {
				await renewWriterForTeardown(
					productProbeRequest,
					workerStoreUrl(workerInfo),
					productWriter
				);
				await deleteSearchProbe({
					request: productProbeRequest,
					storeUrl: workerStoreUrl(workerInfo),
					authorization: productWriter,
					collection: 'products',
					id: probe.id,
				});
			}
		},
		{ scope: 'worker', auto: true },
	],
	posPage: async ({ posPage, runPrivateVariationMatrix }, use) => {
		matrixProbeByPage.set(posPage, runPrivateVariationMatrix);
		try {
			// eslint-disable-next-line react-hooks/rules-of-hooks -- Playwright fixture API, not a React hook.
			await use(posPage);
		} finally {
			matrixProbeByPage.delete(posPage);
		}
	},
});

/**
 * The matrix probe for the page under test, or null where this environment never claimed writer
 * credentials (forks) — the caller skips with a reason rather than asserting against a store it
 * was not given the means to seed.
 */
export function variationMatrixProbe(page: Page): VariationMatrixProbe | null {
	const probe = matrixProbeByPage.get(page);
	if (probe === undefined) {
		throw new Error('variationMatrixProbe requires isolatedVariationMatrixTest registration');
	}
	return probe;
}

/**
 * The worker-private variable product for the page under test, or null on a fork run that
 * never claimed writer credentials. Specs read it for what the probe was actually seeded
 * with — an assertion about an image cannot be honest without knowing whether one was given.
 */
export function variableProductProbe(page: Page): RunPrivateProductProbe | null {
	const probe = variableProbeByPage.get(page);
	if (probe === undefined) {
		throw new Error('variableProductProbe requires isolatedVariableProductTest registration');
	}
	return probe;
}

/** Bring the worker-private simple product resident and add it when provisioned. */
export async function tryAddRunPrivateSimpleProduct(page: Page, index = 0): Promise<boolean> {
	const probes = simpleProbesByPage.get(page);
	if (probes === undefined) {
		throw new Error(
			'tryAddRunPrivateSimpleProduct requires isolatedProductTest fixture registration'
		);
	}
	await ensureRegisterOpen(page);
	const probe = probes?.[index] ?? null;
	if (probe) {
		if (!probe.rowTestId) {
			throw new Error('Run-private simple product is missing its slug-derived row testID');
		}
		await searchAndWaitForServer(
			page,
			page.getByTestId('search-products'),
			'products',
			probe.token
		);
		const posScreen = page.getByTestId('screen-pos').filter({ visible: true });
		const tile = posScreen.getByTestId(`product-tile-${probe.id}`);
		const tableButton = posScreen.getByTestId(probe.rowTestId).getByTestId('add-to-cart-button');
		await expect(tile.or(tableButton).first()).toBeVisible({ timeout: 30_000 });
		if (await tile.isVisible()) await tile.click();
		else await tableButton.click();
		await expect(page.getByTestId('checkout-button')).toBeVisible({ timeout: 15_000 });
		return true;
	}
	return false;
}

/** Add the private product, retaining the shared-SKU fallback for secretless forks. */
export async function addCheckoutProbeProduct(page: Page): Promise<void> {
	if (await tryAddRunPrivateSimpleProduct(page)) return;

	// Forks do not receive writer secrets: keep the old shared-SKU path running
	// rather than skipping checkout coverage solely because provisioning is absent.
	const skuResult = await tryAddProductBySku(page);
	if (skuResult === 'added') return;
	if (skuResult === 'add_failed') {
		throw new Error('Fallback E2E SKU matched but did not reach the cart');
	}

	const tile = page.getByTestId('product-tile').first();
	const tableButton = page.getByTestId('add-to-cart-button').first();
	await expect(tile.or(tableButton).first()).toBeVisible({ timeout: 30_000 });
	if (await tile.isVisible()) await tile.click();
	else await tableButton.click();
	await expect(page.getByTestId('checkout-button')).toBeVisible({ timeout: 15_000 });
}

/**
 * The add control of the run-private simple product after its first add: the same
 * tile (or table row button) `tryAddRunPrivateSimpleProduct` clicked, so a burst of
 * repeat clicks keeps one product identity. `null` on secretless forks, where the
 * shared-catalog fallback cannot guarantee which product a page-wide `.first()` hits.
 */
export function checkoutProbeAddControl(page: Page): Locator | null {
	const probe = simpleProbesByPage.get(page)?.[0] ?? null;
	if (!probe?.rowTestId) return null;
	const posScreen = page.getByTestId('screen-pos').filter({ visible: true });
	const tile = posScreen.getByTestId(`product-tile-${probe.id}`);
	const tableButton = posScreen.getByTestId(probe.rowTestId).getByTestId('add-to-cart-button');
	return tile.or(tableButton).first();
}

/**
 * Add a product a SECOND time in the same session, without any server wait.
 *
 * `addCheckoutProbeProduct` cannot be called twice: its writer path re-searches the same
 * probe token, and the sync engine's demand coverage means an already-satisfied search
 * fires no second wire request — `searchAndWaitForServer` then hangs its full 120s
 * (observed on CI shard 4, 2026-08-21). After the first add the probe product is resident
 * locally and its row is still on the grid (the search filter persists across cart-tab
 * switches), so a second add only needs the row click. Secretless environments fall back
 * to the first visible product — identity is the caller's concern only when it matters.
 */
export async function addCheckoutProbeProductAgain(page: Page): Promise<void> {
	const probes = simpleProbesByPage.get(page);
	if (probes === undefined) {
		throw new Error(
			'addCheckoutProbeProductAgain requires isolatedProductTest fixture registration'
		);
	}
	await ensureRegisterOpen(page);
	const probe = probes?.[0] ?? null;
	if (probe && probe.rowTestId) {
		const posScreen = page.getByTestId('screen-pos').filter({ visible: true });
		const tile = posScreen.getByTestId(`product-tile-${probe.id}`);
		const tableButton = posScreen.getByTestId(probe.rowTestId).getByTestId('add-to-cart-button');
		// A new order starts on the unfiltered grid, where a run-private probe is one row in
		// hundreds: search for it again (measured live 2026-09-18). The first add already
		// satisfied this demand, so the engine may answer locally with no wire request: the
		// rendered row stands in for the response (`localResult`), as the helper documents.
		await searchAndWaitForServer(
			page,
			page.getByTestId('search-products'),
			'products',
			probe.token,
			tile.or(tableButton).first()
		);
		await expect(tile.or(tableButton).first()).toBeVisible({ timeout: 30_000 });
		if (await tile.isVisible()) await tile.click();
		else await tableButton.click();
	} else {
		const tile = page.getByTestId('product-tile').first();
		const tableButton = page.getByTestId('add-to-cart-button').first();
		await expect(tile.or(tableButton).first()).toBeVisible({ timeout: 30_000 });
		if (await tile.isVisible()) await tile.click();
		else await tableButton.click();
	}
	await expect(page.getByTestId('checkout-button')).toBeVisible({ timeout: 15_000 });
}

/** Search a private variable product, with the current sample-data fallback for forks. */
export async function findVariableProduct(page: Page, search: Locator): Promise<void> {
	const probe = variableProbeByPage.get(page);
	if (probe === undefined) {
		throw new Error(
			'findVariableProduct requires isolatedVariableProductTest fixture registration'
		);
	}
	if (probe) {
		await searchAndWaitForServer(
			page,
			search,
			'products',
			probe.token,
			page.getByTestId(probe.rowTestId!)
		);
		return;
	}

	// Forks have no writer credentials, so preserve the existing shared-catalog path.
	await search.fill('hoodie');
	await page.waitForTimeout(2_000);
}
