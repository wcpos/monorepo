import { expect, type Page } from '@playwright/test';

import {
	closeOrderSheet,
	getStoreVariant,
	navigateToPage,
	openOrderSheet,
	tryAddProductBySku,
} from './fixtures';
import {
	addCheckoutProbeProductAgain,
	isolatedProductTest as test,
	tryAddRunPrivateSimpleProduct,
} from './checkout-probe';
import { extractOrderIdFromPushBody, extractOrderNumberFromPushBody } from './order-cleanup';
import {
	checkoutControl,
	expectMoneyMatches,
	expectTaxParity,
	openCheckout,
	type OrderPayload,
	type ServerOrder,
	stampRunLabel,
} from './order-lifecycle';
import { mintSearchProbeToken, searchAndWaitForServer } from './search-probe';
import { skipFirstUnauthorized } from './settled-answer';

/**
 * Layer 2 is live: pro-authenticated shards use one of 16 provisioned
 * e2e-cashier accounts. PR runs use band A (slots 1..8); push,
 * workflow_dispatch, and local runs use band B (slots 9..16). The normalized
 * shard index selects within the band. Two simultaneous non-PR runs can still
 * share band B (accepted residual); secretless runs keep the demo login.
 */

/** Helper to navigate to Orders page and wait for load */
async function navigateToOrders(page: Page) {
	await navigateToPage(page, 'orders');
	const screen = page.getByTestId('screen-orders');
	await expect(screen.getByTestId('search-orders')).toBeVisible({ timeout: 30_000 });
	return screen;
}

/** Add a resident simple product so Save creates an order with the active POS scope meta. */
async function addOrderProbeProduct(page: Page) {
	if (await tryAddRunPrivateSimpleProduct(page)) return;

	// Secretless forks retain the pre-isolation shared-SKU path below.
	const skuResult = await tryAddProductBySku(page);
	if (skuResult === 'added') return;
	if (skuResult === 'add_failed') {
		throw new Error('Dedicated E2E SKU matched but did not reach the order-probe cart');
	}

	const tile = page.getByTestId('product-tile').first();
	const tableButton = page.getByTestId('add-to-cart-button').first();
	await expect(tile.or(tableButton).first()).toBeVisible({ timeout: 30_000 });
	if (await tile.isVisible()) {
		await tile.click();
	} else {
		await tableButton.click();
	}
	await expect(page.getByTestId('checkout-button')).toBeVisible({ timeout: 15_000 });
}

/**
 * Orders page (pro-only).
 */
test.describe('Orders Page (Pro)', () => {
	test.beforeEach(async ({}, testInfo) => {
		const variant = getStoreVariant(testInfo);
		test.skip(variant !== 'pro', 'Orders page requires Pro');
	});

	test('Orders page columns and filters', async ({ posPage: page }) => {
		const screen = await navigateToOrders(page);

		// Wait for orders data to load first
		await expect(
			screen.getByTestId('data-table-count').or(screen.getByTestId('no-data-message')).first()
		).toBeVisible({ timeout: 30_000 });

		// Check that column headers are present (at least 2 expected)
		const columnHeaders = screen.getByRole('columnheader');
		await expect(columnHeaders.first()).toBeVisible({ timeout: 15_000 });
		expect(await columnHeaders.count()).toBeGreaterThanOrEqual(2);

		await expect(screen.getByTestId('order-filter-status')).toBeVisible({ timeout: 15_000 });
	});

	test('should show orders or empty state', async ({ posPage: page }) => {
		const screen = await navigateToOrders(page);

		// Poll so the assertion waits for whichever state resolves. A bare
		// `isVisible({ timeout })` samples once and ignores its timeout, so both
		// reads could be false while the table is still loading (#1044).
		await expect
			.poll(
				async () => {
					const hasOrders = await screen
						.getByTestId('data-table-count')
						.isVisible()
						.catch(() => false);
					const noOrders = await screen
						.getByTestId('no-data-message')
						.isVisible()
						.catch(() => false);
					return hasOrders || noOrders;
				},
				{ timeout: 30_000 }
			)
			.toBeTruthy();
	});

	test('should search orders', async ({ posPage: page }, testInfo) => {
		await addOrderProbeProduct(page);
		await stampRunLabel(page, `E2E Probe ${mintSearchProbeToken(testInfo.workerIndex)}`);

		const savePending = page.waitForResponse(
			skipFirstUnauthorized((response) => {
				if (response.request().method() !== 'POST') return false;
				// Pretty permalinks put the route in the pathname; plain permalinks
				// carry it as ?rest_route= — match both, like searchAndWaitForServer.
				const url = new URL(response.url());
				return (
					url.pathname.endsWith('/wp-json/wcpos/v2/push/orders') ||
					url.searchParams.get('rest_route') === '/wcpos/v2/push/orders'
				);
			}),
			{ timeout: 90_000 }
		);
		savePending.catch(() => {});
		await openOrderSheet(page);
		await page.getByTestId('save-to-server-button').click();
		const saveResponse = await savePending;
		if (!saveResponse.ok()) {
			test.skip(
				true,
				`Store rejected order search-probe creation (HTTP ${saveResponse.status()}); server write access is required`
			);
			return;
		}

		const pushBody: unknown = await saveResponse.json().catch(() => null);
		const orderId = extractOrderIdFromPushBody(pushBody);
		const envelope = (saveResponse.request().postDataJSON() ?? {}) as {
			recordId?: unknown;
			payload?: OrderPayload;
		};
		const orderUuid = typeof envelope.recordId === 'string' ? envelope.recordId : '';
		if (orderId === null || !orderUuid) {
			throw new Error('Order search-probe create succeeded without its server id or stable uuid');
		}

		// Totals parity on the ack we already hold (Money-oracle doctrine in
		// TEST-PLAN.md): this spec creates a REAL order, so the amounts it rang up
		// must be the amounts the server recorded — for free, no extra request.
		const ackDoc = (pushBody as { document?: ServerOrder } | null)?.document;
		const sentPayload = envelope.payload ?? {};
		if (ackDoc && sentPayload.total !== undefined) {
			expectMoneyMatches(ackDoc.total, sentPayload.total, 'order total parity (cart vs server)');
		}
		if (ackDoc && sentPayload.cart_tax !== undefined) {
			expectTaxParity(ackDoc.cart_tax, sentPayload.cart_tax, 'cart_tax parity');
		}
		await openOrderSheet(page);
		await expect(page.getByTestId('save-to-server-button')).toBeEnabled({ timeout: 30_000 });
		await closeOrderSheet(page);

		const screen = await navigateToOrders(page);
		const searchInput = screen.getByTestId('search-orders');
		// The Orders table renders `number`, which differs from the server `id` on
		// stores running sequential-order-number plugins — search and assert by the
		// DISPLAYED number, falling back to the id when the push body omits it.
		const orderNumber = extractOrderNumberFromPushBody(pushBody) ?? String(orderId);
		await searchAndWaitForServer(page, searchInput, 'orders', orderNumber);

		const createdRow = screen.getByTestId(`data-table-row-${orderUuid}`);
		await expect(createdRow).toBeVisible({ timeout: 30_000 });
		await expect(createdRow).toContainText(orderNumber);
		await expect
			.poll(() => screen.getByTestId(/^data-table-row-/).count(), { timeout: 30_000 })
			.toBeGreaterThanOrEqual(1);
	});

	test('should open the order modal with its actions from the row', async ({
		posPage: page,
	}, testInfo) => {
		await addOrderProbeProduct(page);
		await stampRunLabel(page, `E2E Probe ${mintSearchProbeToken(testInfo.workerIndex)}`);
		const { uuid, surface } = await openCheckout(page);
		await checkoutControl(page, surface, 'close').click();
		await expect(page.getByTestId('checkout-button')).toBeVisible({ timeout: 15_000 });

		const screen = await navigateToOrders(page);
		const createdRow = screen.getByTestId(`data-table-row-${uuid}`);
		await expect(createdRow).toBeVisible({ timeout: 30_000 });
		// On a fine pointer the row is no press target: the actions caret is the one control that
		// opens the order (#2993, Paul 2026-10-27; `orders/cells/actions.tsx`).
		await createdRow.getByTestId('order-open-button').click();

		await expect(page.getByTestId('order-modal')).toBeVisible({ timeout: 15_000 });
		await expect(page.getByTestId('order-modal-delete')).toBeVisible({ timeout: 15_000 });
	});

	test('a phone reopen from Orders lands on the tabs with that order in the cart (#2374)', async ({
		posPage: page,
	}, testInfo) => {
		await addOrderProbeProduct(page);
		await stampRunLabel(page, `E2E Probe ${mintSearchProbeToken(testInfo.workerIndex)}`);
		const { uuid, surface } = await openCheckout(page);
		await checkoutControl(page, surface, 'close').click();
		// A second saved order takes the cart, so only the reopen can bring the first one back.
		// (A bare new-order tab would not do: the cart treats the route's old id as an echo.)
		await page.getByTestId('new-order-tab').click();
		await addCheckoutProbeProductAgain(page);
		const second = await openCheckout(page);
		await checkoutControl(page, second.surface, 'close').click();

		const screen = await navigateToOrders(page);
		await screen.getByTestId(`data-table-row-${uuid}`).getByTestId('order-open-button').click();
		await expect(page.getByTestId('order-modal')).toBeVisible({ timeout: 15_000 });
		await page.setViewportSize({ width: 412, height: 915 });
		await page.getByTestId('order-modal-reopen').filter({ visible: true }).click();

		await expect(page).toHaveURL(new RegExp(`/cart/${uuid}$`), { timeout: 30_000 });
		// The (tabs) navigator, not the (columns) fallback that draws the same tab bar. The web
		// document title cannot tell them apart: it reads "WCPOS" on both.
		await expect(page.getByTestId('pos-tabs-navigator')).toBeVisible({ timeout: 30_000 });
		await expect(
			page.getByTestId(`open-order-tab-${uuid}`).filter({ visible: true })
		).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 });
	});
});

/**
 * Free users should see the blurred preview overlay when navigating to Orders.
 */
test.describe('Orders Page (Free)', () => {
	test.beforeEach(async ({}, testInfo) => {
		const variant = getStoreVariant(testInfo);
		test.skip(variant !== 'free', 'Upgrade page only shows for free stores');
	});

	test('should show View Demo button on upgrade overlay', async ({ posPage: page }) => {
		await navigateToPage(page, 'orders');
		await expect(page.getByTestId('upgrade-title')).toBeVisible({ timeout: 30_000 });
		await expect(page.getByTestId('view-demo-button')).toBeVisible();
	});
});
