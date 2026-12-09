import { pbkdf2Sync } from 'node:crypto';

import { getLogger } from '@wcpos/utils/logger';
import type { SessionAppState, UserDatabase } from '@wcpos/query/user-db';

import { pbkdf2Sha256 } from './pbkdf2';
import { bindOfflinePinDatabase, storePinVerifier } from './store';
import { verifyPinOffline } from './verify';

import type { PinVerifier } from './verifier';

jest.mock('./pbkdf2', () => {
	const actual = jest.requireActual('./pbkdf2');
	return { pbkdf2Available: jest.fn(() => true), pbkdf2Sha256: jest.fn(actual.pbkdf2Sha256) };
});

const SALT = Buffer.from([3, 1, 4, 1, 5, 9, 2, 6, 5, 3, 5, 8, 9, 7, 9, 3]);
const VALID: PinVerifier = {
	alg: 'pbkdf2-sha256',
	iterations: 100000,
	salt: SALT.toString('base64'),
	hash: pbkdf2Sync('835291', SALT, 100000, 32, 'sha256').toString('base64'),
};

/** The next local-document write rejects with this, then writes work again. */
let writeError: Error | null = null;

// JSON, not structuredClone: jest's host-realm clone fails the verifier's plain-object check.
function makeUserDB() {
	const docs = new Map<string, unknown>();
	return {
		getLocal: async (id: string) =>
			docs.has(id)
				? {
						toJSON: () => ({ data: JSON.parse(JSON.stringify(docs.get(id))) }),
						remove: async () => {
							docs.delete(id);
						},
					}
				: null,
		upsertLocal: async (id: string, data: unknown) => {
			const failure = writeError;
			writeError = null;
			if (failure) throw failure;
			docs.set(id, JSON.parse(JSON.stringify(data)));
		},
		insertLocal: async (id: string, data: unknown) => {
			docs.set(id, JSON.parse(JSON.stringify(data)));
		},
	} as unknown as UserDatabase;
}

it('no log call carries the PIN or the verifier', async () => {
	const logger = getLogger([]) as unknown as Record<string, jest.Mock>;
	const loggerMethods = ['debug', 'info', 'warn', 'error', 'success'].map((name) => logger[name]);
	loggerMethods.forEach((method) => method.mockClear());
	const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
		jest.spyOn(console, name).mockImplementation(() => undefined)
	);

	try {
		const pointer = { get: async () => ({ siteID: 'site-1' }) } as unknown as SessionAppState;
		bindOfflinePinDatabase(makeUserDB(), pointer);

		await storePinVerifier(7, VALID);
		expect(await verifyPinOffline(7, '835291')).toBe('ok');
		for (let i = 0; i < 5; i++) await verifyPinOffline(7, '000000');
		expect(await verifyPinOffline(7, '835291')).toBe('locked');
		await storePinVerifier(7, { ...VALID, iterations: 99999 });
		await storePinVerifier(7, null);
		await storePinVerifier(7, VALID);
		jest.mocked(pbkdf2Sha256).mockRejectedValueOnce(new Error('boom'));
		expect(await verifyPinOffline(7, '835291')).toBe('unavailable');
		// RxError puts the written row in its message; the log must carry only a code or a name.
		writeError = Object.assign(new Error(`bad row ${JSON.stringify(VALID)}`), {
			code: 'RXDB_TEST',
		});
		await storePinVerifier(7, VALID);
		writeError = new Error(`bad row ${VALID.hash}`);
		expect(await verifyPinOffline(7, '835291')).toBe('unavailable');
		bindOfflinePinDatabase(null, null);
		await storePinVerifier(7, VALID);

		const calls = [...loggerMethods, ...consoleSpies].flatMap((method) => method.mock.calls);
		// The scenarios above did log: the check is not vacuous.
		expect(calls.length).toBeGreaterThanOrEqual(11); // 6 debug, 2 warn, 3 error
		const forbidden = ['835291', '000000', VALID.salt, VALID.hash, JSON.stringify(VALID), '100000'];
		for (const args of calls) {
			const text = JSON.stringify(args);
			for (const secret of forbidden) expect(text).not.toContain(secret);
		}
	} finally {
		consoleSpies.forEach((spy) => spy.mockRestore());
	}
});
