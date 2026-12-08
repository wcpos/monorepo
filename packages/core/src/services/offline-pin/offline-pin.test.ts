import { pbkdf2Sync } from 'node:crypto';

import { getLogger } from '@wcpos/utils/logger';
import type { SessionAppState, UserDatabase } from '@wcpos/query/user-db';

import { pbkdf2Available, pbkdf2Sha256 } from './pbkdf2';
import {
	bindOfflinePinDatabase,
	pinStatusOnDevice,
	storePinVerifier,
	storePinVerifierForSite,
} from './store';
import { verifyPinOffline } from './verify';

import type { PinVerifier } from './verifier';

jest.mock('./pbkdf2', () => {
	const actual = jest.requireActual('./pbkdf2');
	return {
		pbkdf2Available: jest.fn(() => true),
		pbkdf2Sha256: jest.fn(actual.pbkdf2Sha256),
	};
});

function makeVerifier(pin: string, salt: Buffer): PinVerifier {
	return {
		alg: 'pbkdf2-sha256',
		iterations: 100000,
		salt: salt.toString('base64'),
		hash: pbkdf2Sync(pin, salt, 100000, 32, 'sha256').toString('base64'),
	};
}
const VALID = makeVerifier('835291', Buffer.from([3, 1, 4, 1, 5, 9, 2, 6, 5, 3, 5, 8, 9, 7, 9, 3]));
const VALID_B = makeVerifier(
	'470615',
	Buffer.from([2, 7, 1, 8, 2, 8, 1, 8, 2, 8, 4, 5, 9, 0, 4, 5])
);

const KEY = 'offline-pin:site-1:7';
const logger = getLogger([]) as unknown as Record<'debug' | 'warn' | 'error', jest.Mock>;
const derive = jest.mocked(pbkdf2Sha256);

// JSON, not structuredClone: jest's host-realm clone fails the verifier's plain-object check.
function makeUserDB() {
	const docs = new Map<string, unknown>();
	const getLocal = jest.fn(async (id: string) =>
		docs.has(id)
			? {
					toJSON: () => ({ data: JSON.parse(JSON.stringify(docs.get(id))) }),
					remove: jest.fn(async () => {
						docs.delete(id);
					}),
				}
			: null
	);
	const upsertLocal = jest.fn(async (id: string, data: unknown) => {
		docs.set(id, JSON.parse(JSON.stringify(data)));
	});
	const insertLocal = jest.fn(async (id: string, data: unknown) => {
		if (docs.has(id)) throw new Error('conflict');
		docs.set(id, JSON.parse(JSON.stringify(data)));
	});
	return {
		docs,
		upsertLocal,
		db: { getLocal, upsertLocal, insertLocal } as unknown as UserDatabase,
	};
}

let fake: ReturnType<typeof makeUserDB>;
let currentSite: string | undefined;
const pointer = { get: async () => ({ siteID: currentSite }) } as unknown as SessionAppState;
const tries = () => (fake.docs.get(KEY) as { wrong_tries: unknown } | undefined)?.wrong_tries;

async function wrongTimes(count: number, cashierId = 7, verify = verifyPinOffline) {
	const results = [];
	for (let i = 0; i < count; i++) results.push(await verify(cashierId, '000000'));
	return results;
}

function freshModules() {
	let modules!: { verify: typeof import('./verify'); store: typeof import('./store') };
	jest.isolateModules(() => {
		modules = {
			// eslint-disable-next-line @typescript-eslint/no-require-imports
			verify: require('./verify') as typeof import('./verify'),
			// eslint-disable-next-line @typescript-eslint/no-require-imports
			store: require('./store') as typeof import('./store'),
		};
	});
	modules.store.bindOfflinePinDatabase(fake.db, pointer);
	return modules;
}

beforeEach(() => {
	jest.clearAllMocks();
	jest.mocked(pbkdf2Available).mockReturnValue(true);
	currentSite = 'site-1';
	fake = makeUserDB();
	fake.docs.set(KEY, { verifier: VALID, wrong_tries: 0 });
	bindOfflinePinDatabase(fake.db, pointer);
});

it('the right PIN is ok', async () => {
	await expect(verifyPinOffline(7, '835291')).resolves.toBe('ok');
});

it('a wrong PIN is wrong and costs one try', async () => {
	await expect(verifyPinOffline(7, '000000')).resolves.toBe('wrong');
	expect(tries()).toBe(1);
});

it('the fifth wrong try locks', async () => {
	await expect(wrongTimes(5)).resolves.toEqual(['wrong', 'wrong', 'wrong', 'wrong', 'locked']);
});

it('locked refuses the right PIN without deriving', async () => {
	await wrongTimes(5);
	derive.mockClear();
	await expect(verifyPinOffline(7, '835291')).resolves.toBe('locked');
	expect(derive).not.toHaveBeenCalled();
});

it('the lock survives an app restart', async () => {
	await wrongTimes(5);
	const fresh = freshModules();
	await expect(fresh.verify.verifyPinOffline(7, '835291')).resolves.toBe('locked');
});

it('an online check lifts the lock', async () => {
	await wrongTimes(5);
	await storePinVerifier(7, VALID);
	await expect(verifyPinOffline(7, '835291')).resolves.toBe('ok');
});

it('a right PIN offline resets the count', async () => {
	await expect(wrongTimes(4)).resolves.toEqual(Array(4).fill('wrong'));
	await expect(verifyPinOffline(7, '835291')).resolves.toBe('ok');
	await expect(wrongTimes(4)).resolves.toEqual(Array(4).fill('wrong'));
});

it('a refreshed verifier replaces the old one', async () => {
	await storePinVerifier(7, VALID);
	await storePinVerifier(7, VALID_B);
	await expect(verifyPinOffline(7, '835291')).resolves.toBe('wrong');
	await expect(verifyPinOffline(7, '470615')).resolves.toBe('ok');
});

it('a null verifier removes offline unlock', async () => {
	await storePinVerifier(7, null);
	await expect(verifyPinOffline(7, '835291')).resolves.toBe('unavailable');
	expect(fake.docs.has(KEY)).toBe(false);
});

it('a verifier below the floor from the store removes the old one', async () => {
	await storePinVerifier(7, { ...VALID, iterations: 99999 });
	await expect(verifyPinOffline(7, '835291')).resolves.toBe('unavailable');
	expect(fake.docs.has(KEY)).toBe(false);
	expect(logger.warn).toHaveBeenCalledTimes(1);
	expect(logger.warn).toHaveBeenCalledWith('Offline PIN verifier refused: below the floor', {
		context: { reason: 'iterations' },
	});
});

it.each([
	['a stored record below the floor is refused at verify time', { iterations: 99999 }],
	['an unknown alg at verify time is unavailable', { alg: 'scrypt' }],
])('%s', async (_name, change) => {
	fake.docs.set(KEY, { verifier: { ...VALID, ...change }, wrong_tries: 2 });
	await expect(verifyPinOffline(7, '835291')).resolves.toBe('unavailable');
	expect(derive).not.toHaveBeenCalled();
	expect(tries()).toBe(2);
	expect(fake.upsertLocal).not.toHaveBeenCalled();
});

it('a corrupted count fails closed', async () => {
	for (const wrong_tries of ['x', -1]) {
		fake.docs.set(KEY, { verifier: VALID, wrong_tries });
		await expect(verifyPinOffline(7, '835291')).resolves.toBe('locked');
	}
	expect(derive).not.toHaveBeenCalled();
});

it('no verifier is unavailable', async () => {
	await expect(verifyPinOffline(99, '835291')).resolves.toBe('unavailable');
	expect(fake.upsertLocal).not.toHaveBeenCalled();
	expect(fake.docs.size).toBe(1);
});

it('a PIN outside 4–6 digits costs no try', async () => {
	for (const pin of ['123', '1234567', ' 8352', '12a4', '']) {
		await expect(verifyPinOffline(7, pin)).resolves.toBe('wrong');
	}
	expect(derive).not.toHaveBeenCalled();
	expect(tries()).toBe(0);
});

it('the try is charged before the derive', async () => {
	derive.mockRejectedValueOnce(new Error('boom'));
	await expect(verifyPinOffline(7, '835291')).resolves.toBe('unavailable');
	expect(tries()).toBe(1);
});

it('concurrent tries are counted one at a time', async () => {
	fake.docs.set(KEY, { verifier: VALID, wrong_tries: 4 });
	await expect(
		Promise.all([verifyPinOffline(7, '000000'), verifyPinOffline(7, '000000')])
	).resolves.toEqual(['locked', 'locked']);
	expect(derive).toHaveBeenCalledTimes(1);
	expect(tries()).toBe(5);
});

it("one cashier's lock does not lock another", async () => {
	await storePinVerifier(8, VALID_B);
	await wrongTimes(5);
	await expect(verifyPinOffline(8, '470615')).resolves.toBe('ok');
});

it('the same user id on another site is a different cashier', async () => {
	await expect(wrongTimes(5)).resolves.toContain('locked');
	currentSite = 'site-2';
	await storePinVerifier(7, VALID_B);
	await expect(verifyPinOffline(7, '470615')).resolves.toBe('ok');
	currentSite = 'site-1';
	await expect(verifyPinOffline(7, '835291')).resolves.toBe('locked');
});

it('unbound database or no current site is unavailable', async () => {
	bindOfflinePinDatabase(null, null);
	await expect(verifyPinOffline(7, '835291')).resolves.toBe('unavailable');
	await expect(storePinVerifier(7, VALID)).resolves.toBeUndefined();
	expect(logger.warn).toHaveBeenCalledTimes(1);

	logger.warn.mockClear();
	bindOfflinePinDatabase(fake.db, pointer);
	currentSite = undefined;
	await expect(verifyPinOffline(7, '835291')).resolves.toBe('unavailable');
	await expect(storePinVerifier(7, VALID)).resolves.toBeUndefined();
	expect(logger.warn).toHaveBeenCalledTimes(1);
	expect(derive).not.toHaveBeenCalled();
	expect(fake.upsertLocal).not.toHaveBeenCalled();
});

it('no WebCrypto is unavailable and costs no try', async () => {
	jest.mocked(pbkdf2Available).mockReturnValue(false);
	await expect(verifyPinOffline(7, '835291')).resolves.toBe('unavailable');
	expect(tries()).toBe(0);
	expect(derive).not.toHaveBeenCalled();
});

it('a bad cashier id is refused', async () => {
	for (const id of [0, -1, 1.5, NaN]) {
		await expect(verifyPinOffline(id, '835291')).resolves.toBe('unavailable');
	}
	await storePinVerifierForSite('site-1', NaN, VALID);
	expect(fake.upsertLocal).not.toHaveBeenCalled();
	expect(logger.warn).toHaveBeenCalledWith('Offline PIN verifier not stored', {
		context: { reason: 'bad-id' },
	});
});

it('pinStatusOnDevice follows store and verify', async () => {
	expect(pinStatusOnDevice(7)).toBe('unknown');
	await storePinVerifier(7, VALID);
	expect(pinStatusOnDevice(7)).toBe('set');
	await storePinVerifier(7, null);
	expect(pinStatusOnDevice(7)).toBe('not-set');
	await storePinVerifier(7, { ...VALID, iterations: 99999 });
	expect(pinStatusOnDevice(7)).toBe('unknown');

	fake.docs.set(KEY, { verifier: VALID, wrong_tries: 0 });
	const fresh = freshModules();
	expect(fresh.store.pinStatusOnDevice(7)).toBe('unknown');
	await fresh.verify.verifyPinOffline(7, '000000');
	expect(fresh.store.pinStatusOnDevice(7)).toBe('set');
});
