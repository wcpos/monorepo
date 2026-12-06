import { holdLiveTab, LiveTabNotOwnedError } from '@wcpos/database/live-tab';
import type { MoneyCommandPoster, OrderApproval } from '@wcpos/query';
import { getErrorMessage, getLogger } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';
import { isFinalPaymentStatus, isOfflineDeviceAuthorization } from '@wcpos/order-math';
import type {
	OrderPaymentSummary,
	PaymentMethodDescriptor,
	PaymentRow,
	PaymentTransport,
} from '@wcpos/order-math';

import {
	createDeviceLeg,
	type DeviceLeg,
	type DeviceLegState,
	offlineProviderRefs,
} from '../../screens/main/pos/checkout/payments/device/device-leg';
import { getDriver, listDrivers } from '../payment-drivers/registry';
import { isSaleComplete, type SaleOutcome } from '../../screens/main/pos/checkout/sale-completion';
import { createServerLeg } from '../../screens/main/pos/checkout/payments/server/server-leg';
import { createRetryingVetoedHolds, type SessionVetoedHolds } from './retrying-vetoed-holds';

import type { OfflineSettlement } from '../payment-drivers/types';
import type {
	CancelRequests,
	ServerLeg,
	ServerLegDeps,
	ServerLegResponse,
	ServerLegState,
	VetoedHolds,
} from '../../screens/main/pos/checkout/payments/server/server-leg';

const logger = getLogger(['wcpos', 'terminal-payments']);
const SETTLEMENT_RETRY_DELAYS = [5000, 30000, 120000];
/**
 * Refs that name WHO took the payment rather than the provider's record of it. The
 * reader is minted onto a device row before any collection, so it must not count as
 * settlement readiness: capturing on `{ reader }` alone would fail until the driver's
 * settlement emits the transaction reference, and burn the retries doing it.
 */
const IDENTITY_REFS = new Set(['reader']);
const hasProviderRefs = (refs: Record<string, unknown>) =>
	Object.entries(refs).some(
		([key, value]) => !IDENTITY_REFS.has(key) && value !== null && value !== undefined
	);

export interface TerminalPaymentsServiceOptions {
	vetoedHolds?: VetoedHolds;
	/** Cashier cancels survive reloads until the leg ends (#4015). */
	cancelRequests?: CancelRequests & { clear: (rowId: string) => Promise<void> };
	/** The app session's memory of vetoed holds, defaulting to the module's map; tests pass their own. */
	sessionVetoedHolds?: SessionVetoedHolds;
	/** Orders shows a vetoed leg the cashier released (#3894) or a vetoed hold the till could not write durably (#3902). */
	onHoldMayRemain?: (facts: {
		rowId: string;
		orderUuid: string;
		orderId: number;
		orderNumber: string;
		unconfirmed?: true;
	}) => void | Promise<unknown>;
	factories?: { server?: typeof createServerLeg; device?: typeof createDeviceLeg };
	patchAndEnqueue?: (orderUuid: string, row: PaymentRow) => Promise<OrderPaymentSummary | void>;
	isOnline?: () => boolean;
	resolveOrderId?: (orderUuid: string) => Promise<number | null>;
	http: Pick<ServerLegDeps, 'get' | 'post'>;
	/**
	 * The money command poster for one order (ADR 0040): journal, revision, approval. `sessionId`
	 * is the session the leg's gates approved (the one its row was minted under): a re-completion's
	 * provenance names it.
	 */
	commandPoster: (
		orderUuid: string,
		options: { approval?: OrderApproval; sessionId: string | null }
	) => MoneyCommandPoster;
	/** Mirror a leg's answer through the poster that sent its command (journal, revision guard). */
	mirror: (
		orderUuid: string,
		response: ServerLegResponse,
		poster: MoneyCommandPoster
	) => Promise<void>;
	getActor?: () => { id: string; name: string };
	completeOrder?: (
		orderUuid: string,
		actor: { id: string; name: string } | undefined,
		outcome: Extract<SaleOutcome, { source: 'terminal' }>
	) => Promise<void>;
	/**
	 * The store's price decimals for resumed legs, read at resume time (a getter, so a
	 * setting changed mid-session — the store document is patched in place — is honoured).
	 */
	dp?: number | (() => number);
	now?: ServerLegDeps['now'];
	setTimeout?: ServerLegDeps['setTimeout'];
	clearTimeout?: ServerLegDeps['clearTimeout'];
	/** The engine scope the till is in now (one cashier's orders); a leg is bound to its own. */
	scopeId?: () => string | null;
}
interface ResumeInput {
	dp?: number;
	orderUuid: string;
	orderId: number;
	orderNumber: string;
	row: PaymentRow;
}
interface BeginInput extends ResumeInput {
	reader: string | null;
	method?: PaymentMethodDescriptor;
	transport?: PaymentTransport;
	offline?: boolean;
	tipEligibleMinor?: number | null;
	/** The order's total and currency as the cashier approved them at the press. */
	approval?: OrderApproval;
}
type TerminalLeg = ServerLeg | DeviceLeg;
export interface TerminalSettlement extends ServerLegResponse {
	outcome: ServerLegState['outcome'];
	saleComplete: boolean;
	finishingError?: string;
}
export type TerminalLegState = (ServerLegState | DeviceLegState) & {
	orderNumber: string;
	reader: string | null;
	settlement?: TerminalSettlement;
};
export class TerminalPaymentsService {
	private legs = new Map<
		string,
		{
			leg: TerminalLeg;
			orderNumber: string;
			reader: string | null;
			lastRowId: string;
			scope: string | null;
		}
	>();
	private listeners = new Set<() => void>();
	private snapshot: ReadonlyMap<string, TerminalLegState> = new Map();
	private offline = new Map<
		string,
		{
			input: ResumeInput;
			refs?: Record<string, unknown>;
			persisted: boolean;
			retries: number;
			/** Set once the exhausted-settlement row is written, so the clearing row knows
			 * it has something to clear. `retries` cannot answer that: a public
			 * `flushOffline()` resets it to zero. */
			reportedFailure?: boolean;
			timer?: ReturnType<typeof setTimeout>;
		}
	>();
	private settlements = new Map<string, TerminalSettlement | undefined>();
	private unsubscribers: (() => void)[] = [];
	private stopped = false;
	private flushing: Promise<void> | null = null;
	private pendingFlush = false;
	private readonly vetoedHolds: (VetoedHolds & { dispose(): void }) | undefined;
	private holdFacts = new Map<
		string,
		{ orderUuid: string; orderId: number; orderNumber: string }
	>();
	constructor(private options: TerminalPaymentsServiceOptions) {
		if (options.vetoedHolds) {
			this.vetoedHolds = createRetryingVetoedHolds(options.vetoedHolds, {
				setTimeout: options.setTimeout ?? ((callback, ms) => setTimeout(callback, ms)),
				clearTimeout: options.clearTimeout ?? ((timer) => clearTimeout(timer)),
				holds: options.sessionVetoedHolds,
				onUnpersisted: (rowId) => {
					const facts = this.holdFacts.get(rowId);
					return facts ? this.options.onHoldMayRemain?.({ rowId, ...facts }) : false;
				},
			});
		}
		for (const driver of listDrivers()) {
			const unsubscribe = driver.settleOffline$?.subscribe((event) => {
				const entry = this.offline.get(event.rowId);
				if (entry?.input.row.provider === driver.provider) void this.settleOffline(event);
			});
			if (unsubscribe) this.unsubscribers.push(unsubscribe);
		}
	}
	async bootstrap(
		methodId: string,
		context: Record<string, unknown>
	): Promise<Record<string, unknown> | null> {
		const response = await this.options.http.post(`payment-methods/${methodId}/bootstrap`, {
			context,
		});
		const handoff = (response.data as { handoff?: Record<string, unknown> | null }).handoff;
		return handoff ? { ...handoff, method_id: methodId } : null;
	}
	trackOffline(input: ResumeInput): void {
		const existing = this.offline.get(input.row.id);
		if (isFinalPaymentStatus(input.row.status)) {
			if (existing?.timer !== undefined)
				(this.options.clearTimeout ?? clearTimeout)(existing.timer);
			this.offline.delete(input.row.id);
			return;
		}
		if (existing) {
			existing.input = input;
			if (existing.persisted && hasProviderRefs(input.row.provider_refs))
				existing.refs = input.row.provider_refs;
			return;
		}
		this.offline.set(input.row.id, {
			input,
			retries: 0,
			persisted: true,
			refs: hasProviderRefs(input.row.provider_refs) ? input.row.provider_refs : undefined,
		});
	}
	private async settleOffline(event: OfflineSettlement): Promise<void> {
		const entry = this.offline.get(event.rowId);
		if (!entry) return;
		entry.refs = event.provider_refs;
		entry.persisted = false;
		await this.flushOffline();
	}
	flushOffline(): Promise<void> {
		// An external trigger starts a fresh bounded retry budget, without adding a second timer.
		for (const entry of this.offline.values()) {
			if (entry.timer === undefined) entry.retries = 0;
		}
		return this.requestOfflineFlush();
	}
	private requestOfflineFlush(): Promise<void> {
		if (this.flushing) {
			this.pendingFlush = true;
			return this.flushing;
		}
		this.flushing = (async () => {
			try {
				do {
					this.pendingFlush = false;
					await this.flushOfflinePass();
				} while (this.pendingFlush && !this.stopped);
			} finally {
				this.flushing = null;
			}
		})();
		return this.flushing;
	}
	private async flushOfflinePass(): Promise<void> {
		for (const entry of this.offline.values()) {
			if (
				this.stopped ||
				!entry.refs ||
				!hasProviderRefs(entry.refs) ||
				entry.input.row.status !== 'authorized'
			)
				continue;
			const refs = entry.refs;
			try {
				const { orderUuid, row } = entry.input;
				// Persist the settlement reference before a request so a reload can reconcile it.
				// Merge, never replace: the row already names the reader it was minted for.
				const settled = {
					...row,
					provider_refs: { ...row.provider_refs, ...offlineProviderRefs(refs) },
				};
				if (!entry.persisted) {
					await this.options.patchAndEnqueue?.(orderUuid, settled);
					entry.persisted = entry.refs === refs;
				}
				if (this.stopped || !this.options.isOnline?.()) continue;
				const id = this.options.resolveOrderId
					? await this.options.resolveOrderId(orderUuid)
					: entry.input.orderId;
				if (this.stopped || !id) continue;
				let response: { data: unknown };
				const release = holdLiveTab('payment');
				// A money route never skips the journal: the capture re-sends its open command.
				const poster = this.options.commandPoster(orderUuid, {
					sessionId: row.session_id ?? null,
				});
				try {
					response = await poster(`orders/${id}/payments/${row.id}/capture`, {
						context: { provider_refs: refs },
					});
				} finally {
					release();
				}
				if (this.stopped) return;
				const data = response.data as ServerLegResponse;
				await this.options.mirror(orderUuid, data, poster);
				if (entry.reportedFailure) {
					entry.reportedFailure = false;
					// Clears the stuck row this payment wrote when its retries ran out. It has
					// to be `info`, not `debug`: debug rows only reach the recorder unless
					// verbose diagnostics is on, and a clearing row that never reaches the
					// ledger leaves the failure stuck for the whole retention window.
					logger.info('Offline payment settled', {
						terminal: {
							operationId: row.id,
							operationType: 'sync.record',
							outcome: 'ok',
						},
						context: {
							collection: 'payments',
							recordId: row.id,
							type: 'payment.settlement',
							paymentId: row.id,
							orderUUID: orderUuid,
						},
					});
				}
				if (isFinalPaymentStatus(data.payment.status)) {
					if (entry.timer !== undefined) (this.options.clearTimeout ?? clearTimeout)(entry.timer);
					this.offline.delete(row.id);
				}
			} catch (error) {
				if (error instanceof LiveTabNotOwnedError) {
					this.stop();
					logger.info(error.message, { code: ERROR_CODES.REGISTER_TAB_NOT_OWNED });
					return;
				}
				const willRetry =
					!this.stopped &&
					entry.timer === undefined &&
					entry.retries < SETTLEMENT_RETRY_DELAYS.length;
				// An attempt that is about to be retried is mid-arc, and warning on each one
				// told the merchant something was broken while the service was still healing
				// it. Only the exhausted arc earns a row they must act on: the card holds an
				// authorization the store will never capture.
				if (willRetry) {
					logger.debug('Offline payment settlement attempt failed', {
						terminal: { operationId: entry.input.row.id, attempt: entry.retries + 1 },
						context: {
							// Same `type` as the exhausted and clearing rows: it is what the Logs
							// screen titles the row from, so all three steps of one settlement read
							// as the same story in whatever language the till runs.
							type: 'payment.settlement',
							paymentId: entry.input.row.id,
							error: getErrorMessage(error),
						},
					});
				} else {
					// Written in the settled-record shape on purpose: an authorization the
					// store will never capture is money in flight, and this is what puts it
					// in the health header's stuck list instead of leaving it to a log nobody
					// opens. A later successful settlement writes the clearing `ok` row.
					//
					// Keyed on the PAYMENT, not the order: a split order can hold two offline
					// authorizations, and keying both on the order uuid would let one settling
					// clear the other's stuck row and hide money still in flight.
					entry.reportedFailure = true;
					logger.error('Offline payment settlement failed', {
						code: ERROR_CODES.PAYMENT_OUTCOME_UNKNOWN,
						terminal: {
							operationId: entry.input.row.id,
							operationType: 'sync.record',
							outcome: 'failed',
							attempt: entry.retries + 1,
						},
						context: {
							collection: 'payments',
							recordId: entry.input.row.id,
							type: 'payment.settlement',
							paymentId: entry.input.row.id,
							orderUUID: entry.input.orderUuid,
							amount: entry.input.row.amount,
							method: entry.input.row.method_id,
							reason: getErrorMessage(error),
							error: getErrorMessage(error),
						},
					});
				}
				if (willRetry) {
					entry.timer = (
						this.options.setTimeout ??
						((callback: () => void, ms: number) => setTimeout(callback, ms))
					)(() => {
						entry.timer = undefined;
						void this.requestOfflineFlush();
					}, SETTLEMENT_RETRY_DELAYS[entry.retries++]);
				}
			}
		}
	}
	private async recordSettlement(
		orderUuid: string,
		state: ServerLegState | DeviceLegState,
		finishingError?: string
	) {
		const { row, outcome, order } = state;
		if (
			this.settlements.has(row.id) ||
			this.legs.get(orderUuid)?.leg.getState().row.id !== row.id
		) {
			this.publish();
			return;
		}
		this.settlements.set(row.id, undefined);
		const actor = this.options.getActor?.();
		const sale: Extract<SaleOutcome, { source: 'terminal' }> = {
			source: 'terminal',
			row,
			order: order ?? null,
		};
		const dp = typeof this.options.dp === 'function' ? this.options.dp() : (this.options.dp ?? 2);
		const result: TerminalSettlement = {
			payment: row,
			outcome,
			order,
			saleComplete: outcome === 'captured' && isSaleComplete(sale, dp),
			finishingError,
		};
		const context = {
			orderId: row.order_id || null,
			orderUUID: orderUuid,
			paymentId: row.id,
			amount: row.amount,
			method: row.method_id,
		};
		if (outcome === 'captured')
			logger.info('Card payment taken', {
				actor,
				terminal: { operationId: row.id },
				context: {
					...context,
					type: row.recorded_offline ? 'payment.authorized-offline' : 'payment.captured',
				},
			});
		if (outcome === 'failed')
			logger.error(state.error?.message ?? row.failure_reason ?? 'Payment refused', {
				actor,
				code: ERROR_CODES.PAYMENT_TERMINAL_REFUSED,
				terminal: { operationId: row.id },
				context: {
					...context,
					type: 'payment.declined',
					status: row.status,
					serverCode: state.error?.code ?? null,
					reason: row.failure_reason ?? null,
				},
			});
		if (this.stopped) return;
		this.settlements.set(row.id, result);
		// Let the foreground consume navigation before receipt entry can unmount it.
		this.publish();
		try {
			if (result.saleComplete) {
				await this.options.completeOrder?.(orderUuid, actor, sale);
			}
		} catch (error) {
			result.finishingError = getErrorMessage(error);
		}
		if (result.finishingError && outcome === 'captured') {
			logger.error('Payment recorded but order could not be finished', {
				code: ERROR_CODES.PAYMENT_CAPTURED_ORDER_UNFINISHED,
				showToast: true,
				terminal: { operationId: row.id },
				context: { ...context, error: result.finishingError },
			});
			this.settlements.set(row.id, { ...result });
			this.publish();
		} else if (
			result.saleComplete &&
			!result.finishingError &&
			!this.stopped &&
			this.legs.get(orderUuid)?.leg.getState().row.id === row.id
		) {
			this.dismiss(orderUuid);
		}
	}
	begin(input: BeginInput): TerminalLeg {
		return this.create(input, false);
	}
	resume(input: ResumeInput): TerminalLeg | undefined {
		if (isOfflineDeviceAuthorization(input.row)) {
			this.trackOffline(input);
			void this.flushOffline();
			return undefined;
		}
		const existing = this.legs.get(input.orderUuid)?.leg;
		if (existing?.getState().row.id === input.row.id) return existing;
		return this.create({ ...input, reader: null }, true);
	}
	private create(input: BeginInput, resume: boolean): TerminalLeg {
		// An offline reader payment would be authorized with no journaled row to recover it:
		// only manual `offline: 'record'` methods journal; a device `queue` is a later slice (ADR 0040
		// Decided 1 rule 2; CodeRabbit 4343945871).
		if (input.offline) throw new Error('offline_unavailable');
		const existing = this.legs.get(input.orderUuid)?.leg;
		if (existing && existing.getState().phase !== 'final')
			throw new Error('Order already has a live terminal leg');
		existing?.dispose();
		let finishingError: string | undefined;
		const scope = this.options.scopeId?.() ?? null;
		const poster = this.options.commandPoster(input.orderUuid, {
			approval: input.approval,
			sessionId: input.row.session_id ?? null,
		});
		const { orderUuid, orderId, orderNumber } = input;
		this.holdFacts.set(input.row.id, { orderUuid, orderId, orderNumber });
		const deps = {
			vetoedHolds: this.vetoedHolds,
			cancelRequests: this.options.cancelRequests,
			get: this.options.http.get,
			post: poster,
			retire: (kind: 'intent', target: string) => poster.retire(kind, target),
			markReleased: (kind: 'void', target: string) => poster.markReleased(kind, target),
			now: this.options.now ?? Date.now,
			// Wrapped, not passed: the leg calls `deps.setTimeout(...)`, and a browser's
			// window.setTimeout invoked with another `this` throws "Illegal invocation"
			// — the first status read after a successful intent never fired (found live).
			setTimeout:
				this.options.setTimeout ?? ((callback: () => void, ms: number) => setTimeout(callback, ms)),
			clearTimeout:
				this.options.clearTimeout ??
				((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer)),
			mirror: async (response: ServerLegResponse) => {
				try {
					await this.options.mirror(input.orderUuid, response, poster);
					finishingError = undefined;
				} catch (error) {
					finishingError = getErrorMessage(error);
					throw error;
				}
			},
			onFinal: (state: ServerLegState | DeviceLegState) => {
				// A leg that joined a live row recorded the cashier's cancel under both ids (#4015).
				if (state.outcome !== 'released') {
					// A released void may not have landed: keep the cancel until a later leg finishes, or an authorized row would be captured on resume (#4026).
					void this.options.cancelRequests?.clear(state.row.id).catch(() => undefined);
					if (input.row.id !== state.row.id)
						void this.options.cancelRequests?.clear(input.row.id).catch(() => undefined);
				}
				// A released vetoed hold may still be unpersisted; its retries need these facts for the Orders attention (#3902).
				if (!(state.outcome === 'released' && state.veto)) this.holdFacts.delete(state.row.id);
				// A final row no longer needs its durable veto (#3893); a till-decided release keeps it.
				if (state.outcome !== 'released') {
					void this.vetoedHolds?.clear(state.row.id).catch(() => undefined);
				}
				if (state.outcome === 'released' && state.veto) {
					const attention = this.options.onHoldMayRemain?.({
						rowId: state.row.id,
						orderUuid: input.orderUuid,
						orderId: input.orderId,
						orderNumber: input.orderNumber,
						...(state.veto.unconfirmed && { unconfirmed: true as const }),
					});
					void Promise.resolve(attention).catch(() => undefined);
				}
				if (isOfflineDeviceAuthorization(state.row)) {
					this.trackOffline({ ...input, row: state.row });
					void this.flushOffline();
				}
				void this.recordSettlement(input.orderUuid, state, finishingError);
			},
		};
		const device = input.row.capture_mode === 'device';
		if (device && !resume && this.readersInUse().has(`device:${input.row.provider}`))
			throw new Error('Device method already in use');
		const leg = device
			? (this.options.factories?.device ?? createDeviceLeg)(
					{
						...deps,
						driver: getDriver(input.row.provider),
						outOfScope: () => scope !== null && this.options.scopeId?.() !== scope,
					},
					{
						dp:
							input.dp ??
							(typeof this.options.dp === 'function' ? this.options.dp() : this.options.dp) ??
							2,
						orderId: input.orderId,
						row: input.row,
						resume,
						method: input.method,
						transport: input.transport ?? (input.row.transport as PaymentTransport),
						tipEligibleMinor: input.tipEligibleMinor ?? null,
					}
				)
			: (this.options.factories?.server ?? createServerLeg)(deps, {
					orderId: input.orderId,
					row: input.row,
					reader: input.reader,
					resume,
				});
		const entry = {
			leg,
			orderNumber: input.orderNumber,
			reader: input.reader,
			lastRowId: input.row.id,
			scope,
		};
		this.legs.set(input.orderUuid, entry);
		leg.subscribe(() => {
			const state = leg.getState();
			if (state.row.id !== entry.lastRowId) {
				// An adopted payment records its hold under the new id; its attention needs the facts there (#3902).
				this.holdFacts.delete(entry.lastRowId);
				this.holdFacts.set(state.row.id, { orderUuid, orderId, orderNumber });
				entry.lastRowId = state.row.id;
				const settlement = this.settlements.get(state.row.id);
				if (state.row.id !== state.intentId && settlement && settlement.outcome !== 'captured')
					this.settlements.delete(state.row.id);
			}
			if (state.phase !== 'final') this.publish();
		});
		this.publish();
		if (!resume || device) void leg.start();
		return leg;
	}
	get(orderUuid: string): TerminalLegState | null {
		return this.snapshot.get(orderUuid) ?? null;
	}
	leg(orderUuid: string): TerminalLeg | undefined {
		return this.legs.get(orderUuid)?.leg;
	}
	dismiss(orderUuid: string): void {
		const entry = this.legs.get(orderUuid);
		if (!entry || entry.leg.getState().phase !== 'final') return;
		entry.leg.dispose();
		this.legs.delete(orderUuid);
		this.publish();
	}
	/**
	 * The till moved to `scopeId` (a cashier switch). Another scope's legs stop and drop, keeping
	 * the service: their orders are not resident here, so their reads, captures and voids cannot
	 * run (ADR 0040, one scope per command). A command already sent stays in the journal and
	 * re-sends through the scope-bound recovery when that scope is active again, and the leg
	 * resumes from its row then. A device leg still collecting is kept with its reader (Codex
	 * 4343940257 on #2834): the reader can still charge, so its result waits, and is confirmed
	 * when its own scope is back.
	 */
	scopeSwitched(scopeId: string): void {
		this.legs.forEach(({ leg, scope }, orderUuid) => {
			if (scope === scopeId) void leg.checkNow();
			else if (leg.getState().phase !== 'collecting') {
				leg.dispose();
				this.legs.delete(orderUuid);
			}
		});
		this.publish();
	}
	readersInUse(): Map<string, { orderUuid: string; orderNumber: string }> {
		const readers = new Map<string, { orderUuid: string; orderNumber: string }>();
		this.snapshot.forEach((state, orderUuid) => {
			// The server records the curated reader on the row, so a resumed leg (which
			// began on another till or before a reload) still names the reader it holds.
			const reader =
				state.row.capture_mode === 'device'
					? `device:${state.row.provider}`
					: (state.row.provider_refs?.reader ?? state.reader);
			if (state.phase !== 'final' && reader)
				readers.set(reader, { orderUuid, orderNumber: state.orderNumber });
		});
		return readers;
	}
	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	};
	getSnapshot = () => this.snapshot;
	private publish(): void {
		this.snapshot = new Map(
			[...this.legs].map(([uuid, { leg, orderNumber, reader }]) => [
				uuid,
				{
					...leg.getState(),
					orderNumber,
					reader,
					settlement: this.settlements.get(leg.getState().row.id),
				},
			])
		);
		this.listeners.forEach((listener) => listener());
	}
	stop(): void {
		this.stopped = true;
		this.vetoedHolds?.dispose();
		this.offline.forEach((entry) => {
			if (entry.timer !== undefined) (this.options.clearTimeout ?? clearTimeout)(entry.timer);
		});
		this.unsubscribers.forEach((fn) => fn());
		this.legs.forEach(({ leg }) => leg.stop());
	}
}
