import { withLedger } from '@wcpos/order-math';
import type { EngineRecord } from '@wcpos/query';
import { pushRecord } from '@wcpos/query/mutations';
import { RegisterSessionRequiredError } from '@wcpos/query/register-session';

import {
	createActionContext,
	resetActionHookStrikes,
	TENDER_COMMIT_EVENT,
	TENDER_GUARD_IDS,
} from '../../../../extensions/actions';
import {
	enqueueOrderMutation,
	type OrderMutationContext,
	resetOrderMutationQueues,
} from '../hooks/order-mutation-queue';
import {
	commitSale,
	PRESS_REFRESH_TIMEOUT_MS,
	type SaleAmounts,
	type SaleCommitContext,
	type SaleCommitRequest,
	type StampedSale,
	stampSale,
} from './commit-sale';
import { row } from './payments/device/fixtures.test-utils';
import { readStoreCreditFacts } from './store-credit-facts';

jest.mock('@wcpos/query/mutations', () => ({
	...jest.requireActual('@wcpos/query/mutations'),
	pushRecord: jest.fn(),
}));
jest.mock('./store-credit-facts', () => {
	const actual = jest.requireActual('./store-credit-facts');
	return { ...actual, readStoreCreditFacts: jest.fn(actual.readStoreCreditFacts) };
});

const resolveSession = jest.fn();
const readCatalog = jest.fn();
const patchSession = jest.fn();
let openSession: { id: string; incrementalPatch: typeof patchSession } | null;
let payload: EngineRecord<'orders'>['payload'];
let local: { dirty?: boolean; pendingMutationIds?: string[] };
const order = {
	uuid: 'order',
	getLatest: () => ({ payload, local }),
} as unknown as EngineRecord<'orders'>;
const readopt = jest.fn();
const ctx: SaleCommitContext = {
	runtime: { engine: { orderRevision: { readopt } } } as unknown as SaleCommitContext['runtime'],
	storeCalculatedTypes: new Set<string>(),
	actionCtx: createActionContext({
		log: jest.fn(),
		t: (key) => key,
		readCatalog,
		readPaymentMethod: () => null,
		preventOverselling: true,
		priceDecimals: 2,
		resolveSession,
	}),
	actionActor: { userId: 7, registerId: 'register', sessionId: null },
	storeDB: {
		collections: { register_sessions: { findOne: () => ({ exec: async () => openSession }) } },
	} as unknown as SaleCommitContext['storeDB'],
	sessionsOn: true,
	dp: 2,
};
const request: SaleCommitRequest = {
	order,
	reachable: true,
	methodId: 'cash',
	bindingStatus: 'bound',
	amounts: { kind: 'whole-balance' },
};
const write = jest.fn(async (sale: StampedSale, queue: OrderMutationContext) => ({ sale, queue }));

beforeEach(() => {
	jest.clearAllMocks();
	resetOrderMutationQueues();
	resetActionHookStrikes();
	payload = {
		id: 42,
		total: '10.00',
		meta_data: withLedger([], [{ ...row, amount: '4.00', status: 'captured' }]),
	};
	local = { dirty: false, pendingMutationIds: [] };
	readopt.mockResolvedValue(false);
	openSession = { id: 'session', incrementalPatch: patchSession };
	resolveSession.mockResolvedValue({ registerId: 'register', sessionId: 'session' });
	readCatalog.mockResolvedValue({ manage_stock: true, stock_quantity: 1, backorders: 'no' });
});

it('refuses order_changed_retry before any gate when the slot balance moved', async () => {
	const outcome = await commitSale(
		ctx,
		{
			...request,
			amounts: {
				kind: 'entry',
				expectedBalanceMinor: 1000,
				amountMinor: 1000,
				tenderedMinor: 1000,
				captureMode: 'manual',
				reachable: true,
			},
		},
		write
	);
	expect(outcome).toEqual({
		deny: {
			reasonKey: 'pos_checkout.order_changed_retry',
			detail: { balanceMinor: 1000, latestBalanceMinor: 600 },
		},
	});
	expect(resolveSession).not.toHaveBeenCalled();
	expect(patchSession).not.toHaveBeenCalled();
	expect(write).not.toHaveBeenCalled();
});

it('whole-balance dispatches the slot balance as every amount, completing, mode gateway', async () => {
	await commitSale(ctx, request, write);
	expect(write).toHaveBeenCalledWith(
		{
			methodId: 'cash',
			mode: 'gateway',
			amountMinor: 600,
			tenderedMinor: 600,
			balanceMinor: 600,
			roundingMinor: 0,
			completing: true,
			remainingMinor: 0,
			lane: null,
			orderId: 42,
			bindingStatus: 'bound',
			registerId: 'register',
			sessionId: 'session',
			conditions: { unmet: [] },
			storeCredit: null,
		},
		expect.objectContaining({ dispatchToken: expect.any(Object) })
	);
});

it.each([0, 3])('uses the caller decimal count (%s) for the slot balance', async (dp) => {
	await commitSale({ ...ctx, dp }, request, write);
	expect(write.mock.calls[0][0].balanceMinor).toBe(dp === 0 ? 6 : 6000);
});

it('an entry at a zero slot balance dispatches mode zero-balance', async () => {
	payload.total = '4.00';
	await commitSale(
		ctx,
		{
			...request,
			amounts: {
				kind: 'entry',
				expectedBalanceMinor: 0,
				amountMinor: 0,
				tenderedMinor: 0,
				captureMode: 'manual',
				reachable: true,
			},
		},
		write
	);
	expect(write.mock.calls[0][0]).toMatchObject({
		mode: 'zero-balance',
		completing: true,
		balanceMinor: 0,
	});
});

it('a whole-balance commit of a fully paid order stays mode gateway', async () => {
	payload.total = '4.00';
	await commitSale(ctx, { ...request, amounts: { kind: 'whole-balance' } }, write);
	expect(write.mock.calls[0][0]).toMatchObject({
		mode: 'gateway',
		completing: true,
		balanceMinor: 0,
	});
});

it('a partial entry preserves the capture mode and tendered amount', async () => {
	await commitSale(
		ctx,
		{
			...request,
			amounts: {
				kind: 'entry',
				expectedBalanceMinor: 600,
				amountMinor: 200,
				tenderedMinor: 500,
				captureMode: 'device',
				reachable: true,
			},
		},
		write
	);
	expect(write.mock.calls[0][0]).toMatchObject({
		mode: 'device',
		amountMinor: 200,
		tenderedMinor: 500,
		balanceMinor: 600,
		completing: false,
	});
});

it('counts conditions on the record a write queued ahead left on the slot', async () => {
	const savedPayload = {
		...payload,
		line_items: [{ product_id: 5, quantity: 2, name: 'Belt', meta_data: [] }],
	};
	const edit = enqueueOrderMutation(order.uuid, async (queue) => {
		queue.order = {
			uuid: order.uuid,
			getLatest: () => ({ payload: savedPayload }),
		} as unknown as typeof order;
	});
	const outcome = commitSale(ctx, request, write);
	await edit;
	await expect(outcome).resolves.toMatchObject({
		deny: {
			reasonKey: 'pos_cart.only_n_available',
			params: { quantity: 1, name: 'Belt' },
		},
	});
	expect(write).not.toHaveBeenCalled();
	expect(patchSession).not.toHaveBeenCalled();
});

it('the write callback receives the queue whose order a write queued ahead left', async () => {
	const saved = {
		uuid: order.uuid,
		getLatest: () => ({
			payload: {
				...payload,
				line_items: [{ product_id: 5, quantity: 1, name: 'Belt', meta_data: [] }],
			},
		}),
	} as unknown as typeof order;
	const edit = enqueueOrderMutation(order.uuid, async (queue) => {
		queue.order = saved;
	});
	const outcome = commitSale(ctx, request, write);
	await edit;
	await outcome;
	expect(write.mock.calls[0][1].order).toBe(saved);
});

it('a guard refusal is returned and the write never runs', async () => {
	await expect(
		commitSale(ctx, { ...request, bindingStatus: 'choose' }, write)
	).resolves.toMatchObject({
		deny: { reasonKey: 'pos_checkout.choose_register_first' },
	});
	expect(write).not.toHaveBeenCalled();
	expect(patchSession).not.toHaveBeenCalled();
});

it('the write receives the gate-stamped ids without patching the session', async () => {
	const written = await commitSale(ctx, request, async (sale) => {
		expect(patchSession).not.toHaveBeenCalled();
		return { registerId: sale.registerId, sessionId: sale.sessionId };
	});
	expect(written).toEqual({ registerId: 'register', sessionId: 'session' });
});

it.each(['closed', 'replaced'])(
	'a session %s between gate and write throws with no write',
	async (change) => {
		resolveSession.mockImplementationOnce(async () => {
			openSession =
				change === 'closed' ? null : { id: 'session-B', incrementalPatch: patchSession };
			return { registerId: 'register', sessionId: 'session' };
		});
		await expect(commitSale(ctx, request, write)).rejects.toBeInstanceOf(
			RegisterSessionRequiredError
		);
		expect(write).not.toHaveBeenCalled();
	}
);

it('sessions off passes the nullable stamped ids without a session write', async () => {
	resolveSession.mockResolvedValueOnce({ registerId: null, sessionId: null });
	await commitSale({ ...ctx, sessionsOn: false }, request, write);
	expect(write.mock.calls[0][0]).toMatchObject({ registerId: null, sessionId: null });
	expect(patchSession).not.toHaveBeenCalled();
});

it('rethrows the write error untouched', async () => {
	const error = new Error('mirror failed');
	await expect(
		commitSale(ctx, request, async () => {
			throw error;
		})
	).rejects.toBe(error);
});

it('a dispatch waits for an edit queued ahead', async () => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const edit = enqueueOrderMutation(order.uuid, async () => {
		await gate;
		payload.total = '12.00';
	});
	const outcome = commitSale(ctx, request, write);
	await Promise.resolve();
	expect(write).not.toHaveBeenCalled();
	expect(resolveSession).not.toHaveBeenCalled();
	release();
	await edit;
	await outcome;
	expect(write.mock.calls[0][0].balanceMinor).toBe(800);
});

it('importing only commit-sale registers every tender guard, without cash rounding', async () => {
	await jest.isolateModulesAsync(async () => {
		const { commitSale: isolatedCommit } = await import('./commit-sale');
		const { getActionHooks } = await import('../../../../extensions/actions');
		expect(getActionHooks(TENDER_COMMIT_EVENT).map(({ id }) => id)).toEqual(TENDER_GUARD_IDS);
		await isolatedCommit(ctx, request, write);
		expect(write).toHaveBeenCalledTimes(1);
	});
});

it('a missing tender guard refuses actions.guard_missing', async () => {
	await jest.isolateModulesAsync(async () => {
		const { commitSale: isolatedCommit } = await import('./commit-sale');
		const { resetActionRegistry } = await import('../../../../extensions/actions');
		resetActionRegistry();
		await expect(isolatedCommit(ctx, request, write)).resolves.toMatchObject({
			deny: { reasonKey: 'actions.guard_missing' },
		});
		expect(write).not.toHaveBeenCalled();
	});
});

it('reuses a held slot for a retained-captures completion without taking another tender', async () => {
	await enqueueOrderMutation(order.uuid, async (queue) => {
		const result = await commitSale(
			ctx,
			{ ...request, methodId: null, amounts: { kind: 'retained-captures' } },
			write,
			{ queue }
		);
		expect(result).toMatchObject({ queue });
		expect(write.mock.calls[0][1]).toBe(queue);
		expect(write.mock.calls[0][0]).toMatchObject({
			mode: 'zero-balance',
			completing: true,
			amountMinor: 0,
			tenderedMinor: 0,
			balanceMinor: 0,
		});
	});
}, 1000);

describe('store credit (T3/T4)', () => {
	it('C1 refuses without writing when a declared line needs a connection', async () => {
		jest
			.mocked(readStoreCreditFacts)
			.mockResolvedValueOnce({ needsConnection: true, emptyCodes: [] });
		await expect(commitSale(ctx, request, write)).resolves.toMatchObject({
			deny: { reasonKey: 'pos_cart.store_credit_needs_connection' },
		});
		expect(write).not.toHaveBeenCalled();
	});

	it('C2 refuses with the empty codes', async () => {
		jest
			.mocked(readStoreCreditFacts)
			.mockResolvedValueOnce({ needsConnection: false, emptyCodes: ['sc0'] });
		await expect(commitSale(ctx, request, write)).resolves.toMatchObject({
			deny: { reasonKey: 'pos_checkout.store_credit_empty', detail: { codes: ['sc0'] } },
		});
		expect(write).not.toHaveBeenCalled();
	});

	it('C3 checks the entry against the balance after the ack', async () => {
		jest.mocked(readStoreCreditFacts).mockImplementationOnce(async () => {
			payload.total = '9.00';
			return { needsConnection: false, emptyCodes: [] };
		});
		const amounts: SaleAmounts = {
			kind: 'entry',
			expectedBalanceMinor: 600,
			amountMinor: 600,
			tenderedMinor: 600,
			captureMode: 'manual',
			reachable: true,
		};
		await expect(commitSale(ctx, { ...request, amounts }, write)).resolves.toEqual({
			deny: {
				reasonKey: 'pos_checkout.order_changed_retry',
				detail: { balanceMinor: 600, latestBalanceMinor: 500 },
			},
		});
		expect(write).not.toHaveBeenCalled();
	});

	it('C4 reads facts once per press using its reachability and writes with null facts', async () => {
		await commitSale(ctx, request, write);
		await commitSale(ctx, { ...request, reachable: false }, write);
		expect(jest.mocked(readStoreCreditFacts).mock.calls).toEqual([
			[ctx, order, true],
			[ctx, order, false],
		]);
		expect(write.mock.calls.map(([sale]) => sale.storeCredit)).toEqual([null, null]);
	});
});

describe('stampSale', () => {
	const chained: Parameters<typeof stampSale>[0] = {
		methodId: 'cash',
		mode: 'manual',
		amountMinor: 1000,
		tenderedMinor: 1000,
		balanceMinor: 1000,
		roundingMinor: 0,
		bindingStatus: 'bound',
		registerId: null,
		sessionId: null,
		conditions: { unmet: [] },
		storeCredit: null,
	};
	const entry = (reachable: boolean): SaleAmounts => ({
		kind: 'entry',
		expectedBalanceMinor: 1000,
		amountMinor: 998,
		tenderedMinor: 1000,
		captureMode: 'manual',
		reachable,
	});
	it.each([
		[
			'a leg cash rounding moved onto the balance completes',
			{ amountMinor: 1000, balanceMinor: 1000, roundingMinor: 2 },
			entry(true),
			42,
			{ completing: true, remainingMinor: 0, lane: 'online', orderId: 42 },
		],
		[
			'a short split leg leaves the remainder',
			{ amountMinor: 400 },
			entry(true),
			42,
			{ completing: false, remainingMinor: 600, lane: 'online' },
		],
		['a queued save settles later', {}, entry(false), 42, { lane: 'settles-later' }],
		[
			'no server id is not on the store',
			{},
			entry(true),
			null,
			{ lane: 'not-on-store', orderId: null },
		],
		[
			'server id 0 is not on the store',
			{},
			entry(false),
			0,
			{ lane: 'not-on-store', orderId: null },
		],
		[
			'a whole-balance commit has no press lane',
			{},
			{ kind: 'whole-balance' } as const,
			42,
			{ completing: true, remainingMinor: 0, lane: null },
		],
	])('%s', (_name, changes, amounts, serverId, expected) => {
		expect(stampSale({ ...chained, ...changes }, amounts, serverId)).toMatchObject({
			...chained,
			...changes,
			...expected,
		});
	});
});

it('the writer receives the lane, the id and the balance from the order as the slot reads it', async () => {
	payload = { ...payload, id: undefined };
	// The saved record a first add left: it has the server id and a total the render record never saw.
	const saved = {
		uuid: order.uuid,
		getLatest: () => ({ payload: { ...payload, id: 42, total: '11.00' } }),
	} as unknown as typeof order;
	const edit = enqueueOrderMutation(order.uuid, async (queue) => {
		queue.order = saved;
	});
	const amounts: SaleAmounts = {
		kind: 'entry',
		expectedBalanceMinor: 700,
		amountMinor: 200,
		tenderedMinor: 200,
		captureMode: 'manual',
		reachable: true,
	};
	const outcome = commitSale(ctx, { ...request, amounts }, write);
	await edit;
	// A balance read from the render record (600) would refuse the press as a changed order.
	await expect(outcome).resolves.not.toHaveProperty('deny');
	expect(write.mock.calls[0][0]).toMatchObject({
		lane: 'online',
		orderId: 42,
		balanceMinor: 700,
		remainingMinor: 500,
	});
});

// Observed live: a 5.00 card leg on a 15.00 sale was voided from outside the till; the open
// checkout kept 10.00 due and a cashier Take of 10.00 went in against that stale plan.
describe('an online press reads its order from the store first', () => {
	const entry: SaleAmounts = {
		kind: 'entry',
		expectedBalanceMinor: 600,
		amountMinor: 600,
		tenderedMinor: 600,
		captureMode: 'manual',
		reachable: true,
	};
	const voided = () => withLedger([], [{ ...row, amount: '4.00', status: 'voided' }]);

	it('a refresh that lands a void refuses the stale plan as a changed order; nothing is written', async () => {
		readopt.mockImplementation(async () => {
			payload = { ...payload, meta_data: voided() };
			return true;
		});
		await expect(commitSale(ctx, { ...request, amounts: entry }, write)).resolves.toEqual({
			deny: {
				reasonKey: 'pos_checkout.order_changed_retry',
				detail: { balanceMinor: 600, latestBalanceMinor: 1000 },
			},
		});
		expect(readopt).toHaveBeenCalledWith(42);
		expect(write).not.toHaveBeenCalled();
	});

	it('the whole balance is the store copy the refresh landed', async () => {
		readopt.mockImplementation(async () => {
			payload = { ...payload, meta_data: voided() };
			return true;
		});
		await commitSale(ctx, request, write);
		expect(write.mock.calls[0][0]).toMatchObject({ amountMinor: 1000, balanceMinor: 1000 });
	});

	it('an offline press never asks the store and never waits', async () => {
		const offline = { ...entry, reachable: false };
		await commitSale(ctx, { ...request, reachable: false, amounts: offline }, write);
		await commitSale(ctx, { ...request, reachable: false }, write);
		expect(readopt).not.toHaveBeenCalled();
		expect(pushRecord).not.toHaveBeenCalled();
		expect(write).toHaveBeenCalledTimes(2);
	});

	it('an order the store has not created is not read', async () => {
		payload = { ...payload, id: undefined };
		await commitSale(ctx, { ...request, amounts: entry }, write);
		expect(readopt).not.toHaveBeenCalled();
		expect(write).toHaveBeenCalledTimes(1);
	});

	it('retained captures are not read', async () => {
		await commitSale(ctx, { ...request, amounts: { kind: 'retained-captures' } }, write);
		expect(readopt).not.toHaveBeenCalled();
	});

	// The bound covers the read and the push it needs: the press never waits longer for either.
	it.each([
		['a read unanswered', () => readopt.mockReturnValue(new Promise(() => {}))],
		['a push unanswered', () => jest.mocked(pushRecord).mockReturnValue(new Promise(() => {}))],
	])(`%s after ${PRESS_REFRESH_TIMEOUT_MS} ms lets the press write as before`, async (_n, hang) => {
		jest.useFakeTimers();
		try {
			hang();
			local = { dirty: true };
			const outcome = commitSale(ctx, { ...request, amounts: entry }, write);
			await jest.advanceTimersByTimeAsync(PRESS_REFRESH_TIMEOUT_MS - 1);
			expect(write).not.toHaveBeenCalled();
			await jest.advanceTimersByTimeAsync(1);
			await expect(outcome).resolves.not.toHaveProperty('deny');
			expect(write).toHaveBeenCalledTimes(1);
		} finally {
			jest.useRealTimers();
		}
	});

	// Greptile 5075021397 on #4313: the read and the push share one deadline. A read answered at
	// 2.9 s leaves the push 0.1 s, so an unanswered push lets the press go on at 3 s, not 5.9 s.
	it('a slow read leaves the push only what remains of the one bound', async () => {
		jest.useFakeTimers();
		try {
			readopt.mockImplementation(
				() =>
					new Promise((resolve) => setTimeout(() => resolve(false), PRESS_REFRESH_TIMEOUT_MS - 100))
			);
			jest.mocked(pushRecord).mockReturnValue(new Promise(() => {}));
			local = { dirty: true };
			const outcome = commitSale(ctx, { ...request, amounts: entry }, write);
			await jest.advanceTimersByTimeAsync(PRESS_REFRESH_TIMEOUT_MS - 1);
			expect(pushRecord).toHaveBeenCalledTimes(1);
			expect(write).not.toHaveBeenCalled();
			await jest.advanceTimersByTimeAsync(1);
			expect(write).toHaveBeenCalledTimes(1);
			await expect(outcome).resolves.not.toHaveProperty('deny');
		} finally {
			jest.useRealTimers();
		}
	});

	it('a read answered after the bound starts no push under the press', async () => {
		jest.useFakeTimers();
		try {
			let answer!: (adopted: boolean) => void;
			readopt.mockReturnValue(new Promise((resolve) => (answer = resolve)));
			local = { dirty: true };
			const outcome = commitSale(ctx, { ...request, amounts: entry }, write);
			await jest.advanceTimersByTimeAsync(PRESS_REFRESH_TIMEOUT_MS);
			await outcome;
			answer(true);
			await jest.advanceTimersByTimeAsync(0);
			// The money command's own pre-flight pushes, as it did before this read.
			expect(pushRecord).not.toHaveBeenCalled();
		} finally {
			jest.useRealTimers();
		}
	});

	it('a refresh that fails lets the press write as before', async () => {
		readopt.mockRejectedValue(new Error('offline'));
		await expect(
			commitSale(ctx, { ...request, amounts: entry }, write)
		).resolves.not.toHaveProperty('deny');
		expect(write).toHaveBeenCalledTimes(1);
	});

	it('unsent changes, which the pull cannot apply over, go once the press goes ahead; a balance their push moved refuses', async () => {
		local = { dirty: true, pendingMutationIds: ['m1'] };
		jest.mocked(pushRecord).mockImplementation(async () => {
			// The push's answer is the store's document, with the void it holds.
			local = { dirty: false, pendingMutationIds: [] };
			payload = { ...payload, meta_data: voided() };
			return order as never;
		});
		await expect(commitSale(ctx, { ...request, amounts: entry }, write)).resolves.toMatchObject({
			deny: { reasonKey: 'pos_checkout.order_changed_retry' },
		});
		expect(pushRecord).toHaveBeenCalledWith(ctx.runtime, order);
		expect(readopt.mock.invocationCallOrder[0]).toBeLessThan(
			jest.mocked(pushRecord).mock.invocationCallOrder[0]
		);
		expect(write).not.toHaveBeenCalled();
	});

	// CodeRabbit pullrequestreview-6493349825 on #4313: a push releases the open cart's hold on its
	// queued edits, so a press the guards or the session refuse requests none.
	it.each([
		['a guard', { bindingStatus: 'choose' as const }],
		['the session', {}],
	])('a press %s refuses pushes none of its unsent changes', async (_by, change) => {
		local = { dirty: true, pendingMutationIds: ['m1'] };
		if (!('bindingStatus' in change))
			resolveSession.mockImplementationOnce(async () => {
				openSession = null;
				return { registerId: 'register', sessionId: 'session' };
			});
		await commitSale(ctx, { ...request, ...change, amounts: entry }, write).catch(() => null);
		expect(write).not.toHaveBeenCalled();
		expect(pushRecord).not.toHaveBeenCalled();
	});

	it('a push that fails lets the press go on to its own pre-flight', async () => {
		local = { dirty: true };
		jest.mocked(pushRecord).mockRejectedValue(new Error('push failed'));
		await commitSale(ctx, { ...request, amounts: entry }, write);
		expect(write).toHaveBeenCalledTimes(1);
	});

	it('held open-cart changes the refresh retired against a paid order are not pushed', async () => {
		// The settled-sale discarder (order-pull-guard.ts) retires the held rows, then the paid
		// document is adopted: no local work is left to push over it.
		payload = { ...payload, status: 'pos-open' };
		local = { dirty: true, pendingMutationIds: ['held'] };
		readopt.mockImplementation(async () => {
			local = { dirty: false, pendingMutationIds: [] };
			payload = {
				...payload,
				status: 'completed',
				date_paid_gmt: '2026-12-23T10:00:00',
				meta_data: withLedger([], [{ ...row, amount: '10.00', status: 'captured' }]),
			};
			return true;
		});
		await expect(commitSale(ctx, { ...request, amounts: entry }, write)).resolves.toEqual({
			deny: {
				reasonKey: 'pos_checkout.order_changed_retry',
				detail: { balanceMinor: 600, latestBalanceMinor: 0 },
			},
		});
		expect(pushRecord).not.toHaveBeenCalled();
		expect(write).not.toHaveBeenCalled();
	});

	it.each([
		['an entry', { amounts: entry }],
		['a whole-balance press', {}],
	])('%s on a clean copy adds exactly one request', async (_name, changes) => {
		await commitSale(ctx, { ...request, ...changes }, write);
		expect(readopt).toHaveBeenCalledTimes(1);
		expect(pushRecord).not.toHaveBeenCalled();
		expect(write).toHaveBeenCalledTimes(1);
	});

	it('the refresh runs inside the order slot, after a queued edit', async () => {
		let release!: () => void;
		const edit = enqueueOrderMutation(order.uuid, () => new Promise<void>((r) => (release = r)));
		const outcome = commitSale(ctx, { ...request, amounts: entry }, write);
		await Promise.resolve();
		expect(readopt).not.toHaveBeenCalled();
		release();
		await edit;
		await outcome;
		expect(readopt).toHaveBeenCalledTimes(1);
	});
});
