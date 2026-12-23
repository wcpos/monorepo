/**
 * One read of an order's payments: the derived view, the ledger rows, and the legs that took money.
 */

import { derive } from './derive';
import { readLedger, withLedger } from './ledger';
import { readOfflineManualLeg, readOrderPayments, takenLegs } from './order-payments';

import type { PaymentMethodDescriptor, PaymentRow } from './types';

function row(overrides: Partial<PaymentRow> = {}): PaymentRow {
	// prettier-ignore
	return {
		id: 'orig', source: 'app', order_id: 12, method_id: 'pos_cash', provider: null,
		kind: 'cash', capture_mode: 'manual', transport: null, recorded_offline: false,
		amount: '10.00', currency: 'USD', tendered: '10.00', change: '0.00', tip: null,
		status: 'captured', failure_reason: null, refunded_amount: '0.00', refunds: [],
		provider_refs: {}, receipt: {}, cashier_id: 1, store_id: null,
		created_at_gmt: '2026-11-01T00:00:00Z', captured_at_gmt: '2026-11-01T00:00:00Z',
		updated_at_gmt: '2026-11-01T00:00:00Z', ...overrides,
	};
}

function descriptor(id: string, orderStatus: string): PaymentMethodDescriptor {
	return {
		schema: 1,
		id,
		title: id,
		kind: 'card',
		pos_enabled: true,
		order: 0,
		capture: { mode: 'manual', provider: null, hardware: null, webview_available: false },
		capabilities: {
			amount: { partial: true },
			change: false,
			refunds: { via: 'manual', partial: true },
			tips: 'none',
			offline: 'record',
			void: true,
		},
		defaults: { order_status: orderStatus, rounding: null, open_drawer: false },
		provider_data: {},
	};
}

describe('readOrderPayments', () => {
	it('reads an order with no ledger as unpaid', () => {
		const payments = readOrderPayments({ total: '25.00', meta_data: [] });

		expect(payments.rows).toEqual([]);
		expect(payments.taken).toEqual([]);
		expect(payments.balance).toBe('25.00');
		expect(payments.paid).toBe('0.00');
		expect(payments.balanceMinor).toBe(2500);
		expect(payments.paidMinor).toBe(0);
	});

	it('takes only the correction when a cash leg was corrected to card (#3647)', () => {
		const original = row();
		const minus = row({
			id: 'rminus',
			amount: '-10.00',
			tendered: '-10.00',
			entry: 'tender_correction',
			reverses: 'orig',
		});
		const plus = row({
			id: 'rplus',
			method_id: 'pos_card',
			kind: 'card',
			entry: 'tender_correction',
			corrects: 'orig',
		});
		const ledger = [original, minus, plus];

		const payments = readOrderPayments({ total: '10.00', meta_data: withLedger([], ledger) });

		expect(payments.rows).toEqual(ledger);
		expect(payments.taken).toEqual([plus]);
		expect(payments.paid).toBe(derive('10.00', ledger, []).paid);
		expect(payments.paidMinor).toBe(1000);
		expect(payments.balanceMinor).toBe(0);
	});

	it('takes an offline device authorization, which is not paid (ADR 0040 D6)', () => {
		const authorization = row({
			id: 'auth',
			method_id: 'stripe_terminal',
			kind: 'card',
			capture_mode: 'device',
			recorded_offline: true,
			status: 'authorized',
		});

		const payments = readOrderPayments({
			total: '10.00',
			meta_data: withLedger([], [authorization]),
		});

		expect(payments.taken).toEqual([authorization]);
		expect(payments.paid).toBe('0.00');
		expect(payments.balanceMinor).toBe(1000);
	});

	it('reads status from the methods and minor units at the given precision', () => {
		const methods = [descriptor('pos_card', 'processing')];
		const card = (amount: string) =>
			row({ method_id: 'pos_card', kind: 'card', amount, tendered: null });

		const partial = readOrderPayments(
			{ total: 1000, meta_data: withLedger([], [card('400')]) },
			{ dp: 0, methods }
		);
		expect(partial.status).toBe('pos-partial');
		expect(partial.paidMinor).toBe(400);
		expect(partial.balanceMinor).toBe(600);

		const full = readOrderPayments(
			{ total: 1000, meta_data: withLedger([], [card('1000')]) },
			{ dp: 0, methods }
		);
		expect(full.status).toBe('processing');
		expect(full.paid).toBe('1000');
		expect(full.balanceMinor).toBe(0);
	});
});

describe('takenLegs', () => {
	const shapes: [string, PaymentRow[] | null][] = [
		['no ledger', null],
		['one leg', [row()]],
		[
			'a split',
			[
				row({ amount: '4.00', tendered: '5.00' }),
				row({ id: 'card', method_id: 'pos_card', kind: 'card', amount: '6.00', tendered: null }),
			],
		],
		[
			'a corrected leg',
			[
				row(),
				row({
					id: 'rminus',
					amount: '-10.00',
					tendered: '-10.00',
					entry: 'tender_correction',
					reverses: 'orig',
				}),
				row({
					id: 'rplus',
					method_id: 'pos_card',
					kind: 'card',
					entry: 'tender_correction',
					corrects: 'orig',
				}),
			],
		],
	];

	it.each(shapes)('is the legs readOrderPayments takes (%s)', (_, ledger) => {
		const meta_data = ledger ? withLedger([], ledger) : [];

		expect(takenLegs(readLedger(meta_data))).toEqual(
			readOrderPayments({ total: '10.00', meta_data }).taken
		);
	});
});

describe('readOfflineManualLeg', () => {
	const offline = row({ id: 'cash', recorded_offline: true });
	const read = (rows: PaymentRow[]) => readOfflineManualLeg(withLedger([], rows));

	it('is taken while manual money captured offline stands', () => {
		expect(read([offline])).toBe('taken');
		expect(read([row({ id: 'cheque', kind: 'other', recorded_offline: true })])).toBe('taken');
	});

	it('is revoked once every offline manual leg is voided, refused or reversed', () => {
		expect(read([{ ...offline, status: 'voided' }])).toBe('revoked');
		expect(read([{ ...offline, status: 'failed' }])).toBe('revoked');
		expect(read([offline, row({ id: 'minus', amount: '-10.00', reverses: 'cash' })])).toBe(
			'revoked'
		);
	});

	it('is none without offline manual money', () => {
		expect(readOfflineManualLeg([])).toBeNull();
		expect(read([row()])).toBeNull();
		const authorization = { ...offline, capture_mode: 'device', status: 'authorized' } as const;
		expect(read([authorization])).toBeNull();
	});
});
