/**
 * #4225: two tills open one register, and the closure counts the drawer both of them filled.
 *
 * Covers, in two real browser contexts: till B opens the register, till A opens the same one while
 * it cannot reach the sessions routes and sells for cash, A's open is refused and joined to B's
 * session, and B's closure holds B's float and A's sale once, without A's float.
 * Fakes: the register's sessions, movements and closures (`twoTillStore`), shared by both tills.
 * The sale and its payment are real, and the order is trashed or cancelled after the test.
 */
import { expect, type Page } from '@playwright/test';

import { registerSimpleProducts } from './checkout-probe';
import {
	decimalPlaces,
	digitsOf,
	ledgerRows,
	pollOrder,
	requireTenderCheckout,
} from './checkout-shared';
import { getStoreVariant } from './fixtures';
import { CLOSE_PUSH_TIMEOUT_MS, closeRegister, openCashierSheet } from './journeys/open-register';
import { openWithFloat, seeClosed } from './journeys/open-the-register';
import { minor, wirePath } from './journeys/register-wire-stub';
import {
	addProduct,
	checkOut,
	seePaid,
	startGuestSale,
	startNextSale,
	takeCash,
} from './journeys/sell-to-a-guest';
import { twoTillStore, type TwoTillStore } from './journeys/two-till-wire-stub';
import { liveOrderTest } from './order-lifecycle';

/** The session cycle runs every 60 s and backs off from 30 s, doubling, while A is cut off. */
const REJOIN_TIMEOUT_MS = 300_000;
/** B hears of A's sale on its own session cycle: two ticks and a margin. */
const DRAWER_TIMEOUT_MS = 150_000;
const B_FLOAT = '100';
const A_FLOAT = '50';

const test = liveOrderTest.extend<{ tills: { a: Page; b: Page; store: TwoTillStore } }>({
	tills: async ({ page, browser, storeAuthorization, runPrivateSimpleProducts }, use, testInfo) => {
		// A declared dependency: its listener is attached before till A sends its first request.
		storeAuthorization();
		registerSimpleProducts(page, runPrivateSimpleProducts);
		const store = twoTillStore();
		const context = await browser.newContext();
		try {
			const b = await context.newPage();
			await store.boot(page, testInfo);
			await store.boot(b, testInfo);
			// eslint-disable-next-line react-hooks/rules-of-hooks -- Playwright fixture callback
			await use({ a: page, b, store });
		} finally {
			// Offline first: a live till without its routes would open a session on the real register.
			await Promise.all([page, ...context.pages()].map((till) => till.context().setOffline(true)));
			await context.close();
			await page.unrouteAll({ behavior: 'ignoreErrors' });
		}
	},
});

/** Open the register panel and wait for its drawer to hold this much cash, in minor units. */
async function expectDrawer(page: Page, cash: number, message: string): Promise<void> {
	await openCashierSheet(page);
	await page.getByTestId('user-sheet-drawer').click();
	const drawer = page.getByTestId('register-panel-drawer');
	const shown = async () => {
		const text = (await drawer.textContent()) ?? '';
		return digitsOf(text) ? Number(digitsOf(text)) * 10 ** (4 - decimalPlaces(text)) : null;
	};
	await expect.poll(shown, { message, timeout: DRAWER_TIMEOUT_MS }).toBe(cash);
}

async function closePanel(page: Page): Promise<void> {
	await page.getByTestId('register-panel-close').click();
	await expect(page.getByTestId('register-panel')).toBeHidden({ timeout: 15_000 });
}

test.describe('two tills on one register', () => {
	test.describe.configure({
		timeout: REJOIN_TIMEOUT_MS + 2 * DRAWER_TIMEOUT_MS + CLOSE_PUSH_TIMEOUT_MS + 300_000,
	});
	// Before the fixtures, so another project loads no page.
	test.beforeEach(async ({}, testInfo) => {
		test.skip(getStoreVariant(testInfo) !== 'pro', 'register sessions are a Pro feature');
	});

	test('the closure counts the other till’s sale once, and not its float', async ({
		tills: { a, b, store },
		request,
		storeAuthorization,
		trackOrder,
	}, testInfo) => {
		const atA = { page: a, request, testInfo, storeAuthorization, trackOrder };

		const { sessionB, sale, total, authorization } =
			await test.step('A sells while cut off', async () => {
				store.cutOff(a);
				await openWithFloat(
					{ page: b, testInfo, float: B_FLOAT },
					await seeClosed({ page: b, testInfo })
				);
				const sessionB = store.currentSession()?.id;
				expect(sessionB, 'the store holds the session B opened').toBeTruthy();

				// `openWithFloat` waits for the store's answer, which A cannot get.
				await seeClosed({ page: a, testInfo });
				await a.getByTestId('open-register-amount').fill(A_FLOAT);
				await a.getByTestId('open-register-button').click();
				await expect(a.getByTestId('add-cart-item-menu').first()).toBeVisible({ timeout: 15_000 });

				const started = await startGuestSale(atA);
				await addProduct(atA, started);
				const sale = await checkOut(atA, started);
				// Skips when the store serves no payments contract.
				const { authorization } = await requireTenderCheckout(
					request,
					testInfo,
					storeAuthorization,
					sale.mode
				);
				await takeCash(atA, sale);
				await seePaid(atA, sale);
				await startNextSale(atA, sale);

				const order = await pollOrder(
					request,
					testInfo,
					authorization,
					sale.orderId,
					(row) =>
						ledgerRows(row).some((paid) => paid.kind === 'cash' && paid.status === 'captured'),
					'the store must hold A’s captured cash payment',
					storeAuthorization
				);
				const paid = ledgerRows(order).filter((row) => row.kind === 'cash');
				expect(paid, 'one cash payment').toHaveLength(1);
				const ledgerRow = paid[0] as Record<string, unknown>;
				const sessionId = String(ledgerRow.session_id);
				expect(sessionId, 'the sale belongs to A’s own session').not.toBe(sessionB);
				store.addSale({ orderId: sale.orderId, total: String(order.total), sessionId, ledgerRow });
				return { sessionB, sale, total: minor(order.total), authorization };
			});
		expect(total, 'the sale is not free').toBeGreaterThan(0);
		const cash = minor(B_FLOAT) + total;

		await test.step('Before the join, B’s session is its own', async () => {
			const before = store.currentSession();
			expect(before?.id).toBe(sessionB);
			expect(minor((before?.expected as { cash: string }).cash)).toBe(minor(B_FLOAT));
			expect(before?.sales_count).toBe(0);
			expect(store.closures).toEqual([]);
		});

		await test.step('A is let back in, and its open is refused', async () => {
			const answered = a.waitForResponse(
				(response) =>
					response.request().method() === 'POST' &&
					/\/wcpos\/v2\/sessions$/.test(wirePath(new URL(response.url()))),
				{ timeout: REJOIN_TIMEOUT_MS }
			);
			store.letBackIn(a);
			expect((await answered).status(), 'the register is already open').toBe(409);
			await expect(a.locator('[data-sonner-toast][data-type="info"]')).toBeVisible({
				timeout: 30_000,
			});
		});

		await test.step('Both drawers hold B’s float and A’s sale', async () => {
			await expectDrawer(a, cash, 'A’s drawer holds B’s float and the sale');
			await closePanel(a);
			await expectDrawer(b, cash, 'B’s drawer holds its float and A’s sale');
		});

		await test.step('B counts and closes', async () => {
			await b.getByTestId('register-panel-close-register').click();
			await expect(b.getByTestId('count-joined-float')).toBeVisible({ timeout: 30_000 });
			await b.getByTestId('count-back').click();
			await expect(b.getByTestId('register-panel-close-register')).toBeVisible({ timeout: 15_000 });
			await closePanel(b);
			await closeRegister(b);
		});

		await test.step('The order reached the store without its session', async () => {
			const kept = await pollOrder(
				request,
				testInfo,
				authorization,
				sale.orderId,
				(row) => Array.isArray(row.meta_data),
				'the store must answer with the order’s meta_data',
				storeAuthorization
			);
			const keys = (kept.meta_data as { key: string }[]).map(({ key }) => key);
			expect(keys, 'the store lists the register’s stamp').toContain('_wcpos_register');
			expect(keys, 'a session the store never saw').not.toContain('_wcpos_session');
		});

		expect(store.closures, 'one closure pushed').toHaveLength(1);
		const [closure] = store.closures;
		const breakdowns = closure.breakdowns as Record<string, any>;
		expect(closure.session_id, 'the closure is of B’s session').toBe(sessionB);
		expect(minor((closure.till_expected as { cash: string }).cash), 'expected cash').toBe(cash);
		expect(minor((closure.counted as { cash: string }).cash), 'counted cash').toBe(cash);
		expect(minor(closure.period_sales_total), 'sales of the period').toBe(total);
		expect(breakdowns.transaction_count).toBe(1);
		expect(breakdowns.counted_sales).toEqual([{ order_uuid: sale.uuid, count: 1 }]);
		expect(minor(breakdowns.payment_methods.cash.sales), 'cash sales').toBe(total);
		expect(minor(breakdowns.opening_float.counted), 'B’s float alone').toBe(minor(B_FLOAT));
		expect(breakdowns).not.toHaveProperty('incomplete');
		expect(closure.unsynced_count).toBe(0);
	});
});
