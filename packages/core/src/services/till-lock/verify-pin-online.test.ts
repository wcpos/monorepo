import { log } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';

import { PIN_CODES, PIN_ROUTE } from './pin-contract';
import { verifyPinOnline } from './verify-pin-online';

jest.mock('@wcpos/utils/logger', () => {
	const spy = () => jest.fn();
	return {
		log: { error: spy(), warn: spy(), info: spy(), debug: spy(), success: spy(), trace: spy() },
	};
});

const PIN = '482913';
const verifier = { alg: 'pbkdf2-sha256', iterations: 1000, salt: 'c2FsdA', hash: 'aGFzaA' };

/** An axios-shaped failure that carries the request body, as a real one does. */
function failure(status?: number, code?: string, headers: Record<string, unknown> = {}) {
	return Object.assign(new Error(`Request failed with status code ${status}`), {
		config: { data: JSON.stringify({ user_id: 7, pin: PIN }) },
		response: status === undefined ? undefined : { status, data: code ? { code } : {}, headers },
	});
}
const resolving = (data: unknown) => ({ post: jest.fn(async () => ({ data, status: 200 })) });
const rejecting = (error: unknown) => ({
	post: jest.fn(async () => {
		throw error;
	}),
});

beforeEach(() => jest.clearAllMocks());

it('posts user_id and pin to PIN_ROUTE and returns ok with the verifier', async () => {
	const http = resolving({ id: 7, pin_verifier: verifier });
	await expect(verifyPinOnline(http, 7, PIN)).resolves.toEqual({ kind: 'ok', verifier });
	expect(http.post).toHaveBeenCalledWith(PIN_ROUTE, { user_id: 7, pin: PIN });
	await expect(verifyPinOnline(resolving({ id: 7, pin_verifier: null }), 7, PIN)).resolves.toEqual({
		kind: 'ok',
		verifier: null,
	});
});

it('accepts the cashier id as a numeric string', async () => {
	await expect(
		verifyPinOnline(resolving({ id: '7', pin_verifier: verifier }), 7, PIN)
	).resolves.toEqual({ kind: 'ok', verifier });
});

it('treats a 200 HTML page (captive portal) as unreachable and logs only the status', async () => {
	const html = '<html><body>Sign in to the hotel wifi</body></html>';
	await expect(verifyPinOnline(resolving(html), 7, PIN)).resolves.toEqual({ kind: 'unreachable' });
	expect(log.error).toHaveBeenCalledWith(
		expect.any(String),
		expect.objectContaining({ code: ERROR_CODES.AUTH_UNEXPECTED, context: { status: 200 } })
	);
	expect(JSON.stringify((log.error as jest.Mock).mock.calls)).not.toContain(PIN);
});

it('treats a 200 with no id as unreachable', async () => {
	await expect(verifyPinOnline(resolving({}), 7, PIN)).resolves.toEqual({ kind: 'unreachable' });
});

it('treats a 200 naming another user as unreachable', async () => {
	await expect(
		verifyPinOnline(resolving({ id: 8, pin_verifier: verifier }), 7, PIN)
	).resolves.toEqual({ kind: 'unreachable' });
});

it('treats a 200 whose id is not exactly the cashier, or with no pin_verifier key, as unreachable', async () => {
	for (const [data, userId] of [
		[{ id: '0x7', pin_verifier: null }, 7],
		[{ id: ' 7 ', pin_verifier: null }, 7],
		[{ id: [7], pin_verifier: null }, 7],
		[{ id: 7 }, 7],
		[{ id: true, pin_verifier: null }, 1],
	] as const) {
		await expect(verifyPinOnline(resolving(data), userId, PIN)).resolves.toEqual({
			kind: 'unreachable',
		});
	}
	expect(log.error).toHaveBeenCalledTimes(5);
});

it('treats a 200 with an empty string or null body as unreachable', async () => {
	for (const data of ['', null]) {
		await expect(verifyPinOnline(resolving(data), 7, PIN)).resolves.toEqual({
			kind: 'unreachable',
		});
	}
});

it('maps wcpos_pin_refused to wrong', async () => {
	await expect(
		verifyPinOnline(rejecting(failure(403, PIN_CODES.refused)), 7, PIN)
	).resolves.toEqual({ kind: 'wrong' });
});

it('maps 429 / wcpos_pin_locked to locked, minutes from Retry-After, else 15', async () => {
	const run = (error: unknown) => verifyPinOnline(rejecting(error), 7, PIN);
	await expect(run(failure(429, PIN_CODES.locked, { 'retry-after': '600' }))).resolves.toEqual({
		kind: 'locked',
		minutes: 10,
	});
	await expect(run(failure(429, undefined, { 'retry-after': '61' }))).resolves.toEqual({
		kind: 'locked',
		minutes: 2,
	});
	await expect(run(failure(429, undefined, { 'retry-after': '5' }))).resolves.toEqual({
		kind: 'locked',
		minutes: 1,
	});
	await expect(run(failure(403, PIN_CODES.locked))).resolves.toEqual({
		kind: 'locked',
		minutes: 15,
	});
	await expect(run(failure(429, undefined, { 'retry-after': 'soon' }))).resolves.toEqual({
		kind: 'locked',
		minutes: 15,
	});
});

it('maps wcpos_pin_not_set to no-pin', async () => {
	await expect(verifyPinOnline(rejecting(failure(409, PIN_CODES.notSet)), 7, PIN)).resolves.toEqual(
		{ kind: 'no-pin' }
	);
});

it('maps disabled, forbidden and invalid to refused', async () => {
	for (const [status, code] of [
		[403, PIN_CODES.disabled],
		[403, PIN_CODES.forbidden],
		[400, PIN_CODES.invalid],
		[404, undefined],
	] as const) {
		await expect(verifyPinOnline(rejecting(failure(status, code)), 7, PIN)).resolves.toEqual({
			kind: 'refused',
		});
	}
	expect(log.error).toHaveBeenCalledTimes(4);
});

it('maps no response and 5xx to unreachable', async () => {
	await expect(verifyPinOnline(rejecting(failure()), 7, PIN)).resolves.toEqual({
		kind: 'unreachable',
	});
	await expect(verifyPinOnline(rejecting(failure(503)), 7, PIN)).resolves.toEqual({
		kind: 'unreachable',
	});
	await expect(verifyPinOnline(rejecting(new Error('Network Error')), 7, PIN)).resolves.toEqual({
		kind: 'unreachable',
	});
});

it('never logs the PIN', async () => {
	const errors = [
		failure(),
		failure(500),
		failure(401, PIN_CODES.refused),
		failure(429, PIN_CODES.locked, { 'retry-after': '60' }),
		failure(409, PIN_CODES.notSet),
		failure(403, PIN_CODES.disabled),
		failure(403, PIN_CODES.forbidden),
		failure(400, PIN_CODES.invalid),
		failure(418),
	];
	for (const error of errors) await verifyPinOnline(rejecting(error), 7, PIN);
	await verifyPinOnline(resolving({ id: 7, pin_verifier: verifier }), 7, PIN);
	await verifyPinOnline(resolving('<html>portal</html>'), 7, PIN);
	const logged = Object.values(log).flatMap((fn) => (fn as jest.Mock).mock.calls);
	expect(logged.length).toBeGreaterThan(0);
	const seen = new WeakSet<object>();
	const text = JSON.stringify(logged, (_key, value) => {
		if (value instanceof Error) return { ...value, message: value.message, stack: value.stack };
		if (value && typeof value === 'object') {
			if (seen.has(value)) return undefined;
			seen.add(value);
		}
		return value;
	});
	expect(text).not.toContain(PIN);
	expect(text).not.toContain('aGFzaA');
});
