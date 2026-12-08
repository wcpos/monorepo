/**
 * Device-local storage of each saved cashier's offline PIN verifier and wrong-try count.
 *
 * Never imports `./pbkdf2`: hydration, login and the stamp refresh load this file, and
 * none of them should pull in the derive.
 */
import { getErrorMessage, getLogger } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';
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

let boundDB: UserDatabase | null = null;
let boundPointer: SessionAppState | null = null;
/** The last site `currentOfflinePinSite()` returned: the synchronous status reads under it. */
let lastSite: string | null = null;
/** Keyed `${siteUuid}:${userId}`; describes the bound database only. */
const statusCache = new Map<string, PinStatus>();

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
	const doc = await boundDB.getLocal<OfflinePinRecord>(recordKey(siteUuid, userId));
	return doc?.toJSON(true).data ?? null;
}

export async function writeOfflinePinRecord(
	siteUuid: string,
	userId: number,
	record: OfflinePinRecord
): Promise<void> {
	if (!boundDB) throw new Error('Offline PIN database is not bound');
	await boundDB.upsertLocal<OfflinePinRecord>(recordKey(siteUuid, userId), record);
}

async function removeOfflinePinRecord(siteUuid: string, userId: number): Promise<void> {
	const doc = await boundDB?.getLocal<OfflinePinRecord>(recordKey(siteUuid, userId));
	if (doc) await doc.remove();
}

/** For callers that hold the site (login, stamp refresh). `verifier` is untrusted input. Never throws. */
export async function storePinVerifierForSite(
	siteUuid: string | undefined,
	userId: number,
	verifier: unknown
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
		if (parsed.kind === 'valid') {
			// The cashier's online check: a fresh verifier also lifts their offline lock.
			await writeOfflinePinRecord(siteUuid, userId, { verifier: parsed.verifier, wrong_tries: 0 });
			recordPinStatus(siteUuid, userId, 'set');
			return;
		}

		await removeOfflinePinRecord(siteUuid, userId);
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
			context: { error: getErrorMessage(error) },
		});
	}
}

/** 635A's seam: the current site. Never throws. */
export async function storePinVerifier(
	cashierId: number,
	verifier: PinVerifier | null
): Promise<void> {
	let siteUuid: string | null = null;
	try {
		siteUuid = await currentOfflinePinSite();
	} catch (error) {
		logger.error('Offline PIN verifier could not be saved', {
			code: ERROR_CODES.LOCAL_DB_WRITE_FAILED,
			context: { error: getErrorMessage(error) },
		});
		return;
	}
	if (!siteUuid) {
		logger.warn('Offline PIN verifier not stored', { context: { reason: 'no-site' } });
		return;
	}
	await storePinVerifierForSite(siteUuid, cashierId, verifier);
}

/** 635A's seam, synchronous: from an in-memory cache filled by store and verify. */
export function pinStatusOnDevice(cashierId: number): PinStatus {
	if (!lastSite || !isValidUserId(cashierId)) return 'unknown';
	return statusCache.get(`${lastSite}:${cashierId}`) ?? 'unknown';
}
