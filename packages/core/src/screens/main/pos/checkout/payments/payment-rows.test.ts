import type { PaymentRow } from '@wcpos/order-math';

import { SAID_ROWS_KEPT, sayPaymentRecorded, sayPaymentVoided } from './payment-rows';

const mockInfo = jest.fn();
jest.mock('@wcpos/utils/logger', () => ({
	getLogger: () => ({ info: (...args: unknown[]) => mockInfo(...args) }),
}));

const row = (id: string) =>
	({ id, amount: '9.00', method_id: 'pos_cash', status: 'captured' }) as PaymentRow;
const facts = { actor: { id: '7', name: 'Pat' }, orderContext: { orderId: 42, orderUUID: 'o' } };
const types = () =>
	mockInfo.mock.calls.map(([, options]) => [options.context.type, options.context.paymentId]);

beforeEach(() => mockInfo.mockClear());

// CodeRabbit and Codex on #4164: the reconnect recovery can settle a record the press still holds
// (a retry between attempts, or a late 2xx after the claim lapsed). Whichever lands it first says
// it; the other is the same payment, never a second row ("×2" in Logs).
it('a record the store took is one payment.recorded row, whichever sender says it first', () => {
	sayPaymentRecorded(row('p1'), 'online', facts);
	sayPaymentRecorded(row('p1'), 'online', facts);
	sayPaymentRecorded(row('p2'), 'online', facts);
	expect(types()).toEqual([
		['payment.recorded', 'p1'],
		['payment.recorded', 'p2'],
	]);
});

// Codex on #4164: a void the recovery replayed after the tender's claim lapsed is landed by both.
it('a void the store applied is one payment.voided row, whichever sender says it first', () => {
	sayPaymentVoided(row('v1'), facts);
	sayPaymentVoided(row('v1'), facts);
	expect(types()).toEqual([['payment.voided', 'v1']]);
});

it('an offline record keeps its own row beside the answer that later lands it', () => {
	sayPaymentRecorded(row('p3'), 'offline', facts);
	sayPaymentRecorded(row('p3'), 'online', facts);
	expect(types()).toEqual([
		['payment.recorded-offline', 'p3'],
		['payment.recorded', 'p3'],
	]);
});

// Greptile on #4164: the race spans one claim lease (30 s), so only the newest rows are kept.
it('keeps only the newest SAID_ROWS_KEPT rows: the oldest can be said again', () => {
	for (let n = 0; n <= SAID_ROWS_KEPT; n++) sayPaymentVoided(row(`old-${n}`), facts);
	mockInfo.mockClear();
	sayPaymentVoided(row('old-0'), facts);
	sayPaymentVoided(row(`old-${SAID_ROWS_KEPT}`), facts);
	expect(types()).toEqual([['payment.voided', 'old-0']]);
});
