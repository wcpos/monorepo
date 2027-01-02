import { BehaviorSubject, combineLatest, concat, of, timer } from 'rxjs';
import { distinctUntilChanged, map, switchMap } from 'rxjs/operators';

import type { PaymentRow } from '@wcpos/order-math';

import { ensureLocalDocument, storeDatabase } from './ensure-local-document';

import type { StoreLocalDatabase } from '../reads/store-local';
import type { Observable } from 'rxjs';

/**
 * The money command journal (ADR 0040 §1.3): every money command's frozen envelope, from before
 * it is sent until its outcome is definitive. It lives in the store database, which is named per
 * store AND per signed-in credential (`generateStoreLocalID`), not per scope generation: no order
 * write, pull, reset or generation bump sees it, and neither does another cashier's session.
 */
export type MoneyCommandKind =
	'record' | 'intent' | 'capture' | 'void' | 'refund' | 'correct' | 'submit' | 'cancel' | 'close';
const ROUTE =
	/^orders\/(\d+)\/(?:payments(?:\/([^/]+)\/(intent|capture|void|refund|correct))?|payment-methods\/([^/]+)\/(submit|cancel)|(close))$/;

/** A money route's kind, order id and target (a payment uuid or method id); null for any other path. */
export function classifyMoneyRoute(
	path: string
): { kind: MoneyCommandKind; orderId: number; target: string | null } | null {
	const match = ROUTE.exec(path.replace(/^\/+/, ''));
	if (!match) return null;
	const kind = (match[3] ?? match[5] ?? match[6] ?? 'record') as MoneyCommandKind;
	return { kind, orderId: Number(match[1]), target: match[2] ?? match[4] ?? null };
}
export interface OrderApproval {
	readonly total: string;
	readonly currency: string;
}
export interface MoneyCommandEntry {
	readonly orderUuid: string;
	readonly kind: MoneyCommandKind;
	readonly path: string;
	/** The payment uuid, the method id, or null for record and close. */
	readonly target: string | null;
	/** The command_id, or the row id for record. */
	readonly id: string;
	/** Frozen, without command_id and revision. */
	readonly body: Readonly<Record<string, unknown>>;
	readonly approval: OrderApproval;
	/** null = never dispatched. */
	readonly sentAt: string | null;
	readonly sentRevision: string | null;
	/** Journaled offline (`deferEntry`); kept through the re-send until the store answers. */
	readonly deferredAt?: string | null;
	/** The store refused this offline record for good. The till still shows it until a refresh brings the store's copy. */
	readonly refusedAt?: string | null;
	/**
	 * The engine scope (one cashier's orders) that sent the command. The journal is per store and
	 * per signed-in credential; the scope is the sending cashier's, so the command is re-sent only
	 * while that scope is active.
	 */
	readonly scope: string;
	/** The poster working on this command (see `claimRoute`), and when it claimed it. */
	readonly claimedBy?: string | null;
	readonly claimedAt?: number | null;
}
export interface RevisionChain {
	readonly answerRevision: string;
	readonly answeredAt: number;
	/** Set only by the post-answer refresh (§1.8). */
	readonly adoptedRevision?: string;
}
type OrderCommands = { entries: Record<string, MoneyCommandEntry>; chain: RevisionChain | null };
type Journal = { orders: Record<string, OrderCommands> };
const ID = 'money-commands';

/**
 * How long an order's revision chain outlives its answer. Longer than any plausible lost-answer
 * retry (a till left offline over a long weekend still re-sends inside it); after that the next
 * command reads the resident's revision, and a receipt for an older completion reads the adopted
 * document, never the chain. Bounds the one journal document every money command rewrites.
 */
export const CHAIN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

async function modifyJournal(storeDB: StoreLocalDatabase, modify: (data: Journal) => void) {
	const doc = await ensureLocalDocument<Journal>(storeDB, ID, { orders: {} });
	await doc.incrementalModify((data) => {
		modify(data);
		const now = Date.now();
		for (const [uuid, order] of Object.entries(data.orders)) {
			if (order.chain && now - order.chain.answeredAt > CHAIN_RETENTION_MS) order.chain = null;
			if (Object.keys(order.entries).length === 0 && !order.chain) delete data.orders[uuid];
		}
		return data;
	});
}

function modifyOrder(
	storeDB: StoreLocalDatabase,
	orderUuid: string,
	modify: (order: OrderCommands) => void
) {
	return modifyJournal(storeDB, (data) =>
		modify((data.orders[orderUuid] ??= { entries: {}, chain: null }))
	);
}

/**
 * How long a poster's claim on a command holds against every other poster, tab and the session
 * recovery. Longer than one command's round trip with its stale re-send (seconds); short enough
 * that the claim of a tab that crashed mid-send frees its command for Try again or the recovery
 * within half a minute. A live sender renews it at each send; a settle deletes the entry with it.
 */
export const CLAIM_LEASE_MS = 30_000;

/**
 * Whether another poster holds a live claim on the entry: claimed within the lease. A claim
 * stamped in the future (the clock stepped back after it was written) is expired, not live for
 * the whole step: a lease is bounded on both sides.
 */
export function claimHeld(entry: MoneyCommandEntry, claimant: string | null, now = Date.now()) {
	const age = now - (entry.claimedAt ?? 0);
	return !!entry.claimedBy && entry.claimedBy !== claimant && age >= 0 && age < CLAIM_LEASE_MS;
}

/**
 * A command is unsent (a crash leftover or a pre-flight still running), deferred offline,
 * dispatched under a revision and unanswered, or refused and awaiting refresh.
 * The offline mark (`isDeferred`) outlasts the re-send.
 */
export type CommandPhase = 'unsent' | 'deferred' | 'unanswered' | 'refused';
export const phaseOf = (
	entry: Pick<MoneyCommandEntry, 'sentAt' | 'sentRevision' | 'refusedAt'>
): CommandPhase => {
	if (entry.refusedAt != null) return 'refused';
	return entry.sentRevision != null ? 'unanswered' : entry.sentAt != null ? 'deferred' : 'unsent';
};
export function owesAnswer(entry: MoneyCommandEntry) {
	const phase = phaseOf(entry);
	return phase === 'deferred' || phase === 'unanswered';
}
export type CommandState =
	| { readonly kind: CommandPhase }
	| { readonly kind: 'in-flight'; readonly of: CommandPhase; readonly lapsesAt: number };

/** The entry's state: its phase, or in flight while another poster's claim on it is live. */
export function commandState(
	entry: MoneyCommandEntry,
	claimant: string | null = null,
	now = Date.now()
): CommandState {
	const phase = phaseOf(entry);
	return claimHeld(entry, claimant, now)
		? { kind: 'in-flight', of: phase, lapsesAt: (entry.claimedAt ?? 0) + CLAIM_LEASE_MS }
		: { kind: phase };
}

/** A command route: its kind and target, or for `record` the row id that is its identity. */
interface CommandRoute {
	readonly orderUuid: string;
	readonly kind: MoneyCommandKind;
	readonly target: string | null;
	readonly rowId: string | null;
}
type RouteClaim =
	| { status: 'busy'; entry: MoneyCommandEntry }
	| { status: 'open'; entry: MoneyCommandEntry }
	| { status: 'created'; entry: MoneyCommandEntry }
	| { status: 'none' };

/**
 * Get or create the route's command and claim it, in ONE journal write. The store database's
 * local-document write serialises every writer of the journal, in this tab and every other tab
 * on the same database, so two posters for one route can never both create a command: the first
 * write creates and claims it, the second sees it. Outcomes: another live claim → `busy`; a sent
 * entry → claimed and `open` (a re-send); none (or an unsent leftover of a crash, which put
 * nothing on the server) → the `candidate` is written, claimed, as `created`; no candidate →
 * `none` (the caller freezes one and asks again).
 */
export async function claimRoute(
	storeDB: StoreLocalDatabase,
	route: CommandRoute,
	claimant: string,
	candidate: MoneyCommandEntry | null
): Promise<RouteClaim> {
	let claim: RouteClaim = { status: 'none' };
	await modifyJournal(storeDB, (data) => {
		claim = { status: 'none' };
		const now = Date.now();
		const order = (data.orders[route.orderUuid] ??= { entries: {}, chain: null });
		const same = Object.values(order.entries).filter(
			(entry) =>
				entry.kind === route.kind &&
				(route.rowId === null ? entry.target === route.target : entry.id === route.rowId)
		);
		const held = same.find((entry) => commandState(entry, claimant, now).kind === 'in-flight');
		if (held) {
			claim = { status: 'busy', entry: held };
			return;
		}
		const sent = same.find(owesAnswer);
		if (sent) {
			order.entries[sent.id] = { ...sent, claimedBy: claimant, claimedAt: now };
			claim = { status: 'open', entry: order.entries[sent.id] };
			return;
		}
		if (!candidate) return;
		for (const unsent of same) delete order.entries[unsent.id];
		order.entries[candidate.id] = { ...candidate, claimedBy: claimant, claimedAt: now };
		claim = { status: 'created', entry: order.entries[candidate.id] };
	});
	return claim;
}

/**
 * Drop a never-dispatched entry (a crash before it was sent put nothing on the server), unless a
 * live claim holds it: then a poster is still in its pre-flight and the entry is its own. The
 * check and the delete are one journal write.
 */
export function dropUnsent(
	storeDB: StoreLocalDatabase,
	orderUuid: string,
	id: string,
	claimant: string | null
) {
	return modifyOrder(storeDB, orderUuid, (order) => {
		const entry = order.entries[id];
		if (entry && commandState(entry, claimant).kind === 'unsent') delete order.entries[id];
	});
}

/**
 * Drop the order's crash leftovers in `scope`, in one journal write: every never-dispatched entry
 * nobody holds (`dropUnsent`'s rule). One a live poster holds is its pre-flight's, and stays.
 * No write unless the caller's snapshot `seen` shows one: every write rewrites the whole journal,
 * which keeps settled orders' chains for days. The write re-checks each claim.
 */
export async function dropLeftovers(
	storeDB: StoreLocalDatabase,
	orderUuid: string,
	scope: string,
	seen: readonly MoneyCommandEntry[]
) {
	if (!seen.some((entry) => entry.scope === scope && commandState(entry).kind === 'unsent')) return;
	await modifyOrder(storeDB, orderUuid, (order) => {
		for (const entry of Object.values(order.entries))
			if (entry.scope === scope && commandState(entry).kind === 'unsent')
				delete order.entries[entry.id];
	});
}

/**
 * Retire a route's command outright, sent or not: its outcome is known to be "nothing happened"
 * from another answer (a locked intent whose cancel then found no row to void), so it must never
 * be re-sent.
 */
export function retireRoute(
	storeDB: StoreLocalDatabase,
	orderUuid: string,
	kind: MoneyCommandKind,
	target: string | null
) {
	return modifyOrder(storeDB, orderUuid, (order) => {
		for (const entry of Object.values(order.entries))
			if (entry.kind === kind && entry.target === target) delete order.entries[entry.id];
	});
}

/** Give the claim up, keeping the entry: another poster, Try again or the recovery may send it. */
export function releaseClaim(
	storeDB: StoreLocalDatabase,
	orderUuid: string,
	id: string,
	claimant: string
) {
	return modifyOrder(storeDB, orderUuid, (order) => {
		const entry = order.entries[id];
		if (entry?.claimedBy === claimant)
			order.entries[id] = { ...entry, claimedBy: null, claimedAt: null };
	});
}

/**
 * Retire a settled order's chain: no entry is open and the caller saw a later adoption move the
 * resident past it, so it neither picks a revision nor guards a receipt any more. A chain an
 * answer replaced meanwhile (another `answeredAt`) is kept.
 */
export function retireChain(storeDB: StoreLocalDatabase, orderUuid: string, answeredAt: number) {
	return modifyJournal(storeDB, (data) => {
		const order = data.orders[orderUuid];
		if (order && Object.keys(order.entries).length === 0 && order.chain?.answeredAt === answeredAt)
			order.chain = null;
	});
}

/**
 * Mark the entry sent, fenced on its sender's claim, in one journal write: `false` when the entry
 * is gone or another poster claimed it since (a pre-flight that outlasted `CLAIM_LEASE_MS`), and
 * then the sender must not post. A dispatched command always has its own journal entry, so a lost
 * answer can be replayed. A send renews its sender's claim.
 */
export async function markSent(
	storeDB: StoreLocalDatabase,
	orderUuid: string,
	id: string,
	sentRevision: string,
	claimant: string | null
): Promise<boolean> {
	let held = false;
	await modifyOrder(storeDB, orderUuid, (order) => {
		held = false;
		const entry = order.entries[id];
		if (!entry || (claimant ? entry.claimedBy !== claimant : claimHeld(entry, null))) return;
		held = true;
		order.entries[id] = {
			...entry,
			sentAt: new Date().toISOString(),
			sentRevision,
			...(entry.claimedBy ? { claimedAt: Date.now() } : {}),
		};
	});
	return held;
}

/**
 * Journaled, never dispatched (ADR 0040 Decided 1 rule 3, an offline record): `sentAt` is set so
 * no pre-flight or recovery drops it as a crash leftover (`dropUnsent`), `sentRevision` stays null
 * because no revision was ever sent, and the claim is released for the recovery's re-send. One
 * journal write, fenced on the claimant: null when another poster holds the entry.
 */
export async function deferEntry(
	storeDB: StoreLocalDatabase,
	orderUuid: string,
	id: string,
	claimant: string
): Promise<MoneyCommandEntry | null> {
	let deferred: MoneyCommandEntry | null = null;
	await modifyOrder(storeDB, orderUuid, (order) => {
		const entry = order.entries[id];
		deferred =
			entry?.claimedBy === claimant
				? (order.entries[id] = {
						...entry,
						sentAt: new Date().toISOString(),
						sentRevision: null,
						deferredAt: entry.deferredAt ?? new Date().toISOString(),
						claimedBy: null,
						claimedAt: null,
					})
				: null;
	});
	return deferred;
}

export function refuseEntry(
	storeDB: StoreLocalDatabase,
	orderUuid: string,
	id: string,
	claimant: string | null
) {
	return modifyOrder(storeDB, orderUuid, (order) => {
		const entry = order.entries[id];
		if (!entry || (entry.claimedBy ?? null) !== claimant) return;
		order.entries[id] = {
			...entry,
			refusedAt: new Date().toISOString(),
			deferredAt: null,
			claimedBy: null,
			claimedAt: null,
		};
	});
}

export async function dropRefused(storeDB: StoreLocalDatabase, orderUuid: string) {
	const { entries } = await readOrderCommands(storeDB, orderUuid);
	if (!entries.some((entry) => phaseOf(entry) === 'refused')) return;
	await modifyOrder(storeDB, orderUuid, (order) => {
		for (const entry of Object.values(order.entries))
			if (phaseOf(entry) === 'refused') delete order.entries[entry.id];
	});
}

/** The store has not answered this offline record yet: the till marks its sale until it does. */
export const isDeferred = (entry: Pick<MoneyCommandEntry, 'deferredAt'>) => !!entry.deferredAt;

/** Offline payment ids the journal holds unanswered, by order: kept by the store session's watch. */
const unansweredOffline = new Map<string, Set<string>>();
export function noteUnansweredOffline(entries: readonly MoneyCommandEntry[] | null) {
	unansweredOffline.clear();
	for (const { kind, body, orderUuid, deferredAt } of entries ?? []) {
		const id = (body.payment as { id?: unknown } | undefined)?.id;
		if (kind !== 'record' || !deferredAt || typeof id !== 'string') continue;
		unansweredOffline.set(
			orderUuid,
			(unansweredOffline.get(orderUuid) ?? new Set()).add(id.toLowerCase())
		);
	}
}
/** The same snapshot, for one payment: read inside a write, like the engine's. */
export const isUnansweredOffline = (orderUuid: string, paymentId: string) =>
	unansweredOffline.get(orderUuid)?.has(paymentId.toLowerCase()) ?? false;
/** The engine reads it synchronously, inside the write that adopts the store's copy. */
export const readUnansweredOfflinePayments = (orderUuid: string): ReadonlySet<string> | null =>
	unansweredOffline.get(orderUuid) ?? null;

/** The same answer: neither a new answer nor a re-date has replaced it. */
export const sameAnswer = (a?: RevisionChain | null, b?: RevisionChain | null) =>
	a?.answeredAt === b?.answeredAt && a?.answerRevision === b?.answerRevision;

/**
 * Deletes the entry (with `claimant`, only while it holds the entry; `null` = only while nobody
 * does) and records a 2xx's chain. True when it wrote the chain.
 */
export async function settleCommand(
	storeDB: StoreLocalDatabase,
	orderUuid: string,
	id: string | null,
	chain?: RevisionChain,
	claimant?: string | null,
	/** The chain the caller read: a newer one recorded since (another sender's answer) stands. */
	read?: RevisionChain
): Promise<boolean> {
	let wrote = false;
	await modifyOrder(storeDB, orderUuid, (order) => {
		wrote = false;
		const held =
			claimant === undefined || (order.entries[id ?? '']?.claimedBy ?? null) === claimant;
		if (id !== null && held) delete order.entries[id];
		if (chain && (!read || sameAnswer(order.chain, read))) {
			order.chain = chain;
			wrote = true;
		}
	});
	return wrote;
}

/** The tender's named read: the order's open commands and its revision chain. */
export async function readOrderCommands(
	storeDB: StoreLocalDatabase,
	orderUuid: string
): Promise<{ entries: MoneyCommandEntry[]; chain: RevisionChain | null }> {
	const doc = await storeDatabase(storeDB).getLocal<Journal>(ID);
	const order = doc?.toJSON(true).data.orders[orderUuid];
	return { entries: Object.values(order?.entries ?? {}), chain: order?.chain ?? null };
}

/** Every journaled order: the store-session recovery re-sends what was sent and never answered. */
export async function readMoneyJournal(
	storeDB: StoreLocalDatabase
): Promise<Record<string, { entries: MoneyCommandEntry[]; chain: RevisionChain | null }>> {
	const doc = await storeDatabase(storeDB).getLocal<Journal>(ID);
	return Object.fromEntries(
		Object.entries(doc?.toJSON(true).data.orders ?? {}).map(([uuid, order]) => [
			uuid,
			{ entries: Object.values(order.entries), chain: order.chain },
		])
	);
}

/** The active session owes an unclaimed command a re-send, or a refused record a refresh. */
export function owedResend(entry: MoneyCommandEntry, scope: string | null, now = Date.now()) {
	const { kind } = commandState(entry, null, now);
	return (
		(kind === 'deferred' || kind === 'unanswered' || kind === 'refused') && entry.scope === scope
	);
}

/**
 * When the earliest live claim on a sent, unanswered command lapses, or null when none holds one.
 * The recovery skips a claimed command, so the session runs it again at this time: a claim a
 * crashed process left behind must not keep its command unanswered while the till stays online.
 */
export function nextClaimExpiry(
	entries: readonly MoneyCommandEntry[],
	scope: string | null,
	now = Date.now()
) {
	let next: number | null = null;
	for (const entry of entries)
		// Only the active scope's: the recovery re-sends no other, so its lapse is a wasted run.
		if (entry.scope === scope) {
			const state = commandState(entry, null, now);
			if (state.kind === 'in-flight' && state.of !== 'unsent')
				if (next === null || state.lapsesAt < next) next = state.lapsesAt;
		}
	return next;
}

/** Every journaled command, live: the store session schedules its recovery from it. */
export function observeMoneyJournal(storeDB: StoreLocalDatabase) {
	return storeDatabase(storeDB)
		.getLocal$<Journal>(ID)
		.pipe(
			map((doc) =>
				Object.values(doc?.toJSON(true).data.orders ?? {}).flatMap((order) =>
					Object.values(order.entries)
				)
			)
		);
}

/** One order's open commands, live: the tender gates on a sent command until it settles. */
export function observeOrderCommands(storeDB: StoreLocalDatabase, orderUuid: string) {
	return storeDatabase(storeDB)
		.getLocal$<Journal>(ID)
		.pipe(map((doc) => Object.values(doc?.toJSON(true).data.orders[orderUuid]?.entries ?? {})));
}

/** A command was dispatched and has no answer, whoever holds it: a Try again in flight keeps the gate. */
export function observeTenderGate(
	storeDB: StoreLocalDatabase,
	orderUuid: string
): Observable<boolean> {
	return observeOrderCommands(storeDB, orderUuid).pipe(
		map((entries) => entries.some((entry) => phaseOf(entry) === 'unanswered')),
		distinctUntilChanged()
	);
}

/**
 * This process's money command recovery (one store session at a time), by order: `owed`, the
 * orders a queued run takes over (their claims lapsed under this till's own send); `orders`, a
 * running run's: those it took over, until it attempts them, and the one whose send is out. The
 * gate reads an order either covers as sending; one only waiting its turn is not.
 */
const none: ReadonlySet<string> = new Set();
export const recoveryActivity = new BehaviorSubject({ owed: none, orders: none });

/**
 * The gate's commands are all still on their way: every unanswered one is in flight under a live
 * claim (a reconnect re-send, a Try again). The gate then says the payment is still sending, and
 * offers Try again only once a claim is released, or lapses, with no answer (Paul, 2026-12-28).
 */
export function observeGateSending(
	storeDB: StoreLocalDatabase,
	orderUuid: string
): Observable<boolean> {
	return observeOrderCommands(storeDB, orderUuid).pipe(
		switchMap((entries) => {
			const states = entries
				.filter((entry) => phaseOf(entry) === 'unanswered')
				.map((entry) => commandState(entry));
			if (states.length === 0) return of(false);
			// The earliest lease lapsing ends "every one in flight", written or not: one timer,
			// replaced by the next journal emission and cleared on unsubscribe.
			const lapse = Math.min(...states.map((state) => ('lapsesAt' in state ? state.lapsesAt : 0)));
			const claimed = !states.every((state) => state.kind === 'in-flight')
				? of(false)
				: concat(of(true), timer(Math.max(0, lapse - Date.now())).pipe(map(() => false)));
			return combineLatest([claimed, recoveryActivity]).pipe(
				map(([live, { owed, orders }]) => live || owed.has(orderUuid) || orders.has(orderUuid))
			);
		}),
		distinctUntilChanged()
	);
}

/** A command the store owes an answer, and the row a `record` carries (else null). */
export interface AwaitedCommand {
	readonly kind: MoneyCommandKind;
	readonly row: PaymentRow | null;
}

// Both closure reads include refused records until the till adopts the store's copy.
const awaitsAnswer = (entry: MoneyCommandEntry) => phaseOf(entry) !== 'unsent';

export async function readOrdersAwaitingAnswer(storeDB: StoreLocalDatabase) {
	const journal = await readMoneyJournal(storeDB);
	return Object.values(journal).flatMap(({ entries }) =>
		entries.filter(awaitsAnswer).map((entry) => {
			const { id, orderUuid, body } = entry;
			// Both payment and provenance are written into the entry at the tender.
			const source = (body.payment ?? body.provenance) as
				Pick<PaymentRow, 'session_id'> | undefined;
			return { id, entry, orderUuid, sessionId: source?.session_id ?? null };
		})
	);
}

/** Live payment waits by order, with refusals taking precedence. */
export function observeOrdersAwaitingAnswer(
	storeDB: StoreLocalDatabase
): Observable<ReadonlyMap<string, 'unanswered' | 'refused'>> {
	return observeMoneyJournal(storeDB).pipe(
		map((entries) => {
			const waits = new Map<string, 'unanswered' | 'refused'>();
			for (const entry of entries.filter(awaitsAnswer)) {
				if (waits.get(entry.orderUuid) !== 'refused') {
					waits.set(entry.orderUuid, phaseOf(entry) === 'refused' ? 'refused' : 'unanswered');
				}
			}
			return waits;
		})
	);
}

/** What the store owes an answer: deferred or dispatched, held or not; never a never-dispatched entry. */
export async function readAwaitingAnswer(
	storeDB: StoreLocalDatabase,
	orderUuid: string
): Promise<readonly AwaitedCommand[]> {
	return (await readOrderCommands(storeDB, orderUuid)).entries
		.filter(owesAnswer)
		.map(({ kind, body }) => ({
			kind,
			row: kind === 'record' ? ((body.payment as PaymentRow | undefined) ?? null) : null,
		}));
}

/** A journaled record keeps its rounding fee even mid-pre-flight, except a refused record the journal never re-sends. */
export async function readJournaledRecordIds(
	storeDB: StoreLocalDatabase,
	orderUuid: string
): Promise<ReadonlySet<string>> {
	const { entries } = await readOrderCommands(storeDB, orderUuid);
	return new Set(
		entries
			.filter((entry) => entry.kind === 'record' && phaseOf(entry) !== 'refused')
			.map(({ id }) => id)
	);
}
