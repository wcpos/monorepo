import { expect, type Locator, type Page } from '@playwright/test';

/**
 * Press a control a toast can cover (the products toolbar). A toast stays for as long as the mouse
 * rests on it, so one that arrives between Playwright's mouse move and its press holds a plain
 * click until the test times out. Move the mouse off and try again: a click that timed out never
 * pressed, so this presses once.
 * Log failed attempts so retries stay visible in CI even when the test passes.
 */
export async function clickPastToast(page: Page, control: Locator): Promise<void> {
	let attempt = 0;
	await expect(async () => {
		attempt += 1;
		try {
			await page.mouse.move(0, 0);
			await control.click({ timeout: 8_000 });
		} catch (error) {
			const [firstLine] = (error as Error).message.split(/[\r\n]/, 1);
			console.warn(
				`[click-past-toast] attempt ${attempt} on ${String(control)} failed: ${firstLine}`
			);
			throw error;
		}
	}).toPass({ timeout: 60_000 });
}
