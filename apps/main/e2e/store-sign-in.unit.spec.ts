import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';

import { signInToStore } from './store-sign-in';
import { expect, test } from './test';

import type { AddressInfo } from 'node:net';

test.use({ trace: 'off' });

const nonce = randomUUID();
const session = randomUUID();
const appOrigin = 'https://app.example';
const callback = `${appOrigin}/callback?access_token=access&refresh_token=refresh&state=state`;
let authUrl: string;
let mode: 'success' | 'refused' | 'permissions' | 'foreign';
let body: URLSearchParams;
let headers: IncomingHttpHeaders;

const server = createServer((request, response) => {
	if (request.method === 'GET') {
		response.writeHead(200, {
			'Content-Type': 'text/html',
			'Set-Cookie': 'proxy=store; Path=/; HttpOnly',
		});
		response.end(`
			<form method="post" action="">
				<input id="wcpos-user-login" name="wcpos-log">
				<input id="wcpos-user-pass" name="wcpos-pwd" type="password">
				<input type="hidden" name="_wpnonce" value="${nonce}">
				<input type="hidden" name="auth_session" value="${session}">
				<input type="hidden" name="_wp_http_referer" value="/auth">
				<input name="wcpos_website" value="">
				<button id="wcpos-submit" name="wcpos-submit" value="Log In">Log In</button>
			</form>
		`);
		return;
	}

	let data = '';
	request.setEncoding('utf8');
	request.on('data', (chunk) => {
		data += chunk;
	});
	request.on('end', () => {
		body = new URLSearchParams(data);
		headers = request.headers;
		if (mode === 'refused') {
			response.end(`Refused ${body.get('wcpos-log')} ${body.get('wcpos-pwd')}`);
		} else if (mode === 'permissions') {
			response.end('/wp-content/uploads/wc-logs/error.log: Permission denied');
		} else {
			const location = mode === 'foreign' ? 'https://other.example/?access_token=access' : callback;
			response.writeHead(302, { Location: location });
			response.end();
		}
	});
});

test.beforeAll(async () => {
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	authUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth`;
});

test.afterAll(async () => {
	server.close();
	await once(server, 'close');
});

test('submits the form fields, credentials, cookie and browser user agent', async ({
	context,
	page,
}) => {
	mode = 'success';
	const credentials = { username: randomUUID(), password: randomUUID() };
	const result = await signInToStore(context, authUrl, appOrigin, credentials);
	expect(result).toBe(callback);
	expect(body.get('wcpos-log') === credentials.username).toBe(true);
	expect(body.get('wcpos-pwd') === credentials.password).toBe(true);
	expect(body.get('_wpnonce')).toBe(nonce);
	expect(body.get('auth_session')).toBe(session);
	expect(body.get('_wp_http_referer')).toBe('/auth');
	expect(body.get('wcpos_website')).toBe('');
	expect(body.get('wcpos-submit')).toBe('Log In');
	expect(headers.cookie).toBe('proxy=store');
	expect(headers['user-agent']).toBe(await page.evaluate(() => navigator.userAgent));
});

test('keeps typed credentials out of the trace', async ({ context }, testInfo) => {
	mode = 'success';
	const username = randomUUID();
	const password = randomUUID();
	const path = testInfo.outputPath('trace.zip');
	const requestPath = testInfo.outputPath('request-trace.zip');
	// Playwright traces context.request separately from page traffic.
	const options = { screenshots: true, snapshots: true, sources: true };
	await context.tracing.start(options);
	await context.request.tracing.start(options);
	await signInToStore(context, authUrl, appOrigin, { username, password });
	await context.tracing.stop({ path });
	await context.request.tracing.stop({ path: requestPath });
	const [pageTrace, requestTrace] = [path, requestPath].map((zip) =>
		execFileSync('unzip', ['-p', zip], { maxBuffer: 64 * 1024 * 1024 })
	);
	for (const zip of [path, requestPath]) {
		rmSync(zip);
	}
	expect(pageTrace.includes(nonce)).toBe(true);
	for (const trace of [pageTrace, requestTrace]) {
		expect(trace.includes(username)).toBe(false);
		expect(trace.includes(password)).toBe(false);
	}
});

test('reports refusal without echoing credentials', async ({ context }) => {
	mode = 'refused';
	const username = randomUUID();
	const password = randomUUID();
	const message = await signInToStore(context, authUrl, appOrigin, { username, password }).catch(
		(error: Error) => error.message
	);
	expect(message.includes(username)).toBe(false);
	expect(message.includes(password)).toBe(false);
	expect(message).toBe('Store sign-in did not return to the app (HTTP 200)');
});

test('reports the WordPress log permission error', async ({ context }) => {
	mode = 'permissions';
	const credentials = { username: randomUUID(), password: randomUUID() };
	await expect(signInToStore(context, authUrl, appOrigin, credentials)).rejects.toThrow(
		'WordPress cannot write to wp-content/uploads/wc-logs, so OAuth callback headers cannot be sent. Restore the dev server directory ownership/permissions and rerun E2E.'
	);
});

test('refuses a redirect with a token to another origin', async ({ context }) => {
	mode = 'foreign';
	const credentials = { username: randomUUID(), password: randomUUID() };
	await expect(signInToStore(context, authUrl, appOrigin, credentials)).rejects.toThrow(
		'Store sign-in did not return to the app (HTTP 302)'
	);
});
