/**
 * The payments vocabulary is canonical in Free (`tests/includes/Payments/vocabulary/`), where
 * PHPUnit pins the PHP constants to it. This pins the app to the same file, through each
 * module's interface: `scripts/free-contracts.mjs pull` refreshes the copy, and a vocabulary
 * change in Free turns this red here until the app agrees.
 */
import {
	isCompletingStatus,
	KNOWN_CAPTURE_MODES,
	KNOWN_KINDS,
	KNOWN_PAYMENT_STATUSES,
} from '@wcpos/order-math';
import {
	isDefinitiveMoneyRefusal,
	moneyRefusalOf,
	PUSHABLE_ORDER_STATUSES,
	SERVER_OWNED_ORDER_FIELDS,
	SERVER_OWNED_ORDER_META_KEYS,
} from '@wcpos/sync-core';

import vocabulary from '../../../../../../sync-core/contracts/payments-vocabulary/payments-vocabulary.json';
import { awaitsStoredStatus, isSaleComplete, isSettledOrderStatus } from './sale-completion';

const { payment, order, money_commands, server_owned_order } = vocabulary;

describe('the payments vocabulary (Free is canonical)', () => {
	it.each(order.never_settled)('never settles %s, stored or not, and never waits on it', (s) => {
		expect(isSettledOrderStatus(s, s)).toBe(false);
		expect(isSettledOrderStatus(s, null)).toBe(false);
		expect(awaitsStoredStatus(s)).toBe(false);
	});

	it.each(order.never_settled)('a replay or a pay-page snapshot at %s never completes', (s) => {
		const payload = { status: s, meta_data: [] } as never;
		expect(isSaleComplete({ source: 'replay', settledOrderStatus: s }, 2, payload)).toBe(false);
		expect(
			isSaleComplete({ source: 'gateway-snapshot', snapshot: payload, settledOrderStatus: s }, 2)
		).toBe(false);
	});

	it('an order status completes the sale exactly when it is not in progress', () => {
		const known = new Set([
			...order.in_progress,
			...order.pushable,
			...order.never_settled,
			'processing',
			'completed',
		]);
		for (const status of known)
			expect([status, isCompletingStatus(status)]).toEqual([
				status,
				!order.in_progress.includes(status),
			]);
	});

	it('the till pushes exactly the statuses the store accepts', () => {
		expect([...PUSHABLE_ORDER_STATUSES]).toEqual(order.pushable);
	});

	it('payment kinds and statuses are the ledger’s', () => {
		expect([...KNOWN_KINDS]).toEqual(payment.kinds);
		expect([...KNOWN_PAYMENT_STATUSES]).toEqual(payment.statuses);
	});

	it('every core capture mode is known (Pro extends the set)', () => {
		expect(KNOWN_CAPTURE_MODES).toEqual(expect.arrayContaining(payment.core_capture_modes));
	});

	it.each(money_commands.resendable_codes)('a 4xx %s is re-sent, never settled', (code) => {
		const refusal = moneyRefusalOf({ response: { status: 409, data: { code, message: 'm' } } });
		expect(refusal?.code).toBe(code);
		expect(isDefinitiveMoneyRefusal(refusal)).toBe(false);
	});

	// The till's meta list also holds server-derived keys outside the money set (the sale day,
	// the awaiting-customer stamp), so it contains the store's money keys rather than equals them.
	it('the till strips the order fields and every meta key the store owns', () => {
		expect([...SERVER_OWNED_ORDER_FIELDS].sort()).toEqual([...server_owned_order.fields].sort());
		expect(SERVER_OWNED_ORDER_META_KEYS).toEqual(
			expect.arrayContaining(server_owned_order.meta_keys)
		);
	});
});
