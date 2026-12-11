import { LEDGER_META_KEY, LEDGER_SCHEMA, toMinor } from '@wcpos/order-math';

import { baselineContains } from '../../src/register-session/baseline';
import { deriveDrawerTerms, deriveExpected } from '../../src/register-session/expected';

/**
 * Live check on dev-pro, 2026-12-10 (orders 371540–371549): float 100, cash sales 9 + 9 + 18,
 * three voided $9 cash legs, a $55 `pos_card` leg taken through the Store checkout tab (no
 * `session_id`), and a $1 manual refund allocated to that card leg, stamped with the session.
 * The store's closure: expected cash 136, cash refunds 0, card -1. The till said 137.
 */
const SESSION = '0f02d01c-288d-4600-ad64-9fb0d1bf33f9';
const CARD_LEG = 'b26e54bf-f02e-4f63-a997-05b3883c8fb5';
const REFUND = 371544;

type Leg = {
	id: string;
	session_id: string | null;
	kind: string;
	method_id: string;
	status: string;
	amount: string;
	refunded_amount: string;
	refunds?: { id: number; amount: string; status: string }[];
};
const cash = (id: string, amount: string, status = 'captured'): Leg => ({
	id,
	session_id: SESSION,
	kind: 'cash',
	method_id: 'pos_cash',
	status,
	amount,
	refunded_amount: '0.00',
});
const card = (sessionId: string | null, refunded = '0.00'): Leg => ({
	id: CARD_LEG,
	session_id: sessionId,
	kind: 'card',
	method_id: 'pos_card',
	status: 'captured',
	amount: '55.00',
	refunded_amount: refunded,
});
const allocated = (leg: Leg): Leg => ({
	...leg,
	refunded_amount: '1.00',
	refunds: [{ id: REFUND, amount: '1.00', status: 'succeeded' }],
});

function scenario({
	orders,
	refunded = true,
	inSnapshot,
	serverExpected,
	serverCashRefunds = { amount: '0.0000', count: 0 },
}: {
	/** Each order's ledger rows, by order id. */
	orders: Record<number, Leg[]>;
	/** Whether the $1 refund record exists. */
	refunded?: boolean;
	/** Whether the store's snapshot already counts the refund. */
	inSnapshot: boolean;
	/** The store's expected totals by tender, as its snapshot serves them. */
	serverExpected: Record<string, string>;
	serverCashRefunds?: { amount: string; count: number };
}) {
	const records = Object.entries(orders).map(([id, legs]) => ({
		uuid: `order-${id}`,
		payload: {
			id: Number(id),
			meta_data: [{ key: LEDGER_META_KEY, value: { schema: LEDGER_SCHEMA, payments: legs } }],
		},
	}));
	const refundRecords = refunded
		? [
				{
					id: REFUND,
					parent_id: 371543,
					amount: '1.00',
					date_created_gmt: '2026-12-10T22:52:46',
					meta_data: [{ key: '_wcpos_session', value: SESSION }],
				},
			]
		: [];
	// The store lists only captured legs stamped with this session (Session_Figures::legs).
	const ledgerRowIds = Object.values(orders)
		.flat()
		.filter((leg) => leg.session_id === SESSION && leg.status === 'captured')
		.map((leg) => leg.id);
	const session = {
		id: SESSION,
		counted_float: '100.0000',
		server_expected_at: '2026-12-10T23:05:00',
		server_expected: serverExpected,
		server_terms: {
			float: '100.0000',
			cash_sales: { amount: '36.0000', count: 3 },
			cash_refunds: serverCashRefunds,
			no_sales: 0,
			voids: 0,
		},
		server_movement_ids: [],
		server_ledger_row_ids: ledgerRowIds,
		server_ledger_rows: ledgerRowIds.map((id) => ({ id, status: 'captured' })),
		server_refund_ids: refunded && inSnapshot ? [REFUND] : [],
	};
	const refundSources = refundRecords.map((row) => ({ remoteId: row.id, payload: row }));
	const baselineHas = baselineContains(
		records as never,
		refundSources as never,
		[],
		session as never
	)!;
	const input = {
		session,
		movements: [],
		ledgerRowsBySession: records.flatMap((record) =>
			record.payload.meta_data[0].value.payments.map((row) => ({ ...row, order: record.uuid }))
		),
		refundRecords: refundRecords as never,
	};
	const terms = deriveDrawerTerms(input, baselineHas);
	const sum =
		toMinor(terms.float, 4) +
		toMinor(terms.cashSales.amount, 4) -
		toMinor(terms.cashRefunds.amount, 4) +
		toMinor(terms.cashCorrections, 4);
	expect(sum).toBe(toMinor(terms.expected, 4));
	return { expected: deriveExpected(input, baselineHas), terms };
}

const cashOrders = (card: Leg): Record<number, Leg[]> => ({
	371540: [cash('270d4fb4', '9.00'), cash('94c0769c', '9.00')],
	371541: [cash('9f0907e4', '9.00', 'voided')],
	371542: [cash('53b24541', '9.00', 'voided')],
	371543: [card],
	371545: [cash('6bc7ea87', '18.00')],
	371549: [cash('476b0472', '9.00', 'voided')],
});

// The store's closure for the dev-pro session: cash 136, the card refund on the card tender.
const STORE = { cash: '136.0000', pos_card: '-1.0000' };

describe('a refund allocated to a leg outside the session', () => {
	it.each([true, false])(
		'the dev-pro rows: a card refund on a Store-checkout leg is a card refund (in snapshot: %s)',
		(inSnapshot) => {
			const { expected, terms } = scenario({
				orders: cashOrders(allocated(card(null))),
				inSnapshot,
				// Before the refund reaches the snapshot, the store has no card figure yet.
				serverExpected: inSnapshot ? STORE : { cash: '136.0000' },
			});
			expect(expected).toEqual(STORE);
			expect(terms.cashRefunds).toEqual({ amount: '0.0000', count: 0 });
		}
	);

	it("a card refund on another session's leg is a card refund", () => {
		const { expected } = scenario({
			orders: cashOrders(allocated(card('yesterday'))),
			inSnapshot: true,
			serverExpected: STORE,
		});
		expect(expected).toEqual(STORE);
	});

	it('a card refund on a leg that carries the session nets off its card sale', () => {
		const withSale = { cash: '136.0000', pos_card: '54.0000' };
		const { expected } = scenario({
			orders: cashOrders(allocated(card(SESSION))),
			inSnapshot: true,
			serverExpected: withSale,
		});
		expect(expected).toEqual(withSale);
	});

	it.each([true, false])(
		'a refund on a session cash leg is a cash refund (in snapshot: %s)',
		(inSnapshot) => {
			const orders = cashOrders(card(null));
			orders[371545] = [allocated(cash('6bc7ea87', '18.00'))];
			const { expected, terms } = scenario({
				orders,
				inSnapshot,
				serverExpected: { cash: inSnapshot ? '135.0000' : '136.0000' },
				serverCashRefunds: inSnapshot
					? { amount: '1.0000', count: 1 }
					: { amount: '0.0000', count: 0 },
			});
			expect(expected).toEqual({ cash: '135.0000' });
			expect(terms.cashRefunds).toEqual({ amount: '1.0000', count: 1 });
		}
	);

	it.each([true, false])(
		'a refund with no allocation is a cash refund (in snapshot: %s)',
		(inSnapshot) => {
			const { expected, terms } = scenario({
				orders: cashOrders(card(null)),
				inSnapshot,
				serverExpected: { cash: inSnapshot ? '135.0000' : '136.0000' },
				serverCashRefunds: inSnapshot
					? { amount: '1.0000', count: 1 }
					: { amount: '0.0000', count: 0 },
			});
			expect(expected).toEqual({ cash: '135.0000' });
			expect(terms.cashRefunds).toEqual({ amount: '1.0000', count: 1 });
		}
	);

	it('a Store-checkout card leg with no refund has no effect', () => {
		const { expected, terms } = scenario({
			orders: cashOrders(card(null)),
			refunded: false,
			inSnapshot: false,
			serverExpected: { cash: '136.0000' },
		});
		expect(expected).toEqual({ cash: '136.0000' });
		expect(terms.cashRefunds).toEqual({ amount: '0.0000', count: 0 });
	});
});
