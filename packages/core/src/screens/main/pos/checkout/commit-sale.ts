import { readOrderPayments } from '@wcpos/order-math';
import type { EngineRecord } from '@wcpos/query';
import { pushRecord } from '@wcpos/query/mutations';
import { RegisterSessionRequiredError, requireOpenSession } from '@wcpos/query/register-session';
import { hasPendingLocalWork } from '@wcpos/sync-engine';

import {
	type ActionEventInput,
	type ActionRefusal,
	dispatchAction,
	TENDER_COMMIT_EVENT,
} from '../../../../extensions/actions';
import { conditionRules } from '../conditions/evaluate';
import { countConditionsInSlot } from '../conditions/snapshot';
import { enqueueOrderMutation, type OrderMutationContext } from '../hooks/order-mutation-queue';
import { readStoreCreditFacts } from './store-credit-facts';

import './tender/tender-guards';

import type { SaleContext } from './sale-completion';

export type SaleCommitContext = Pick<
	SaleContext,
	'actionCtx' | 'actionActor' | 'storeDB' | 'sessionsOn' | 'dp' | 'runtime' | 'storeCalculatedTypes'
>;
export type SaleAmounts =
	| { kind: 'whole-balance' }
	| { kind: 'retained-captures' }
	| {
			kind: 'entry';
			expectedBalanceMinor: number;
			amountMinor: number;
			tenderedMinor: number;
			captureMode: string | null;
			/** `online && !queuedOffline` as the press saw it: the store can hear this tender now. */
			reachable: boolean;
	  };
export interface SaleCommitRequest {
	order: EngineRecord<'orders'>;
	/** The store can hear this tender now (`online && !queuedOffline` as the caller saw it). */
	reachable: boolean;
	methodId: string | null;
	bindingStatus: 'bound' | 'choose' | 'none';
	amounts: SaleAmounts;
}
type TenderCommitPayload = ActionEventInput<typeof TENDER_COMMIT_EVENT>['payload'];
export type PressLane = 'online' | 'settles-later' | 'not-on-store';
/** The chain's payload after every hook, stamped once the session is re-verified: the press's facts. */
export interface StampedSale extends TenderCommitPayload {
	/** amountMinor === balanceMinor after every hook: the press completes the sale. */
	completing: boolean;
	/** balanceMinor - amountMinor: the till's prediction, which the store's summary overrules (ADR 0032). */
	remainingMinor: number;
	/** null when no keypad press stamped it (whole-balance, retained captures). */
	lane: PressLane | null;
	/** The server id the lane was judged on, read in the slot; null when the store has none. */
	orderId: number | null;
}

/**
 * How long an online press waits for the store's copy of its order (the read, and the push of
 * unsent changes it needs): one targeted read on a slow store. Past it the press goes on with the
 * copy it has, as before this read existed, and the store's own balance guard refuses an amount
 * planned on a stale copy.
 */
export const PRESS_REFRESH_TIMEOUT_MS = 3_000;

/**
 * One step of a press's refresh, by the refresh's one `deadline` (the read and the push share
 * `PRESS_REFRESH_TIMEOUT_MS`): true when it answered in time. A timeout or a failure (thrown, or
 * settled after it) leaves the press as it was; the money command's own pre-flight pushes and reads
 * again, and reports a failure.
 */
async function inTime(step: () => Promise<unknown>, deadline: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
	});
	const answered = (async () => (await step(), true))().catch(() => false);
	const won = await Promise.race([answered, timedOut]);
	clearTimeout(timer);
	return won;
}

const orderChanged = (balanceMinor: number, latestBalanceMinor: number): ActionRefusal => ({
	deny: {
		reasonKey: 'pos_checkout.order_changed_retry',
		detail: { balanceMinor, latestBalanceMinor },
	},
});

function pressLane(reachable: boolean, serverId: number | null | undefined): PressLane {
	if (!(Number.isInteger(serverId) && Number(serverId) > 0)) return 'not-on-store';
	return reachable ? 'online' : 'settles-later';
}

/** Freeze the press's facts from the payload as the chain left it (cash rounding rewrites the amounts). */
export function stampSale(
	payload: TenderCommitPayload,
	amounts: SaleAmounts,
	serverId: number | null | undefined
): StampedSale {
	return {
		...payload,
		completing: payload.amountMinor === payload.balanceMinor,
		remainingMinor: payload.balanceMinor - payload.amountMinor,
		lane: amounts.kind === 'entry' ? pressLane(amounts.reachable, serverId) : null,
		orderId: Number.isInteger(serverId) && Number(serverId) > 0 ? Number(serverId) : null,
	};
}

/**
 * One dispatch of `checkout.tender.commit`, inside the order's queue slot. Returns the refusal when a
 * guard or the entry stale-balance check refuses; throws `RegisterSessionRequiredError` when the
 * pre-action session write lands on a different session. `write` never runs in either case. Any
 * error `write` throws is rethrown untouched.
 */
export function commitSale<R>(
	ctx: SaleCommitContext,
	{ order, methodId, bindingStatus, amounts, reachable }: SaleCommitRequest,
	write: (sale: StampedSale, queue: OrderMutationContext) => Promise<R>,
	options?: { queue?: OrderMutationContext; source?: 'user' | 'system' }
): Promise<ActionRefusal | R> {
	const run = async (queue: OrderMutationContext): Promise<ActionRefusal | R> => {
		const record = (queue.order ?? order) as EngineRecord<'orders'>; // the record that receives the write
		const retained = amounts.kind === 'retained-captures';
		const id = Number(record.getLatest().payload.id);
		const deadline = Date.now() + PRESS_REFRESH_TIMEOUT_MS;
		// An online press reads its order from the store before the slot reads the balance, so a
		// payment voided or recorded elsewhere meets the stale-balance refusal before money moves.
		// Offline presses never wait; retained captures move no new money.
		const read =
			reachable &&
			!retained &&
			id > 0 &&
			(await inTime(() => ctx.runtime.engine.orderRevision.readopt(id), deadline));
		const storeCredit = await readStoreCreditFacts(ctx, record, reachable);
		const balanceNow = () =>
			retained
				? 0
				: readOrderPayments(record.getLatest().payload, { dp: ctx.dp, methods: [] }).balanceMinor;
		const balanceMinor = balanceNow();
		// The keypad's facts were read at render, before any cart edit queued ahead.
		if (amounts.kind === 'entry' && amounts.expectedBalanceMinor !== balanceMinor)
			return orderChanged(amounts.expectedBalanceMinor, balanceMinor);
		const whole = amounts.kind === 'whole-balance';
		const amountMinor = amounts.kind === 'entry' ? amounts.amountMinor : balanceMinor;
		const unmet = await countConditionsInSlot(
			record,
			ctx.actionCtx,
			conditionRules(ctx.actionCtx.store.preventOverselling)
		);
		// The event leaves its result open; a non-refusal is the bottom handler's own return.
		return dispatchAction({
			event: TENDER_COMMIT_EVENT,
			token: queue.dispatchToken,
			ctx: ctx.actionCtx,
			input: {
				orderId: order.uuid,
				actor: ctx.actionActor,
				source: options?.source ?? 'user',
				payload: {
					methodId,
					mode: whole
						? 'gateway'
						: amounts.kind === 'entry' && balanceMinor !== 0
							? amounts.captureMode
							: 'zero-balance',
					amountMinor,
					tenderedMinor: amounts.kind === 'entry' ? amounts.tenderedMinor : balanceMinor,
					balanceMinor,
					roundingMinor: 0,
					bindingStatus,
					registerId: null,
					sessionId: null,
					conditions: { unmet },
					storeCredit,
				},
			},
			bottom: async ({ payload }) => {
				// This pre-action write precedes the attempt and money; a replacement session refuses.
				const sessionId = await requireOpenSession(ctx.storeDB, payload.registerId, ctx.sessionsOn);
				if (sessionId !== payload.sessionId) throw new RegisterSessionRequiredError();
				// A pull never applies over unsent changes, and pushing them releases the open cart's
				// hold: they go only once the guards and the session let the press go ahead, and the
				// press acts on the balance their push answered (CodeRabbit on #4313).
				if (
					read &&
					hasPendingLocalWork(record.getLatest()) &&
					(await inTime(() => pushRecord(ctx.runtime, record), deadline)) &&
					balanceNow() !== balanceMinor
				)
					return orderChanged(balanceMinor, balanceNow());
				return write(stampSale(payload, amounts, record.getLatest().payload.id), queue);
			},
		}) as Promise<ActionRefusal | R>;
	};
	return options?.queue ? run(options.queue) : enqueueOrderMutation(order.uuid, run);
}
