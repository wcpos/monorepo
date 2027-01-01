import { Subject } from 'rxjs';
import { deepEqual } from 'rxdb/plugins/utils';

import { getLogger } from '@wcpos/utils/logger';
import { ERROR_CODES, type ErrorCode } from '@wcpos/utils/logger/generated/error-codes.generated';
import type { RxdbSyncEngine } from '@wcpos/sync-engine';
import type {
	CashMovementCollection,
	CashMovementDocument,
	CashMovementRow,
	ClosureCollection,
	ClosureDocument,
	ClosureRow,
	RegisterSessionCollection,
	RegisterSessionDocument,
	RegisterSessionRow,
	UserDatabase,
} from '@wcpos/database';
import { backoffMs, MAX_SEND_ATTEMPTS } from '@wcpos/utils/outbox-backoff';

import { engineCollection, type EngineCollection } from '../records/engine-collection';
import { mergeIntoDocument, pruneToSchemaProperties } from '../records/merge-into-document';
import { closureWait, readOrderWaits, waitingMark } from './closure-wait';
import { reversalsInFlight } from './reversal-claims';
import { registerCollections, type RegisterStoreDatabase } from './store-database';
import {
	adoptCounters,
	isoGmt,
	markReservationDelivered,
	mintClosureNumber,
	readCounters,
	readRegister,
	type RegisterCounters,
	totalsToSend,
	unansweredIds,
} from './register-document';
import { failureFacts } from './failure-facts';
import { recordRegisterFact } from './audit';
import {
	closureHeld,
	closureIncomplete,
	closureReleased,
	countRecorded,
	ownClosure,
	SESSION_JOINED,
	SESSION_SET_ASIDE,
	sessionJoined,
	sessionUnreachable,
	unaccepted,
} from './drawer-rules';
import { answeredRows, type JoinedSession, setJoinedSessions } from './joined';
import { retryMovement, withdrawClosurePeriod } from './session-store';

const logger = getLogger(['wcpos', 'registerSession']);
const NOT_OPEN = 'wcpos_session_not_open';

/**
 * A cash movement as the server serves it (`Cash_Movement_Store`: `SELECT *`, and the POST
 * echo): the table's columns, with the cashier under `actor`. It has no `created_by` and no
 * outbox fields, so it is never written to the collection as-is — `movementFromServer` maps it.
 */
export type ServerMovementRow = Omit<CashMovementRow, 'created_by' | keyof typeof synced> & {
	actor: number | null;
};

/** The local movement without its outbox fields: what the server can speak for. */
type MovementContent = Omit<CashMovementRow, keyof typeof synced>;

/**
 * The server's movement row in the local shape: `actor` is `created_by`; unknown keys drop.
 * The declared return type is the drift alarm — a column added to the schema and served by
 * the server fails the build here instead of vanishing on every refresh.
 */
export function movementFromServer(server: ServerMovementRow): MovementContent {
	const { id, session_id, type, amount, reason, created_at_gmt, actor, voids, voided_by } = server;
	return {
		id,
		session_id,
		type,
		...(amount == null ? {} : { amount }),
		...(reason == null ? {} : { reason }),
		created_at_gmt,
		created_by: actor ?? null,
		voids: voids ?? null,
		voided_by: voided_by ?? null,
	};
}

/**
 * The one rule for landing a server movement over the local one: the server's columns win,
 * except a local reversal claim (`voided_by`) whose reversal is still on its way to the
 * server, which must survive or the closure renders the movement as never voided. The server
 * lets `voided_by` change only while it is null, so a void it already holds (made on another
 * device) is final and replaces the claim; and a claim whose reversal the server refused
 * (`failed`) is dropped, since the refusal leaves the original standing. Used by the POST
 * acknowledgement and by the refresh, which keep their own pending policies.
 */
export function mergeServerMovement(
	local: CashMovementRow,
	server: MovementContent,
	claimStands: boolean
) {
	return {
		...local,
		...server,
		...synced,
		voided_by: server.voided_by ?? (claimStands ? local.voided_by : null),
	};
}

/**
 * Whether a local reversal claim still stands. A pending reversal is on its way and a synced
 * one the server already reflects: the claim stands. A reversal the server REFUSED (`failed`)
 * retires it. A reversal row that does not exist is either `voidMovement` mid-flight (it
 * claims the target first and inserts the row after; the id is in `reversalsInFlight`) and
 * the claim stands, or an orphan (the insert failed, or the process died between the two
 * writes; nothing will ever create the row) and the claim yields to the server.
 */
async function claimStands(movements: CashMovementCollection, local: CashMovementRow) {
	if (!local.voided_by) return false;
	const reversal = await movements.findOne(local.voided_by).exec();
	if (!reversal) return reversalsInFlight.has(local.voided_by);
	return reversal.getLatest().sync_status !== 'failed';
}

/** Adopt a server movement row over the local one: merged, never replaced (see `adoptSessionRow`). */
export async function adoptMovementRow(
	movements: CashMovementCollection,
	server: ServerMovementRow
) {
	const adopted = movementFromServer(server);
	const merge = async (current: CashMovementRow) =>
		current.sync_status === 'pending'
			? current
			: mergeServerMovement(current, adopted, await claimStands(movements, current));
	const local = await movements.findOne(adopted.id).exec();
	if (local) {
		const current = local.getLatest().toMutableJSON();
		if (deepEqual(await merge(current), current)) return;
	}
	await mergeIntoDocument(movements, adopted.id, merge, () => ({ ...adopted, ...synced }));
}

export type SessionHttp = {
	get: (
		url: string,
		options?: { params: Record<string, string | number> }
	) => Promise<{ data: unknown; headers?: Record<string, unknown> }>;
	post: (url: string, body: unknown) => Promise<{ data: unknown; status?: number }>;
};
type Deps = {
	storeDB: RegisterStoreDatabase;
	closures: ClosureCollection;
	userDB: UserDatabase;
	siteUuid: string;
	orders: Pick<EngineCollection<'orders'>, 'findOne'> | null;
	readWaits: () => ReturnType<typeof readOrderWaits>;
	isOwnScope: () => boolean;
	sessions: RegisterSessionCollection;
	movements: CashMovementCollection;
	http: SessionHttp;
};
/**
 * Which registered code a settled refusal is. The outcomes differ in what the merchant has to
 * DO about them, which is what the code carries: refused cash is money in the drawer the store
 * will never see; a refused reversal leaves the original standing; a refused open detaches the
 * shift from its sales; a takeover means two tills on one drawer. A refused closure is the same
 * problem as a refused close transition — the count did not reach the store — so it shares
 * REGISTER211 rather than inventing a code that says the same thing.
 * A missing cash permission is its own code on every endpoint, ahead of the open, close and
 * movement codes, because the fix is the role and not a retry.
 *
 * The status route carries all three transitions, so it is classified by the transition the row
 * actually asked for, not by the route: a refused `counting` or `open` transition leaves the
 * register OPEN and is nothing like a refused close.
 */
function refusalCode(
	endpoint: string,
	row: RegisterSessionRow | CashMovementRow | ClosureRow,
	failure: { status?: number; errorCode?: string }
): ErrorCode {
	if (failure.status === 409 && failure.errorCode === 'wcpos_session_already_open') {
		return ERROR_CODES.REGISTER_TAKEN_OVER;
	}
	if (failure.status === 403 && failure.errorCode === 'rest_forbidden')
		return ERROR_CODES.REGISTER_CASH_NOT_PERMITTED;
	if (endpoint === 'movements') {
		return 'voids' in row && row.voids
			? ERROR_CODES.CASH_MOVEMENT_VOID_REFUSED
			: ERROR_CODES.CASH_MOVEMENT_REFUSED;
	}
	if (endpoint === STATUS_ENDPOINT) {
		return 'pending_status' in row && row.pending_status !== 'closed'
			? ERROR_CODES.REGISTER_OPEN_REFUSED
			: ERROR_CODES.REGISTER_CLOSE_REFUSED;
	}
	return endpoint === 'sessions'
		? ERROR_CODES.REGISTER_OPEN_REFUSED
		: ERROR_CODES.REGISTER_CLOSE_REFUSED;
}
/**
 * The label the status route logs under. `context.endpoint` is searchable, so it must be the
 * same string every time — interpolating the session id makes every row unique and a search
 * for the route find nothing.
 */
const STATUS_ENDPOINT = 'sessions/status';
const inFlight = new Map<RegisterSessionCollection, Promise<void>>();
export const synced = {
	sync_status: 'synced',
	sync_attempts: 0,
	sync_next_at: null,
	sync_error: null,
} as const;
const pending = { ...synced, sync_status: 'pending' } as const;
/** A set-aside session the store served again as open or counting was undone (#3753). */
export const sessionRestored = new Subject<{ sessionId: string; registerId: string }>();
/** This till's open lost to a session another till had already opened (#4223). */
export const sessionAlreadyOpen = new Subject<{
	joined: boolean;
	refused: { id: string; opened_at_gmt: string };
	sessionId: string;
	registerId: string;
	countedFloat: string | null;
}>();
const retryable = (status?: number) => !status || status >= 500 || status === 408 || status === 429;
const due = (row: { sync_status: string; sync_next_at?: number | null }) =>
	row.sync_status === 'pending' && (!row.sync_next_at || row.sync_next_at <= Date.now());
/**
 * A server row without a count never empties the cashier's (#2016): after a refused close the
 * store's row has no `counted`, and the count is the only copy of what was in the drawer.
 */
const noCount = (counted: unknown) =>
	counted == null || Object.keys(counted as object).length === 0;

/** Keep a newer cashier transition when a response to an older request arrives. */
async function acknowledge(
	doc: RegisterSessionDocument,
	server: RegisterSessionRow,
	sentAt?: string | null
) {
	await doc.incrementalModify((local) => {
		// A set aside made while this request was in flight wins over its reply (#3753).
		if (local.sync_error === SESSION_SET_ASIDE) return local;
		const outstanding =
			local.pending_status && (sentAt === undefined || local.status_at !== sentAt);
		const incoming = {
			...pruneToSchemaProperties(doc.collection, server),
			opened_at_gmt: isoGmt(server.opened_at_gmt ?? local.opened_at_gmt),
		};
		if (local.counted_float != null && incoming.counted_float === null)
			delete incoming.counted_float;
		return {
			...local,
			...incoming,
			...synced,
			server_status: server.status,
			status: outstanding ? local.status : server.status,
			pending_status: outstanding ? local.pending_status : null,
			status_at: local.status_at,
			approver_token: outstanding ? local.approver_token : null,
			closure_id: local.closure_id ?? server.closure_id,
			counted: (outstanding || noCount(server.counted) ? local.counted : server.counted) ?? null,
			counting_by: server.counting_by,
			counting_started_at_gmt: outstanding
				? local.counting_started_at_gmt
				: server.counting_started_at_gmt,
			closed_at_gmt: outstanding ? local.closed_at_gmt : server.closed_at_gmt,
			sync_status: outstanding ? 'pending' : 'synced',
		};
	});
}
export function drainRegisterSessionQueue({
	storeDB,
	engine,
	scopeId,
	...input
}: {
	storeDB: RegisterStoreDatabase;
	engine: Pick<RxdbSyncEngine, 'active'>;
	scopeId: string | null;
	userDB: UserDatabase;
	siteUuid: string;
	http: SessionHttp;
}): Promise<void> {
	const {
		register_sessions: sessions,
		cash_movements: movements,
		closures,
	} = registerCollections(storeDB);
	const active = engine.active();
	const deps: Deps = {
		...input,
		storeDB,
		sessions,
		movements,
		closures,
		orders: engineCollection(active?.database, 'orders'),
		readWaits: () => readOrderWaits(active?.database, storeDB),
		isOwnScope: () => {
			if (scopeId === null || active?.scopeId !== scopeId) return false;
			const current = engine.active();
			return current?.scopeId === scopeId && current.database === active.database;
		},
	};
	const running = inFlight.get(deps.sessions);
	if (running) return running;
	const promise = drain(deps).finally(() => inFlight.delete(deps.sessions));
	inFlight.set(deps.sessions, promise);
	return promise;
}
const ALREADY_OPEN = 'wcpos_session_already_open';
/** Sessions this till holds as plainly refused, now known to be joined: their cash can be sent. */
export async function repairJoined(storeDB: RegisterStoreDatabase, joined: readonly string[]) {
	const { register_sessions: sessions, cash_movements: movements } = registerCollections(storeDB);
	const held = await sessions.findByIds([...joined]).exec();
	for (const session of held.values()) {
		const { id, sync_status, sync_error } = session;
		if (sync_status !== 'failed' || sync_error !== ALREADY_OPEN) continue;
		const refused = await movements
			.find({ selector: { session_id: id, sync_status: 'failed', sync_error: ALREADY_OPEN } })
			.exec();
		for (const movement of refused) await retryMovement(storeDB, movement.id);
		// Marked last, so the next refresh finishes a repair that was interrupted.
		await session.incrementalPatch({ sync_error: SESSION_JOINED });
	}
}

/** 201 for a new closure. On a 200 the store already had it, with the totals of that day (#4400). */
function closureAnswer({ data, status }: Awaited<ReturnType<SessionHttp['post']>>) {
	type Server = ClosureRow & { findings?: Record<string, unknown> };
	return { server: data as Server, repeated: status === 200 };
}

async function drain(deps: Deps) {
	const { storeDB, sessions, movements, closures, userDB, siteUuid, orders, http } = deps;
	// A 200 can come from something else, such as a Wi-Fi login page. The store names the row (#4432).
	async function deliver(id: string, url: string, body: object) {
		const response = await http.post(url, body);
		const answer = response?.data as { id?: unknown } | null | undefined;
		if (answer?.id !== id) throw new Error('store_answer_unknown');
		return response;
	}
	const refusedAs = (error: unknown, code: string) => {
		const { status, errorCode } = failureFacts(error);
		return status === 409 && errorCode === code;
	};
	/** The store refused this cash because it is still counting (#4474): ends that count, or throws the
	 * refusal. Only when this till went back to selling or the cash is older than its own count, and
	 * only when the store says the count was made by the cashier who took the cash. Known limit: one
	 * cashier signed in at two tills. */
	async function reopenForCash(row: CashMovementDocument, refusal: unknown) {
		const session = (await sessions.findOne(row.session_id).exec())?.getLatest();
		const step = session && !sessionJoined(session) && session.pending_status;
		// Tried before: this till's count may have reached the store without an answer.
		const ownCount =
			(session?.server_status === 'counting' || row.sync_attempts > 0) &&
			session?.counting_started_at_gmt;
		const beforeCount = ownCount && row.created_at_gmt < ownCount;
		if (!step || !(step === 'open' || beforeCount) || !refusedAs(refusal, NOT_OPEN)) throw refusal;
		// Refused for good: the cash keeps its own refusal. Not answered: it waits for its next try.
		const giveUp = (error: unknown) => {
			throw retryable(failureFacts(error).status) ? error : refusal;
		};
		await row.incrementalPatch({ sync_error: NOT_OPEN });
		const answer = await http.get(`sessions/${session.id}`).catch(giveUp);
		const live = answer?.data as Partial<RegisterSessionRow> | null | undefined;
		if (live?.id !== session.id) throw new Error('store_answer_unknown');
		const own =
			live.status === 'open' ||
			(live.status === 'counting' && row.created_by != null && live.counting_by === row.created_by);
		if (!own) throw refusal;
		const body = { status: 'open', at: session.status_at };
		await deliver(session.id, `sessions/${session.id}/status`, body).catch(giveUp);
		await session.incrementalPatch({ server_status: 'open' });
	}
	async function fetchFloor(registerId: string) {
		const response = await http.get(`registers/${registerId}`);
		return readCounters((response?.data as { counters?: unknown })?.counters);
	}
	/** The sessions the store lists as joined to this one; none when it does not say. */
	async function fetchJoined(sessionId: string) {
		const response = await http.get(`sessions/${sessionId}`);
		return (response?.data as { joined_sessions?: JoinedSession[] })?.joined_sessions;
	}
	function adoptFloor(id: string, floor?: RegisterCounters | null) {
		if (floor) return adoptCounters(userDB, siteUuid, id, floor, { storeDB });
	}
	// A store that refuses the read gives no totals. One that cannot be reached is asked again.
	function onReadError(error: unknown): undefined {
		if (retryable(failureFacts(error).status)) throw error;
	}
	// The store already had this closure, so only its totals of now hold every period once (#4400).
	async function totalsOfNow({ id: closureId, register_id }: ClosureDocument) {
		await markReservationDelivered(userDB, siteUuid, register_id, closureId);
		const floor = await fetchFloor(register_id).catch(onReadError);
		if (!floor) logger.warn('Register totals could not be checked', { context: { closureId } });
		return floor;
	}
	/** Writes the store's answer to the closure's row, then takes the register's totals. */
	async function takeAnswer(
		row: ClosureDocument,
		{ current, server, repeated }: { current: ClosureDocument } & ReturnType<typeof closureAnswer>
	) {
		const floor = repeated ? await totalsOfNow(row) : null;
		await row.incrementalModify((local) => ({
			...local,
			...synced,
			server_number: server.number,
			server_closure_id: server.id,
			// The till's own note first: the store knows the number it was sent, not the paper's (#4482).
			printed_number: local.printed_number ?? server.printed_number ?? null,
			// Another device's closure under this id: its number is not on this till's paper (#4482).
			...(ownClosure(local, server)
				? {}
				: { sync_status: 'superseded' as const, printed_number: local.printed_number }),
			server_findings: server.findings ?? null,
			// Redacted for a cashier counting blind, the four totals too; keep the local figures
			// rather than patching required fields with undefined.
			...(server.expected === undefined ? {} : { expected: server.expected }),
			...(server.variance === undefined ? {} : { variance: server.variance }),
			...(server.period_sales_total === undefined
				? {}
				: { period_sales_total: server.period_sales_total }),
			...(server.period_refunds_total === undefined
				? {}
				: { period_refunds_total: server.period_refunds_total }),
			...(server.perpetual_sales_total === undefined
				? {}
				: { perpetual_sales_total: server.perpetual_sales_total }),
			...(server.perpetual_refunds_total === undefined
				? {}
				: { perpetual_refunds_total: server.perpetual_refunds_total }),
			// An offline print is not on the server yet; never lose it.
			print_count: Math.max(local.print_count ?? 0, server.print_count ?? 0),
		}));
		// After the row is synced, so no read of the totals in between counts it as unsent.
		await adoptCounters(
			userDB,
			siteUuid,
			row.register_id,
			floor ??
				({ ...(!repeated && server), last_closure_number: server.number } as RegisterCounters),
			{ storeDB, delivered: current }
		);
	}
	/** Holds an unsent closure that lacks a session joined to its own, to be worked out again (#4376). */
	async function heldForJoined(closure: ClosureDocument, joined: readonly { id: string }[]) {
		const row = closure.getLatest();
		const contained = (row.breakdowns.joined_session_ids ?? []) as readonly string[];
		if (
			row.sync_status !== 'pending' ||
			row.sync_attempts > 0 ||
			joined.every(({ id }) => contained.includes(id)) ||
			closureIncomplete(row)?.final ||
			!countRecorded(await sessions.findOne(row.session_id).exec())
		)
			return false;
		if (!closureHeld(row))
			await row.incrementalModify(({ receipt_snapshot: _snapshot, ...current }) => ({
				...current,
				breakdowns: {
					...current.breakdowns,
					incomplete: { ...waitingMark('sale', null), reason: 'no_answer' },
				},
			}));
		return true;
	}
	async function send(
		doc: RegisterSessionDocument | CashMovementDocument | ClosureDocument,
		endpoint: string,
		task: () => Promise<void>,
		statusTransition = false,
		// A movement row carries no register column; its loop passes the session's.
		registerId?: string
	) {
		try {
			await task();
		} catch (error) {
			const { status, body, errorCode, field, message } = failureFacts(error);
			// A local write that fails AFTER the store answered is not a delivery failure:
			// the movement is already there, and "trying again" would tell the merchant it
			// never arrived. Those rows keep their message and no event type.
			const persist = (error as { stage?: string })?.stage === 'persist';
			let floorUnknown = false;
			if (doc.collection === closures && status === 409) {
				const closure = doc as ClosureDocument;
				if (body?.code === 'wcpos_closure_exists' && body.data?.closure_id) {
					const server_closure_id = body.data.closure_id;
					await send(closure, endpoint, async () => {
						const floor = await totalsOfNow(closure);
						await closure.incrementalPatch({
							...synced,
							sync_status: 'superseded',
							server_closure_id,
						});
						// The store's totals hold this period under the other id (#4400).
						await adoptFloor(closure.register_id, floor);
					});
					return;
				}
				if (body?.code === 'wcpos_closure_number_invalid') {
					// An answer: the store has not got it, so the next send is a first one (#4400).
					await closure.incrementalPatch({ sync_attempts: 0 });
					const floor = await fetchFloor(closure.register_id).catch(onReadError);
					await adoptFloor(closure.register_id, floor);
					const latest = closure.getLatest();
					// Again only when the store's last number is above the refused one, or it would never end (#4433).
					if (!latest.number_retried || (floor && floor.last_closure_number > latest.number)) {
						const number = await mintClosureNumber(userDB, siteUuid, closure.register_id, {
							...latest.toJSON(),
							number_retried: true,
						});
						await closure.incrementalModify((local) => ({
							...local,
							number,
							number_retried: true,
							printed_number: local.printed_number ?? (local.printed_at ? local.number : null),
						}));
						await send(closure, endpoint, task);
						return;
					}
					floorUnknown = !floor;
				}
			}
			if (statusTransition && body?.code === 'wcpos_override_refused') {
				await (doc as RegisterSessionDocument).incrementalModify((local) =>
					local.sync_error === SESSION_SET_ASIDE
						? local
						: {
								...local,
								status: 'counting',
								pending_status: null,
								...synced,
								approval_required: true,
								approved_counted: null,
								sync_error: 'wcpos_override_refused',
								closed_at_gmt: null,
							}
				);
				// A refused override is recovered, not failed — the count is intact and the session is
				// back at counting — but repeated failed overrides on a short till are exactly the
				// pattern worth seeing, and this branch left no record of them whatsoever.
				recordRegisterFact({
					kind: 'outbox-approval-refused',
					endpoint,
					status,
					errorCode,
					sessionId: doc.getLatest().id,
					registerId: (doc as RegisterSessionDocument).register_id,
				});
				return;
			}
			// 4xx is permanent except the two throttle codes, which the server asks us to retry.
			const retry = retryable(status) || floorUnknown;
			const refused = status === 409 && body?.code === 'wcpos_session_already_open';
			const joined = refused && !!body.data && 'joined' in body.data && body.data.joined === true;
			const reason = errorCode ?? body?.message ?? message ?? String(status);
			const before = doc.getLatest();
			// A closure is counted before its request; one its own id's answer marked synced (#4400) or
			// superseded (#4482) had its count reset.
			const reset =
				before.sync_status === 'synced' ||
				('server_closure_id' in before &&
					before.sync_status === 'superseded' &&
					before.server_closure_id === before.id);
			const attempts =
				doc.collection === closures && !reset ? before.sync_attempts : before.sync_attempts + 1;
			// Before the refused session is marked, so an interrupted run repeats.
			const taker = joined && (await closures.findOne(body.data?.session_id ?? '').exec());
			if (taker) await heldForJoined(taker, [before]);
			// A set aside made while this request was in flight wins over its reply (#3753).
			await (doc as RegisterSessionDocument).incrementalModify((local) => {
				if (local.sync_error === SESSION_SET_ASIDE) return local;
				const kept = retry && local.sync_error === NOT_OPEN ? NOT_OPEN : reason;
				return {
					...local,
					sync_status: retry ? 'pending' : 'failed',
					sync_attempts: attempts,
					sync_next_at: retry ? Date.now() + backoffMs(attempts) : null,
					sync_error: joined ? SESSION_JOINED : kept,
				};
			});
			const code = refusalCode(endpoint, before, { status, errorCode });
			// Losing the race for a register is not a failed arc: the till adopts the winning
			// server session a few lines below and carries on. The rubric's terminal-outcome rule
			// makes that `recovered`, and calling it `failed` would put a broken-looking row in
			// front of a merchant whose till is working.
			const takeover = code === ERROR_CODES.REGISTER_TAKEN_OVER;
			recordRegisterFact({
				kind: 'outbox-request-failed',
				endpoint,
				status,
				errorCode,
				field,
				message,
				document:
					'type' in before
						? {
								id: before.id,
								session_id: before.session_id,
								type: before.type,
								amount: before.amount,
							}
						: {
								id: before.id,
								register_id: before.register_id,
								...('session_id' in before ? { session_id: before.session_id } : {}),
							},
				registerId,
				retry,
				persist,
				takeover,
				code,
				attempts,
			});
			if (refused && body.data?.session_id) {
				const server = (await http.get(`sessions/${body.data.session_id}`))
					.data as RegisterSessionRow;
				await adoptSessionRow(sessions, server);
				recordRegisterFact({
					kind: 'session-adopted',
					sessionId: server.id,
					registerId: server.register_id,
				});
				// Closed here, but its close is not sent yet: no other till has it open (#4494).
				const own = await sessions.findOne(server.id).exec();
				if (server.status !== 'closed' && own?.status !== 'closed') {
					const { id, opened_at_gmt } = before as RegisterSessionRow;
					sessionAlreadyOpen.next({
						joined,
						refused: { id, opened_at_gmt },
						sessionId: server.id,
						registerId: server.register_id,
						countedFloat: server.counted_float ?? null,
					});
				}
			}
		}
	}
	const rows = (await sessions.find({ selector: { sync_status: 'pending' } }).exec()).sort((a, b) =>
		a.opened_at_gmt.localeCompare(b.opened_at_gmt)
	);
	const locallyClosed = await sessions.find({ selector: { status: 'closed' } }).exec();
	// Closed here but still open at the store, as after a refused close (#4397): the store would join
	// the next session to it for good. Its row no longer says so here, but its unsent closure does.
	const unfiled = await closures
		.find({ selector: { sync_status: { $in: ['pending', 'failed'] } } })
		.exec();
	const unfinished = await sessions.findByIds(unfiled.map((row) => row.session_id)).exec();
	for (const snapshot of rows) {
		const row = snapshot.getLatest();
		const closingPredecessor = locallyClosed.some((candidate) => {
			const predecessor = candidate.getLatest();
			return (
				predecessor.id !== row.id &&
				predecessor.register_id === row.register_id &&
				predecessor.sync_status !== 'failed' &&
				predecessor.server_status !== 'closed' &&
				// Two sessions closed offline must not wait for each other (#4397): the older goes first.
				(!!predecessor.server_status ||
					row.status !== 'closed' ||
					predecessor.opened_at_gmt < row.opened_at_gmt ||
					(predecessor.opened_at_gmt === row.opened_at_gmt && predecessor.id < row.id))
			);
		});
		const openAtStore = [...unfinished.values()].some((candidate) => {
			const other = candidate.getLatest();
			return (
				other.id !== row.id &&
				other.register_id === row.register_id &&
				!!other.server_status &&
				other.server_status !== 'closed' &&
				other.sync_error !== SESSION_SET_ASIDE &&
				!sessionUnreachable(other)
			);
		});
		// An unsent closure names it as joined: the store has it, so asking again changes nothing there (#4468).
		const joinedAlready = unfiled.some((closure) =>
			((closure.getLatest().breakdowns.joined_session_ids ?? []) as readonly string[]).includes(
				row.id
			)
		);
		if (!due(row) || row.server_status) continue;
		if (!joinedAlready && (closingPredecessor || openAtStore)) continue;
		await send(row, 'sessions', async () => {
			const response = await deliver(row.id, 'sessions', {
				id: row.id,
				register_id: row.register_id,
				opened_at: row.opened_at_gmt,
				business_day: row.business_day,
				expected_float: row.expected_float ?? null,
				counted_float: row.counted_float,
			});
			await acknowledge(row, response.data as RegisterSessionRow);
		});
	}
	const refused = await movements
		.find({ selector: { sync_status: 'failed', sync_error: ALREADY_OPEN } })
		.exec();
	if (refused.length) {
		// A closure names another session's cash only when the store joined that session, so the
		// closure is the proof: `joinedSessions` is memory only and gone after a restart. A session's
		// own closure names its cash too, and is no proof.
		const unsent = await closures.find({ selector: { sync_status: 'pending' } }).exec();
		const proven = refused.filter(({ id, session_id }) =>
			unsent.some((closure) => closure.id !== session_id && closure.movement_ids.includes(id))
		);
		await repairJoined(storeDB, [...new Set(proven.map(({ session_id }) => session_id))]);
	}
	for (const snapshot of rows) {
		const row = snapshot.getLatest();
		if (!due(row) || !row.server_status || !row.pending_status) continue;
		// A close leaves only once its closure exists (#3289): a tab dying between `closeSession`
		// and `writeClosure` must not leave the store a closed session with no closure. Skipped,
		// not attempted; the bridge finishes such a close at the next start.
		if (row.pending_status === 'closed') {
			const closure = await closures.findOne(row.id).exec();
			if (!closure) continue;
			// A joined till's cash arriving after the close would be a late correction, not part of it.
			const named = await movements
				.find({ selector: { id: { $in: closure.movement_ids }, sync_status: 'pending' } })
				.exec();
			if (named.length) continue;
		}
		// Counting closes the movement route. Flush this session's movements on this pass first.
		// Cash the store refused because it counts can only go in after a waiting `open` (#4474).
		const cash = await movements
			.find({ selector: { session_id: row.id, sync_status: 'pending' } })
			.exec();
		const first = row.pending_status === 'open' && cash.some((m) => m.sync_error === NOT_OPEN);
		if (cash.length && !first) continue;
		await send(
			row,
			STATUS_ENDPOINT,
			async () => {
				if (row.pending_status === 'closed' && row.server_status === 'open') {
					await deliver(row.id, `sessions/${row.id}/status`, {
						status: 'counting',
						at: row.counting_started_at_gmt,
					});
					await row.incrementalPatch({ server_status: 'counting' });
				}
				const response = await deliver(row.id, `sessions/${row.id}/status`, {
					status: row.pending_status,
					at: row.status_at,
					...(row.pending_status === 'closed'
						? {
								counted: row.counted,
							}
						: {}),
				});
				await acknowledge(row, response.data as RegisterSessionRow, row.status_at);
			},
			true
		);
	}
	const ledger = (await movements.find({ selector: { sync_status: 'pending' } }).exec()).sort(
		(a, b) => a.created_at_gmt.localeCompare(b.created_at_gmt)
	);
	for (const snapshot of ledger) {
		const row = snapshot.getLatest();
		const session = await sessions.findOne(row.session_id).exec();
		// Any till may void a joined till's cash, whose session only that till holds.
		if (!session && !row.voids) continue;
		// Only a joined refusal leaves the store able to accept this session's movements.
		const joined = !session || sessionJoined(session);
		if (!joined && !session.server_status && session.sync_status === 'failed') {
			await row.incrementalPatch({
				sync_status: 'failed',
				sync_attempts: row.sync_attempts + 1,
				sync_next_at: null,
				sync_error: session.sync_error,
			});
			continue;
		}
		if (!due(row) || (!joined && (!session.server_status || session.sync_status === 'failed')))
			continue;
		if (row.voids) {
			const target = await movements.findOne(row.voids).exec();
			if (target?.sync_status === 'failed') {
				await row.incrementalPatch({
					sync_status: 'failed',
					sync_attempts: row.sync_attempts + 1,
					sync_next_at: null,
					sync_error: target.sync_error,
				});
			}
			if (target?.sync_status !== 'synced') continue;
		}
		await send(
			row,
			'movements',
			async () => {
				const body = {
					id: row.id,
					session_id: row.session_id,
					type: row.type,
					amount: row.amount,
					reason: row.reason,
					created_at: row.created_at_gmt,
					...(row.voids ? { voids: row.voids } : {}),
				};
				const post = () => deliver(row.id, 'movements', body);
				const response = await post().catch(async (error) => {
					await reopenForCash(row, error);
					return post();
				});
				try {
					const accepted = movementFromServer(response.data as ServerMovementRow);
					await row.incrementalModify(async (local) =>
						mergeServerMovement(local, accepted, await claimStands(movements, local))
					);
				} catch (error) {
					// The store already accepted this movement; see the `persist` note in send().
					throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
						stage: 'persist',
					});
				}
				recordRegisterFact({
					kind: 'movement-accepted',
					sessionId: row.session_id,
					registerId: session?.register_id,
					movementId: row.id,
					movementType: row.type,
					amount: row.amount,
				});
			},
			false,
			session?.register_id
		);
	}
	// A session the store refused to open never sends its closure, so no later one waits for it (#4398).
	const failed = await sessions.find({ selector: { sync_status: 'failed' } }).exec();
	const neverOpened = new Set(
		failed.filter((row) => !row.server_status && !sessionJoined(row)).map(({ id }) => id)
	);
	const closureRows = (await closures.find().exec()).sort((a, b) => a.number - b.number);
	for (const snapshot of closureRows) {
		const row = snapshot.getLatest();
		const session = await sessions.findOne(row.session_id).exec();
		// The store refuses a joined session's own closure for good, and its cash is counted by the
		// closure of the session it was joined to. Checked before the hold: held, it blocks the next.
		if (unaccepted(row) && session?.status === 'closed' && sessionJoined(session)) {
			// Marked last, so an interrupted run repeats (#4391).
			await withdrawClosurePeriod({ storeDB, userDB, siteUuid }, row);
			await row.incrementalPatch({ ...synced, sync_status: 'superseded' });
			continue;
		}
		if (closureHeld(row)) continue;
		if (
			closureRows.some(
				(previous) =>
					previous.register_id === row.register_id &&
					previous.number < row.number &&
					previous.getLatest().sync_status === 'pending' &&
					!neverOpened.has(previous.session_id)
			)
		)
			continue;
		const entries = await movements.find({ selector: { id: { $in: row.movement_ids } } }).exec();
		const dependencies = await Promise.all(
			row.order_ids.map((id) => orders?.findOne(id).exec() ?? null)
		);
		const reason = row.order_ids.length
			? closureWait(row.order_ids, dependencies, closureReleased(row), await deps.readWaits())
			: null;
		if (reason && row.sync_status === 'pending' && countRecorded(session) && deps.isOwnScope()) {
			await row.incrementalModify(({ receipt_snapshot: _snapshot, ...current }) => ({
				...current,
				breakdowns: {
					...current.breakdowns,
					incomplete: waitingMark(reason, closureIncomplete(row)),
				},
			}));
			continue;
		}
		const rowsSynced =
			session?.sync_status === 'synced' &&
			session.server_status === 'closed' &&
			row.movement_ids.every((id) =>
				entries.some((entry) => entry.id === id && entry.sync_status === 'synced')
			) &&
			(orders !== null || !row.order_ids.length) &&
			!reason &&
			// Recheck the store after both lookups in case it switched.
			dependencies.every((order) => order || deps.isOwnScope());
		const failedMovement = entries.find(
			(entry) => row.movement_ids.includes(entry.id) && entry.sync_status === 'failed'
		);
		if (due(row) && failedMovement) {
			const attempts = row.sync_attempts + 1;
			const retry = attempts < MAX_SEND_ATTEMPTS;
			await row.incrementalPatch({
				sync_status: retry ? 'pending' : 'failed',
				sync_attempts: attempts,
				sync_next_at: retry ? Date.now() + backoffMs(attempts) : null,
				sync_error: failedMovement.sync_error,
			});
		}
		if (due(row) && rowsSynced) {
			/** Has the store got it? It answers with the closure as it was filed, or not at all (#4401). */
			const ask = async (tried: number) => {
				const current = await row.incrementalPatch({ sync_attempts: tried + 1 });
				try {
					const { server } = closureAnswer(await deliver(row.id, 'closures', { id: row.id }));
					return { current, server, repeated: true };
				} catch (error) {
					const { status, errorCode } = failureFacts(error);
					if (status !== 404 || errorCode !== 'wcpos_closure_not_found') throw error;
					await row.incrementalPatch({ sync_attempts: 0 });
				}
			};
			const firstSend = async (tried: number) => {
				let gone = false;
				const read = await fetchFloor(row.register_id).catch((error) => {
					const { status, errorCode } = failureFacts(error);
					gone = status === 404 && errorCode === 'wcpos_register_not_found';
					return onReadError(error);
				});
				await adoptFloor(row.register_id, read);
				const listed = await fetchJoined(row.session_id).catch(onReadError);
				let joined: JoinedSession[] = [];
				try {
					joined = answeredRows(listed, 'joined_sessions');
				} catch {
					logger.warn('Joined sessions could not be checked', { context: { closureId: row.id } });
				}
				if (await heldForJoined(row, joined)) return setJoinedSessions(row.session_id, joined);
				// The totals count a closure sent without an answer as filed: ask if the store has it.
				// If so, its answer and the store's totals of now are taken before this total is built.
				// "Not here" holds for this send only, because the request may still arrive (#4495).
				const absent: string[] = [];
				const others = await closures.find({ selector: { register_id: row.register_id } }).exec();
				for (const id of await unansweredIds(others, registerCollections(storeDB))) {
					const response = await deliver(id, 'closures', { id }).catch((error) => {
						const { status, errorCode } = failureFacts(error);
						if (status === 404 && errorCode === 'wcpos_closure_not_found') absent.push(id);
						else onReadError(error);
					});
					if (!response) continue;
					const other = others.find((closure) => closure.id === id)!;
					const { server } = closureAnswer(response);
					await takeAnswer(other, { current: other.getLatest(), server, repeated: true });
				}
				const latest = row.getLatest();
				if (!due(latest) || closureHeld(latest)) return;
				// Never read: the till's own totals may lack what the store already holds. Asked again
				// as a store that was not reached, with nothing counted or sent (#4420).
				// A register removed at the store never has totals to read, and the store files its closure.
				const register = (await readRegister(userDB))?.sites[siteUuid]?.registers?.[
					row.register_id
				];
				const unread = !read && !register?.totals_read;
				if (unread && !gone) throw new Error('register_totals_unread');
				// Saved before the request, so an app killed during it finds the closure as sent and asks
				// the store for it. The count goes on from `tried`, so the waits keep growing (#4401).
				const current = await row.incrementalModify(async (local) => {
					const totals = await totalsToSend(userDB, storeDB, siteUuid, absent, local);
					const { totals_unread: _unread, ...breakdowns } = local.breakdowns;
					const checked = { ...totals, breakdowns: unread ? local.breakdowns : breakdowns };
					if (!deepEqual({ ...local, ...checked }, local)) delete local.receipt_snapshot;
					Object.assign(local, checked);
					local.sync_attempts = tried + 1;
					return local;
				});
				const {
					id,
					session_id,
					number,
					opened_at,
					closed_at,
					till_expected,
					counted,
					period_sales_total,
					period_refunds_total,
					perpetual_sales_total,
					perpetual_refunds_total,
					unsynced_count,
					unsynced_total,
					first_sale_counter,
					last_sale_counter,
					software_version,
					printed_at,
					breakdowns: { totals_unread: _unread, ...breakdowns },
				} = current;
				const answer = closureAnswer(
					await deliver(id, 'closures', {
						id,
						session_id,
						number,
						opened_at,
						closed_at,
						till_expected,
						counted,
						period_sales_total,
						period_refunds_total,
						perpetual_sales_total,
						perpetual_refunds_total,
						unsynced_count,
						unsynced_total,
						first_sale_counter,
						last_sale_counter,
						software_version,
						printed_at,
						breakdowns,
					})
				);
				return { current, ...answer };
			};
			await send(row, 'closures', async () => {
				const tried = row.getLatest().sync_attempts;
				const answer = (tried && (await ask(tried))) || (await firstSend(tried));
				if (answer) await takeAnswer(row, answer);
			});
		}
		if (
			['synced', 'superseded'].includes(row.getLatest().sync_status) &&
			rowsSynced &&
			!row.getLatest().synced_rows_at
		)
			await row.incrementalPatch({ synced_rows_at: new Date().toISOString() });
	}
}
export async function adoptSessionRow(
	sessions: RegisterSessionCollection,
	server: RegisterSessionRow & {
		movements?: unknown;
		expected?: unknown;
		terms?: unknown;
		sales_count?: unknown;
	}
) {
	/**
	 * The server row carries columns the local schema does not declare (`created_at_gmt`, and
	 * the detail route's `movements` / `expected` / `terms` / `sales_count`); the collection is
	 * `additionalProperties: false`, so an unfiltered upsert throws VD2 and no server session
	 * can ever be adopted.
	 */
	const row = pruneToSchemaProperties(sessions, server) as RegisterSessionRow;
	const local = await sessions.findOne(row.id).exec();
	if (local?.sync_status === 'pending') return;
	// A close the server confirmed is final: a snapshot read before it (a refresh in flight
	// while a carry committed) must not reopen the session. A close the server REFUSED keeps
	// `closure_id` with `server_status` unchanged, and the server's row is its recovery.
	if (local?.server_status === 'closed' && local.status === 'closed' && row.status !== 'closed')
		return;
	// The store's answer wins over a set aside (#3753): served closed, it stands unchanged.
	if (row.status === 'closed' && local?.sync_error === SESSION_SET_ASIDE) return;
	const restored =
		!!local &&
		row.status !== 'closed' &&
		(await restoreSetAside(sessions.database as unknown as RegisterStoreDatabase, row.id));
	let emit = false;
	const adopted = {
		...row,
		...synced,
		// The detail route's row may omit it: the local value stands.
		...(row.opened_at_gmt ? { opened_at_gmt: isoGmt(row.opened_at_gmt) } : {}),
		server_status: row.status,
		pending_status: null,
	};
	/**
	 * Merge over the local document, never replace it: the list route serves only the
	 * session's own columns (see `mergeIntoDocument`). Replacing reset the detail route's
	 * anchor (`server_expected` and its membership ids) to the schema defaults for the length
	 * of the detail round trip on every refresh, and the till strip rendered that gap as the
	 * local figure — "Expected in drawer" flickered between the server's number and the
	 * device's own each cycle. The modifier re-checks `pending`: a cashier transition that
	 * lands between the read above and this write must not be overwritten (the same reason
	 * `acknowledge` reads `local`).
	 */
	const merge = (current: RegisterSessionRow): RegisterSessionRow => {
		emit = false;
		if (current.sync_status === 'pending') return current;
		if (row.status === 'closed' && current.sync_error === SESSION_SET_ASIDE) return current;
		emit = restored || current.sync_error === SESSION_SET_ASIDE;
		const incoming = { ...adopted };
		if (current.counted_float != null && incoming.counted_float === null)
			delete incoming.counted_float;
		if (noCount(incoming.counted)) delete incoming.counted;
		return { ...current, ...incoming };
	};
	// A write costs the till even when nothing changed (#3340): the refresh repeats every minute.
	if (local && !restored) {
		const current = local.getLatest().toMutableJSON() as RegisterSessionRow;
		if (deepEqual(merge(current), current)) return;
	}
	await mergeIntoDocument(sessions, row.id, merge, () => adopted);
	if (emit) sessionRestored.next({ sessionId: row.id, registerId: row.register_id });
}

/**
 * Undo a set aside the store overrules (#3753), each row by its own marker and every step safe to
 * repeat, so a refresh finishes an interrupted set aside or undo: movements back in the outbox as
 * they were, pending reversals' claims (as `retryMovement`), then the closure as a refused close.
 * The caller's session write is the commit point. Returns whether a movement or closure came back.
 */
async function restoreSetAside(database: RegisterStoreDatabase, sessionId: string) {
	const { cash_movements: movements, closures } = registerCollections(database);
	const marked = await movements
		.find({ selector: { session_id: sessionId, sync_error: SESSION_SET_ASIDE } })
		.exec();
	marked.sort((a, b) => a.created_at_gmt.localeCompare(b.created_at_gmt));
	for (const row of marked) await row.incrementalPatch(pending);
	// Over every pending reversal, not only those above: a crash before its claim is repaired here.
	const queued = await movements
		.find({ selector: { session_id: sessionId, sync_status: 'pending' } })
		.exec();
	for (const row of queued.filter((entry) => entry.voids)) {
		const target = await movements.findOne(row.voids!).exec();
		if (target && !target.voided_by)
			await target.incrementalModify((doc) => {
				doc.voided_by ??= row.id;
				return doc;
			});
	}
	const closure = await closures.findOne(sessionId).exec();
	const refused = closure?.sync_error === SESSION_SET_ASIDE;
	if (refused)
		await closure.incrementalPatch({
			sync_status: 'failed',
			sync_next_at: null,
			sync_error: 'wcpos_session_not_found',
		});
	return marked.length > 0 || refused;
}
