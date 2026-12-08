/**
 * Device-local storage of each saved cashier's offline PIN verifier and wrong-try count.
 *
 * Never imports `./pbkdf2`: hydration, login and the stamp refresh load this file, and
 * none of them should pull in the derive.
 */
import { getLogger } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';
import {
	readOfflinePinDocument,
	removeOfflinePinDocument,
	writeOfflinePinDocument,
} from '@wcpos/query/user-db';
import type { SessionAppState, UserDatabase } from '@wcpos/query/user-db';

import { parsePinVerifier, type PinVerifier } from './verifier';

const logger = getLogger(['wcpos', 'auth', 'offline-pin']);

/** spec §11; desk ruling 8 Dec 2026: the fifth wrong try offline locks. */
export const OFFLINE_PIN_TRIES = 5;
/** One RxDB local document per saved cashier per site on the user DB: never replicated, no schema. */
export const OFFLINE_PIN_DOC_PREFIX = 'offline-pin:';

export interface OfflinePinRecord {
	verifier: PinVerifier;
	wrong_tries: number;
}

export type PinStatus = 'set' | 'not-set' | 'unknown';

/** `lift`: the store itself said the PIN was right online, so the offline count resets. */
export type StorePinOptions = { lift?: boolean };

let boundDB: UserDatabase | null = null;
let boundPointer: SessionAppState | null = null;
/** The last site `currentOfflinePinSite()` returned: the synchronous status reads under it. */
let lastSite: string | null = null;
/** Keyed `${siteUuid}:${userId}`; describes the bound database only. */
const statusCache = new Map<string, PinStatus>();
/** One store or check at a time per `${siteUuid}:${userId}`, so neither overwrites the other's write. */
const chains = new Map<string, Promise<unknown>>();

export function runSerialised<T>(key: string, task: () => Promise<T>): Promise<T> {
	const run = (chains.get(key) ?? Promise.resolve()).then(task);
	const settled = run.catch(() => undefined);
	chains.set(key, settled);
	void settled.then(() => {
		if (chains.get(key) === settled) chains.delete(key);
	});
	return run;
}

/** A log context without the message, stack or parameters: RxError puts the row in its message. */
export function safeErrorContext(error: unknown): { error: string } {
	const code = typeof error === 'object' ? (error as { code?: unknown } | null)?.code : null;
	if (typeof code === 'string') return { error: code };
	return { error: error instanceof Error ? error.name : 'unknown' };
}

/** A WordPress user id: a positive safe integer. */
export function isValidUserId(userId: number): boolean {
	return Number.isSafeInteger(userId) && userId > 0;
}

function recordKey(siteUuid: string, userId: number): string {
	return `${OFFLINE_PIN_DOC_PREFIX}${siteUuid}:${userId}`;
}

/** Filled by store and verify; read synchronously by `pinStatusOnDevice`. */
export function recordPinStatus(siteUuid: string, userId: number, status: PinStatus): void {
	statusCache.set(`${siteUuid}:${userId}`, status);
}

/** Hydration step 1. The seams carry no DB or site, so both are bound here. */
export function bindOfflinePinDatabase(
	userDB: UserDatabase | null,
	sessionPointer: SessionAppState | null
): void {
	boundDB = userDB;
	boundPointer = sessionPointer;
	lastSite = null;
	statusCache.clear();
}

/** The current site uuid from the bound session pointer, or null (also when no DB is bound). */
export async function currentOfflinePinSite(): Promise<string | null> {
	let site: string | null = null;
	if (boundDB && boundPointer) {
		const current = await boundPointer.get('current');
		site = typeof current?.siteID === 'string' && current.siteID ? current.siteID : null;
	}
	lastSite = site;
	return site;
}

export async function readOfflinePinRecord(
	siteUuid: string,
	userId: number
): Promise<OfflinePinRecord | null> {
	if (!boundDB) return null;
	return readOfflinePinDocument<OfflinePinRecord>(boundDB, recordKey(siteUuid, userId));
}

export async function writeOfflinePinRecord(
	siteUuid: string,
	userId: number,
	record: OfflinePinRecord
): Promise<void> {
	if (!boundDB) throw new Error('Offline PIN database is not bound');
	await writeOfflinePinDocument<OfflinePinRecord>(boundDB, recordKey(siteUuid, userId), record);
}

async function removeOfflinePinRecord(siteUuid: string, userId: number): Promise<void> {
	if (boundDB) await removeOfflinePinDocument(boundDB, recordKey(siteUuid, userId));
}

/** Plain equality on the stored fields; `stored` comes from the device and may be anything. */
const sameVerifier = (stored: Partial<PinVerifier> | undefined, next: PinVerifier) =>
	(['alg', 'iterations', 'salt', 'hash'] as const).every((f) => stored?.[f] === next[f]);

/** For callers that hold the site (login, stamp refresh). `verifier` is untrusted input. Never throws. */
export async function storePinVerifierForSite(
	siteUuid: string | undefined,
	userId: number,
	verifier: unknown,
	options?: StorePinOptions
): Promise<void> {
	try {
		const reason = !boundDB
			? 'no-database'
			: !siteUuid
				? 'no-site'
				: !isValidUserId(userId)
					? 'bad-id'
					: null;
		if (reason || !siteUuid) {
			logger.warn('Offline PIN verifier not stored', { context: { reason } });
			return;
		}

		const parsed = parsePinVerifier(verifier);
		const key = `${siteUuid}:${userId}`;
		if (parsed.kind === 'valid') {
			// The count resets only on `lift` (the store's own online PIN check) or a changed verifier;
			// the same one again (page load, login, stamp refresh) keeps it verbatim, corrupt or not.
			await runSerialised(key, async () => {
				const existing =
					options?.lift === true ? null : await readOfflinePinRecord(siteUuid, userId);
				const wrong_tries =
					existing && sameVerifier(existing.verifier, parsed.verifier) ? existing.wrong_tries : 0;
				await writeOfflinePinRecord(siteUuid, userId, { verifier: parsed.verifier, wrong_tries });
			});
			recordPinStatus(siteUuid, userId, 'set');
			return;
		}

		await runSerialised(key, () => removeOfflinePinRecord(siteUuid, userId));
		if (parsed.kind === 'none') {
			recordPinStatus(siteUuid, userId, 'not-set');
			return;
		}
		recordPinStatus(siteUuid, userId, 'unknown');
		logger.warn('Offline PIN verifier refused: below the floor', {
			context: { reason: parsed.reason },
		});
	} catch (error) {
		logger.error('Offline PIN verifier could not be saved', {
			code: ERROR_CODES.LOCAL_DB_WRITE_FAILED,
			context: safeErrorContext(error),
		});
	}
}

/** 635A's seam: the current site. Never throws. */
export async function storePinVerifier(
	cashierId: number,
	verifier: PinVerifier | null,
	options?: StorePinOptions
): Promise<void> {
	let siteUuid: string | null = null;
	try {
		siteUuid = await currentOfflinePinSite();
	} catch (error) {
		logger.error('Offline PIN verifier could not be saved', {
			code: ERROR_CODES.LOCAL_DB_WRITE_FAILED,
			context: safeErrorContext(error),
		});
		return;
	}
	if (!siteUuid) {
		logger.warn('Offline PIN verifier not stored', { context: { reason: 'no-site' } });
		return;
	}
	await storePinVerifierForSite(siteUuid, cashierId, verifier, options);
}

/** 635A's seam, synchronous: from an in-memory cache filled by store and verify. */
export function pinStatusOnDevice(cashierId: number): PinStatus {
	if (!lastSite || !isValidUserId(cashierId)) return 'unknown';
	return statusCache.get(`${lastSite}:${cashierId}`) ?? 'unknown';
}
