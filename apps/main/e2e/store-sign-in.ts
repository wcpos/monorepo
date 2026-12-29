import { type BrowserContext, expect, type Locator } from '@playwright/test';

export interface StoreCredentials {
	username: string;
	password: string;
}

export async function signInToStore(
	context: BrowserContext,
	authUrl: string,
	appOrigin: string,
	credentials: StoreCredentials
): Promise<string> {
	const page = await context.newPage();
	let fields;
	try {
		await page.goto(authUrl);
		await page.waitForLoadState('networkidle');
		const username = page.locator('#user_login, #wcpos-user-login').first();
		const password = page.locator('#user_pass, #wcpos-user-pass').first();
		const submit = page.locator('#wp-submit, #wcpos-submit').first();
		await expect(username).toBeVisible({ timeout: 15_000 });
		await expect(password).toBeVisible({ timeout: 15_000 });
		await expect(submit).toBeVisible({ timeout: 15_000 });

		fields = await password.evaluate((element: HTMLInputElement) => {
			const form = element.form;
			if (!form) throw new Error('Store sign-in form not found');
			const user = form.querySelector<HTMLInputElement>('#user_login, #wcpos-user-login')!;
			const button = form.querySelector<HTMLElement>('#wp-submit, #wcpos-submit')!;
			const entries: [string, string][] = [];
			new FormData(form, button).forEach((value, name) => {
				if (typeof value === 'string') entries.push([name, value]);
			});
			return {
				action: form.action,
				entries,
				username: user.name,
				password: element.name,
				userAgent: navigator.userAgent,
			};
		});
	} finally {
		await page.close();
	}

	// Node sends the POST to keep typed credentials out of Playwright steps and traces.
	const { action, entries, username, password, userAgent } = fields;
	const cookies = await context.cookies(action);
	const cookie = cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
	const body = new URLSearchParams(entries);
	body.set(username, credentials.username);
	body.set(password, credentials.password);
	const response = await fetch(action, {
		method: 'POST',
		redirect: 'manual',
		headers: { 'user-agent': userAgent, ...(cookie && { cookie }) },
		body,
		signal: AbortSignal.timeout(60_000),
	}).catch(() => {
		throw new Error('Store sign-in request failed');
	});

	const location = response.headers.get('location');
	const callback = location && URL.parse(location, action);
	if (
		callback &&
		callback.searchParams.has('access_token') &&
		(callback.hostname === 'localhost' ||
			callback.hostname === '127.0.0.1' ||
			callback.origin === appOrigin)
	) {
		return callback.href;
	}
	const text = await response.text();
	if (text.includes('/wp-content/uploads/wc-logs/') && text.includes('Permission denied')) {
		throw new Error(
			'WordPress cannot write to wp-content/uploads/wc-logs, so OAuth callback headers cannot be sent. Restore the dev server directory ownership/permissions and rerun E2E.'
		);
	}
	throw new Error(`Store sign-in did not return to the app (HTTP ${response.status})`);
}

// Keeps the value out of the step title but not the trace. Use only with tracing off.
export async function setFieldValue(locator: Locator, value: string): Promise<void> {
	await locator.evaluate((element: HTMLInputElement, input) => {
		element.value = input;
	}, value);
}
