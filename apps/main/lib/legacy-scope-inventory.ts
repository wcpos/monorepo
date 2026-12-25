import { scopeDatabaseFiles } from '@wcpos/database/scope-database-files';
import {
	containsDrainableScopeDatabaseName,
	DRAINABLE_SCOPE_DATABASE_GENERATION,
	isScopeDatabaseName,
	scopeDatabaseName,
} from '@wcpos/sync-core';
import {
	type LegacyScopeDrainOutcome,
	type StoreScopeIdentity,
	WRITTEN_BEFORE_PROTOCOL_3,
} from '@wcpos/sync-engine';
import { getLogger } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';
import {
	legacyDrainMarked,
	markLegacyDrainPending,
	rememberLegacyUnsentChanges,
} from '@wcpos/utils/unsent-changes';

import type { LegacyScopeHistory } from './legacy-scope-history';

const engineLogger = getLogger(['wcpos', 'sync', 'engine']);

/** Scopes whose drain this process started; every outcome is final until the next app start. */
export const legacyDrainsStarted = new Set<string>();

/**
 * Previous-generation databases the till may hold, besides the ones it visits. "Clear all local
 * data" deletes every one of them, so the reset count stays UNKNOWN until each has reported
 * (drained, absent, or kept with a count). How they are found differs by platform:
 *  - NATIVE lists `Documents/wcpos-sqlite` (`scopeDatabaseFiles.list()`): every drainable
 *    `pos_v6_…` file there is marked pending at boot, and only a visit (its drain) reports it.
 *  - WEB and ELECTRON cannot list their files (the sahpool worker / the main process own them).
 *    They read the till's SCOPE HISTORY (`legacy-scope-history.ts`, in the user database's local
 *    documents): every scope database name opened from this build on, plus the store registry.
 *    Removing a site keeps its scope databases (and its history entry), so the registry alone
 *    would miss them. Every name not yet CLEARED (reported nothing kept on an earlier boot) is
 *    marked pending at boot; the history is SETTLED (later boots count exactly) while it is
 *    complete and every name is cleared — opening a new scope un-settles it until that name reports.
 *    A history is complete only when it began with the app database — an install whose app
 *    database already existed at this build's first boot started its history late, may hold a
 *    pos_v6 nothing names, and so is never settled: its reset count reads unknown for the life
 *    of that install (`LEGACY_HISTORY_INCOMPLETE`).
 */
const LEGACY_HISTORY_INCOMPLETE = 'previous-version databases from before this build';
/**
 * The store registry holds a reference with no document behind it (a credential still naming a
 * store reconciliation removed): a scope the inventory cannot name, so — like an incomplete
 * history — the count is unknown while one exists.
 */
const LEGACY_REGISTRY_UNRESOLVED = 'previous-version databases behind unresolved store references';
let legacyRegistryUnresolvedWarned = false;
/**
 * The OVERALL inventory: pending from engine construction until discovery completes (the reset
 * count is unknown meanwhile — a confirm opened before discovery would otherwise state an exact
 * count from the active scope alone), and failed for the process when discovery cannot read.
 */
export const LEGACY_INVENTORY_PENDING = 'previous-version database inventory (not yet run)';
const LEGACY_INVENTORY_FAILED = 'previous-version database inventory (failed)';
export let legacyInventoryCompleted = false;
export let legacyInventoryFailed = false;
let legacyInventoryFailureWarned = false;
/** Set while the latest inventory saw an unresolved registry reference. */
let legacyRegistryIncomplete = false;
/** Names the boot inventory marked; a web/Electron history records each one that clears. */
const legacyInventory = new Set<string>();
/** Names this process has a drain report for: a later inventory must not re-mark them pending. */
const legacyReported = new Set<string>();
/** The web/Electron scope history the inventory read, when it read one. */
let legacyHistory: LegacyScopeHistory | null = null;

/** Names this process saw report nothing kept (drained or absent). */
const legacyReportedEmpty = new Set<string>();
/** Names this process already recorded as cleared in the history. */
const legacyClearedRecorded = new Set<string>();

/**
 * Web/Electron: record in the history every inventoried name that reported nothing kept. The
 * history is settled (later boots count exactly) once it is complete and every name is cleared;
 * a scope opened later adds an uncleared name and un-settles it until that one reports.
 */
function clearLegacyHistory(): void {
	const history = legacyHistory;
	if (history === null) return;
	const names = [...legacyReportedEmpty].filter(
		(name) =>
			legacyInventory.has(name) &&
			!history.cleared.includes(name) &&
			!legacyClearedRecorded.has(name)
	);
	if (names.length === 0) return;
	for (const name of names) legacyClearedRecorded.add(name);
	void history.markCleared(names).catch(() => {
		// Best effort: an unrecorded clear only means the next boot inventories that name again.
	});
}

export function reportLegacyDrain(
	databaseName: string,
	count: number | null,
	orderUuids?: readonly string[]
): void {
	legacyReported.add(databaseName);
	if (count === 0) legacyReportedEmpty.add(databaseName);
	else legacyReportedEmpty.delete(databaseName);
	rememberLegacyUnsentChanges(databaseName, count, orderUuids);
	clearLegacyHistory();
}

/**
 * The boot inventory of previous-generation databases (see `LEGACY_HISTORY_INCOMPLETE`): mark
 * every one this till may hold pending, so the reset count reads unknown until each reports.
 * `registry` is every scope the app's user database knows; `history` is the web/Electron scope
 * history (ignored where the platform lists its files).
 */
export async function inventoryLegacyScopeDatabases(input: {
	registry: readonly StoreScopeIdentity[];
	/** Registry references with no document behind them (see `LEGACY_REGISTRY_UNRESOLVED`). */
	unresolvedReferences?: readonly string[];
	history?: LegacyScopeHistory;
}): Promise<void> {
	// Only where the registry IS the inventory (web/Electron). On native the SQLite file listing
	// is authoritative: a dangling registry reference cannot hide a pos_v6 file from it.
	const unresolved = scopeDatabaseFiles === null ? (input.unresolvedReferences ?? []) : [];
	legacyRegistryIncomplete = unresolved.length > 0;
	// Re-read every inventory: a reference resolved since the last one no longer blocks.
	rememberLegacyUnsentChanges(LEGACY_REGISTRY_UNRESOLVED, legacyRegistryIncomplete ? null : 0);
	if (legacyRegistryIncomplete) {
		if (!legacyRegistryUnresolvedWarned) {
			legacyRegistryUnresolvedWarned = true;
			engineLogger.warn(
				'The store registry names records that are missing; unsent changes from the previous database version cannot be ruled out',
				{ context: { unresolved: [...unresolved] } }
			);
		}
	}
	let names: string[];
	if (scopeDatabaseFiles !== null) {
		names = (await scopeDatabaseFiles.list()).filter(
			(name) => isScopeDatabaseName(name) && containsDrainableScopeDatabaseName(name)
		);
	} else if (input.history?.settled) {
		names = [];
	} else {
		// A cleared name reported nothing kept on an earlier boot: its pos_v6 is gone for good.
		const cleared = new Set(input.history?.cleared ?? []);
		names = [
			...new Set([
				...(input.history?.names ?? []),
				...input.registry.map((scope) =>
					scopeDatabaseName(scope, { generation: DRAINABLE_SCOPE_DATABASE_GENERATION })
				),
			]),
		].filter((name) => !cleared.has(name));
		legacyHistory = input.history ?? null;
		if (!input.history?.complete) {
			// A pos_v6 nothing names may exist: the count is unknown for the life of this install.
			rememberLegacyUnsentChanges(LEGACY_HISTORY_INCOMPLETE, null);
		}
	}
	for (const name of names) {
		legacyInventory.add(name);
		if (!legacyReported.has(name) && !legacyDrainMarked(name)) markLegacyDrainPending(name);
	}
	// Discovery is complete: every database it found is marked (or reported) by name.
	legacyInventoryCompleted = true;
	if (!legacyInventoryFailed) rememberLegacyUnsentChanges(LEGACY_INVENTORY_PENDING, 0);
	clearLegacyHistory();
}

/**
 * Discovery itself, as the layout runs it after boot: `read` loads the registry and the history
 * from the user database. Until it completes, `LEGACY_INVENTORY_PENDING` (marked at engine
 * construction) keeps the reset count unknown. A read that fails leaves the count unknown for
 * the process (`LEGACY_INVENTORY_FAILED`, warned once) — except on native, whose inventory is
 * its file listing and needs no registry, so it still runs.
 */
export async function runLegacyInventory(
	read: () => Promise<Parameters<typeof inventoryLegacyScopeDatabases>[0]>
): Promise<void> {
	let input: Parameters<typeof inventoryLegacyScopeDatabases>[0];
	try {
		input = await read();
	} catch (error) {
		if (scopeDatabaseFiles === null) {
			failLegacyInventory(error);
			return;
		}
		input = { registry: [] };
	}
	try {
		await inventoryLegacyScopeDatabases(input);
	} catch (error) {
		failLegacyInventory(error);
	}
}

function failLegacyInventory(error: unknown): void {
	legacyInventoryFailed = true;
	rememberLegacyUnsentChanges(LEGACY_INVENTORY_PENDING, 0);
	rememberLegacyUnsentChanges(LEGACY_INVENTORY_FAILED, null);
	if (legacyInventoryFailureWarned) return;
	legacyInventoryFailureWarned = true;
	engineLogger.warn(
		"Could not list the previous database version's scope databases; unsent changes from it cannot be ruled out",
		{ context: { error: error instanceof Error ? error.message : String(error) } }
	);
}

/**
 * One line per drain outcome; a quiet debug line when there was nothing to
 * drain. A parked database errors once per start; a failed print-count carry warns once per start.
 */
export function logLegacyDrainOutcome(outcome: LegacyScopeDrainOutcome): void {
	if (outcome.status === 'absent') {
		engineLogger.debug('No previous-version database to drain', {
			context: { databaseName: outcome.databaseName },
		});
		return;
	}
	if (outcome.status === 'failed') {
		engineLogger.error('Could not open the previous database version', {
			code: ERROR_CODES.LOCAL_DB_SETUP_FAILED,
			context: { databaseName: outcome.databaseName, error: outcome.error },
		});
		return;
	}
	if (outcome.status === 'kept') {
		// ADR 0040: a protocol-2 queue is parked, never sent. It sits in Store health's log, at
		// error once per start, naming what was never sent; a failed carry does not hide it.
		const unsent = outcome.remaining;
		if (unsent > 0)
			engineLogger.error(
				`${unsent} changes from before this update were never sent and will not be`,
				{
					code: ERROR_CODES.PAYMENT_OUTCOME_UNKNOWN,
					context: {
						databaseName: outcome.databaseName,
						reason: WRITTEN_BEFORE_PROTOCOL_3,
						unsent,
						orders: outcome.keptOrderUuids,
					},
				}
			);
		if (outcome.carryError !== null)
			engineLogger.warn(
				'The previous database version is kept until its receipt print counts can be carried over',
				{ context: { databaseName: outcome.databaseName, error: outcome.carryError } }
			);
		return;
	}
	engineLogger.info(
		outcome.fileRemoved
			? 'Removed the previous database version: nothing in it was left to send'
			: 'Dropped the previous database version: nothing in it was left to send (its file remains)',
		{
			context: {
				databaseName: outcome.databaseName,
				fileRemoved: outcome.fileRemoved,
			},
		}
	);
}

/** Report a marked-but-not-drained database as uncountable, so nothing waits on it. */
export function releaseLegacyDrainMark(databaseName: string): void {
	if (legacyDrainMarked(databaseName)) reportLegacyDrain(databaseName, null);
}
