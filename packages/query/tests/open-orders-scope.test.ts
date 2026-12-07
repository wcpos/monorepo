import { type PaymentRow, withAwaitingCustomer, withLedger } from '@wcpos/order-math';

import { isSentAwayFromTill } from '../src/open-orders-scope';

const stamped = withAwaitingCustomer([], {
	method_id: 'wcpos_email_invoice',
	attempt_id: 'invoice-1',
	destination: 'a@b.c',
	sent_at_gmt: '2026-12-05T10:00:00Z',
	cashier_id: 8,
});
const withRow = (status: PaymentRow['status']) =>
	withLedger(stamped, [
		{ id: 'leg-1', method_id: 'terminal', status, amount: '10.00', tendered: null },
	] as PaymentRow[]);

it.each([
	['Q1', 'pending plus an active stamp', 'pending', stamped, true],
	['Q2', 'pos-open plus a stamp (sent again, reopened)', 'pos-open', stamped, false],
	['Q3', 'pending, no stamp (terminal in motion)', 'pending', [], false],
	['Q4', 'pending plus a stamp plus a pending ledger row', 'pending', withRow('pending'), false],
	['Q5', 'pending plus a stamp plus a captured ledger row', 'pending', withRow('captured'), false],
	['Q6', 'on-hold plus a stamp', 'on-hold', stamped, false],
])('%s: %s', (_id, _name, status, meta_data, expected) => {
	expect(isSentAwayFromTill({ status, meta_data })).toBe(expected);
});
