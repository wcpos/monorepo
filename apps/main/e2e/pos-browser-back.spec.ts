import { expect } from '@playwright/test';

import { addCheckoutProbeProduct } from './checkout-probe';
import { openCheckout } from './checkout-shared';
import { ensureRegisterOpen } from './fixtures';
import { liveOrderTest, newRunLabel, stampRunLabel } from './order-lifecycle';

liveOrderTest.describe('Browser Back from another screen', () => {
	for (const [title, screen, checkout] of [
		['Back from Settings returns to the cart', 'settings', false],
		['Back from Orders returns to the cart', 'orders', false],
		['Back from Settings returns to checkout', 'settings', true],
		['Back from Orders returns to checkout', 'orders', true],
	] as const) {
		liveOrderTest(title, async ({ posPage: page, trackOrder }) => {
			await ensureRegisterOpen(page);
			await addCheckoutProbeProduct(page);
			if (checkout) {
				const label = newRunLabel();
				await stampRunLabel(page, label);
				const { mode } = await openCheckout(page, (order) => trackOrder({ ...order, label }));
				liveOrderTest.skip(mode !== 'tender', 'Legacy checkout opens a dialog over the drawer');
			}

			const route = checkout
				? /\/cart\/[0-9a-f-]{36}\/checkout(?:\/[^/]+)?$/i
				: /\/cart\/[0-9a-f-]{36}$/i;
			await page.waitForURL((url) => route.test(url.pathname));
			const pathname = new URL(page.url()).pathname;

			await page.getByTestId(`drawer-item-${screen}`).click();
			await page.waitForURL((url) => url.pathname.includes(`/${screen}`));
			await page.goBack();
			// The browser briefly shows the right URL before the router takes an extra step back.
			await page.waitForTimeout(2_000);
			expect(new URL(page.url()).pathname).toBe(pathname);
			await expect(
				page.getByTestId(checkout ? 'checkout-keypad' : 'checkout-button')
			).toBeVisible();
		});
	}
});
