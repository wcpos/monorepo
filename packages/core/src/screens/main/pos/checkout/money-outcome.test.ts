import { MoneyCommandError, WriteDeferredError } from '@wcpos/query';
import type { PaymentRow } from '@wcpos/order-math';

import {
	attemptUnanswered,
	clearFailure,
	closeFailure,
	gatewayRefusal,
	invoiceCancelled,
	type MoneyReport,
	pressFailure,
	recordFailure,
	retryFailure,
	sayMoneyReport,
} from './money-outcome';
import { RecordManualPaymentError } from './payments/record-manual-payment';

import type { useT } from '../../../../contexts/translations';

// record-manual-payment imports uuid's ESM build; nothing here mints an id.
jest.mock('uuid', () => ({ v4: () => 'unused-default-uuid' }));

/** Keys as copy, the interpolated values beside them. */
const t = ((key: string, o?: Record<string, unknown>) =>
	o ? `${key} ${JSON.stringify(o)}` : key) as unknown as ReturnType<typeof useT>;

const commandError = (
	reason: ConstructorParameters<typeof MoneyCommandError>[0],
	veto?: { message: string | null }
) =>
	new MoneyCommandError(
		reason,
		{ id: 'command', sentAt: null } as never,
		undefined,
		veto ? { veto } : undefined
	);
const refusal = (status: number, data: Record<string, unknown>) => ({
	response: { status, data },
});

const base = { orderId: 42, orderUUID: 'order-1', method: 'pos_cash' };

/** The one logger call a report makes: [level, message, options]. */
function said(report: MoneyReport, context: Record<string, unknown> = base) {
	const calls: unknown[][] = [];
	const logger = {
		info: (...args: unknown[]) => calls.push(['info', ...args]),
		warn: (...args: unknown[]) => calls.push(['warn', ...args]),
		error: (...args: unknown[]) => calls.push(['error', ...args]),
	};
	sayMoneyReport(logger as never, report, context);
	expect(calls).toHaveLength(1);
	return calls[0];
}

type PressFacts = Parameters<typeof pressFailure>[1];

const facts = (over: Partial<PressFacts> = {}): PressFacts => ({
	answered: false,
	savingProvenance: false,
	sent: false,
	liveLeg: () => false,
	...over,
});

describe('pressFailure: what the cashier reads when the press throws', () => {
	const vetoed = 'There is not enough store credit.';
	const rows: [string, unknown, PressFacts, unknown[]][] = [
		[
			// from use-tender-flow.test "an answered zero-balance close whose completion throws"
			'answered → PAYMENT101',
			new Error('journal write failed'),
			facts({ answered: true, sent: true }),
			['warn', 'journal write failed', { code: 'PAYMENT101', showToast: true, context: base }],
		],
		[
			'saving provenance, a plain failure → CHECKOUT101 under "checkout failed"',
			new Error('push failed'),
			facts({ savingProvenance: true }),
			[
				'error',
				'Checkout failed',
				{
					code: 'CHECKOUT101',
					showToast: true,
					toast: { title: 'pos_cart.checkout_failed' },
					context: { ...base, error: 'push failed' },
				},
			],
		],
		[
			'saving provenance with `new WriteDeferredError(m, 401)` → AUTH101',
			new WriteDeferredError('m', 401),
			facts({ savingProvenance: true }),
			[
				'error',
				'Checkout failed',
				{
					code: 'AUTH101',
					showToast: true,
					toast: { title: 'pos_cart.checkout_failed' },
					context: { ...base, error: 'write-deferred (401) for mutation "m"' },
				},
			],
		],
		[
			"a store refusal of a cash record → PAYMENT213 with the store's reason",
			new RecordManualPaymentError(
				'Payment method not found.',
				'wcpos_payment_method_not_found',
				404
			),
			facts(),
			[
				'error',
				'pos_checkout.payment_refused_by_store {"reason":"Payment method not found."}',
				{
					code: 'PAYMENT213',
					showToast: true,
					toast: {
						title: 'pos_checkout.payment_refused_by_store {"reason":"Payment method not found."}',
					},
					context: {
						...base,
						serverCode: 'wcpos_payment_method_not_found',
						status: 404,
						error: 'Payment method not found.',
					},
				},
			],
		],
		[
			'a store refusal of a cash record with no status → status null',
			new RecordManualPaymentError('No.', 'wcpos_x', undefined),
			facts(),
			[
				'error',
				'pos_checkout.payment_refused_by_store {"reason":"No."}',
				{
					code: 'PAYMENT213',
					showToast: true,
					toast: { title: 'pos_checkout.payment_refused_by_store {"reason":"No."}' },
					context: { ...base, serverCode: 'wcpos_x', status: null, error: 'No.' },
				},
			],
		],
		// from use-tender-flow.test "a vetoed tender with message %p shows %s"
		...[
			[vetoed, vetoed],
			[null, 'pos_checkout.payment_vetoed'],
		].map(([message, expected]): [string, unknown, PressFacts, unknown[]] => [
			`veto with ${message === null ? 'null message' : 'message'} (PAYMENT213)`,
			commandError('order_changed', { message }),
			facts(),
			[
				'error',
				expected,
				{
					code: 'PAYMENT213',
					showToast: true,
					toast: { title: expected },
					context: { ...base, serverCode: 'vetoed' },
				},
			],
		]),
		[
			// from use-tender-flow.test "a plain Error thrown by the cash record still logs PAYMENT999"
			'a plain Error from the cash record → PAYMENT999',
			new Error('boom'),
			facts(),
			[
				'error',
				'pos_checkout.payment_not_recorded',
				{
					code: 'PAYMENT999',
					showToast: true,
					toast: { title: 'pos_checkout.payment_not_recorded', text2: '' },
					context: { ...base, error: 'boom' },
				},
			],
		],
		[
			'a plain Error with a live leg → PAYMENT999 with no toast key',
			new Error('boom'),
			facts({ liveLeg: () => true }),
			[
				'error',
				'pos_checkout.payment_not_recorded',
				{ code: 'PAYMENT999', showToast: true, context: { ...base, error: 'boom' } },
			],
		],
		[
			"pre-flight refused, no live leg → PAYMENT999 with text2 ''",
			commandError('preflight_failed'),
			facts({ sent: true }),
			[
				'error',
				'pos_checkout.payment_not_recorded',
				{
					code: 'PAYMENT999',
					showToast: true,
					toast: { title: 'pos_checkout.payment_not_recorded', text2: '' },
					context: { ...base, error: 'money_command_preflight_failed' },
				},
			],
		],
		[
			'pre-flight refused, live leg → PAYMENT201 with no toast key',
			commandError('preflight_failed'),
			facts({ sent: true, liveLeg: () => true }),
			[
				'error',
				'pos_checkout.payment_unanswered',
				{
					code: 'PAYMENT201',
					showToast: true,
					context: { ...base, error: 'money_command_preflight_failed' },
				},
			],
		],
		[
			// from use-tender-flow.test "a lost take with invalid fields names them on the PAYMENT201 log"
			'a lost take with invalid fields names them (POS-357)',
			Object.assign(new Error('Network Error'), { data: { params: { customer_id: 'bad' } } }),
			facts({ sent: true }),
			[
				'error',
				'pos_checkout.payment_unanswered',
				{
					code: 'PAYMENT201',
					showToast: true,
					context: { ...base, error: 'Network Error', invalidParams: 'customer_id' },
				},
			],
		],
		[
			// D2: the poster dropped the never-dispatched entry, so Try again has nothing to re-send.
			"a fresh command with no revision, no live leg → PAYMENT999 with text2 ''",
			commandError('revision_unavailable'),
			facts({ sent: true }),
			[
				'error',
				'pos_checkout.payment_not_recorded',
				{
					code: 'PAYMENT999',
					showToast: true,
					toast: { title: 'pos_checkout.payment_not_recorded', text2: '' },
					context: { ...base, error: 'money_command_revision_unavailable' },
				},
			],
		],
		[
			'a fresh command with no revision, live leg → PAYMENT201 with no toast key',
			commandError('revision_unavailable'),
			facts({ sent: true, liveLeg: () => true }),
			[
				'error',
				'pos_checkout.payment_unanswered',
				{
					code: 'PAYMENT201',
					showToast: true,
					context: { ...base, error: 'money_command_revision_unavailable' },
				},
			],
		],
		[
			'a re-sent command with no revision stays journaled → PAYMENT201',
			new MoneyCommandError('revision_unavailable', {
				id: 'command',
				sentAt: '2026-12-05T10:00:00.000Z',
				sentRevision: 'r1',
			} as never),
			facts({ sent: true }),
			[
				'error',
				'pos_checkout.payment_unanswered',
				{
					code: 'PAYMENT201',
					showToast: true,
					context: { ...base, error: 'money_command_revision_unavailable' },
				},
			],
		],
		[
			'a sent command the store definitively refused, no live leg → PAYMENT999',
			refusal(400, { code: 'wcpos_payment_declined', message: 'Declined' }),
			facts({ sent: true }),
			[
				'error',
				'pos_checkout.payment_not_recorded',
				{
					code: 'PAYMENT999',
					showToast: true,
					toast: { title: 'pos_checkout.payment_not_recorded', text2: '' },
					context: { ...base, error: '[object Object]' },
				},
			],
		],
	];
	it.each(rows)('%s', (_name, error, pressFacts, expected) => {
		expect(said(pressFailure(error, pressFacts, t))).toStrictEqual(expected);
	});

	it('reads the live leg only at the last rule, and once', () => {
		const liveLeg = jest.fn(() => false);
		pressFailure(new Error('x'), facts({ answered: true, liveLeg }), t);
		pressFailure(new Error('x'), facts({ savingProvenance: true, liveLeg }), t);
		pressFailure(new RecordManualPaymentError('No.', 'c', 400), facts({ liveLeg }), t);
		pressFailure(commandError('order_changed', { message: null }), facts({ liveLeg }), t);
		expect(liveLeg).not.toHaveBeenCalled();
		pressFailure(commandError('preflight_failed'), facts({ sent: true, liveLeg }), t);
		expect(liveLeg).toHaveBeenCalledTimes(1);
	});
});

describe('retryFailure: what the cashier reads when Try again throws', () => {
	const rows: [string, unknown, unknown[]][] = [
		[
			// from use-tender-flow.test "Try again reports a changed order as such"
			'Try again: order changed',
			commandError('order_changed'),
			[
				'info',
				'pos_checkout.order_changed_retry',
				{ showToast: true, context: { ...base, retry: 'order_changed' } },
			],
		],
		// from use-tender-flow.test "Try again on a veto with message %p shows %s"
		...[
			['There is not enough store credit.', 'There is not enough store credit.'],
			[null, 'pos_checkout.payment_vetoed'],
		].map(([message, expected]): [string, unknown, unknown[]] => [
			`veto ${JSON.stringify(message)}`,
			commandError('order_changed', { message }),
			['info', expected, { showToast: true, context: { ...base, retry: 'order_changed' } }],
		]),
		[
			// from use-tender-flow.test "Try again while the first send is still running … (POS-34W)"
			'in flight (POS-34W)',
			commandError('in_flight'),
			[
				'info',
				'pos_checkout.payment_still_sending',
				{ showToast: true, context: { ...base, retry: 'in_flight' } },
			],
		],
		[
			'a gateway attempt still in motion → "attempt unanswered", no code',
			refusal(409, {
				code: 'wcpos_payment_in_flight',
				message: 'In flight',
				data: { attempt_id: 'attempt-1' },
			}),
			[
				'warn',
				'pos_checkout.attempt_unanswered',
				{ showToast: true, context: { ...base, attemptId: 'attempt-1' } },
			],
		],
		[
			"a definitive refusal → PAYMENT212 under the store's sentence",
			refusal(400, { code: 'wcpos_payment_declined', message: 'Card declined' }),
			[
				'error',
				'Card declined',
				{
					code: 'PAYMENT212',
					showToast: true,
					toast: { title: 'Card declined' },
					context: { ...base, refusal: 'wcpos_payment_declined' },
				},
			],
		],
		[
			'a definitive refusal with no sentence → PAYMENT212 under its code',
			refusal(400, { code: 'wcpos_payment_declined' }),
			[
				'error',
				'wcpos_payment_declined',
				{
					code: 'PAYMENT212',
					showToast: true,
					toast: { title: 'wcpos_payment_declined' },
					context: { ...base, refusal: 'wcpos_payment_declined' },
				},
			],
		],
		[
			// from use-tender-flow.test "Try again refused for another reason is still reported as unanswered"
			'revision_unavailable → unanswered',
			commandError('revision_unavailable'),
			[
				'error',
				'pos_checkout.payment_unanswered',
				{
					code: 'PAYMENT201',
					showToast: true,
					context: { ...base, error: 'money_command_revision_unavailable' },
				},
			],
		],
		[
			// from use-tender-flow.test "Try again refused with invalid fields names them … (POS-357)"
			'invalid fields on the unanswered log, never their values',
			Object.assign(new Error('write-rejected'), {
				data: { params: { billing: 'Invalid email' } },
			}),
			[
				'error',
				'pos_checkout.payment_unanswered',
				{
					code: 'PAYMENT201',
					showToast: true,
					context: { ...base, error: 'write-rejected', invalidParams: 'billing' },
				},
			],
		],
	];
	it.each(rows)('%s', (_name, error, expected) => {
		const call = said(retryFailure(error, t));
		expect(call).toStrictEqual(expected);
		expect(JSON.stringify(call)).not.toContain('Invalid email');
	});
});

// C5-D3: a refusal is coded by the command Try again re-sent (query `refusedCommand`).
describe('retryFailure: a definitive refusal, by the re-sent command', () => {
	const invalid = refusal(409, {
		code: 'wcpos_invalid_transition',
		message: 'Payment transition is invalid.',
	});
	const held = (id: string) => id === 'leg-1';
	type Command = Parameters<typeof retryFailure>[2];
	const rows: [string, unknown, Command, unknown[]][] = [
		[
			"a close → CHECKOUT101 under the store's sentence",
			refusal(409, {
				code: 'wcpos_balance_outstanding',
				message: 'The order is not covered by its payments.',
			}),
			{ kind: 'close', target: null },
			[
				'error',
				'The order is not covered by its payments.',
				{
					code: 'CHECKOUT101',
					showToast: true,
					toast: { title: 'The order is not covered by its payments.' },
					context: { ...base, refusal: 'wcpos_balance_outstanding' },
				},
			],
		],
		[
			'a void of a payment still held → PAYMENT221, naming it as the press does',
			invalid,
			{ kind: 'void', target: 'leg-1' },
			[
				'error',
				'Payment transition is invalid.',
				{
					code: 'PAYMENT221',
					showToast: true,
					toast: { title: 'Payment transition is invalid.' },
					context: {
						...base,
						refusal: 'wcpos_invalid_transition',
						type: 'payment.void-refused',
						paymentId: 'leg-1',
						reason: 'leg-1: Payment transition is invalid.',
					},
				},
			],
		],
		[
			"a void of a payment that holds nothing → the store's sentence, no code",
			invalid,
			{ kind: 'void', target: 'leg-2' },
			[
				'warn',
				'Payment transition is invalid.',
				{
					showToast: true,
					context: { ...base, refusal: 'wcpos_invalid_transition', paymentId: 'leg-2' },
				},
			],
		],
		// C5: no code is true for every refusal of these; the store's sentence alone. Only a terminal
		// leg on this till that presents its own take's refusal makes Try again's line log-only.
		...[
			['cancel', 'leg-1', true],
			['intent', 'leg-1', true],
			['capture', 'leg-1', true],
			['intent', 'leg-own', false],
			['capture', 'leg-own', false],
		].map(([kind, target, showToast]): [string, unknown, Command, unknown[]] => [
			`a refused ${kind} ${target === 'leg-own' ? 'its leg presents' : 'no leg presents'} → the store's sentence, no code${showToast ? '' : ', no toast'}`,
			invalid,
			{ kind: kind as string, target: target as string },
			[
				'warn',
				'Payment transition is invalid.',
				{ showToast, context: { ...base, refusal: 'wcpos_invalid_transition' } },
			],
		]),
		[
			'a gateway submit → PAYMENT212',
			invalid,
			{ kind: 'submit', target: 'pos_email_invoice' },
			[
				'error',
				'Payment transition is invalid.',
				{
					code: 'PAYMENT212',
					showToast: true,
					toast: { title: 'Payment transition is invalid.' },
					context: { ...base, refusal: 'wcpos_invalid_transition' },
				},
			],
		],
		...[
			['already_corrected', 'orders.change_tender_already_corrected'],
			['something_new', 'This payment cannot be corrected.'],
		].map(([reason, sentence]): [string, unknown, Command, unknown[]] => [
			// The press's own decision (`correctionFailureMessage`): its sentence, no code.
			`a tender correction refused (${reason}) → its own sentence, no code`,
			refusal(422, {
				code: 'wcpos_payment_not_correctable',
				message: 'This payment cannot be corrected.',
				data: { reason },
			}),
			{ kind: 'correct', target: 'leg-1' },
			[
				'warn',
				sentence,
				{
					showToast: true,
					toast: { title: sentence },
					context: { ...base, refusal: 'wcpos_payment_not_correctable', paymentId: 'leg-1' },
				},
			],
		]),
		[
			// The press's judge threw it for a re-sent record: the press's own report.
			"a record the store refused → PAYMENT213 with the store's reason",
			new RecordManualPaymentError('Store credit is too low.', 'wcpos_store_credit', 409),
			{ kind: 'record', target: null },
			[
				'error',
				'pos_checkout.payment_refused_by_store {"reason":"Store credit is too low."}',
				{
					code: 'PAYMENT213',
					showToast: true,
					toast: {
						title: 'pos_checkout.payment_refused_by_store {"reason":"Store credit is too low."}',
					},
					context: {
						...base,
						serverCode: 'wcpos_store_credit',
						status: 409,
						error: 'Store credit is too low.',
					},
				},
			],
		],
	];
	const presents = (id: string) => id === 'leg-own';
	it.each(rows)('%s', (_name, error, command, expected) => {
		expect(said(retryFailure(error, t, command, held, presents))).toStrictEqual(expected);
	});
});

describe('recordFailure: what the cashier reads when a manual record fails', () => {
	const row = { id: 'payment-1', amount: '50.00' } as PaymentRow;
	type Failed = Parameters<typeof recordFailure>[0];
	const rows: [string, Failed, unknown, { code: string; context: object }][] = [
		[
			'provenance push refused the session → AUTH101',
			{ kind: 'failed', reason: 'provenance_save_failed' },
			new WriteDeferredError('m', 401),
			{
				code: 'AUTH101',
				context: {
					error: 'provenance_save_failed',
					cause: 'write-deferred (401) for mutation "m"',
				},
			},
		],
		[
			'no cause → CHECKOUT101, no cause key',
			{ kind: 'failed', reason: 'offline_unavailable' },
			undefined,
			{ code: 'CHECKOUT101', context: { error: 'offline_unavailable' } },
		],
		[
			"the command's own pre-flight cause → CHECKOUT101 with it",
			{ kind: 'failed', reason: 'preflight_failed', cause: commandError('preflight_failed') },
			undefined,
			{
				code: 'CHECKOUT101',
				context: { error: 'preflight_failed', cause: 'money_command_preflight_failed' },
			},
		],
		[
			'a provenance error wins over the outcome cause, a string kept as is',
			{ kind: 'failed', reason: 'preflight_failed', cause: new Error('ignored') },
			'stamp lost',
			{ code: 'CHECKOUT101', context: { error: 'preflight_failed', cause: 'stamp lost' } },
		],
	];
	it.each(rows)('%s', (_name, outcome, cause, { code, context }) => {
		expect(said(recordFailure(outcome, cause, 42, t), {})).toStrictEqual([
			'error',
			'Checkout failed',
			{ code, showToast: true, toast: { title: 'pos_cart.checkout_failed' }, context },
		]);
	});

	it('an unanswered record → PAYMENT201 naming the row, with no order base', () => {
		const outcome = { kind: 'unknown', row, reason: 'lost' } as const;
		expect(said(recordFailure(outcome, undefined, 42, t), {})).toStrictEqual([
			'error',
			'pos_checkout.payment_unanswered',
			{
				code: 'PAYMENT201',
				showToast: true,
				context: { orderId: 42, paymentId: 'payment-1', amount: '50.00', reason: 'lost' },
			},
		]);
	});
});

describe('closeFailure (PZ): what the cashier reads when a zero balance does not close', () => {
	type Closed = Parameters<typeof closeFailure>[0];
	const rows: [string, Closed, unknown[]][] = [
		[
			// from use-tender-flow.test "a zero-balance close answered in flight warns the same, never CHECKOUT101"
			'in flight → "attempt unanswered", no code',
			{ kind: 'unanswered', attemptId: 'attempt-9' },
			[
				'warn',
				'pos_checkout.attempt_unanswered',
				{ showToast: true, context: { ...base, attemptId: 'attempt-9' } },
			],
		],
		[
			// from use-tender-flow.test "a zero balance whose close is refused toasts the store sentence under CHECKOUT101"
			"refused → CHECKOUT101 under the store's sentence, naming its code",
			{
				kind: 'refused',
				code: 'wcpos_invalid_transition',
				message: 'Payment transition is invalid.',
			},
			[
				'error',
				'Payment transition is invalid.',
				{
					code: 'CHECKOUT101',
					showToast: true,
					toast: { title: 'Payment transition is invalid.' },
					context: { ...base, reason: 'wcpos_invalid_transition' },
				},
			],
		],
		[
			// from use-tender-flow.test "a zero balance offline is refused with CHECKOUT101 and writes nothing"
			'offline → CHECKOUT101 under "needs the store", no reason',
			{ kind: 'offline' },
			[
				'error',
				'pos_checkout.close_needs_connection',
				{
					code: 'CHECKOUT101',
					showToast: true,
					toast: { title: 'pos_checkout.close_needs_connection' },
					context: base,
				},
			],
		],
		...[
			['There is not enough store credit.', 'There is not enough store credit.'],
			[null, 'pos_checkout.payment_vetoed'],
		].map(([message, expected]): [string, Closed, unknown[]] => [
			`vetoed ${JSON.stringify(message)} → info, no code`,
			{ kind: 'order_changed', veto: { message } },
			['info', expected, { showToast: true, context: base }],
		]),
		[
			'order changed, no veto → info "order changed", no code',
			{ kind: 'order_changed' },
			['info', 'pos_checkout.order_changed_retry', { showToast: true, context: base }],
		],
		...[
			[{ balance: '5.00' }, '5.00'],
			[null, ''],
		].map(([order, balance]): [string, Closed, unknown[]] => [
			`balance outstanding (${balance || 'no summary'}) → info naming what is due`,
			{ kind: 'outstanding', order: order as never },
			[
				'info',
				`pos_checkout.close_balance_outstanding ${JSON.stringify({ balance })}`,
				{ showToast: true, context: base },
			],
		]),
	];
	it.each(rows)('%s', (_name, closed, expected) => {
		expect(said(closeFailure(closed, t))).toStrictEqual(expected);
	});
});

describe('gatewayRefusal (PG, I): a gateway submit or Cancel invoice the store refused', () => {
	const refused = { kind: 'refused' as const, code: 'wcpos_provider_error', message: 'No mail.' };
	const rows: [string, Parameters<typeof gatewayRefusal>, unknown[]][] = [
		[
			// from use-tender-flow.test "the gateway's own refusal is the toast; nothing is completed"
			"submit, the gateway's own refusal → PAYMENT212 under its sentence",
			[{ ...refused, provider: true }, 'submit'],
			[
				'error',
				'No mail.',
				{
					code: 'PAYMENT212',
					showToast: true,
					toast: { title: 'No mail.' },
					context: { ...base, refusal: 'wcpos_provider_error' },
				},
			],
		],
		[
			"submit, a contract refusal → PAYMENT212 with the code's summary, no toast key",
			[{ ...refused, code: 'wcpos_invalid_transition', provider: false }, 'submit'],
			[
				'error',
				'No mail.',
				{
					code: 'PAYMENT212',
					showToast: true,
					context: { ...base, refusal: 'wcpos_invalid_transition' },
				},
			],
		],
		[
			// from use-tender-flow.test "a cancel the store refused says its sentence with no code, never PAYMENT212"
			"cancel → the store's sentence, no code",
			[{ ...refused, code: 'wcpos_invalid_transition' }, 'cancel'],
			[
				'warn',
				'No mail.',
				{ showToast: true, context: { ...base, refusal: 'wcpos_invalid_transition' } },
			],
		],
	];
	it.each(rows)('%s', (_name, args, expected) => {
		expect(said(gatewayRefusal(...args))).toStrictEqual(expected);
	});
});

describe('invoiceCancelled (I): a Cancel invoice that did not cancel it', () => {
	it('answered, the order not open again → the invoice stands, no code', () => {
		// from use-tender-flow.test "a cancel answered with the order not open again says the invoice stands"
		expect(said(invoiceCancelled({ order: { status: 'completed' } }, t))).toStrictEqual([
			'warn',
			'pos_checkout.invoice_not_cancelled',
			{ showToast: true, context: { ...base, status: 'completed' } },
		]);
	});

	it.each([
		[new Error('down'), 'down'],
		['plain', 'plain'],
	])('thrown (%p) → PAYMENT999 "could not be cancelled"', (thrown, error) => {
		expect(said(invoiceCancelled({ thrown }, t))).toStrictEqual([
			'error',
			'pos_checkout.invoice_cancel_failed',
			{ code: 'PAYMENT999', showToast: true, context: { ...base, error } },
		]);
	});
});

describe('clearFailure (C): a clear that did not clear the attempt, never a code', () => {
	const rows: [string, Parameters<typeof clearFailure>[0], string, object][] = [
		[
			// from use-tender-flow.test "clearAttempt the store will not do yet warns attempt_not_cleared, no code"
			'refused as an invalid transition → "not cleared yet"',
			{ kind: 'refused', code: 'wcpos_invalid_transition', message: 'Not yet.' },
			'pos_checkout.attempt_not_cleared',
			{ refusal: 'wcpos_invalid_transition' },
		],
		[
			"refused for another reason → the store's sentence",
			{ kind: 'refused', code: 'wcpos_attempt_unknown', message: 'No such attempt.' },
			'No such attempt.',
			{ refusal: 'wcpos_attempt_unknown' },
		],
		[
			// from use-tender-flow.test "clearAttempt with no answer warns that the clear is unanswered, no code"
			'thrown → "the clear is unanswered"',
			{ thrown: Object.assign(new Error('down'), { response: { status: 503 } }) },
			'pos_checkout.attempt_clear_unanswered',
			{ error: 'down' },
		],
	];
	it.each(rows)('%s', (_name, failure, message, context) => {
		expect(said(clearFailure(failure, t))).toStrictEqual([
			'warn',
			message,
			{ showToast: true, context: { ...base, ...context } },
		]);
	});
});

describe('sayMoneyReport', () => {
	it('adds no code or toast key the report does not carry', () => {
		expect(said({ level: 'info', message: 'm' }, { a: 1 })).toStrictEqual([
			'info',
			'm',
			{ showToast: true, context: { a: 1 } },
		]);
	});

	it('attemptUnanswered: a warning naming the attempt, no code', () => {
		expect(said(attemptUnanswered('attempt-1', t))).toStrictEqual([
			'warn',
			'pos_checkout.attempt_unanswered',
			{ showToast: true, context: { ...base, attemptId: 'attempt-1' } },
		]);
	});
});
