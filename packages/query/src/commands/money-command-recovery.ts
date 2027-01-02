import { firstValueFrom } from 'rxjs';

import {
	type Post,
	type RecoveredOrder,
	recoverMoneyCommands,
	remirrorTakenOffline,
} from './money-command';
import {
	commandState,
	type MoneyCommandEntry,
	nextClaimExpiry,
	noteUnansweredOffline,
	observeMoneyJournal,
	owedResend,
	recoveryActivity,
} from '../store-local/money-commands';

import type { QueryRuntime } from '../provider';
import type { StoreLocalDatabase } from '../reads/store-local';

/**
 * When the session runs the recovery again after a re-send that failed without a definitive
 * answer (a 429, a 5xx, no answer) while the till stays online (Codex 4333265115 on #2798). A
 * reconnect, a restart and Try again still re-send at once.
 */
export const RECOVERY_RETRY_DELAYS_MS: readonly number[] = [
	// A reconnect blip: a rate limit or a proxy restart is over in half a minute.
	30_000,
	// A store restart takes a minute or two.
	120_000,
	// A longer outage: repeated every ten minutes so a down store is not hammered, until a run
	// answers or the next session start re-sends at once.
	600_000,
];

/**
 * The store session's money command recovery (`recoverMoneyCommands`) and its schedule. The
 * session is asked for a run (`due`) if and only if the CURRENT journal holds, for the active
 * scope, a command it owes a re-send (`owedResend`: the ladder) or a live claim on a dispatched or
 * deferred command that will lapse (`nextClaimExpiry`: the lapse). The journal is read at schedule
 * time, never from a run's snapshot. The ladder advances only when a step's run executes and
 * resets only when a run leaves nothing owed. A suspended session neither posts nor fires `due`.
 * The store database is per credential, so only its own cashier's session re-sends a command.
 */
export function moneyCommandRecovery(input: {
	runtime: QueryRuntime;
	storeDB: StoreLocalDatabase;
	/** The session's HTTP client, read ONCE per run: a store or site switch swaps it (Codex 4344063828 on #2836). */
	client: () => { post: Post };
	online: () => boolean;
	/** A claim lapsed or a ladder step came due: the caller runs `recover` in its own run queue. */
	due: () => void;
}): { recover(): Promise<readonly RecoveredOrder[]>; suspend(): void; resume(): void } {
	const { runtime, storeDB, online } = input;
	// `recoveryActivity.owed`: the orders whose live claims lapse into this till's recovery (from the
	// moment the lapse is armed, so the gate never reads "not answered" between the lapse and the
	// run), and those a lapse handed to the queued run. An order only owed a re-send is not covered.
	let lapsing = new Set<string>();
	let queued = new Set<string>();
	const owe = () =>
		recoveryActivity.next({ ...recoveryActivity.value, owed: new Set([...queued, ...lapsing]) });
	const due = (takenOver: readonly string[] = []) => {
		queued = new Set([...queued, ...takenOver]);
		lapsing = new Set([...lapsing].filter((orderUuid) => !takenOver.includes(orderUuid)));
		owe();
		input.due();
	};
	let suspended = false;
	// The claim-lapse re-run: a crashed process's claim survives it, so its command is tried then.
	let lapse: ReturnType<typeof setTimeout> | undefined;
	// The backoff re-run after an unanswered re-send (`RECOVERY_RETRY_DELAYS_MS`).
	let retry: ReturnType<typeof setTimeout> | undefined;
	// The armed step's deadline survives `suspend`; `retries` counts the steps that ran, so
	// scheduling twice never advances the ladder (Codex 4344063834 on #2836).
	let retryAt: number | null = null;
	let retries = 0;
	let retryPending = false;
	let journalWatch: { unsubscribe: () => void } | undefined;
	const armRetry = () => {
		if (retry !== undefined || !retryPending || suspended) return;
		const now = Date.now();
		retryAt ??=
			now + RECOVERY_RETRY_DELAYS_MS[Math.min(retries, RECOVERY_RETRY_DELAYS_MS.length - 1)];
		retry = setTimeout(
			() => {
				retry = undefined;
				retryAt = null;
				// Offline nothing can be sent; the reconnect hook re-runs recovery (Codex 4333265115
				// on #2798).
				if (!online()) return;
				retries += 1;
				due();
			},
			Math.max(0, retryAt - now)
		);
	};
	/**
	 * Arm from the CURRENT journal, never a run's snapshot (Codex 4345589102 on #2836): the ladder
	 * while the active scope owes a re-send, the lapse of its earliest live claim (Codex 4332957976
	 * on #2798). Another scope's command waits for that scope (Codex 4333124076 on #2798). A journal
	 * that could not be read counts as owed: a step is armed, never a stall.
	 */
	const schedule = (entries: readonly MoneyCommandEntry[] | null) => {
		const scope = runtime.engine?.active()?.scopeId ?? null;
		if (!entries || entries.some((entry) => owedResend(entry, scope))) {
			retryPending = true;
			armRetry();
		}
		const expiry = entries && nextClaimExpiry(entries, scope);
		if (lapse !== undefined) clearTimeout(lapse);
		lapse = undefined;
		const live = (entries ?? []).filter(
			(entry) => entry.scope === scope && commandState(entry).kind === 'in-flight'
		);
		lapsing = new Set(suspended ? [] : live.map(({ orderUuid }) => orderUuid));
		owe();
		if (expiry === null || suspended) return;
		// Only the claims lapsing at this deadline: a later one is armed at the next schedule.
		const takenOver = live
			.filter((entry) => (commandState(entry) as { lapsesAt: number }).lapsesAt <= expiry)
			.map(({ orderUuid }) => orderUuid);
		lapse = setTimeout(() => due(takenOver), Math.max(0, expiry - Date.now()) + 1);
	};
	// A command whose answers are lost after this session's first recovery, while the till stays
	// online: no reconnect will come for it, and a pull may close its tender. The watch schedules
	// its recovery; it emits the current journal on subscribe.
	let remirrored = false;
	const watch = () => {
		journalWatch ??= observeMoneyJournal(storeDB).subscribe({
			next: (entries) => {
				noteUnansweredOffline(entries); // the engine's `unansweredOfflinePayments` reader
				// Once the snapshot holds the journal: a crash between an offline record's journal and
				// its mirror, so the ledger counts it again (each write re-checks the snapshot).
				if (!remirrored) void remirrorTakenOffline(runtime, storeDB).catch(() => undefined);
				remirrored = true;
				schedule(entries);
			},
			error: () => undefined,
		});
	};
	return {
		/** Re-send what the active scope owes, then re-arm from the current journal. Throws to the caller. */
		async recover() {
			// Bound to this session (Codex 4344063828 on #2836): a store or site switch swaps the
			// client, and an old journal's command must not go out through the new store. Refused
			// once the session is suspended, a send stays journaled for its own session's recovery.
			// The run takes the queued request over: its orders stay covered until it attempts them.
			recoveryActivity.next({ owed: lapsing, orders: queued });
			queued = new Set();
			const http = input.client();
			const recovered = await recoverMoneyCommands(runtime, storeDB, {
				post: (url, body) =>
					suspended
						? Promise.reject(new Error('money_command_session_stopped'))
						: http.post(url, body),
			}).finally(() => recoveryActivity.next({ ...recoveryActivity.value, orders: new Set() }));
			const entries = await firstValueFrom(observeMoneyJournal(storeDB)).catch(() => null);
			retryPending = false;
			schedule(entries);
			// The ladder resets only when a run leaves nothing owed.
			if (!retryPending) {
				retries = 0;
				retryAt = null;
				if (retry !== undefined) clearTimeout(retry);
				retry = undefined;
			}
			return recovered;
		},
		/** Effect cleanup: timers and the watch end, posts refuse; the ladder position is kept (#2836). */
		suspend() {
			suspended = true;
			lapsing = new Set();
			queued = new Set();
			recoveryActivity.next({ owed: new Set(), orders: new Set() });
			if (lapse !== undefined) clearTimeout(lapse);
			lapse = undefined;
			if (retry !== undefined) clearTimeout(retry);
			retry = undefined;
			journalWatch?.unsubscribe();
			journalWatch = undefined;
			noteUnansweredOffline(null);
		},
		/** First mount and every same-session re-run: the watch re-arms from the journal (#2798 R9). */
		resume() {
			suspended = false;
			watch();
		},
	};
}
