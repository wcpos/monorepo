import { MoneyCommandError } from '@wcpos/query';
import type { OrderPaymentSummary, PaymentMethodDescriptor, PaymentRow } from '@wcpos/order-math';

import {
	awaitAwake,
	RECORD_ASLEEP_RESEND_LIMIT,
	RECORD_UNKNOWN_RETRY_DELAYS_MS,
	recordManualPayment,
	type RecordManualPaymentDeps,
	RecordManualPaymentError,
} from './record-manual-payment';

jest.mock('uuid', () => ({ v4: () => 'unused-default-uuid' }));

const NOW = '2026-09-03T10:00:00.000Z';
const UUID = 'ABCDEF00-0000-4000-8000-000000000001';
const order = {
	uuid: 'o-1',
	id: 1042,
	number: '1042',
	total: '100.00',
	meta_data: [{ id: 5, key: '_pos_user', value: '7' }],
};
const cash = {
	schema: 1,
	id: 'pos_cash',
	title: 'Cash',
	kind: 'cash',
	pos_enabled: true,
	order: 1,
	capture: { mode: 'manual', provider: null, hardware: null, webview_available: false },
	capabilities: {
		amount: { partial: true },
		change: true,
		refunds: { via: 'manual', partial: true },
		tips: 'none',
		offline: 'record',
		void: false,
	},
	defaults: { order_status: 'completed', rounding: null, open_drawer: true },
	provider_data: {},
} satisfies PaymentMethodDescriptor;
const card = {
	...cash,
	id: 'manual_card',
	title: 'Card',
	kind: 'card',
	capture: { ...cash.capture, provider: 'stripe' },
	capabilities: { ...cash.capabilities, change: false },
} satisfies PaymentMethodDescriptor;
const mintedCard: PaymentRow = {
	id: UUID.toLowerCase(),
	source: 'app',
	order_id: 1042,
	method_id: 'manual_card',
	provider: 'stripe',
	kind: 'card',
	capture_mode: 'manual',
	transport: null,
	recorded_offline: false,
	amount: '42.50',
	currency: 'EUR',
	tendered: null,
	change: null,
	tip: null,
	status: 'captured',
	failure_reason: null,
	refunded_amount: '0.00',
	refunds: [],
	provider_refs: {},
	receipt: {},
	cashier_id: 7,
	store_id: 9,
	register_id: null,
	session_id: null,
	created_at_gmt: NOW,
	captured_at_gmt: NOW,
	updated_at_gmt: NOW,
};

/** The store's answer to a record: the row it stored and the order summary. */
const echo = async (_url: string, body: unknown) => ({
	data: { payment: (body as { payment: PaymentRow }).payment, order: { status: 'pos-partial' } },
});
function createDeps(): RecordManualPaymentDeps & {
	post: jest.Mock;
	sleep: jest.Mock;
	mirror: jest.Mock;
	raiseAttention: jest.Mock;
	fetchOrderStatus: jest.Mock;
	journal: jest.Mock;
} {
	return {
		post: jest.fn(),
		journal: jest.fn(async () => undefined),
		cashierId: 7,
		storeId: 9,
		registerId: null,
		currency: 'EUR',
		dp: 2,
		sleep: jest.fn(async () => undefined),
		mirror: jest.fn(async (): Promise<{ cause: unknown } | null> => null),
		fetchOrderStatus: jest.fn(async () => null),
		raiseAttention: jest.fn(),
		now: () => NOW,
		uuid: () => UUID,
	};
}

function responseError(status: number, code?: string, data: Record<string, unknown> = {}) {
	return { response: { status, data: code ? { code, message: 'Server refused', data } : data } };
}

describe('recordManualPayment', () => {
	// ADR 0040 Decided 1 rules 2-3: an offline record is journaled, never posted, and the till
	// asserts the status it derives (replaces "offline is refused and nothing is written").
	it('offline journals the row, mirrors it with the derived status locally, via offline', async () => {
		const deps = createDeps();

		const result = await recordManualPayment(
			order,
			cash,
			{ amount: '100.00', lane: 'settles-later' },
			deps
		);

		const row = expect.objectContaining({
			id: UUID.toLowerCase(),
			method_id: 'pos_cash',
			amount: '100.00',
			recorded_offline: true,
		});
		expect(deps.journal).toHaveBeenCalledWith('orders/1042/payments', { payment: row });
		expect(deps.post).not.toHaveBeenCalled();
		expect(deps.mirror).toHaveBeenCalledWith(
			{ payment: row, status: 'completed' },
			{ accepted: true, local: true }
		);
		expect(result).toEqual({
			kind: 'recorded',
			via: 'offline',
			row,
			order: null,
			notMirrored: null,
		});
	});

	it('offline with no store id is refused, nothing journaled', async () => {
		const deps = createDeps();

		const result = await recordManualPayment(
			{ ...order, id: null },
			cash,
			{ amount: 42.5, lane: 'settles-later' },
			deps
		);

		expect(result).toEqual({ kind: 'failed', reason: 'offline_unavailable' });
		expect(deps.journal).not.toHaveBeenCalled();
		expect(deps.post).not.toHaveBeenCalled();
		expect(deps.mirror).not.toHaveBeenCalled();
	});

	it('offline partial leg mirrors pos-partial, no provenance', async () => {
		const deps = { ...createDeps(), persistProvenance: jest.fn(async () => undefined) };

		const result = await recordManualPayment(
			order,
			cash,
			{ amount: '42.50', lane: 'settles-later' },
			deps
		);

		expect(deps.persistProvenance).not.toHaveBeenCalled();
		expect(deps.mirror).toHaveBeenCalledWith(
			{ payment: expect.objectContaining({ amount: '42.50' }), status: 'pos-partial' },
			{ accepted: true, local: true }
		);
		expect(result).toMatchObject({ kind: 'recorded', via: 'offline' });
	});

	it('offline completing leg persists provenance before journaling', async () => {
		const calls: string[] = [];
		const deps = {
			...createDeps(),
			persistProvenance: jest.fn(async (options: { push: boolean }) => {
				calls.push(`persisted push=${options.push}`);
			}),
		};
		deps.journal.mockImplementation(async () => calls.push('journal'));
		deps.mirror.mockImplementation(async () => calls.push('mirror'));

		await recordManualPayment(order, cash, { amount: '100.00', lane: 'settles-later' }, deps);

		expect(calls).toEqual(['persisted push=false', 'journal', 'mirror']);
	});

	// Codex 4355660792 on #2865: the primary (largest) leg's method decides the derived status.
	it('an earlier larger manual-card leg configured processing, then cash offline, mirrors processing', async () => {
		const processingCard = {
			...card,
			defaults: { ...card.defaults, order_status: 'processing' },
		} satisfies PaymentMethodDescriptor;
		const earlier = { ...mintedCard, id: 'card-leg', amount: '60.00' };
		const splitOrder = {
			...order,
			meta_data: [
				...order.meta_data,
				{ key: '_wcpos_payments', value: { schema: 1, payments: [earlier] } },
			],
		};
		const deps = { ...createDeps(), methods: [cash, processingCard] };

		await recordManualPayment(splitOrder, cash, { amount: '40.00', lane: 'settles-later' }, deps);

		expect(deps.mirror).toHaveBeenCalledWith(
			{ payment: expect.objectContaining({ amount: '40.00' }), status: 'processing' },
			{ accepted: true, local: true }
		);
	});

	it('offline journal/mirror failures: failed outcome / recorded, not mirrored', async () => {
		const refused = createDeps();
		const cause = new Error('journal write failed');
		refused.journal.mockRejectedValue(cause);
		expect(
			await recordManualPayment(order, cash, { amount: '42.50', lane: 'settles-later' }, refused)
		).toEqual({
			kind: 'failed',
			reason: 'preflight_failed',
			cause,
		});
		expect(refused.mirror).not.toHaveBeenCalled();
		const inFlight = new MoneyCommandError('in_flight', { sentAt: null } as never);
		refused.journal.mockRejectedValue(inFlight);
		expect(
			await recordManualPayment(order, cash, { amount: '42.50', lane: 'settles-later' }, refused)
		).toMatchObject({
			kind: 'failed',
			reason: 'in_flight',
		});

		const unmirrored = createDeps();
		const mirrorFailure = new Error('resident write failed');
		unmirrored.mirror.mockResolvedValue({ cause: mirrorFailure });
		const promise = recordManualPayment(
			order,
			cash,
			{ amount: '42.50', lane: 'settles-later' },
			unmirrored
		);
		await expect(promise).resolves.toMatchObject({
			kind: 'recorded',
			via: 'offline',
			order: null,
			notMirrored: { cause: mirrorFailure },
		});
	});

	it('preserves the accepted online outcome when its local mirror fails', async () => {
		const deps = createDeps();
		const serverRow = { ...mintedCard, id: 'server-payment-id' };
		const summary = { status: 'completed', balance: '0.00' };
		const mirrorFailure = new Error('resident write failed');
		deps.post.mockResolvedValue({ data: { payment: serverRow, order: summary } });
		deps.mirror.mockResolvedValue({ cause: mirrorFailure });

		const promise = recordManualPayment(order, card, { amount: '42.50', lane: 'online' }, deps);

		await expect(promise).resolves.toEqual({
			kind: 'recorded',
			via: 'online',
			row: serverRow,
			order: summary,
			notMirrored: { cause: mirrorFailure },
		});
	});

	it.each([0, null])('refuses an order the store has not seen (server id %s)', async (id) => {
		const deps = createDeps();

		const result = await recordManualPayment(
			{ ...order, id },
			card,
			{ amount: '42.50', lane: 'online' },
			deps
		);

		expect(result).toEqual({ kind: 'failed', reason: 'offline_unavailable' });
		expect(deps.post).not.toHaveBeenCalled();
	});

	it('posts online and mirrors the authoritative server row and status', async () => {
		const deps = createDeps();
		const serverRow = { ...mintedCard, provider: null, updated_at_gmt: '2026-09-03T10:00:01Z' };
		const summary = {
			status: 'completed',
			total: '42.50',
			paid: '42.50',
			balance: '0.00',
			payment_method: 'manual_card',
			payment_method_title: 'Card',
		};
		deps.post.mockResolvedValue({ data: { payment: serverRow, order: summary } });

		const result = await recordManualPayment(
			order,
			card,
			{ amount: '42.50', lane: 'online' },
			deps
		);

		expect(deps.post).toHaveBeenCalledWith('orders/1042/payments', { payment: mintedCard });
		// The answered row, never a ledger rebuilt from the pre-command snapshot (ADR 0040).
		expect(deps.mirror).toHaveBeenCalledWith(
			{ payment: serverRow, status: 'completed' },
			{ accepted: true }
		);
		expect(result).toEqual({
			kind: 'recorded',
			via: 'online',
			row: serverRow,
			order: summary,
			notMirrored: null,
		});
	});

	it('mirrors and raises attention for an already-paid refusal', async () => {
		const deps = createDeps();
		const failedRow = {
			...mintedCard,
			status: 'failed' as const,
			failure_reason: 'order_already_paid',
		};
		const summary = { status: 'completed', balance: '0.00' };
		deps.post.mockRejectedValue(
			responseError(409, 'wcpos_order_already_paid', { payment: failedRow, order: summary })
		);

		const result = await recordManualPayment(
			order,
			card,
			{ amount: '42.50', lane: 'online' },
			deps
		);

		expect(deps.mirror.mock.calls[0][0].payment).toEqual(failedRow);
		expect(deps.raiseAttention).toHaveBeenCalledWith({
			row: failedRow,
			order: summary,
			reason: 'order_already_paid',
		});
		expect(result).toMatchObject({ kind: 'refused', reason: 'order_already_paid' });
	});

	it('marks the minted row failed when an already-paid refusal omits its row', async () => {
		const deps = createDeps();
		deps.post.mockRejectedValue(
			responseError(409, 'wcpos_order_already_paid', {
				order: { status: 'completed', balance: '0.00' },
			})
		);

		await recordManualPayment(order, card, { amount: '42.50', lane: 'online' }, deps);

		expect(deps.mirror.mock.calls[0][0].payment).toEqual({
			...mintedCard,
			status: 'failed',
			failure_reason: 'order_already_paid',
		});
	});

	it('refreshes the order status when an already-paid refusal omits its summary', async () => {
		const deps = createDeps();
		deps.post.mockRejectedValue(responseError(409, 'wcpos_order_already_paid'));
		deps.fetchOrderStatus.mockResolvedValue('completed');

		const result = await recordManualPayment(
			order,
			card,
			{ amount: '42.50', lane: 'online' },
			deps
		);

		// The refusal is the server saying the local copy is stale; mirroring the failed
		// row must not leave a paid order sitting at its stale status.
		expect(deps.fetchOrderStatus).toHaveBeenCalledTimes(1);
		expect(deps.mirror.mock.calls[0][0].status).toBe('completed');
		expect(result).toMatchObject({ kind: 'refused', reason: 'order_already_paid' });
	});

	it('still mirrors the refused row when the status refresh fails', async () => {
		const deps = createDeps();
		deps.post.mockRejectedValue(responseError(409, 'wcpos_order_already_paid'));
		deps.fetchOrderStatus.mockRejectedValue(new Error('offline'));

		const result = await recordManualPayment(
			order,
			card,
			{ amount: '42.50', lane: 'online' },
			deps
		);

		// The money was taken: the row and the attention entry land regardless; only the
		// status is left alone because we have nothing authoritative to set it to.
		expect(deps.mirror.mock.calls[0][0].status).toBeUndefined();
		expect(deps.raiseAttention).toHaveBeenCalledTimes(1);
		expect(result).toMatchObject({ kind: 'refused', reason: 'order_already_paid' });
	});

	it('does not refresh when the refusal already carries the server summary', async () => {
		const deps = createDeps();
		deps.post.mockRejectedValue(
			responseError(409, 'wcpos_order_already_paid', {
				order: { status: 'completed', balance: '0.00' },
			})
		);

		await recordManualPayment(order, card, { amount: '42.50', lane: 'online' }, deps);

		expect(deps.fetchOrderStatus).not.toHaveBeenCalled();
		expect(deps.mirror.mock.calls[0][0].status).toBe('completed');
	});

	it('records an amount-exceeds-balance refusal and raises attention', async () => {
		const deps = createDeps();
		deps.post.mockRejectedValue(responseError(400, 'wcpos_amount_exceeds_balance'));

		const result = await recordManualPayment(
			order,
			card,
			{ amount: '42.50', lane: 'online' },
			deps
		);

		expect(deps.raiseAttention).toHaveBeenCalledWith(
			expect.objectContaining({ reason: 'amount_exceeds_balance' })
		);
		expect(result).toMatchObject({ kind: 'refused', reason: 'amount_exceeds_balance' });
	});

	it('raises refusal attention even when its local mirror fails', async () => {
		const deps = createDeps();
		const mirrorFailure = new Error('resident write failed');
		deps.post.mockRejectedValue(
			responseError(409, 'wcpos_order_already_paid', {
				order: { status: 'completed', balance: '0.00' },
			})
		);
		deps.mirror.mockResolvedValue({ cause: mirrorFailure });

		const promise = recordManualPayment(order, card, { amount: '42.50', lane: 'online' }, deps);

		await expect(promise).resolves.toMatchObject({
			kind: 'refused',
			reason: 'order_already_paid',
			row: expect.objectContaining({ id: UUID.toLowerCase(), status: 'failed' }),
		});
		// The store took nothing: a refusal carries no "not synced" fact.
		expect(await promise).not.toHaveProperty('notMirrored');
		expect(deps.raiseAttention).toHaveBeenCalledWith(
			expect.objectContaining({ reason: 'order_already_paid' })
		);
	});

	it('throws a typed error for another coded 4xx without writing or attention', async () => {
		const deps = createDeps();
		deps.post.mockRejectedValue(responseError(409, 'wcpos_payment_conflict'));

		const promise = recordManualPayment(order, card, { amount: '42.50', lane: 'online' }, deps);
		await expect(promise).rejects.toBeInstanceOf(RecordManualPaymentError);
		await expect(promise).rejects.toMatchObject({
			code: 'wcpos_payment_conflict',
			status: 409,
			message: 'Server refused',
		});
		expect(deps.mirror).not.toHaveBeenCalled();
		expect(deps.raiseAttention).not.toHaveBeenCalled();
	});

	// POS-338: the store had already closed the order (`Ledger::accepts_tender`) and stored
	// nothing, but the cash is in the cashier's hand. It is a needs-attention row, never a throw.
	it('raises attention for the minted row when the store had already closed the order', async () => {
		const deps = createDeps();
		deps.post.mockRejectedValue(responseError(409, 'wcpos_invalid_transition', { status: 409 }));

		const result = await recordManualPayment(
			order,
			card,
			{ amount: '42.50', lane: 'online' },
			deps
		);

		expect(deps.raiseAttention).toHaveBeenCalledTimes(1);
		expect(deps.raiseAttention).toHaveBeenCalledWith({
			row: mintedCard,
			order: null,
			reason: 'order_closed',
		});
		expect(deps.mirror).not.toHaveBeenCalled();
		expect(deps.fetchOrderStatus).not.toHaveBeenCalled();
		expect(deps.post).toHaveBeenCalledTimes(1);
		expect(result).toEqual({
			kind: 'refused',
			reason: 'order_closed',
			row: mintedCard,
			order: null,
		});
	});

	it('still throws for a 409 that is not an order-closed refusal, with no attention or mirror', async () => {
		const deps = createDeps();
		deps.post.mockRejectedValue(responseError(409, 'wcpos_command_conflict'));

		const promise = recordManualPayment(order, card, { amount: '42.50', lane: 'online' }, deps);
		await expect(promise).rejects.toBeInstanceOf(RecordManualPaymentError);
		await expect(promise).rejects.toMatchObject({ code: 'wcpos_command_conflict', status: 409 });
		expect(deps.mirror).not.toHaveBeenCalled();
		expect(deps.raiseAttention).not.toHaveBeenCalled();
	});

	it.each([new Error('network'), responseError(503), responseError(409, 'wcpos_payment_locked')])(
		'a 5xx re-sends the same row and body and ends unknown with the command (%p)',
		async (error) => {
			const deps = createDeps();
			deps.post.mockRejectedValue(error);

			const result = await recordManualPayment(
				order,
				card,
				{ amount: '42.50', lane: 'online' },
				deps
			);

			// Every attempt is the same call; the poster re-sends the journaled record for it.
			expect(deps.post).toHaveBeenCalledTimes(RECORD_UNKNOWN_RETRY_DELAYS_MS.length + 1);
			for (const [url, body] of deps.post.mock.calls) {
				expect(url).toBe(deps.post.mock.calls[0][0]);
				expect(body).toEqual(deps.post.mock.calls[0][1]);
			}
			expect(deps.post.mock.calls[0][1].payment.id).toBe(UUID.toLowerCase());
			expect(deps.sleep.mock.calls).toEqual(RECORD_UNKNOWN_RETRY_DELAYS_MS.map((ms) => [ms]));
			expect(deps.mirror).not.toHaveBeenCalled();
			expect(result).toEqual({
				kind: 'unknown',
				row: expect.objectContaining({ id: UUID.toLowerCase() }),
				reason: error instanceof Error ? error.message : expect.any(String),
			});
		}
	);

	// Codex 4342921641 on #2832: a record whose answers were all lost may be on the store. The next
	// press replays it (same row id, so the poster re-sends the same journaled command) instead of
	// minting a second payment for the same cash.
	it('a press after an unanswered record replays that row, never a new one', async () => {
		const deps = createDeps();
		let journaled: PaymentRow | null = null;
		deps.unansweredRecord = async () => journaled;
		deps.post.mockRejectedValue(new Error('network'));
		const first = await recordManualPayment(order, card, { amount: '42.50', lane: 'online' }, deps);
		expect(first.kind).toBe('unknown');
		journaled = (first as { row: PaymentRow }).row;

		deps.post.mockReset();
		deps.post.mockImplementation(echo);
		deps.uuid = () => 'ABCDEF00-0000-4000-8000-000000000002';
		const second = await recordManualPayment(
			order,
			card,
			{ amount: '10.00', lane: 'online' },
			deps
		);

		expect(deps.post).toHaveBeenCalledTimes(1);
		expect(deps.post.mock.calls[0][1]).toEqual({ payment: journaled });
		expect(second).toMatchObject({
			kind: 'recorded',
			row: { id: UUID.toLowerCase(), amount: '42.50' },
		});
	});

	it('a pre-flight failure is terminal: a typed failed outcome, never re-sent', async () => {
		const deps = createDeps();
		const refused = responseError(401, 'rest_not_logged_in');
		const entry = { sentAt: null } as never;
		deps.post.mockRejectedValue(
			new MoneyCommandError('preflight_failed', entry, undefined, { cause: refused })
		);

		const result = await recordManualPayment(
			order,
			cash,
			{ amount: '42.50', lane: 'online' },
			deps
		);

		expect(result).toEqual({ kind: 'failed', reason: 'preflight_failed', cause: refused });
		expect(deps.post).toHaveBeenCalledTimes(1);
		expect(deps.sleep).not.toHaveBeenCalled();
		expect(deps.mirror).not.toHaveBeenCalled();
	});

	it.each([401, 403, 408, 426, 429])(
		'a %i is the session’s or the proxy’s answer: re-sent, never a refusal',
		async (status) => {
			const deps = createDeps();
			deps.post.mockRejectedValue(responseError(status, 'rest_forbidden'));
			const result = await recordManualPayment(
				order,
				cash,
				{ amount: '42.50', lane: 'online' },
				deps
			);
			expect(result).toMatchObject({ kind: 'unknown' });
			expect(deps.post).toHaveBeenCalledTimes(RECORD_UNKNOWN_RETRY_DELAYS_MS.length + 1);
		}
	);

	it('a re-send that the store answers records the row once', async () => {
		const deps = createDeps();
		const serverRow = { ...mintedCard, status: 'captured' as const };
		deps.post.mockRejectedValueOnce(responseError(502)).mockResolvedValueOnce({
			data: { payment: serverRow, order: { status: 'pos-partial' } },
		});

		const result = await recordManualPayment(
			order,
			card,
			{ amount: '42.50', lane: 'online' },
			deps
		);

		expect(deps.post).toHaveBeenCalledTimes(2);
		expect(result).toMatchObject({ kind: 'recorded', via: 'online', row: serverRow });
		expect(deps.mirror).toHaveBeenCalledTimes(1);
	});

	// Sentry POS-31A: the recovery re-sent the lost record and settled it before the retry.
	const settledElsewhere = (
		deps: ReturnType<typeof createDeps>,
		row: PaymentRow | null,
		summary: OrderPaymentSummary | null = null
	) => {
		const sent = { sentAt: NOW, sentRevision: 'sha256:r1' } as never;
		deps.post
			.mockRejectedValueOnce(new Error('Network Error'))
			.mockRejectedValueOnce(new MoneyCommandError('settled_elsewhere', sent));
		deps.settledRecord = jest.fn(async () =>
			row ? { row, status: 'completed', order: summary } : null
		);
		return recordManualPayment(order, card, { amount: '42.50', lane: 'online' }, deps);
	};

	it('a retry whose record another sender settled lands the ledger row as recorded, never a refusal (POS-31A)', async () => {
		const deps = createDeps();
		const settledRow = { ...mintedCard, status: 'captured' as const };
		const result = await settledElsewhere(deps, settledRow);

		expect(result).toMatchObject({ kind: 'recorded', via: 'online', row: settledRow });
		expect(deps.settledRecord).toHaveBeenCalledWith(mintedCard.id);
		expect(deps.mirror).toHaveBeenCalledTimes(1);
		expect(deps.mirror).toHaveBeenCalledWith(
			{ payment: settledRow, status: 'completed' },
			{ accepted: true }
		);
		expect(deps.raiseAttention).not.toHaveBeenCalled();
	});

	// Codex on #4164: the sender that settled it (the reconnect recovery) wrote its Logs row.
	it('a retry whose record another sender settled says so, so the tender writes no second row', async () => {
		const deps = createDeps();
		const result = await settledElsewhere(deps, { ...mintedCard, status: 'captured' as const });
		expect(result).toMatchObject({ kind: 'recorded', settledElsewhere: true });
	});

	// The judge reads a real balance, as for an ordinary 200: the resident's status and its
	// ledger-derived figures, never the press's prediction (Codex r4543471493 on #3513).
	it('a retry whose record another sender settled returns the resident summary as its order (POS-31A)', async () => {
		const deps = createDeps();
		const settledRow = { ...mintedCard, status: 'captured' as const };
		const summary = {
			status: 'completed',
			total: '100.00',
			paid: '100.00',
			balance: '0.00',
			payment_method: 'manual_card',
			payment_method_title: 'Card',
		};
		const result = await settledElsewhere(deps, settledRow, summary);

		expect(result).toMatchObject({ kind: 'recorded', via: 'online', row: settledRow });
		expect(result).toHaveProperty('order', summary);
	});

	it('a retry whose record another sender settled, on a resident without a summary, returns order null (POS-31A)', async () => {
		const deps = createDeps();
		const settledRow = { ...mintedCard, status: 'captured' as const };
		const result = await settledElsewhere(deps, settledRow, null);

		expect(result).toMatchObject({ kind: 'recorded', via: 'online', row: settledRow });
		expect(result).toHaveProperty('order', null);
	});

	it('a retry whose record another sender settled, but whose settled row is missing, reads as unknown (POS-31A)', async () => {
		const deps = createDeps();
		const result = await settledElsewhere(deps, null);
		expect(result).toMatchObject({
			kind: 'unknown',
			row: { id: mintedCard.id },
			reason: 'settled_elsewhere',
		});
		expect(deps.mirror).not.toHaveBeenCalled();
	});

	it('a retry whose record another sender settled, but whose settled row failed, reads as unknown (POS-31A)', async () => {
		const deps = createDeps();
		const result = await settledElsewhere(deps, { ...mintedCard, status: 'failed' });
		expect(result).toMatchObject({ kind: 'unknown', row: { id: mintedCard.id } });
		expect(deps.mirror).not.toHaveBeenCalled();
	});

	// The settled branch is for the poster's own `settled_elsewhere` only: a row id the store holds
	// under another body is a foreign command, and its 422 stays the refusal the cashier is shown.
	it('a genuine command conflict still refuses with PAYMENT213, not settled_elsewhere (POS-31A)', async () => {
		const deps = createDeps();
		deps.post.mockRejectedValueOnce(responseError(422, 'wcpos_command_conflict'));
		deps.settledRecord = jest.fn(async () => ({
			row: { ...mintedCard, status: 'captured' as const },
			status: 'completed',
			order: null,
		}));

		const promise = recordManualPayment(order, card, { amount: '42.50', lane: 'online' }, deps);
		await expect(promise).rejects.toBeInstanceOf(RecordManualPaymentError);
		await expect(promise).rejects.toMatchObject({ code: 'wcpos_command_conflict', status: 422 });
		expect(deps.post).toHaveBeenCalledTimes(1);
		expect(deps.settledRecord).not.toHaveBeenCalled();
		expect(deps.mirror).not.toHaveBeenCalled();
		expect(deps.raiseAttention).not.toHaveBeenCalled();
	});

	it('returns invalid for card tendered input without any side effect', async () => {
		const deps = createDeps();

		const result = await recordManualPayment(
			order,
			card,
			{ amount: '42.50', tendered: 50, lane: 'online' },
			deps
		);

		expect(result).toEqual({ kind: 'invalid', reason: 'tendered_not_allowed' });
		expect(deps.post).not.toHaveBeenCalled();
		expect(deps.mirror).not.toHaveBeenCalled();
		expect(deps.raiseAttention).not.toHaveBeenCalled();
	});
});

it.each(['0.00', '42.50'])(
	'persists provenance before posting the full online balance after %s paid',
	async (paid) => {
		const calls: string[] = [];
		const deps = {
			...createDeps(),
			persistProvenance: jest.fn(async () => {
				await Promise.resolve();
				calls.push('persisted');
			}),
		};
		deps.post.mockImplementation(async (_url: string, body: unknown) => {
			calls.push('post');
			return echo('', body);
		});
		const paymentOrder = {
			...order,
			meta_data: [
				...order.meta_data,
				{
					key: '_wcpos_payments',
					value: { schema: 1, payments: [{ ...mintedCard, amount: paid }] },
				},
			],
		};

		const result = await recordManualPayment(
			paymentOrder,
			cash,
			{ amount: paid === '0.00' ? '100.00' : '57.50', lane: 'online' },
			deps
		);

		expect(result).toMatchObject({ kind: 'recorded', via: 'online' });
		expect(calls).toEqual(['persisted', 'post']);
	}
);

it('does not persist provenance for a partial online leg', async () => {
	const deps = { ...createDeps(), persistProvenance: jest.fn(async () => undefined) };
	deps.post.mockImplementation(echo);

	await recordManualPayment(order, cash, { amount: '42.50', lane: 'online' }, deps);

	expect(deps.persistProvenance).not.toHaveBeenCalled();
	expect(deps.post).toHaveBeenCalledTimes(1);
});

it('returns a failed outcome without posting or enqueueing when provenance persistence throws', async () => {
	const deps = {
		...createDeps(),
		persistProvenance: jest.fn(async () => {
			throw new Error('save failed');
		}),
	};
	deps.post.mockImplementation(echo);

	const result = await recordManualPayment(order, cash, { amount: '100.00', lane: 'online' }, deps);

	expect(result).toEqual({ kind: 'failed', reason: 'provenance_save_failed' });
	expect(deps.post).not.toHaveBeenCalled();
	expect(deps.mirror).not.toHaveBeenCalled();
});

describe('a hidden tab (POS-34N)', () => {
	const ASLEEP = { blockCode: 'preflight-asleep', isPreFlightBlocked: true, isSleeping: true };
	const asleep = () => Object.assign(new Error('App is in background'), ASLEEP);
	const run = (deps: RecordManualPaymentDeps) =>
		recordManualPayment(order, cash, { amount: '42.50', lane: 'online' }, deps);

	it('waits for wake and re-sends once, without using a re-send', async () => {
		const deps = { ...createDeps(), awaitWake: jest.fn(async () => undefined) };
		deps.post.mockRejectedValueOnce(asleep()).mockImplementationOnce(echo);
		const result = await run(deps);
		expect(result).toMatchObject({ kind: 'recorded', via: 'online' });
		expect(deps.post).toHaveBeenCalledTimes(2);
		expect(deps.awaitWake).toHaveBeenCalledTimes(1);
		expect(deps.awaitWake.mock.invocationCallOrder[0]).toBeLessThan(
			deps.post.mock.invocationCallOrder[1]
		);
		expect(deps.sleep).not.toHaveBeenCalled();
	});

	it('never re-sends while the tab stays asleep', async () => {
		const deps = { ...createDeps(), awaitWake: jest.fn(() => new Promise<void>(() => {})) };
		deps.post.mockRejectedValue(asleep());
		const settled = jest.fn();
		void run(deps).then(settled);
		await new Promise((r) => setImmediate(r));
		expect(deps.post).toHaveBeenCalledTimes(1);
		expect(settled).not.toHaveBeenCalled();
	});

	it('real failures after a wake keep the 1 s/3 s/9 s schedule and end unknown', async () => {
		const deps = { ...createDeps(), awaitWake: jest.fn(async () => undefined) };
		[1, 2, 3].forEach(() => deps.post.mockRejectedValueOnce(asleep()));
		deps.post.mockRejectedValue(responseError(503));
		expect(await run(deps)).toMatchObject({ kind: 'unknown' });
		expect(deps.post).toHaveBeenCalledTimes(7);
		expect(deps.sleep.mock.calls).toEqual(RECORD_UNKNOWN_RETRY_DELAYS_MS.map((ms) => [ms]));
	});

	it('a record another sender settled while the tab slept is never sent twice', async () => {
		const deps = { ...createDeps(), awaitWake: jest.fn(async () => undefined) };
		const settledRow = { ...mintedCard, status: 'captured' as const };
		const sent = { sentAt: NOW, sentRevision: 'sha256:r1' } as never;
		deps.post
			.mockRejectedValueOnce(asleep())
			.mockRejectedValueOnce(new MoneyCommandError('settled_elsewhere', sent));
		const answer = { row: settledRow, status: 'completed', order: null };
		deps.settledRecord = jest.fn(async () => answer);
		expect(await run(deps)).toMatchObject({ kind: 'recorded', via: 'online', row: settledRow });
		expect(deps.post).toHaveBeenCalledTimes(2);
	});

	it('a wake that never clears the block stops at the backstop and ends unknown', async () => {
		const deps = { ...createDeps(), awaitWake: jest.fn(async () => undefined) };
		deps.post.mockRejectedValue(asleep());
		expect(await run(deps)).toMatchObject({ kind: 'unknown' });
		const sends = RECORD_ASLEEP_RESEND_LIMIT + RECORD_UNKNOWN_RETRY_DELAYS_MS.length + 1;
		expect(deps.post).toHaveBeenCalledTimes(sends);
	});

	it('without awaitWake an asleep block takes the unknown path as before', async () => {
		const deps = createDeps();
		deps.post.mockRejectedValue(asleep());
		expect(await run(deps)).toMatchObject({ kind: 'unknown' });
		expect(deps.post).toHaveBeenCalledTimes(RECORD_UNKNOWN_RETRY_DELAYS_MS.length + 1);
	});

	it('awaitAwake resolves at once when awake, else on the first wake, then unsubscribes', async () => {
		const awake = { isAppSleeping: () => false, onWake: jest.fn() };
		await awaitAwake(awake);
		expect(awake.onWake).not.toHaveBeenCalled();
		const unsubscribe = jest.fn();
		const onWake = jest.fn((_cb: () => void) => unsubscribe);
		const resolved = jest.fn();
		const pending = awaitAwake({ isAppSleeping: () => true, onWake }).then(resolved);
		await new Promise((r) => setImmediate(r));
		expect(resolved).not.toHaveBeenCalled();
		onWake.mock.calls[0][0]();
		await pending;
		expect(unsubscribe).toHaveBeenCalledTimes(1);
	});

	it('the re-send after a wake carries the same path and the same row body', async () => {
		const deps = { ...createDeps(), awaitWake: jest.fn(async () => undefined) };
		deps.post.mockRejectedValueOnce(asleep()).mockImplementationOnce(echo);
		expect(await run(deps)).toMatchObject({ kind: 'recorded' });
		expect(deps.post).toHaveBeenCalledTimes(2);
		expect(deps.post.mock.calls[1]).toEqual(deps.post.mock.calls[0]);
		const [first, second] = deps.post.mock.calls as [string, { payment: PaymentRow }][];
		expect(second[1].payment.id).toBe(first[1].payment.id);
	});

	it('an offline pre-flight block never takes the wake branch', async () => {
		const offline = Object.assign(new Error('offline'), {
			isPreFlightBlocked: true,
			blockCode: 'preflight-offline',
		});
		const control = createDeps();
		control.post.mockRejectedValue(offline);
		const controlResult = await run(control);
		const deps = { ...createDeps(), awaitWake: jest.fn(async () => undefined) };
		deps.post.mockRejectedValue(offline);
		const result = await run(deps);
		expect(deps.awaitWake).not.toHaveBeenCalled();
		expect(result.kind).toBe(controlResult.kind);
		expect(deps.post).toHaveBeenCalledTimes(control.post.mock.calls.length);
		expect(deps.sleep.mock.calls).toEqual(control.sleep.mock.calls);
	});
});
