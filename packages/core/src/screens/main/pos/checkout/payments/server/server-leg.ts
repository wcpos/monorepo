import { isFinalPaymentStatus, storeCaptureVeto } from '@wcpos/order-math';
import { isDefinitiveMoneyRefusal, moneyInMotionOf, moneyRefusalOf } from '@wcpos/sync-core';
import { holdLiveTab, LiveTabNotOwnedError } from '@wcpos/database/live-tab';
import { log } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';
import type {
	OrderPaymentSummary,
	PaymentEvent,
	PaymentRefusalBody,
	PaymentRow,
} from '@wcpos/order-math';

import { legFinality, refusedBeforeSend, terminalBeforeSend } from '../leg-finality';
import { readVetoedHoldWithRetry } from '../read-vetoed-hold';

const POLL_CADENCE_MS = 2000; // Wait after each response, not on a fixed interval.
/** A void the store refused after a veto is re-sent this often: the card hold must be released (M18b). */
export const VETO_VOID_RETRY_MS = 10000;
/**
 * A vetoed hold's void is sent at most this many times, then the leg stops and offers the
 * cashier a way out (#3894): six sends at VETO_VOID_RETRY_MS is about a minute of a store that
 * keeps refusing — long enough for a lock or a slow provider to clear, short enough that a
 * customer is not kept at the counter. The hold record is kept, so a later resume tries again.
 */
export const VETO_VOID_MAX_ATTEMPTS = 6;
const BACKOFF_MS = [2000, 4000, 8000, 15000]; // Bound transport pressure without giving up.
const UNSTABLE_AFTER = 3; // Surface sustained connection loss to the cashier.
const DEADLINE_MS = 300_000; // Check finality before requesting cancellation at five minutes.
// A 4xx on intent that is about the request, not the session: 401/403/407/429 (an
// expired token, a proxy, rate limiting) stay transport and are retried.
const INTENT_REFUSAL_STATUSES = new Set([400, 404, 405, 409, 410, 413, 415, 422]);
export interface ServerLegResponse {
	payment: PaymentRow;
	order?: OrderPaymentSummary;
	/** The order's revision after the answer (every 2xx, the status poll's included). */
	revision?: string;
}
export interface ServerLegState {
	phase: 'idle' | 'creating' | 'polling' | 'cancelling' | 'final';
	intentId: string;
	row: PaymentRow;
	order?: OrderPaymentSummary;
	outcome: null | 'captured' | 'failed' | 'voided' | 'released';
	cancelRequested: boolean;
	releaseAvailable: boolean;
	unstable: boolean;
	consecutiveErrors: number;
	deadlineAt: number;
	deadlineHandled: boolean;
	capturing: boolean;
	captureFailed: boolean;
	/** A capture the store vetoed (contract M18): its sentence, and whether the hold is unreleased;
	 * `stalled` once the capped void attempts are spent (#3894);
	 * `unconfirmed` when the hold could not be read and the till voided without knowing. */
	veto?: { message: string | null; held: boolean; stalled?: true; unconfirmed?: true };
	error: { code: string; message: string } | null;
	clientEvents: PaymentEvent[];
}
/** The durable record of vetoed holds (#3893): a resumed leg that finds its row here voids, never captures. */
export interface VetoedHolds {
	read: (rowId: string) => Promise<{ message: string | null } | null>;
	record: (rowId: string, message: string | null) => Promise<void>;
	clear: (rowId: string) => Promise<void>;
}
/** The durable record of cashier cancels (#4015): a resumed leg that finds its row here voids, never captures. */
export interface CancelRequests {
	read: (rowId: string) => Promise<unknown | null>;
	record: (rowId: string) => Promise<void>;
}
export interface ServerLegDeps {
	vetoedHolds?: VetoedHolds;
	cancelRequests?: CancelRequests;
	post: (url: string, body: unknown) => Promise<{ data: unknown }>;
	get: (url: string) => Promise<{ data: unknown }>;
	setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
	now: () => number;
	mirror: (response: ServerLegResponse) => Promise<void>;
	onFinal?: (state: ServerLegState) => void;
	/** Retire a journaled intent known not to stand (`legFinality`). */
	retire?: (kind: 'intent', target: string) => Promise<void>;
	markReleased?: (kind: 'void', target: string) => Promise<void>;
}
export interface ServerLegInput {
	orderId: number;
	row: PaymentRow;
	reader: string | null;
	resume: boolean;
}
type Route = 'intent' | 'status' | 'capture' | 'void';
function errorResponse(error: unknown) {
	if (!error || typeof error !== 'object') return undefined;
	const response = (error as { response?: unknown }).response;
	return response && typeof response === 'object'
		? (response as {
				status?: number;
				data?: PaymentRefusalBody & {
					data: PaymentRefusalBody['data'] & { payment_id?: unknown; vetoed?: boolean };
				};
			})
		: undefined;
}
// A date the provider or an old row wrote badly must not switch the deadline off:
// NaN compares false against everything, so it is ignored rather than trusted.
function deadline(row: PaymentRow, base: number) {
	const expires = row.expires_at ? Date.parse(row.expires_at) : NaN;
	return Math.min(base + DEADLINE_MS, Number.isNaN(expires) ? Infinity : expires);
}
export function createServerLeg(deps: ServerLegDeps, input: ServerLegInput) {
	const created = input.row.created_at_gmt ?? '';
	const parsedCreated = Date.parse(/(?:Z|[+-]\d\d:\d\d)$/i.test(created) ? created : `${created}Z`);
	const createdAt = Number.isNaN(parsedCreated) ? deps.now() : parsedCreated;
	let state: ServerLegState = {
		phase: input.resume ? 'polling' : 'idle',
		intentId: input.row.id,
		row: input.row,
		outcome: null,
		cancelRequested: Boolean(input.row.void_requested_at),
		releaseAvailable: Boolean(input.row.void_requested_at),
		unstable: false,
		consecutiveErrors: 0,
		deadlineAt: input.resume ? deadline(input.row, createdAt) : 0,
		deadlineHandled: false,
		capturing: false,
		captureFailed: false,
		error: null,
		clientEvents: [],
	};
	const listeners = new Set<() => void>();
	let timer: ReturnType<typeof setTimeout> | null = null;
	let readTimer: ReturnType<typeof setTimeout> | undefined;
	let sequence = 0;
	let vetoVoids = 0;
	let cashierVoids = 0;
	// A void that reached the server and failed with no store decision: the next status read
	// decides whether it is re-sent (#4011).
	let voidUnanswered = false;
	let stopped = false;
	let restored = !input.resume || !deps.vetoedHolds;
	let captureAttempted = false;
	let deadlineRead = false;
	let awaitingRejoinedStatus = false;
	const active = () => !stopped && !finality.settling && state.phase !== 'final';
	const current = (seq: number) => active() && seq === sequence;
	const setState = (changes: Partial<ServerLegState>) => {
		state = { ...state, ...changes };
		listeners.forEach((listener) => listener());
	};
	// The intent stays unanswered until the store answers it; a resumed leg's was answered before.
	const finality = legFinality(deps, () => (stopped ? null : state), setState);
	if (!input.resume) finality.intent = input.row.id;
	const event = (message: string, level: PaymentEvent['level'] = 'info') => {
		setState({
			clientEvents: [
				...state.clientEvents,
				{ t: new Date(deps.now()).toISOString(), level, message },
			],
		});
	};
	const clearTimer = () => {
		if (timer !== null) deps.clearTimeout(timer);
		timer = null;
	};
	const finish = async (outcome: ServerLegState['outcome']) => {
		// finish() can be entered twice, from the gate's retry and from a late answer; the second
		// entry must not publish a second final state.
		if (!active()) return;
		clearTimer();
		sequence++;
		if (!(await finality.settle())) return;
		setState({ phase: 'final', outcome, capturing: false, releaseAvailable: false });
		deps.onFinal?.(state);
	};
	// A local write failure must not turn a known server capture into an intent retry.
	const mirror = async (data: ServerLegResponse, seq: number) => {
		try {
			await deps.mirror(data);
		} catch (error) {
			if (stopped || seq !== sequence) return;
			setState({
				error: {
					code: 'mirror_failed',
					message: error instanceof Error ? error.message : 'mirror_failed',
				},
			});
		}
	};
	// The reason the last void went out with, so a re-send after a held lock carries it again.
	let voidReason: string | undefined;
	const schedule = (delay: number, route: Route = 'status') => {
		clearTimer();
		if (active())
			timer = deps.setTimeout(() => {
				timer = null;
				void (route === 'status' ? tick() : request(route, voidReason));
			}, delay);
	};
	const applyResponse = async (
		data: ServerLegResponse,
		seq: number,
		changes: Partial<ServerLegState> = {},
		route?: Route
	) => {
		if (!current(seq)) return false;
		await mirror(data, seq);
		if (!current(seq)) return false;
		if (awaitingRejoinedStatus && route === 'status') {
			const created = data.payment.created_at_gmt ?? '';
			const parsedCreated = Date.parse(
				/(?:Z|[+-]\d\d:\d\d)$/i.test(created) ? created : `${created}Z`
			);
			changes = {
				...changes,
				cancelRequested: state.cancelRequested || Boolean(data.payment.void_requested_at),
				releaseAvailable: state.releaseAvailable || Boolean(data.payment.void_requested_at),
				deadlineAt: deadline(
					data.payment,
					Number.isNaN(parsedCreated) ? deps.now() : parsedCreated
				),
			};
			awaitingRejoinedStatus = false;
		}
		setState({ ...changes, row: data.payment, ...(data.order ? { order: data.order } : {}) });
		if (isFinalPaymentStatus(data.payment.status)) void finish(data.payment.status);
		return current(seq);
	};
	const afterResponse = async (route: Route) => {
		// A vetoed leg ends only on a final row the store answered (M18b): until then it is held and re-sends its void.
		if (state.veto && !isFinalPaymentStatus(state.row.status)) {
			setState({ veto: { ...state.veto, held: true }, phase: 'polling', capturing: false });
			schedule(VETO_VOID_RETRY_MS, 'void');
			return;
		}
		if (deadlineRead && route === 'status') {
			deadlineRead = false;
			if (!state.cancelRequested) {
				await cancel('deadline');
				return;
			}
		}
		// A void the server never recorded is re-sent once a status read shows the leg still live,
		// capped like a vetoed void (#3894); then the cashier may release the leg (#4011).
		if (route === 'status' && voidUnanswered && !isFinalPaymentStatus(state.row.status)) {
			if (state.row.void_requested_at) {
				voidUnanswered = false;
				setState({ releaseAvailable: true });
			} else if (cashierVoids < VETO_VOID_MAX_ATTEMPTS) {
				schedule(VETO_VOID_RETRY_MS, 'void');
				return;
			} else {
				voidUnanswered = false;
				setState({ releaseAvailable: true });
			}
		}
		if (
			state.row.status === 'authorized' &&
			!state.cancelRequested &&
			!captureAttempted &&
			!state.captureFailed
		) {
			await capture();
			return;
		}
		if (!state.captureFailed) schedule(route === 'intent' ? 0 : POLL_CADENCE_MS);
	};
	// A cancel pressed while an intent or a status poll is out waits for its answer. A void that
	// raced the intent could win on the server, be answered "not found", and leave the intent to
	// create a live reader action nobody polls: a customer charged after the till said "cancelled".
	// A void goes out under the revision of the last answer the till mirrored, and an in-flight
	// poll's answer carries the revision the server moved to (its first poll always writes): a void
	// sent ahead of it is answered stale and costs a second round trip (run 39887094457).
	let pendingCancel: string | null = null;
	let inFlight: Route | null = null;
	// A cashier's cancel is kept locally so a reload voids, never captures (#4015).
	const recordCancel = (rowId: string) =>
		void deps.cancelRequests?.record(rowId).catch(() => {
			log.warn('Cashier cancel not persisted', { context: { rowId } });
		});
	const voidAfterAnswer = async () => {
		const reason = pendingCancel;
		pendingCancel = null;
		if (reason === null || !active()) return false;
		sequence++;
		clearTimer();
		setState({ phase: 'cancelling', capturing: false });
		await request('void', reason);
		return true;
	};
	// An unanswered intent is not re-sent once the cashier cancelled it (the void answers either
	// way: 200, or "not found") or the leg's deadline passed, whether it failed in transit or met a
	// held lock (Codex 4338931660 on #2798, 4343940265 on #2834).
	const intentEnds = async () => {
		if (await voidAfterAnswer()) return true;
		if (state.cancelRequested || deps.now() < state.deadlineAt) return false;
		setState({ phase: 'creating', capturing: false });
		await cancel('deadline');
		return true;
	};
	async function request(route: Route, reason?: string) {
		if (!active()) return;
		if (route === 'void' && state.veto) {
			if (vetoVoids >= VETO_VOID_MAX_ATTEMPTS) {
				clearTimer();
				setState({
					veto: { ...state.veto, held: true, stalled: true },
					phase: 'polling',
					capturing: false,
				});
				return;
			}
			vetoVoids++;
		}
		if (route === 'void' && !state.veto) cashierVoids++;
		clearTimer();
		const seq = ++sequence;
		const url = `orders/${input.orderId}/payments/${state.row.id}/${route}`;
		if (route === 'void') voidReason = reason;
		let data: ServerLegResponse;
		inFlight = route;
		try {
			let response: { data: unknown };
			const release = route === 'capture' ? holdLiveTab('payment') : undefined;
			try {
				response =
					route === 'status'
						? await deps.get(url)
						: await deps.post(
								url,
								route === 'intent'
									? { payment: input.row, context: { reader: input.reader } }
									: route === 'capture'
										? { context: {} }
										: { reason }
							);
			} finally {
				release?.();
			}
			data = response.data as ServerLegResponse;
		} catch (error) {
			if (error instanceof LiveTabNotOwnedError) {
				stop();
				log.info(error.message, { code: ERROR_CODES.REGISTER_TAB_NOT_OWNED });
				return;
			}
			// A failed request moved nothing on the server, so the last mirrored revision still
			// holds: the flag clears here, and the deadline cancel inside handleError voids at once.
			if (seq === sequence) inFlight = null;
			if (current(seq)) {
				await handleError(error, route, seq);
			} else if (stopped && route === 'capture' && deps.vetoedHolds) {
				// #3901: the resumed leg voids the hold; the stopped leg sends nothing.
				const body = errorResponse(error)?.data;
				if (body?.data?.vetoed === true) {
					await deps.vetoedHolds.record(state.row.id, body.message ?? null).catch(() => {
						log.warn('Vetoed hold not persisted', { context: { rowId: state.row.id } });
					});
				}
			}
			return;
		}
		// Answered: the poster settles the intent's journal entry with this answer.
		if (route === 'intent') finality.intent = null;
		if (!current(seq)) return;
		// In flight until the answer is mirrored: a cancel pressed during the mirror must wait for
		// the revision it carries, exactly as one pressed during the request does.
		let applied: boolean;
		try {
			applied = await applyResponse(data, seq, { consecutiveErrors: 0, unstable: false }, route);
		} finally {
			if (seq === sequence) inFlight = null;
		}
		if (!applied) return;
		if (route === 'void') voidUnanswered = false;
		setState({
			phase: 'polling',
			capturing: false,
			consecutiveErrors: 0,
			unstable: false,
			...(route === 'intent' ? { deadlineAt: deadline(data.payment, deps.now()) } : {}),
			...(route === 'void' ? { releaseAvailable: true } : {}),
		});
		if (await voidAfterAnswer()) return;
		await afterResponse(route);
	}
	async function handleError(error: unknown, route: Route, seq: number) {
		// A command the poster refused before it left the till shows its reason. Only an intent so
		// refused ends the leg, for the cashier to choose again; a capture or void retries below.
		const refused = refusedBeforeSend(error);
		if (refused) event(refused.code, 'error');
		if (refused && terminalBeforeSend(route, error)) {
			pendingCancel = null;
			const payment = { ...state.row, status: 'failed' as const, failure_reason: refused.code };
			await applyResponse({ payment }, seq, { error: refused });
			return;
		}
		if (refused) setState({ error: refused });
		const response = errorResponse(error);
		const body = response?.data;
		const code = body?.code;
		const changes: Partial<ServerLegState> = {};
		if (code && code !== 'wcpos_payment_locked' && code !== 'wcpos_invalid_transition') {
			const detail = body?.data?.detail as { code?: string; message?: string } | undefined;
			changes.error = {
				code: code === 'wcpos_provider_error' ? (detail?.code ?? code) : code,
				message:
					(code === 'wcpos_provider_error' ? detail?.message : undefined) ?? body?.message ?? code,
			};
		}

		if (route === 'capture' && body?.data?.vetoed === true) {
			setState({
				veto: { message: body.message ?? null, held: false },
				error: changes.error ?? null,
				capturing: false,
				captureFailed: false,
			});
			event(body.message ?? 'vetoed', 'error');
			// Preserve the veto across reloads before sending its void (#3893).
			if (deps.vetoedHolds) {
				await deps.vetoedHolds.record(state.row.id, body.message ?? null).catch(() => {
					log.warn('Vetoed hold not persisted', { context: { rowId: state.row.id } });
				});
			}
			await cancel('vetoed');
			return;
		}
		if (
			body?.data?.payment &&
			!(await applyResponse(
				{ payment: body.data.payment, order: body.data.order },
				seq,
				changes,
				route
			))
		)
			return;
		if (!current(seq)) return;
		// A poll that failed while a cancel waited on it: the void answers either way.
		if (route === 'status' && (await voidAfterAnswer())) return;
		const definitive = route === 'status' || isDefinitiveMoneyRefusal(moneyRefusalOf(error));
		if (
			state.veto &&
			route === 'void' &&
			definitive &&
			code !== 'wcpos_payment_not_found' &&
			code !== 'wcpos_invalid_transition'
		) {
			const veto = { ...state.veto, held: true };
			setState({ ...changes, veto, phase: 'polling', capturing: false });
			schedule(VETO_VOID_RETRY_MS, 'void');
			return;
		}
		const inMotion = moneyInMotionOf(moneyRefusalOf(error));
		if (route === 'intent' && inMotion?.kind === 'payment') {
			// A definitive answer (the poster settled this intent): the leg follows the live one.
			finality.intent = null;
			awaitingRejoinedStatus = true;
			setState({
				row: { ...state.row, id: inMotion.id },
				phase: 'polling',
				consecutiveErrors: 0,
				unstable: false,
				// The 409 was an answer, not a refusal: the live leg starts with no error.
				error: null,
				// Placeholder until the first adopted status supplies its dates.
				deadlineAt: deadline(state.row, deps.now()),
			});
			// The void goes out for the live row, so the cancel record must name it.
			if (pendingCancel === 'cashier') recordCancel(inMotion.id);
			event('Joined the payment already in progress', 'info');
			if (await voidAfterAnswer()) return;
			if (deps.vetoedHolds) {
				// A row this till saw vetoed is voided, never captured, by a leg that joins it (#3962 follow-up).
				restored = false;
				void restore(deps.vetoedHolds, inMotion.id, true);
				return;
			}
			schedule(0);
			return;
		}
		if (code === 'wcpos_payment_locked') {
			const delay = (body?.data?.retry_after ?? POLL_CADENCE_MS / 1000) * 1000;
			const held = state.veto && { veto: { ...state.veto, held: true } };
			// The lock was held and nothing ran (ADR 0040 §1.3): the money command stays journaled,
			// and only a re-send of it answers it. A status read cannot: an intent that never ran
			// reads `not_found`, a capture leaves the row authorized. So the same command goes out
			// again after `retry_after`, in the phase it was sent from. A cancel pressed while that
			// intent was out wins: nothing ran, so the void goes out now instead; so does the deadline.
			if (route === 'intent' && (await intentEnds())) return;
			if (route === 'status') setState({ capturing: false, phase: 'polling' });
			else
				setState(
					route === 'intent'
						? { phase: 'creating' }
						: route === 'void'
							? { phase: 'cancelling', capturing: false, ...held }
							: { phase: 'polling', capturing: true }
				);
			schedule(delay, state.veto && route === 'status' ? 'void' : route);
			return;
		}
		if (code === 'wcpos_invalid_transition' && (route === 'capture' || route === 'void')) {
			setState({
				capturing: false,
				phase: 'polling',
				...(state.veto && { veto: { ...state.veto, held: true } }),
			});
			schedule(0);
			return;
		}
		if (!body?.data?.payment && changes.error) setState(changes);
		if (code === 'wcpos_provider_error' && route === 'capture') {
			setState({ phase: 'polling', capturing: false, captureFailed: true });
			clearTimer();
			return;
		}
		// Only the contract's own codes are definitive. An auth or gateway 4xx (expired
		// JWT, a proxy answering for the site) says nothing about the leg, which is
		// still live on the server, so it is retried like a dropped connection.
		// An intent the store or the provider REFUSED is the exception: no leg exists to
		// keep polling for, and the same request will be refused the same way (a currency
		// the merchant cannot take, a payment the ledger rejects). It lands as failed with
		// the message, so the cashier reads the reason instead of "Connection unstable".
		const refusedIntent =
			route === 'intent' &&
			response?.status !== undefined &&
			INTENT_REFUSAL_STATUSES.has(response.status);
		// A money command (intent, capture, void) ends the leg only on the store's own decision,
		// the rule its journal uses (sync-core `isDefinitiveMoneyRefusal`): an answer the journal
		// keeps for a re-send (a 426, a proxy's bare 4xx) must not end the leg, or a later re-send
		// could authorize after the cashier was told it failed. A status read is no command.
		if (
			definitive &&
			!(state.veto && route === 'status') &&
			(code?.startsWith('wcpos_') || refusedIntent) &&
			response?.status !== undefined &&
			response.status >= 400 &&
			response.status < 500
		) {
			// A void the server cannot find is a leg that never existed there: the
			// cashier cancelled before the intent landed, which is a void, not a failure.
			const localVoid = route === 'void' && code === 'wcpos_payment_not_found';
			// The server wrote no event for a row it refused to create, so the refusal is
			// logged here: it is what the cashier reads under the stepper and what Copy carries.
			if (!localVoid)
				event(changes.error?.message ?? body?.message ?? `HTTP ${response.status}`, 'error');
			if (awaitingRejoinedStatus) {
				await finish(localVoid ? 'voided' : 'failed');
				return;
			}
			const row = localVoid
				? { ...state.row, status: 'voided' as const, failure_reason: null }
				: {
						...state.row,
						status: 'failed' as const,
						// A refusal without a code (a proxy's bare 4xx) still names why the leg ended.
						failure_reason: code === 'wcpos_payment_not_found' ? 'not_found' : (code ?? 'refused'),
					};
			await applyResponse({ payment: row, order: body?.data?.order }, seq);
			return;
		}
		if (route === 'intent' && (await intentEnds())) return;
		const count = state.consecutiveErrors + 1;
		// A capture that never reached the server is not an attempt: the next status
		// read that still shows `authorized` issues it again (under the same backoff).
		if (route === 'capture') captureAttempted = false;
		// An intent, or a void refused before it left the till, is re-sent: a status read cannot
		// answer it, and would capture the authorization the cashier cancelled.
		if (route === 'void' && refused === null && !state.veto) voidUnanswered = true;
		const resend = route === 'intent' || (route === 'void' && refused !== null);
		setState({
			capturing: false,
			consecutiveErrors: count,
			...(state.veto && { veto: { ...state.veto, held: true } }),
			unstable: count >= UNSTABLE_AFTER,
			phase: route === 'intent' ? 'creating' : resend ? 'cancelling' : 'polling',
		});
		if (count === UNSTABLE_AFTER) event('Connection unstable', 'warning');
		if (deadlineRead && !state.cancelRequested) {
			deadlineRead = false;
			await cancel('deadline');
			return;
		}
		const nextRoute = resend ? route : state.veto && route === 'status' ? 'void' : 'status';
		schedule(BACKOFF_MS[Math.min(count - 1, BACKOFF_MS.length - 1)], nextRoute);
	}
	async function tick() {
		if (!active()) return;
		if (!state.deadlineHandled && deps.now() >= state.deadlineAt) {
			deadlineRead = true;
			setState({ deadlineHandled: true });
			event('Deadline reached', 'warning');
		}
		await request('status');
	}
	async function start() {
		if (!active() || state.phase !== 'idle') return;
		setState({ phase: 'creating', deadlineAt: deadline(input.row, deps.now()) });
		await request('intent');
	}
	async function cancel(reason = 'cashier') {
		if (
			!active() ||
			state.cancelRequested ||
			(state.phase !== 'polling' && state.phase !== 'creating')
		)
			return;
		if (reason === 'cashier') recordCancel(state.row.id);
		if (reason === 'cashier') event('Cancel requested by cashier');
		if (inFlight === 'intent' || inFlight === 'status') {
			// Keep the in-flight answer current: remember the cancel, void once it is mirrored.
			pendingCancel = reason;
			setState({
				phase: 'cancelling',
				capturing: false,
				captureFailed: false,
				cancelRequested: true,
			});
			return;
		}
		sequence++;
		clearTimer();
		setState({
			phase: 'cancelling',
			capturing: false,
			captureFailed: false,
			cancelRequested: true,
		});
		await request('void', reason);
	}
	async function capture() {
		if (
			!restored ||
			!active() ||
			state.phase !== 'polling' ||
			state.capturing ||
			state.veto ||
			state.cancelRequested ||
			state.row.status !== 'authorized'
		)
			return;
		captureAttempted = true;
		setState({ capturing: true, captureFailed: false, error: null });
		await request('capture');
	}
	async function checkNow() {
		if (!restored || !active() || state.phase !== 'polling' || state.capturing) return;
		sequence++;
		clearTimer();
		await tick();
	}
	async function release() {
		if (!active() || !(state.releaseAvailable || state.veto?.stalled)) return;
		sequence++;
		clearTimer();
		const seq = sequence;
		// The local void is written BEFORE the leg is final: a final leg can be
		// dismissed, and a dismissed leg whose ledger row is still live would only be
		// resumed by the next render. A failed write leaves the leg live, with the
		// release still on offer and the reason in `error`.
		const row = { ...state.row, status: 'voided' as const, failure_reason: 'released' };
		try {
			await deps.mirror({ payment: row, order: state.order });
		} catch (error) {
			if (!current(seq)) return;
			setState({
				error: {
					code: 'mirror_failed',
					message: error instanceof Error ? error.message : 'mirror_failed',
				},
			});
			schedule(POLL_CADENCE_MS);
			return;
		}
		if (!current(seq)) return;
		// The released leg's void stays journaled for recovery but no longer gates the tender (#4026).
		await deps.markReleased?.('void', state.row.id).catch(() => undefined);
		event('Leg released', 'warning');
		setState({ row });
		await finish('released');
	}
	function stop() {
		stopped = true;
		sequence++;
		clearTimer();
		if (readTimer !== undefined) deps.clearTimeout(readTimer);
		finality.stop();
	}
	async function restore(vetoedHolds: VetoedHolds, rowId: string, joined = false) {
		// An unreadable veto must never turn into a capture (#3893).
		const wait = (ms: number) =>
			new Promise<void>((resolve) => {
				readTimer = deps.setTimeout(resolve, ms);
			});
		const hold = await readVetoedHoldWithRetry(vetoedHolds, rowId, wait, active);
		if (!active()) return;
		// A cashier cancel during a join's read already sent its void: the read changes nothing then.
		if (joined && state.cancelRequested) {
			restored = true;
			return;
		}
		if (hold.kind !== 'none') {
			voidReason = 'vetoed';
			const veto =
				hold.kind === 'hold'
					? { message: hold.message, held: true }
					: { message: null, held: true, unconfirmed: true as const };
			setState({ veto, cancelRequested: true });
		} else if (!state.cancelRequested && deps.cancelRequests) {
			// A cancel the store never recorded must not be forgotten by a reload (#4015).
			const cancelled = await deps.cancelRequests.read(rowId).catch(() => null);
			if (!active()) return;
			if (cancelled !== null) {
				voidReason = 'cashier';
				setState({ phase: 'cancelling', cancelRequested: true });
				restored = true;
				schedule(0, 'void');
				return;
			}
		}
		restored = true;
		schedule(0, hold.kind === 'none' ? 'status' : 'void');
	}
	if (input.resume) {
		// Don't poll or capture until the durable veto is known (#3893).
		const storeVeto = storeCaptureVeto(input.row);
		if (storeVeto) {
			// #3904: the store marked this row's capture refused (M18): void it, as a local hold would.
			voidReason = 'vetoed';
			restored = true;
			setState({ veto: { message: storeVeto.message, held: true }, cancelRequested: true });
			schedule(0, 'void');
		} else if (deps.vetoedHolds) void restore(deps.vetoedHolds, input.row.id);
		else schedule(0);
	}
	return {
		start,
		cancel,
		capture,
		checkNow,
		release,
		stop,
		dispose: () => {
			stop();
			listeners.clear();
		},
		getState: () => state,
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}
export type ServerLeg = ReturnType<typeof createServerLeg>;
