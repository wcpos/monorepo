import { expect, type Page } from '@playwright/test';

import { ensureRegisterOpen, openOrderSheet, waitForCadenceStart } from './fixtures';
import { beginCartAddMeasurement, expectCartAddMeasurement } from './cart-add-timing';
import {
	addCheckoutProbeProduct,
	checkoutProbeAddControl,
	isolatedProductTest as test,
	tryAddRunPrivateSimpleProduct,
} from './checkout-probe';
import {
	cartRecordUuid,
	createPushOrdersResponseMatcher,
	expectMoneyMatches,
	expectRateSetParity,
	liveOrderTest as liveTest,
	newRunLabel,
	type OrderPayload,
	posAppliedRateIds,
	readCartMoney,
	type ServerOrder,
	stampRunLabel,
} from './order-lifecycle';

/**
 * DOM add intent → quantity in the DOM: 300 ms, the 1.11 target, unchanged. On the 2.0 web build it reads
 * 313–518 ms (free) / 360–471 ms (pro) with the dev stores quiet and 350–1120 ms with four or five Deploy
 * runs sharing them (2026-11-02, Deploy runs 41472588456 attempt 2 and 41520135664), so the gate tripped on
 * every main run after the 2.0 promotion. Paul, 2026-11-02: "Just lift for the moment, it's a fucking
 * beta." The lift is the quarantine of this test and the burst test in e2e/quarantine.json (group G7), the
 * repo's own park (owner's ruling on #2284: quarantine, never shorten or widen); the weekly run reports when
 * they pass again, and the interaction-freeze work owns bringing the add back under this number before GA.
 */
const CART_ADD_BUDGET_MS = 300;

/** Add the run-private simple product, or the shared-SKU fallback on secretless forks. */
async function addFirstProductToCart(page: Page) {
	await addCheckoutProbeProduct(page);
}

/**
 * Open the cart "+" dropdown menu and click a menu item by testID.
 * The add-cart-item actions (Fee, Shipping, etc.) are now behind a single
 * dropdown trigger in the cart header.
 */
async function openCartMenuAndClick(page: Page, menuItemTestId: string) {
	await ensureRegisterOpen(page);
	await page.getByTestId('add-cart-item-menu').click();
	const menuItem = page.getByTestId(menuItemTestId);
	await expect(menuItem).toBeVisible({ timeout: 5_000 });
	await menuItem.click();
}

test.describe('POS Cart', () => {
	test('should show guest customer by default', async ({ posPage: page }) => {
		await ensureRegisterOpen(page);
		await expect(page.getByTestId('cart-customer-name')).toBeVisible();
	});

	test('should add a product to the cart and show checkout button', async ({
		posPage: page,
	}, testInfo) => {
		// The budget is for the add, not the sync: measure after the startup writes drain.
		await waitForCadenceStart(page);
		await beginCartAddMeasurement(page);
		await addFirstProductToCart(page);
		await expect(page.getByTestId('cart-quantity-input').first()).toHaveText('1');
		await expectCartAddMeasurement(page, testInfo, CART_ADD_BUDGET_MS);
	});

	test('should absorb twenty rapid adds and paint the exact quantity', async ({
		posPage: page,
	}, testInfo) => {
		// One product identity for all twenty adds: the run-private probe's own add
		// control. Secretless forks fall back to a page-wide first tile, which cannot
		// promise the same product after the setup add, so they skip (declared-missing
		// capability, not a failure).
		const tile = checkoutProbeAddControl(page);
		test.skip(
			tile === null,
			'twenty-add burst needs the run-private simple product (E2E_PRODUCT_WRITER credentials)'
		);
		await addFirstProductToCart(page);
		// Provisional: after two green four-device runs, tighten to observed CI
		// maximum plus ~30%, as with assert-cart-add-timing.yml.
		const budgetMs = 8_000;
		const burstStartedAt = await page.evaluate(() => performance.now());
		let settledMs: number | null = null;
		try {
			for (let index = 0; index < 19; index += 1) {
				await tile!.click();
				if (index < 18) await page.waitForTimeout(200);
			}
			await expect(page.getByTestId('cart-quantity-input').first()).toHaveText('20', {
				timeout: 20_000,
			});
			settledMs = await page.evaluate((start) => performance.now() - start, burstStartedAt);
			expect(settledMs, 'First burst click → quantity 20 in the DOM').toBeLessThanOrEqual(budgetMs);
		} finally {
			await testInfo.attach('cart-add-burst', {
				body: JSON.stringify({
					metric: 'first-burst-click-to-quantity-20-in-dom',
					platform: 'web',
					project: testInfo.project.name,
					adds: 20,
					paceMs: 200,
					budgetMs,
					settledMs,
				}),
				contentType: 'application/json',
			});
		}
	});

	test('should update quantity in cart', async ({ posPage: page }) => {
		await addFirstProductToCart(page);

		const quantityButton = page.getByTestId('cart-quantity-input').first();
		await expect(quantityButton).toBeVisible({ timeout: 15_000 });
		await quantityButton.click();

		const numpad = page.locator('[data-radix-popper-content-wrapper]').first();
		await expect(numpad).toBeVisible({ timeout: 15_000 });
		await page.keyboard.type('3');
		await page.getByTestId('keypad-key-done').click();
		// A keyboard-wedge scanner's Enter used to press the refocused quantity
		// trigger and reopen the numpad for the wrong row. The burst is shorter than
		// the store's minimum code length on purpose: it never reaches the catalog,
		// and the assertion is only that the terminator did not act on the button.
		await expect(numpad).toBeHidden();
		await expect(quantityButton).toBeFocused();
		await page.keyboard.type('1234567');
		await page.keyboard.press('Enter');
		await expect(numpad).toBeHidden();
	});

	test('should allow entering multiple digits in numpad without resetting', async ({
		posPage: page,
	}) => {
		await addFirstProductToCart(page);

		const quantityButton = page.getByTestId('cart-quantity-input').first();
		await expect(quantityButton).toBeVisible({ timeout: 15_000 });
		await quantityButton.click();

		const numpad = page.locator('[data-radix-popper-content-wrapper]').first();
		await expect(numpad).toBeVisible({ timeout: 15_000 });
		// The keypad's first digit replaces the quantity and later digits append (decision 36).
		for (const digit of '123') await page.getByTestId(`keypad-key-${digit}`).click();
		await expect(page.getByTestId('quantity-keypad-value')).toHaveText('123');

		await page.getByTestId('keypad-key-done').click();
		await expect(numpad).toBeHidden();
		await expect(quantityButton).toHaveText(/123/, { timeout: 15_000 });
	});

	test('should add multiple different products', async ({ posPage: page }, testInfo) => {
		test.slow(); // Two sequential server searches can each consume the 120s response budget.
		expect(testInfo.timeout).toBeGreaterThanOrEqual(240_000);

		if (await tryAddRunPrivateSimpleProduct(page)) {
			expect(await tryAddRunPrivateSimpleProduct(page, 1)).toBe(true);
			return;
		}

		// Secretless forks retain the former two-catalog-product path below.
		// Works in both grid (product-tile) and table (add-to-cart-button) views
		const tile = page.getByTestId('product-tile');
		const tableButton = page.getByTestId('add-to-cart-button');

		// Wait for products to render in whichever view mode is active
		await expect(tile.first().or(tableButton.first())).toBeVisible({ timeout: 15_000 });

		// A marker already settled visible above; one-shot picks which view rendered.
		const isTileVisible = await tile.first().isVisible();
		const buttons = isTileVisible ? tile : tableButton;

		await buttons.nth(0).click();
		await page.waitForTimeout(500);

		await buttons.nth(1).click();
		await page.waitForTimeout(500);

		await expect(page.getByTestId('checkout-button')).toBeVisible();
	});

	test('should void an order to clear cart', async ({ posPage: page }) => {
		await addFirstProductToCart(page);

		await openOrderSheet(page);
		await page.getByTestId('void-button').click();
		await page.waitForTimeout(1_500);

		await expect(page.getByTestId('checkout-button')).not.toBeVisible({
			timeout: 10_000,
		});
	});

	test('cart subtotal and checkout total', async ({ posPage: page }) => {
		await addFirstProductToCart(page);

		await expect(page.getByTestId('cart-subtotal')).toBeVisible({ timeout: 15_000 });

		const checkoutButton = page.getByTestId('checkout-button');
		const buttonText = await checkoutButton.textContent();
		expect(buttonText).toMatch(/\d/);
	});
});

/**
 * SAVE-TO-SERVER TOTALS PARITY — the regression that motivated the whole
 * tax-parity oracle (woocommerce-pos#1545): a one-product cart saved to the
 * server came back with DIFFERENT totals (server taxed from the site base
 * instead of the POS store), and the only symptom was the "your store changed
 * this order's totals" banner. Parity is the invariant; the banner is the
 * cashier-facing alarm. This spec asserts both, store-agnostically: whatever
 * this store's rates are, the server must agree with the POS about them.
 *
 * Writes to the shared live store → follows the labelling and cleanup
 * contract in order-lifecycle.ts.
 */
liveTest.describe('POS Cart - save to server parity (live store)', () => {
	liveTest(
		'a plain one-product cart saves with identical totals and no divergence banner',
		async ({ posPage: page, trackOrder }) => {
			const label = newRunLabel();
			await addFirstProductToCart(page);
			await stampRunLabel(page, label);

			// The cart total the cashier sees, captured before the save. Raw trimmed
			// text, NOT digits-only (#1114 review): stripping separators collapses
			// decimal position ("45.00" and "450.0" both become "4500"), and since
			// this exact string is later compared against the SAME source, the
			// verbatim text is both safe across locales and strictly stronger.
			const checkoutButton = page.getByTestId('checkout-button');
			const cartTotalText = ((await checkoutButton.textContent()) ?? '').trim();
			expect(cartTotalText, 'cart must show a total').not.toBe('');
			expect(cartTotalText, 'cart total must contain an amount').toMatch(/\d/);

			// The till's own aggregate, captured BEFORE the save — this must not move
			// below the click. The ack is adopted into the resident order (the POS
			// mirrors the server's money, ADR 0032), so a read taken after the
			// response has landed can race that adoption and end up comparing the
			// server's total against itself: green whatever the server did.
			const cart = await readCartMoney(page);

			const recordId = await cartRecordUuid(page);
			const saved = page.waitForResponse(createPushOrdersResponseMatcher(recordId), {
				timeout: 90_000,
			});
			saved.catch(() => {});

			await openOrderSheet(page);
			await page.getByTestId('save-to-server-button').click();
			const response = await saved;
			expect(response.status(), 'save to server must succeed').toBeLessThan(400);

			const envelope = (response.request().postDataJSON() ?? {}) as {
				recordId?: string;
				payload?: OrderPayload;
			};
			const sent = envelope.payload ?? {};
			const ack = (await response.json().catch(() => null)) as {
				document?: ServerOrder;
			} | null;
			const doc = ack?.document;
			expect(doc?.id, 'ack must carry the created order').toBeTruthy();
			trackOrder({ id: Number(doc!.id), uuid: envelope.recordId, label });

			// PARITY: the server recorded the numbers the POS rang up. Rate-set
			// equality first — a tax-location mismatch swaps the rate SET even when
			// amounts land close together. Unconditional over both sets (#1114
			// review): [] === [] on a tax-free store, and a dropped client line tax
			// fails instead of skipping. The client's rates come from the LINE taxes
			// it pushes, not from `tax_lines`, which is readonly aggregate the POS
			// stopped sending in #1507.
			expectRateSetParity(
				posAppliedRateIds(sent),
				doc!.tax_lines,
				'server tax rates must equal the rates the POS applied'
			);
			// AGGREGATE PARITY against the TILL, not against the push body (#1507):
			// WooCommerce authors `total` and `cart_tax` from the lines, so the POS
			// no longer puts them on the wire and a sent-vs-ack comparison would be
			// comparing against nothing. What must hold is ADR 0032 §2 — the till's
			// arithmetic equals the store's — and the till's figure is the one the
			// cashier is looking at, captured above before the ack could rewrite it.
			expectMoneyMatches(doc!.total, cart.total, 'order total parity (cart vs server)');

			// The money the cashier sees must be stable across the save. Wait for the
			// TERMINAL write signal first (#1114 review): the save button re-enables
			// when the round trip completes, so the reconciliation that could rewrite
			// the rendered total has run before we compare — a bare toPass would
			// succeed instantly on the pre-save rendering.
			await openOrderSheet(page);
			await expect(page.getByTestId('save-to-server-button')).toBeEnabled({ timeout: 30_000 });
			const totalNow = ((await checkoutButton.textContent()) ?? '').trim();
			expect(totalNow, 'cart total must be unchanged by the save round trip').toBe(cartTotalText);

			// RE-ARMED (was parked on woocommerce-pos#1548): the client now emits
			// tax_lines at WooCommerce STORAGE precision (mono#1117 — raw 6dp
			// per-rate sums under round-at-subtotal), so a plain sale's ack matches
			// what the cart pushed and the cashier-facing alarm must stay down.
			await expect(
				page.getByTestId('order-totals-changed-banner'),
				'a plain sale must not trigger the totals-changed banner'
			).not.toBeVisible();
		}
	);
});

test.describe('POS Cart - Add Items Menu', () => {
	test('should show the add-cart-item dropdown menu', async ({ posPage: page }) => {
		await ensureRegisterOpen(page);
		const trigger = page.getByTestId('add-cart-item-menu');
		await expect(trigger).toBeVisible({ timeout: 15_000 });
		await trigger.click();

		// All non-pro menu items should be visible
		await expect(page.getByTestId('menu-add-misc-product')).toBeVisible({ timeout: 5_000 });
		await expect(page.getByTestId('menu-add-fee')).toBeVisible();
		await expect(page.getByTestId('menu-add-shipping')).toBeVisible();
	});

	test('should add a fee via the dropdown menu', async ({ posPage: page }) => {
		await addFirstProductToCart(page);

		await openCartMenuAndClick(page, 'menu-add-fee');

		const dialog = page.getByRole('dialog');
		await expect(dialog).toBeVisible({ timeout: 15_000 });
		const addToCartButton = page.getByTestId('add-to-cart-submit');
		await expect(addToCartButton).toBeVisible({ timeout: 15_000 });
		await addToCartButton.click();
		await expect(page.getByTestId('checkout-button')).toBeVisible({ timeout: 15_000 });
	});

	test('should add shipping via the dropdown menu', async ({ posPage: page }) => {
		await addFirstProductToCart(page);

		await openCartMenuAndClick(page, 'menu-add-shipping');

		const dialog = page.getByRole('dialog');
		await expect(dialog).toBeVisible({ timeout: 15_000 });
		const addToCartButton = page.getByTestId('add-to-cart-submit');
		await expect(addToCartButton).toBeVisible({ timeout: 15_000 });
		await addToCartButton.click();
		await expect(page.getByTestId('checkout-button')).toBeVisible({ timeout: 15_000 });
	});

	test('should add a miscellaneous product via the dropdown menu', async ({ posPage: page }) => {
		await openCartMenuAndClick(page, 'menu-add-misc-product');

		const dialog = page.getByRole('dialog');
		await expect(dialog).toBeVisible({ timeout: 15_000 });
		const addToCartButton = page.getByTestId('add-to-cart-submit');
		await expect(addToCartButton).toBeVisible({ timeout: 15_000 });
		await addToCartButton.click();
		await expect(page.getByTestId('checkout-button')).toBeVisible({ timeout: 15_000 });
	});

	test('should close the dialog without adding an item', async ({ posPage: page }) => {
		await addFirstProductToCart(page);

		await openCartMenuAndClick(page, 'menu-add-fee');

		const dialog = page.getByRole('dialog');
		await expect(dialog).toBeVisible({ timeout: 15_000 });

		// Close via Escape key
		await page.keyboard.press('Escape');
		await expect(dialog).not.toBeVisible({ timeout: 5_000 });
	});
});
