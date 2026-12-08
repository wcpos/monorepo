import { getErrorMessage, getLogger } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';

import { pbkdf2Available, pbkdf2Sha256 } from './pbkdf2';
import {
	currentOfflinePinSite,
	isValidUserId,
	OFFLINE_PIN_TRIES,
	readOfflinePinRecord,
	recordPinStatus,
	writeOfflinePinRecord,
} from './store';
import { constantTimeEqual, parsePinVerifier, PIN_VERIFIER_HASH_BYTES } from './verifier';

const logger = getLogger(['wcpos', 'auth', 'offline-pin']);

export type OfflinePinResult = 'ok' | 'wrong' | 'locked' | 'unavailable';

/** The store's own PIN rule; no trimming. */
const PIN_FORMAT = /^[0-9]{4,6}$/;

/** One check at a time per `${siteUuid}:${cashierId}`, so two quick submits never share a count. */
const chains = new Map<string, Promise<unknown>>();

async function checkPin(
	siteUuid: string,
	cashierId: number,
	pin: string
): Promise<OfflinePinResult> {
	const record = await readOfflinePinRecord(siteUuid, cashierId);
	if (!record) return 'unavailable';
	// The floor again, as defence in depth: a stored record below it is never used.
	const parsed = parsePinVerifier(record.verifier);
	if (parsed.kind !== 'valid') return 'unavailable';
	recordPinStatus(siteUuid, cashierId, 'set');

	// Any doubt about the count is a lock.
	const stored: unknown = record.wrong_tries;
	const wrongTries =
		typeof stored === 'number' && Number.isSafeInteger(stored) && stored >= 0
			? stored
			: OFFLINE_PIN_TRIES;
	if (wrongTries >= OFFLINE_PIN_TRIES) return 'locked';

	// A string outside the store's rule can never match, so it is not a guess: no try, no derive.
	if (!PIN_FORMAT.test(pin)) return 'wrong';

	// Charged before the derive: killing the app mid-derive still costs the try.
	const { verifier, salt, hash } = parsed;
	await writeOfflinePinRecord(siteUuid, cashierId, { verifier, wrong_tries: wrongTries + 1 });

	// For ASCII digits the char codes are exactly the UTF-8 bytes; no TextEncoder needed.
	const bytes = Uint8Array.from(pin, (char) => char.charCodeAt(0));
	const started = Date.now();
	let derived: Uint8Array;
	try {
		derived = await pbkdf2Sha256(bytes, salt, verifier.iterations, PIN_VERIFIER_HASH_BYTES);
	} catch (error) {
		// The charge stays.
		logger.error('Offline PIN check could not run', {
			code: ERROR_CODES.AUTH_UNEXPECTED,
			context: { error: getErrorMessage(error) },
		});
		return 'unavailable';
	}
	const ms = Date.now() - started;

	let result: OfflinePinResult;
	if (constantTimeEqual(derived, hash)) {
		await writeOfflinePinRecord(siteUuid, cashierId, { verifier, wrong_tries: 0 });
		result = 'ok';
	} else {
		result = wrongTries + 1 >= OFFLINE_PIN_TRIES ? 'locked' : 'wrong';
	}
	logger.debug('Offline PIN check', { context: { result, ms } });
	return result;
}

export async function verifyPinOffline(cashierId: number, pin: string): Promise<OfflinePinResult> {
	try {
		const siteUuid = await currentOfflinePinSite(); // null when no DB is bound
		if (!siteUuid || !isValidUserId(cashierId) || !pbkdf2Available()) return 'unavailable';

		const key = `${siteUuid}:${cashierId}`;
		const run = (chains.get(key) ?? Promise.resolve()).then(() =>
			checkPin(siteUuid, cashierId, pin)
		);
		const settled = run.catch(() => undefined);
		chains.set(key, settled);
		void settled.then(() => {
			if (chains.get(key) === settled) chains.delete(key);
		});
		return await run;
	} catch (error) {
		// A read or write that failed: never unlock on it, and any charge already written stays.
		logger.error('Offline PIN check could not run', {
			code: ERROR_CODES.AUTH_UNEXPECTED,
			context: { error: getErrorMessage(error) },
		});
		return 'unavailable';
	}
}
