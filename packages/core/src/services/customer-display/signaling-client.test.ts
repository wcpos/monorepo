/** @jest-environment node */

import {
	createSignalingClient,
	DISPLAY_KEY_PATTERN,
	type HttpFunction,
	makeDisplayKey,
} from './signaling-client';

test('uses the display mailbox routes with the expected request shapes', async () => {
	const http = jest.fn(async (request) => {
		if (request.url.endsWith('/displays')) return { data: [{ id: 'display-1' }] };
		if (request.url.endsWith('/signal') && request.method === 'GET')
			return { data: { messages: [] } };
		return { data: { code: '123456', expires_at: 1788433200 } };
	}) as jest.MockedFunction<HttpFunction>;
	const client = createSignalingClient('/wcpos/v2/display/', http, null);

	await client.mintPairingCode('device-1', 7);
	await client.listDisplays('device-1');
	await client.readSignals('display-1', 12);
	await client.postSignal('display-1', {
		from: 'pos:device-1',
		to: 'display',
		type: 'offer',
		session: 'session-1',
		body: { sdp: 'offer' },
	});
	await client.forget('display-1', 'device-1');

	expect(http.mock.calls.map(([request]) => request)).toEqual([
		{
			method: 'POST',
			url: '/wcpos/v2/display/pairings',
			data: { device_id: 'device-1', store_id: 7 },
		},
		{ method: 'GET', url: '/wcpos/v2/display/displays', params: { device_id: 'device-1' } },
		{
			method: 'GET',
			url: '/wcpos/v2/display/displays/display-1/signal',
			params: { for: 'pos', since: 12 },
		},
		{
			method: 'POST',
			url: '/wcpos/v2/display/displays/display-1/signal',
			data: {
				from: 'pos:device-1',
				to: 'display',
				type: 'offer',
				session: 'session-1',
				body: { sdp: 'offer' },
			},
		},
		{
			method: 'DELETE',
			url: '/wcpos/v2/display/displays/display-1',
			params: { device_id: 'device-1' },
		},
	]);
});

test('postSignal returns the server signal id, or null when the body has none', async () => {
	const bodies: unknown[] = [{ id: 42 }, {}, { id: '42' }, null];
	const http = jest.fn(async () => ({ data: bodies.shift() })) as unknown as HttpFunction;
	const client = createSignalingClient('/wcpos/v2/display', http, null);
	const post = () =>
		client.postSignal('display-1', {
			from: 'pos:device-1',
			to: 'display',
			type: 'offer',
			session: 'session-1',
			body: {},
		});

	expect([await post(), await post(), await post(), await post()]).toEqual([42, null, null, null]);
});

test('sends the display key header on all five calls under contract 2', async () => {
	const key = 'k'.repeat(43);
	const http = jest.fn().mockResolvedValue({ data: { messages: [] } });
	const client = createSignalingClient('display', http, key);
	await client.mintPairingCode('pos', 7);
	await client.listDisplays('pos');
	await client.readSignals('screen', 0);
	await client.postSignal('screen', {
		from: 'pos',
		to: 'display',
		type: 'bye',
		session: '1',
		body: {},
	});
	await client.forget('screen', 'pos');
	expect(http).toHaveBeenCalledTimes(5);
	for (const [{ headers, ...rest }] of http.mock.calls) {
		expect(headers).toEqual({ 'X-WCPOS-Display-Key': key });
		expect(JSON.stringify(rest)).not.toContain(key);
	}
});

test('refuses an invalid display key without echoing it', () => {
	for (const key of ['', 'short-key']) {
		const create = () => createSignalingClient('display', jest.fn(), key);
		expect(create).toThrow(/^Customer display key is not valid$/);
		if (key) expect(create).not.toThrow(key);
	}
});

test('makes a 43-character base64url key from 43 bytes', () => {
	const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
	const key = makeDisplayKey(Uint8Array.from({ length: 43 }, (_, index) => index));
	expect(key).toMatch(DISPLAY_KEY_PATTERN);
	expect(key).toBe(alphabet.slice(0, 43));
	expect(() => makeDisplayKey(new Uint8Array(32))).toThrow(
		'Customer display key needs 43 random bytes'
	);
});
