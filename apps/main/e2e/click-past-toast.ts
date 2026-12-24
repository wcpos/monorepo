import { expect, type Locator, type Page } from '@playwright/test';

/**
 * Press a control a toast can cover (the products toolbar). A toast stays for as long as the mouse
 * rests on it, so one that arrives between Playwright's mouse move and its press holds a plain
 * click until the test times out. Move the mouse off and try again: a click that timed out never
 * pressed, so this presses once.
 */
export async function clickPastToast(page: Page, control: Locator): Promise<void> {
	await expect(async () => {
		await page.mouse.move(0, 0);
		await control.click({ timeout: 8_000 });
	}).toPass({ timeout: 60_000 });
}
