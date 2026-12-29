import { expect, type Page } from '@playwright/test';

import { isolatedProductTest as test, tryAddRunPrivateSimpleProduct } from './checkout-probe';
import {
	becomesVisible,
	getStoreUrl,
	getStoreVariant,
	isWcposRestRoute,
	tryAddProductBySku,
	wcposRestRoute,
} from './fixtures';
import { fillKeypadField } from './keypad-field';
import { resolveProbeAuthorization } from './probe-credential';
import {
	expectFullPrecision,
	expectMoneyMatches,
	expectOrderPaid,
	expectPaymentBlocked,
	expectRateSetParity,
	liveOrderTest as liveTest,
	newRunLabel,
	openCheckout,
	posAppliedRateIds,
	processPayment,
	readCartMoney,
	readOrder,
	stampRunLabel,
} from './order-lifecycle';
import { skipFirstUnauthorized } from './settled-answer';

/** The refunds sub-route of any order, in both permalink spellings. */
function isOrderRefundsUrl(url: URL): boolean {
	return /^\/wcpos\/v2\/orders\/\d+\/refunds$/.test(wcposRestRoute(url.href) ?? '');
}

/**
 * Add the dedicated E2E product to the cart. Falls back to the first catalogue
 * product — and then to a misc product — on stores without the dedicated SKU.
 */
async function addTestProductToCart(page: Page) {
	if (await tryAddRunPrivateSimpleProduct(page)) return;

	// Secretless forks retain the pre-isolation shared-SKU/misc-product path below.
	const skuResult = await tryAddProductBySku(page);
	if (skuResult === 'added') {
		return;
	}
	if (skuResult === 'add_failed') {
		throw new Error('Dedicated E2E SKU matched but did not reach the cart');
	}

	const tile = page.getByTestId('product-tile').first();
	const tableButton = page.getByTestId('add-to-cart-button').first();
	const productMarker = tile.or(tableButton).first();

	// `becomesVisible` waits for the catalogue to render; `isVisible({ timeout })`
	// samples once and ignores its timeout, so a slow render would wrongly fall
	// through to the misc-product branch below (#1044).
	const hasCatalogProduct = await becomesVisible(productMarker, 30_000);

	// Both markers have settled once `hasCatalogProduct` is true; a one-shot picks
	// which view rendered.
	if (hasCatalogProduct && (await tile.isVisible())) {
		await tile.click();
	} else if (hasCatalogProduct) {
		await tableButton.click();
	} else {
		await page.getByTestId('add-cart-item-menu').click();
		await page.getByTestId('menu-add-misc-product').click();
		await fillKeypadField(page, 'misc-product-price-input', '15');
		await page.getByTestId('add-to-cart-submit').click();
	}
	await expect(page.getByTestId('checkout-button')).toBeVisible({
		timeout: 15_000,
	});
}

/**
 * Build an order and stop at checkout (the wide pane or the phone modal).
 *
 * Only used by the two STUBBED contract tests below — with push/orders
 * intercepted, this order never reaches the server and no payment is taken, so
 * the "completed order" they refund is a fixture, not a sale.
 */
async function createRefundableOrder(page: Page) {
	await addTestProductToCart(page);
	// What this order is WORTH, from the till — captured while the cart is still
	// on screen, and deliberately not from the push body. Since #1507 the POS does
	// not send the order aggregate (WooCommerce authors it from the lines), so
	// reading `payload.total` off the wire yields `undefined`.
	const { total } = await readCartMoney(page);
	const gatewaysLoaded = page.waitForResponse(
		(response) => isWcposRestRoute(response.url(), '/wcpos/v2/payment-gateways'),
		{ timeout: 90_000 }
	);
	gatewaysLoaded.catch(() => {});
	const { uuid, surface } = await openCheckout(page);
	await expectPaymentBlocked(page, surface, gatewaysLoaded, 90_000);

	return { orderUuid: uuid, total: Number(total) };
}

async function interceptRefundDependencies(
	page: Page,
	{ providerRefunds = true }: { providerRefunds?: boolean } = {}
) {
	const unsupportedProviderRefundGatewayId = 'unsupported_provider_refunds';
	let orderRevision = 0;
	let heldDocument: Record<string, unknown> | undefined;
	const gatewayIds = [
		unsupportedProviderRefundGatewayId,
		'stripe_terminal_for_woocommerce',
		'wcpos_cash',
		'pos_cash',
		'cash',
		'cod',
		'cash_on_delivery',
		'bacs',
		'cheque',
		'',
		'wcpos_card',
		'pos_card',
		'woocommerce_payments',
		'wcpay',
		'stripe',
		'stripe_terminal',
		'stripe_cc',
		'woocommerce_payments_pos',
		'square_credit_card',
		'square_cash_app_pay',
	];

	const isPaymentGatewayRoute = (url: URL) =>
		(wcposRestRoute(url.href) ?? '').startsWith('/wcpos/v2/payment-gateways');
	await page.route(isPaymentGatewayRoute, async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify(
				gatewayIds.map((id) => ({
					id,
					title: id || 'Default payment gateway',
					capabilities: {
						supports_provider_refunds: providerRefunds && id !== unsupportedProviderRefundGatewayId,
						supports_checkout: true,
					},
				}))
			),
		});
	});

	const isPushOrders = (url: URL) =>
		url.pathname.endsWith('/wp-json/wcpos/v2/push/orders') ||
		url.searchParams.get('rest_route') === '/wcpos/v2/push/orders';
	await page.route(isPushOrders, async (route) => {
		const mutation = route.request().postDataJSON() as {
			operation: 'create' | 'update';
			payload: Record<string, unknown>;
		};
		const currentRevision = `sha256:e2e-refund-${++orderRevision}`;
		heldDocument = { ...mutation.payload, id: 999_001 };

		await route.fulfill({
			status: mutation.operation === 'create' ? 201 : 200,
			contentType: 'application/json',
			body: JSON.stringify({ document: heldDocument, currentRevision }),
		});
	});

	// Since #3391 the window lane re-checks held orders with `GET …/orders?include=<ids>` and
	// deletes any id the store leaves out; 999001 lives only in this stub, so the stub answers for it.
	const includeIds = (url: URL) => (url.searchParams.get('include') ?? '').split(',');
	const isTargetedFixtureFetch = (url: URL) =>
		(url.pathname.endsWith('/orders') ||
			!!url.searchParams.get('rest_route')?.endsWith('/orders')) &&
		includeIds(url).includes('999001');
	await page.route(isTargetedFixtureFetch, async (route) => {
		if (route.request().method() !== 'GET') return route.fallback();
		const held = heldDocument ? [heldDocument] : [];
		if (includeIds(new URL(route.request().url())).some((id) => id !== '999001')) {
			const response = await route.fetch().catch(() => null);
			if (!response) return;
			const body: unknown = response.ok() ? await response.json().catch(() => null) : null;
			if (Array.isArray(body)) {
				// The body is rewritten, so the real length and encoding no longer describe it.
				const { 'content-length': _len, 'content-encoding': _enc, ...headers } = response.headers();
				const total = headers['x-wp-total'];
				if (total) headers['x-wp-total'] = String(Number(total) + held.length);
				return route.fulfill({ status: response.status(), headers, json: [...body, ...held] });
			}
		}
		return route.fulfill({
			status: 200,
			headers: { 'x-wp-total': String(held.length), 'x-wp-totalpages': '1' },
			json: held,
		});
	});
}

async function openRefundModalForNewOrder(page: Page, options?: { providerRefunds?: boolean }) {
	await interceptRefundDependencies(page, options);
	const { orderUuid, total } = await createRefundableOrder(page);
	// The reload re-pulls the (stubbed) gateway list, and the original-method destination stays
	// disabled until it lands; on a slow queue that pull leaves well after the modal paints.
	const gatewaysLoaded = page.waitForResponse(
		(response) => isWcposRestRoute(response.url(), '/wcpos/v2/payment-gateways'),
		{ timeout: 90_000 }
	);
	gatewaysLoaded.catch(() => {});
	await page.goto(`/orders/refund/${orderUuid}`);
	await gatewaysLoaded;
	await expect(page.getByTestId('refund-custom-amount')).toBeVisible({
		timeout: 30_000,
	});
	expect(total, 'stubbed order must have a refundable total').toBeGreaterThan(0);
	await fillKeypadField(page, 'refund-custom-amount', Math.min(total, 1).toFixed(2));
}

/** The refund body the POS submits — see `buildRefundPayload` in use-refund-mutation.ts. */
interface RefundRequestPayload {
	amount?: string;
	reason?: string;
	refund_destination?: string;
	api_refund?: boolean;
	line_items?: unknown[];
}

/**
 * The stubbed tests below assert the REQUEST CONTRACT — that the destination the
 * cashier picks becomes the right `refund_destination` / `api_refund` pair for a
 * given gateway capability matrix. They stub the gateway list on purpose: a
 * single live store advertises one capability set, so the matrix (including a
 * gateway that does NOT support provider refunds) is not reachable against
 * dev-next. They are contract tests and are labelled as such.
 *
 * What they never proved is that a refund works at all. That is what
 * `POS refunds (Pro) - real refund` below does, against the live store.
 */
test.describe('POS refunds (Pro)', () => {
	// eslint-disable-next-line no-empty-pattern -- Playwright requires object destructuring for fixtures.
	test.beforeEach(async ({}, testInfo) => {
		test.skip(getStoreVariant(testInfo) !== 'pro', 'Refund UI requires Pro');
	});

	test.afterEach(async ({ page }) => {
		// A stub's real fetch still in flight when the test ends would fail the shard outside any test.
		// `page`, not `posPage`: afterEach runs after a beforeEach skip too, and posPage would log in for nothing.
		await page.unrouteAll({ behavior: 'ignoreErrors' });
	});

	test('submits refund_destination=cash for a non-cash order', async ({ posPage: page }) => {
		const captured: { refund: RefundRequestPayload | null } = { refund: null };
		await page.route(isOrderRefundsUrl, async (route) => {
			if (route.request().method() !== 'POST') {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					headers: { 'x-wp-totalpages': '1' },
					body: JSON.stringify([]),
				});
				return;
			}

			captured.refund = route.request().postDataJSON() as RefundRequestPayload;
			await route.fulfill({
				status: 201,
				contentType: 'application/json',
				body: JSON.stringify({
					id: 999,
					refund_id: 999,
					refund_result: { destination: 'cash', mode: 'manual' },
				}),
			});
		});

		await openRefundModalForNewOrder(page);
		await expect(page.getByTestId('refund-destination-original_method')).toBeChecked({
			timeout: 15_000,
		});
		await expect(page.getByTestId('refund-destination-cash')).toBeVisible({
			timeout: 15_000,
		});
		await page.getByTestId('refund-destination-cash').click();
		await expect(page.getByTestId('refund-destination-cash')).toBeChecked();
		await page.getByTestId('process-refund-button').click();
		await expect(page.getByTestId('confirm-process-refund-button')).toBeVisible({
			timeout: 10_000,
		});
		await page.getByTestId('confirm-process-refund-button').click();

		await expect.poll(() => captured.refund?.refund_destination, { timeout: 15_000 }).toBe('cash');
		expect(captured.refund?.api_refund).toBe(false);
	});

	test('submits refund_destination=manual by default when the method has no provider refund (pos_card)', async ({
		posPage: page,
	}, testInfo) => {
		const captured: { refund: RefundRequestPayload | null } = { refund: null };
		await page.route(isOrderRefundsUrl, async (route) => {
			if (route.request().method() !== 'POST') {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					headers: { 'x-wp-totalpages': '1' },
					body: JSON.stringify([]),
				});
				return;
			}

			captured.refund = route.request().postDataJSON() as RefundRequestPayload;
			await route.fulfill({
				status: 201,
				contentType: 'application/json',
				body: JSON.stringify({
					id: 999,
					refund_id: 999,
					refund_result: { destination: 'manual', mode: 'manual' },
				}),
			});
		});

		await openRefundModalForNewOrder(page, { providerRefunds: false });
		await expect(page.getByTestId('refund-destination-manual')).toBeChecked({ timeout: 15_000 });
		await expect(page.getByTestId('refund-destination-original_method')).toBeDisabled();
		const viewport = page.viewportSize();
		// PR evidence: the record-only default at tablet and phone width, kept in the blob report.
		for (const { name, width, height } of [
			{ name: 'tablet', width: 1024, height: 768 },
			{ name: 'phone', width: 390, height: 844 },
		]) {
			await page.setViewportSize({ width, height });
			await expect(page.getByTestId('refund-destination-manual')).toBeVisible();
			await expect(page.getByTestId('refund-destination-manual-help')).toBeVisible();
			await testInfo.attach(`refund-record-only--${name}.png`, {
				body: await page.screenshot({ fullPage: false }),
				contentType: 'image/png',
			});
		}
		if (viewport) {
			await page.setViewportSize(viewport);
		}
		await page.getByTestId('process-refund-button').click();
		await expect(page.getByTestId('confirm-process-refund-button')).toBeVisible({
			timeout: 10_000,
		});
		await page.getByTestId('confirm-process-refund-button').click();

		await expect
			.poll(() => captured.refund?.refund_destination, { timeout: 15_000 })
			.toBe('manual');
		expect(captured.refund?.api_refund).toBe(false);
	});

	test('submits refund_destination=original_method when provider refunds are supported', async ({
		posPage: page,
	}) => {
		const captured: { refund: RefundRequestPayload | null } = { refund: null };
		await page.route(isOrderRefundsUrl, async (route) => {
			if (route.request().method() !== 'POST') {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					headers: { 'x-wp-totalpages': '1' },
					body: JSON.stringify([]),
				});
				return;
			}

			captured.refund = route.request().postDataJSON() as RefundRequestPayload;
			await route.fulfill({
				status: 201,
				contentType: 'application/json',
				body: JSON.stringify({
					id: 1000,
					refund_id: 1000,
					refund_result: { destination: 'original_method', mode: 'provider' },
				}),
			});
		});

		await openRefundModalForNewOrder(page);
		await expect(page.getByTestId('refund-destination-original_method')).toBeChecked({
			timeout: 15_000,
		});
		await expect(page.getByTestId('refund-destination-original_method')).toBeEnabled();
		await page.getByTestId('refund-destination-original_method').click();
		await page.getByTestId('process-refund-button').click();
		await expect(page.getByTestId('confirm-process-refund-button')).toBeVisible({
			timeout: 10_000,
		});
		await page.getByTestId('confirm-process-refund-button').click();

		await expect
			.poll(() => captured.refund?.refund_destination, { timeout: 15_000 })
			.toBe('original_method');
		expect(captured.refund?.api_refund).toBe(true);
	});

	test('holds the refund offline and says why on the form', async ({ posPage: page }) => {
		await openRefundModalForNewOrder(page);
		try {
			// setOffline fires the browser's offline event, which moves the app offline at once.
			await page.context().setOffline(true);
			await expect(page.getByTestId('refund-offline-reason')).toBeVisible({ timeout: 15_000 });
			await expect(page.getByTestId('process-refund-button')).toBeDisabled();

			await page.context().setOffline(false);
			await expect(page.getByTestId('refund-offline-reason')).toBeHidden({ timeout: 30_000 });
		} finally {
			await page.context().setOffline(false);
		}
	});
});

/**
 * A REAL refund against the live store — completes a genuine payment, refunds
 * part of it, and reads the refund back from the server.
 *
 * Writes to the shared store, so it follows the labelling + cleanup contract in
 * order-lifecycle.ts. No stubs at all: the gateway list, the payment and the
 * refund POST all go to dev-next.
 */
liveTest.describe('POS refunds (Pro) - real refund (live store)', () => {
	// eslint-disable-next-line no-empty-pattern -- Playwright requires object destructuring for fixtures.
	liveTest.beforeEach(async ({}, testInfo) => {
		liveTest.skip(getStoreVariant(testInfo) !== 'pro', 'Refund UI requires Pro');
	});

	liveTest(
		'refunds a completed order and the server records the refund',
		async ({ posPage: page, storeAuthorization, trackOrder, request }, testInfo) => {
			// Payment plus refund is two full live round-trips on top of the cart build.
			liveTest.slow();

			const label = newRunLabel();

			await addTestProductToCart(page);
			await stampRunLabel(page, label);

			// The till's own total, captured while the cart is still on screen and
			// before the push whose ack it will be compared against — the POS adopts
			// the server's money, so a later read could be the server's own figure.
			const cart = await readCartMoney(page);

			const { orderId, uuid, sent } = await openCheckout(page, {
				onOrderCreated: (order) => trackOrder({ ...order, label }),
			});

			await processPayment(page);

			// Resolved once against the read-back namespace, then reused for every read
			// below. `storeAuthorization()` is the last credential the app was seen
			// SENDING — a restored session replays an expired token and every read-back
			// 401s, which the poll below would report as "the refund never landed".
			const probeAuthorization = await resolveProbeAuthorization(
				request,
				getStoreUrl(testInfo),
				storeAuthorization,
				{ route: '/wcpos/v2/orders' }
			);

			// Guard the premise: refunding an order that never got paid would pass for
			// the wrong reason.
			const paid = await readOrder(request, testInfo, probeAuthorization, orderId);
			expect(paid.customer_note, 'must refund the order this test created').toBe(label);

			// Totals parity on the SALE half (Money-oracle doctrine in TEST-PLAN.md):
			// the order this test refunds must first be a correctly-recorded sale —
			// otherwise "half of a wrong total" both computes and proves nothing.
			//
			// Against the TILL, not the push body: since #1507 the POS does not send
			// the readonly order aggregate, so the old `if (sent.total !== undefined)`
			// guard would never fire and this parity check would silently stop running
			// — leaving the premise of the whole refund test unproved.
			expectMoneyMatches(paid.total, cart.total, 'parent order total parity (cart vs server)');
			// The client's rate set is still asserted, one level down, from the line
			// taxes the POS does push.
			expectRateSetParity(
				posAppliedRateIds(sent),
				paid.tax_lines,
				'parent sale must keep the POS rate set'
			);
			const orderTotal = Number(paid.total);
			const refundAmount = (orderTotal / 2).toFixed(2);
			// WooCommerce will record a refund against an order that never took
			// payment, so "not pos-open" would let this test pass while covering only
			// half of the payment-then-refund lifecycle it is named for.
			expectOrderPaid(paid);
			expect(
				orderTotal,
				`refund of ${refundAmount} must not exceed the order total`
			).toBeGreaterThan(Number(refundAmount));

			await page.goto(`/orders/refund/${uuid}`);
			await expect(page.getByTestId('refund-custom-amount')).toBeVisible({ timeout: 60_000 });
			await fillKeypadField(page, 'refund-custom-amount', refundAmount);

			const refunded = page.waitForResponse(
				skipFirstUnauthorized(
					(response) =>
						isOrderRefundsUrl(new URL(response.url())) && response.request().method() === 'POST'
				),
				{ timeout: 90_000 }
			);
			refunded.catch(() => {});

			await page.getByTestId('process-refund-button').click();
			const confirm = page.getByTestId('confirm-process-refund-button');
			await expect(confirm).toBeVisible({ timeout: 15_000 });
			await confirm.click();

			const response = await refunded;
			expect(response.status(), 'refund POST must succeed').toBeLessThan(400);

			// SERVER TRUTH. Poll rather than read once: WooCommerce writes the refund
			// row and recalculates the parent order in the same request, but the order
			// readback is a separate query that can observe the pre-refund row if it
			// lands first.
			//
			// The refund shows up as a child row in `refunds[]`. This route does NOT
			// expose `total_refunded` (verified against dev-next 2026-08-06 — the
			// payload has no such key), so asserting on it would silently pass `0` for
			// ever and prove nothing.
			await expect
				.poll(
					async () => {
						// A failed read is "not yet", not a verdict — keep polling.
						const order = await readOrder(request, testInfo, probeAuthorization, orderId).catch(
							() => null
						);
						return (order?.refunds ?? []).length;
					},
					{ timeout: 60_000, message: `order ${orderId} must show the refund server-side` }
				)
				.toBe(1);

			const afterRefund = await readOrder(request, testInfo, probeAuthorization, orderId);
			expect(afterRefund.customer_note, 'still the order this test created').toBe(label);

			// WooCommerce stores refunds as negative amounts against the parent order.
			const refunds = afterRefund.refunds ?? [];
			expect(refunds, 'exactly the one refund this test made').toHaveLength(1);
			const refund = refunds[0];
			expect(Number(refund.total), 'a refund must be recorded as a negative amount').toBeLessThan(
				0
			);
			expect(Math.abs(Number(refund.total)), 'refunded amount').toBeCloseTo(
				Number(refundAmount),
				2
			);
			expectFullPrecision(refund.total, 'refunds[0].total');

			// The parent's stored money must not have been silently rewritten by the
			// refund: the refund lives in refunds[], the parent total stays the sale
			// total (WooCommerce semantics — total_refunded is derived, not applied).
			expectMoneyMatches(afterRefund.total, paid.total, 'parent total unchanged by refund');
		}
	);
});
