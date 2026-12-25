import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';

import type { StoreDatabase, UserDatabase } from '@wcpos/database';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';
import { registerSessionsLiteral } from '@wcpos/database/collections/schemas/register-sessions';
import { cashMovementsLiteral } from '@wcpos/database/collections/schemas/cash-movements';
import { readClosure, readRegister } from '@wcpos/query/register-session';

import {
	backToSelling,
	closeSession,
	findOpenSession,
	openSession,
	recordMovement,
	refreshClosureRow,
	setClosureReceiptSnapshot,
	voidMovement,
	writeClosure,
} from '../../src/register-session/session-store';
import { remintRegister } from '../../src/register-session/register-document';

addRxPlugin(RxDBLocalDocumentsPlugin);
let db: StoreDatabase;
let userDB: UserDatabase;
beforeEach(async () => {
	db = await createRxDatabase({
		name: `closure${Math.random().toString(36).slice(2)}`,
		storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }),
		multiInstance: false,
	});
	userDB = await createRxDatabase({
		name: `user${Math.random().toString(36).slice(2)}`,
		storage: getRxStorageMemory(),
		localDocuments: true,
		multiInstance: false,
	});
	await db.addCollections({
		closures: { schema: closuresLiteral, autoMigrate: false },
		register_sessions: { schema: registerSessionsLiteral, autoMigrate: false },
		cash_movements: { schema: cashMovementsLiteral, autoMigrate: false },
	});
	await remintRegister(userDB);
});
afterEach(async () => {
	await db.remove();
	await userDB.remove();
});
async function seed() {
	let session = await openSession(db, {
		registerId: 'register',
		expectedFloat: '100',
		countedFloat: '100',
		openedBy: 7,
		businessDay: { year: 2026, month: 9, day: 16 },
	});
	for (const [type, amount] of [
		['paid_in', '20'],
		['paid_out', '5'],
		['paid_out', '7'],
	] as const) {
		const row = await recordMovement(db, {
			sessionId: session.id,
			type,
			amount,
			reason: '',
			actor: 7,
		});
		if (amount === '7') await voidMovement(db, row.id, 7);
	}
	session = await closeSession(db, session.id, {
		counted: { cash: '150' },
		closedBy: 7,
	});
	const orders = [
		{
			uuid: 'order',
			local: { dirty: true },
			payload: {
				meta_data: [
					{ key: '_wcpos_session', value: session.id },
					{ key: '_wcpos_completions', value: [{ session: session.id }] },
					{ key: '_wcpos_sale_counter', value: '8' },
					{ key: '_pos_user', value: '7' },
					{
						key: '_wcpos_payments',
						value: {
							schema: 1,
							payments: [
								{
									id: 'cash',
									session_id: session.id,
									kind: 'cash',
									method_id: 'cash',
									status: 'captured',
									amount: '50',
									refunded_amount: '10',
								},
								{
									id: 'card',
									session_id: session.id,
									kind: 'card',
									method_id: 'card',
									status: 'captured',
									amount: '30',
									refunded_amount: '0',
								},
								{
									id: 'other-session',
									session_id: 'other',
									kind: 'cash',
									method_id: 'cash',
									status: 'captured',
									amount: '99',
									refunded_amount: '0',
								},
							],
						},
					},
				],
				line_items: [{ total: '50', taxes: [{ id: 1, total: '10' }] }],
				shipping_lines: [{ total: '10', taxes: [{ id: 1, total: '2' }] }],
				tax_lines: [{ rate_id: 1, rate_percent: 20, tax_total: '10', shipping_tax_total: '2' }],
			},
		},
	];
	return {
		storeDB: db,
		userDB,
		siteUuid: 'site',
		session,
		counted: '150',
		otherTenders: {},
		movements: await db.cash_movements.find().exec(),
		orders,
	};
}
it('freezes the count figures and breakdowns; retries reuse one number and one period increment', async () => {
	const input = await seed();
	const [row, repeated] = await Promise.all([writeClosure(input), writeClosure(input)]);
	expect(repeated.id).toBe(row.id);
	expect(row.toJSON()).toMatchObject({
		number: 1,
		till_expected: { cash: '155.0000', card: '30.0000' },
		variance: { cash: '-5.0000' },
		period_sales_total: '80.0000',
		period_refunds_total: '10.0000',
		perpetual_sales_total: '80.0000',
		perpetual_refunds_total: '10.0000',
		unsynced_count: 5,
		// A reversal carries amount '0', so the unsynced total no longer counts the voided
		// paid-in twice (its own 7 plus the reversal's 7); the voided row still counts once.
		unsynced_total: '102.0000',
		first_sale_counter: 8,
		last_sale_counter: 8,
		sync_status: 'pending',
		breakdowns: {
			opening_float: { expected: '100', counted: '100', variance: '0.0000' },
			transaction_count: 1,
			refund_count: 1,
			cashiers: [{ id: 7, name: '7' }],
			payment_methods: {
				cash: { sales: '50.0000', refunds: '10.0000' },
				card: { sales: '30.0000', refunds: '0.0000' },
			},
			tax_rates: { '1': { net: '60.0000', tax: '12.0000', gross: '72.0000' } },
		},
	});
	expect((await writeClosure(input)).number).toBe(1);
	expect((await readRegister(userDB))?.sites.site.registers?.register).toMatchObject({
		last_closure_number: 1,
		perpetual_sales_total: '80.0000',
		perpetual_refunds_total: '10.0000',
	});
});
// Using every captured-leg order for sale facts double-counts them across sessions.
it.each(['latest completion', 'latest captured timestamp', 'last untimestamped capture'])(
	'attributes split-sale facts once using the %s, while keeping money per leg',
	async (attribution) => {
		const input = await seed();
		const sessionA = input.session;
		const opened = await openSession(db, {
			registerId: 'register',
			expectedFloat: '0',
			countedFloat: '0',
			openedBy: 7,
			businessDay: { year: 2026, month: 9, day: 17 },
		});
		const sessionB = await closeSession(db, opened.id, { counted: { cash: '60' } });
		const captured = (id: string, session_id: string, created_at_gmt?: string) => ({
			id,
			session_id,
			created_at_gmt,
			kind: 'cash',
			method_id: 'cash',
			status: 'captured',
			amount: '60',
			refunded_amount: '0',
		});
		const payments =
			attribution === 'last untimestamped capture'
				? [captured('a', sessionA.id), captured('b', sessionB.id)]
				: [
						captured('b', sessionB.id, '2026-09-17T10:00:00Z'),
						captured(
							'a',
							sessionA.id,
							attribution === 'latest completion' ? '2026-09-18T10:00:00Z' : '2026-09-16T10:00:00Z'
						),
					];
		const orders = [
			{
				uuid: 'split-sale',
				payload: {
					status: 'completed',
					meta_data: [
						{ key: '_wcpos_session', value: sessionA.id },
						{
							key: '_wcpos_completions',
							value:
								attribution === 'latest completion'
									? [{ session: sessionA.id }, { session: sessionB.id }]
									: [],
						},
						{
							key: '_wcpos_payments',
							value: {
								schema: 1,
								payments: [
									...payments,
									{ ...captured('failed', sessionA.id, '2026-09-19T10:00:00Z'), status: 'failed' },
								],
							},
						},
					],
					discount_total: '5',
					discount_tax: '1',
					coupon_lines: [{ code: 'SAVE' }],
					line_items: [{ quantity: 2, total: '100', taxes: [{ id: 1, total: '20' }] }],
					tax_lines: [{ rate_id: 1, label: 'VAT', rate_percent: 20, tax_total: '20' }],
				},
			},
		];
		const closureA = await writeClosure({ ...input, orders, movements: [] });
		const closureB = await writeClosure({ ...input, session: sessionB, orders, movements: [] });
		for (const closure of [closureA, closureB]) {
			expect(closure.period_sales_total).toBe('60.0000');
			expect(closure.breakdowns.payment_methods).toMatchObject({ cash: { sales: '60.0000' } });
		}
		expect(closureA.breakdowns.transaction_count).toBe(attribution === 'latest completion' ? 1 : 0);
		expect(closureB.breakdowns.transaction_count).toBe(1);
		expect(closureA.breakdowns.tax_rates).toEqual({});
		expect(closureA.breakdowns.discounts).toEqual({ count: 0, amount: '0.0000' });
		expect(closureA.breakdowns.items_sold).toBe('0');
		expect(closureB.breakdowns.tax_rates).toEqual({
			'1': { rate: 20, name: 'VAT 20%', net: '100.0000', tax: '20.0000', gross: '120.0000' },
		});
		expect(closureB.breakdowns.discounts).toEqual({ count: 1, amount: '6.0000' });
		expect(closureB.breakdowns.items_sold).toBe('2');
	}
);

describe('sale facts start at completion (#4258)', () => {
	const goods = {
		total: '1.09',
		line_items: [{ quantity: 2, total: '1.00', taxes: [{ id: 1, total: '0.09' }] }],
		tax_lines: [{ rate_id: 1, label: 'VAT', rate_percent: 9, tax_total: '0.09' }],
		coupon_lines: [{ code: 'SAVE' }],
		discount_total: '0.10',
		discount_tax: '0.01',
	};
	const cash = (session_id: string | null, amount: string) => ({
		id: `cash-${session_id}`,
		session_id,
		kind: 'cash',
		method_id: 'cash',
		status: 'captured',
		amount,
		refunded_amount: '0',
	});
	const payments = (...rows: ReturnType<typeof cash>[]) => ({
		key: '_wcpos_payments',
		value: { schema: 1, payments: rows },
	});
	const partial = (session: string) => ({
		uuid: 'split',
		payload: { ...goods, status: 'pos-partial', meta_data: [payments(cash(session, '0.50'))] },
	});
	const completedSplit = (first: string, second: string) => ({
		uuid: 'split',
		payload: {
			...goods,
			status: 'completed',
			meta_data: [
				payments(cash(first, '0.50'), cash(second, '0.59')),
				{ key: '_wcpos_completions', value: [{ session: second }] },
			],
		},
	});
	const noSale = {
		tax_rates: {},
		items_sold: '0',
		discounts: { count: 0, amount: '0.0000' },
		transaction_count: 0,
	};
	const sold = {
		tax_rates: {
			'1': { rate: 9, name: 'VAT 9%', net: '1.0000', tax: '0.0900', gross: '1.0900' },
		},
		items_sold: '2',
		discounts: { count: 1, amount: '0.1100' },
		transaction_count: 1,
	};
	function expectFigures(
		row: Awaited<ReturnType<typeof writeClosure>>,
		amount: string,
		facts: typeof noSale,
		countedSalesLength = facts.transaction_count
	) {
		expect(row.period_sales_total).toBe(amount);
		expect(row.breakdowns.payment_methods).toEqual(
			amount === '0.0000'
				? {}
				: { cash: { method: 'cash', name: '', sales: amount, refunds: '0.0000' } }
		);
		expect(row.breakdowns.tax_rates).toEqual(facts.tax_rates);
		expect(row.breakdowns.items_sold).toBe(facts.items_sold);
		expect(row.breakdowns.discounts).toEqual(facts.discounts);
		expect(row.breakdowns.transaction_count).toBe(facts.transaction_count);
		expect(row.breakdowns.counted_sales).toHaveLength(countedSalesLength);
	}

	it('S1: a part-paid order contributes only the captured cash', async () => {
		const input = await seed();
		const row = await writeClosure({
			...input,
			movements: [],
			orders: [partial(input.session.id)],
		});
		expectFigures(row, '0.5000', noSale);
		expect(row.breakdowns.counted_sales).toEqual([]);
		expect(row.breakdowns.average_sale).toBe('0.0000');
		expect(row.till_expected.cash).toBe('100.5000');
	});

	it('S2: each session gets its payment and only the second gets the sale', async () => {
		const first = await seed();
		const second = await seed();
		const orders = [completedSplit(first.session.id, second.session.id)];
		const row1 = await writeClosure({ ...first, movements: [], orders });
		const row2 = await writeClosure({ ...second, movements: [], orders });
		expectFigures(row1, '0.5000', noSale);
		expectFigures(row2, '0.5900', sold);
	});

	it.each(['synced', 'pending'] as const)(
		'S3: later completion leaves the first %s closure with only its payment',
		async (status) => {
			const first = await seed();
			const row = await writeClosure({
				...first,
				movements: [],
				orders: [partial(first.session.id)],
			});
			expectFigures(row, '0.5000', noSale);
			if (status === 'synced') await row.incrementalPatch({ sync_status: 'synced' });
			const before = row.getLatest().toJSON();
			const second = await seed();
			const revised = await writeClosure({
				...first,
				movements: [],
				orders: [completedSplit(first.session.id, second.session.id)],
				revise: true,
				note: 'Revised count',
			});
			if (status === 'synced') expect(revised.toJSON()).toEqual(before);
			else expect(revised.breakdowns.variance_note).toBe('Revised count');
			expectFigures(revised, '0.5000', noSale);
		}
	);

	it.each([
		{ name: 'S4: completed offline', fields: { status: 'completed' } },
		{
			name: 'S5: paid then refunded',
			fields: { status: 'refunded', date_paid_gmt: '2026-10-28T14:00:00' },
		},
		{
			name: 'S6: paid then trashed',
			fields: { status: 'trash', date_paid_gmt: '2026-10-28T14:00:00' },
		},
	])('$name without history counts in the last payment session', async ({ fields }) => {
		const input = await seed();
		const meta_data = [payments(cash(input.session.id, '1.09'))];
		const orders = [{ uuid: 'sale', payload: { ...goods, ...fields, meta_data } }];
		expectFigures(await writeClosure({ ...input, orders }), '1.0900', sold);
	});

	it.each([
		{ name: 'trash', fields: { status: 'trash' } },
		{ name: 'blank', fields: { status: '' } },
		{ name: 'missing', fields: {} },
	])('S7: $name status without history or paid date gives only the payment', async ({ fields }) => {
		const input = await seed();
		const meta_data = [payments(cash(input.session.id, '0.50'))];
		const orders = [{ uuid: 'unpaid', payload: { ...goods, ...fields, meta_data } }];
		expectFigures(await writeClosure({ ...input, orders }), '0.5000', noSale);
	});

	it('S8: a zero-price completion counts its items and sale without a payment', async () => {
		const input = await seed();
		const session = input.session.id;
		const payload = {
			total: '0',
			line_items: [{ quantity: 2, total: '0' }],
			meta_data: [
				{ key: '_wcpos_session', value: session },
				{ key: '_wcpos_completions', value: [{ session }] },
			],
		};
		const row = await writeClosure({ ...input, orders: [{ uuid: 'free', payload }] });
		expectFigures(row, '0.0000', { ...noSale, items_sold: '2', transaction_count: 1 });
	});

	it('S9: two completions here count twice but contribute sale facts once', async () => {
		const input = await seed();
		const session = input.session.id;
		const meta_data = [
			payments(cash(session, '1.09')),
			{ key: '_wcpos_completions', value: [{ session }, { session }] },
		];
		const orders = [{ uuid: 'reopened', payload: { ...goods, status: 'completed', meta_data } }];
		const row = await writeClosure({ ...input, orders });
		expectFigures(row, '1.0900', { ...sold, transaction_count: 2 }, 1);
		expect(row.breakdowns.counted_sales).toEqual([{ order_uuid: 'reopened', count: 2 }]);
	});

	const reopened_at_gmt = '2026-09-16T14:10:00';
	const counted = {
		...sold,
		tax_rates: {
			'1': { rate: 1, name: 'VAT', net: '1.0000', tax: '0.0900', gross: '1.0900' },
		},
	};
	const addedItem = {
		...goods,
		total: '2.18',
		line_items: [{ quantity: 2, total: '1.98', taxes: [{ id: 1, total: '0.20' }] }],
		tax_lines: [{ rate_id: 1, label: 'VAT', rate_percent: 10, tax_total: '0.20' }],
	};
	const addedRate = { rate: 1, name: 'VAT', net: '1.9800', tax: '0.2000', gross: '2.1800' };

	it.each([
		{
			name: 'one item sold, then reopened and a second item added and synced',
			last: { total: '1.09', reopened_at_gmt },
			payload: addedItem,
			dirty: false,
			facts: { ...counted, items_sold: '2', tax_rates: { '1': addedRate } },
		},
		{
			name: 'reopened and edited locally before the store receives the change',
			last: { total: '1.09', reopened_at_gmt: null },
			payload: { ...goods, status: 'on-hold' },
			dirty: true,
			facts: counted,
		},
		{
			name: 'standing completion differs by one unit at four places',
			last: { total: '1.0901' },
			payload: goods,
			dirty: false,
			facts: counted,
		},
		{
			name: 'older plugin without completion history',
			last: null,
			payload: goods,
			dirty: false,
			facts: null,
		},
		{
			name: 'unchanged since completion',
			last: { total: '1.0900' },
			payload: goods,
			dirty: false,
			facts: null,
		},
		{
			name: 'reopened with the same total and zero tax',
			last: { total: '1.00', reopened_at_gmt },
			payload: {
				...goods,
				total: '1.00',
				line_items: [{ quantity: 2, total: '1.00' }],
				tax_lines: [],
			},
			dirty: false,
			facts: { ...counted, tax_rates: {} },
		},
	])('counted facts for a sale $name', async ({ last, payload, dirty, facts }) => {
		const input = await seed();
		const session = input.session.id;
		const meta_data = [
			payments(cash(session, last?.total ?? payload.total)),
			...(last ? [{ key: '_wcpos_completions', value: [{ session, ...last }] }] : []),
		];
		const orders = [
			{ uuid: 'sale', local: { dirty }, payload: { status: 'completed', ...payload, meta_data } },
		];
		const { breakdowns } = await writeClosure({ ...input, orders });
		expect(breakdowns.counted_sales).toStrictEqual([
			{ order_uuid: 'sale', count: 1, ...(facts && { counted_facts: facts }) },
		]);
		if (facts) {
			expect(breakdowns.items_sold).toBe(facts.items_sold);
			expect(breakdowns.discounts).toEqual(facts.discounts);
		}
		if (payload === addedItem) {
			expect(breakdowns.tax_rates).toEqual({
				'1': { ...addedRate, rate: 10, name: 'VAT 10%' },
			});
		}
	});

	it('counts only the changed sale’s own facts even when it completed twice here', async () => {
		const input = await seed();
		const session = input.session.id;
		const first = { session, total: '1.09', reopened_at_gmt };
		const last = { session, total: '1.09', reopened_at_gmt: '2026-09-16T14:30:00' };
		const orders = [
			{
				uuid: 'changed',
				payload: {
					...goods,
					meta_data: [
						payments(cash(session, '1.09')),
						{ key: '_wcpos_completions', value: [first, last] },
					],
				},
			},
			{
				uuid: 'unchanged',
				payload: {
					...addedItem,
					meta_data: [
						payments(cash(session, '2.18')),
						{ key: '_wcpos_completions', value: [first, { session, total: '2.18' }] },
					],
				},
			},
		];
		const { breakdowns } = await writeClosure({ ...input, orders });
		expect(breakdowns.transaction_count).toBe(4);
		expect(breakdowns.counted_sales).toStrictEqual([
			{ order_uuid: 'changed', count: 2, counted_facts: counted },
			{ order_uuid: 'unchanged', count: 2 },
		]);
	});

	it('counts a paid sale without history once and keeps only the count of a sale completed again elsewhere', async () => {
		const first = await seed();
		const payload = { ...goods, status: 'completed' };
		const meta_data = [payments(cash(first.session.id, '1.09'))];
		const orders = [{ uuid: 'paid', payload: { ...payload, meta_data } }];
		const paid = await writeClosure({ ...first, orders });
		expect(paid.breakdowns.transaction_count).toBe(1);
		expect(paid.breakdowns.counted_sales).toEqual([{ order_uuid: 'paid', count: 1 }]);

		const second = await seed();
		const session = second.session.id;
		const history = { key: '_wcpos_completions', value: [{ session }, { session: 'other' }] };
		const moved = await writeClosure({
			...second,
			orders: [
				{
					uuid: 'moved',
					payload: { ...payload, meta_data: [payments(cash(session, '1.09')), history] },
				},
			],
		});
		expect(moved.breakdowns.transaction_count).toBe(1);
		expect(moved.breakdowns.items_sold).toBe('0');
		expect(moved.breakdowns.counted_sales).toEqual([]);
	});

	it('a sale completed again here without a payment adds only its facts', async () => {
		const input = await seed();
		const session = input.session.id;
		const payload = {
			status: 'completed',
			total: '1.09',
			line_items: [{ quantity: 1, total: '0.99', taxes: [{ id: 1, total: '0.10' }] }],
			tax_lines: [{ rate_id: 1, label: 'VAT', rate_percent: 10, tax_total: '0.10' }],
			payment_method: 'cash',
		};
		const first = { session: 'other', reopened_at_gmt: '2026-09-16T14:10:00' };
		const last = { session, reopened_at_gmt: null, at_gmt: '2026-09-16T14:30:00' };
		const row = await writeClosure({
			...input,
			movements: [],
			orders: [
				{
					uuid: 'again',
					local: { dirty: true },
					payload: {
						...payload,
						payment_method_title: 'Other title',
						meta_data: [
							payments(cash('other', '1.09')),
							{ key: '_wcpos_session', value: 'other' },
							{ key: '_wcpos_completions', value: [first, last] },
							{ key: '_wcpos_sale_counter', value: '3' },
							{ key: '_pos_user', value: '9' },
						],
					},
				},
				{
					uuid: 'here',
					payload: {
						...payload,
						payment_method_title: 'Cash',
						meta_data: [
							payments(cash(session, '1.09')),
							{ key: '_wcpos_session', value: session },
							{ key: '_wcpos_completions', value: [last] },
							{ key: '_wcpos_sale_counter', value: '8' },
							{ key: '_pos_user', value: '7' },
						],
					},
				},
			],
		});
		expect(row.breakdowns.payment_methods).toEqual({
			cash: { method: 'cash', name: 'Cash', sales: '1.0900', refunds: '0.0000' },
		});
		expect(row.first_sale_counter).toBe(8);
		expect(row.last_sale_counter).toBe(8);
		expect(row.breakdowns.cashiers).toEqual([expect.objectContaining({ id: 7 })]);
		expect(row.order_ids).toEqual(['again', 'here']);
		expect(row.unsynced_count).toBe(1);
		expect(row.unsynced_total).toBe('0.0000');
		expect(row.breakdowns.transaction_count).toBe(2);
		expect(row.breakdowns.counted_sales).toEqual([
			{
				order_uuid: 'again',
				count: 1,
				counted_facts: {
					transaction_count: 1,
					items_sold: '1',
					discounts: { count: 0, amount: '0.0000' },
					tax_rates: {
						'1': { rate: 1, name: 'VAT', net: '0.9900', tax: '0.1000', gross: '1.0900' },
					},
				},
			},
			{ order_uuid: 'here', count: 1 },
		]);
		expect(row.breakdowns.items_sold).toBe('2');
		expect(row.breakdowns.tax_rates).toEqual({
			'1': { rate: 10, name: 'VAT 10%', net: '1.9800', tax: '0.2000', gross: '2.1800' },
		});
	});

	const item = { quantity: 1, total: '0.99', taxes: [{ id: 1, total: '0.10' }] };
	const vat = { rate_id: 1, label: 'VAT', rate_percent: 10, tax_total: '0.10' };
	const oneItem = { status: 'completed', line_items: [item], tax_lines: [vat] };
	const rate = { rate: 1, name: 'VAT', net: '0.9900', tax: '0.1000', gross: '1.0900' };
	const oneSale = {
		transaction_count: 1,
		items_sold: '1',
		discounts: { count: 0, amount: '0.0000' },
		tax_rates: { '1': { ...rate, rate: 10, name: 'VAT 10%' } },
	};

	it.each([
		{
			name: 'F2: a sale finished by a completion without a session stays in the session that completed it',
			reopened: true,
		},
		{ name: 'an ordinary sale is unchanged', reopened: false },
	])('$name', async ({ reopened }) => {
		const input = await seed();
		const session = input.session.id;
		const first = { session, total: '1.09', reopened_at_gmt: reopened ? reopened_at_gmt : null };
		const last = { session: null, total: '2.09', reopened_at_gmt: null };
		const paid = cash(session, '1.09');
		const payload = {
			...oneItem,
			total: reopened ? '2.09' : '1.09',
			fee_lines: reopened ? [{ name: 'Fee', total: '1.00' }] : [],
			meta_data: [
				reopened ? payments(paid, cash(null, '1.00')) : payments(paid),
				{ key: '_wcpos_completions', value: reopened ? [first, last] : [first] },
			],
		};
		const orders = [{ uuid: 'sale', payload }];
		const row = await writeClosure({ ...input, movements: [], orders });
		expectFigures(row, '1.0900', oneSale);
		expect(row.till_expected.cash).toBe('101.0900');
		const counted_facts = { ...oneSale, tax_rates: { '1': rate } };
		expect(row.breakdowns.counted_sales).toStrictEqual([
			{ order_uuid: 'sale', count: 1, ...(reopened && { counted_facts }) },
		]);
	});

	it('F2: counted facts carry what the sale holds after the completion without a session', async () => {
		const input = await seed();
		const session = input.session.id;
		const history = [
			{ session, total: '1.09' },
			{ session: null, total: '2.18', reopened_at_gmt: null },
		];
		const payload = {
			status: 'completed',
			total: '2.18',
			line_items: [item, item],
			tax_lines: [{ ...vat, tax_total: '0.20' }],
			meta_data: [
				payments(cash(session, '1.09'), cash(null, '1.09')),
				{ key: '_wcpos_completions', value: history },
			],
		};
		const orders = [{ uuid: 'sale', payload }];
		const row = await writeClosure({ ...input, movements: [], orders });
		expect(row.breakdowns.counted_sales).toStrictEqual([
			{
				order_uuid: 'sale',
				count: 1,
				counted_facts: { ...oneSale, items_sold: '2', tax_rates: { '1': addedRate } },
			},
		]);
	});

	it('F2: a later completion naming a session takes the sale', async () => {
		const first = await seed();
		const second = await seed();
		const b = first.session.id;
		const c = second.session.id;
		const history = [
			{ session: b, total: '1.09', reopened_at_gmt },
			{ session: null, total: '2.09', reopened_at_gmt },
			{ session: c, total: '3.09', reopened_at_gmt: null },
		];
		const payload = {
			...oneItem,
			total: '3.09',
			fee_lines: [{ name: 'Fee', total: '2.00' }],
			meta_data: [
				payments(cash(b, '1.09'), cash(null, '1.00'), cash(c, '1.00')),
				{ key: '_wcpos_completions', value: history },
			],
		};
		const orders = [{ uuid: 'sale', payload }];
		const rowB = await writeClosure({ ...first, movements: [], orders });
		const rowC = await writeClosure({ ...second, movements: [], orders });
		expectFigures(rowB, '1.0900', { ...noSale, transaction_count: 1 }, 0);
		expect(rowB.breakdowns.counted_sales).toStrictEqual([]);
		expectFigures(rowC, '1.0000', oneSale);
		expect(rowC.breakdowns.counted_sales).toStrictEqual([{ order_uuid: 'sale', count: 1 }]);
	});

	it.each([
		{ id: 'R1', status: 'on-hold', facts: noSale },
		{ id: 'R2', status: 'awaiting-pickup', facts: noSale },
		{ id: 'R3', status: 'checkout-draft', facts: noSale },
		{ id: 'R4', status: 'pending', facts: noSale },
		{ id: 'R4', status: 'failed', facts: noSale },
		{ id: 'R4', status: 'cancelled', facts: noSale },
		{ id: 'R8', status: 'processing', facts: sold },
		{ id: 'R9', status: 'on-hold', date_paid_gmt: '2026-10-28T14:00:00', facts: sold },
	])('$id: part-paid $status without history', async ({ status, date_paid_gmt, facts }) => {
		const input = await seed();
		const meta_data = [payments(cash(input.session.id, '0.50'))];
		const orders = [{ uuid: 'sale', payload: { ...goods, status, date_paid_gmt, meta_data } }];
		expectFigures(await writeClosure({ ...input, movements: [], orders }), '0.5000', facts);
	});

	it.each([
		{ id: 'R5', status: 'on-hold', facts: sold },
		{ id: 'R6', status: 'awaiting-pickup', facts: sold },
		{ id: 'R7', status: 'refunded', facts: sold },
		{ id: 'R7', status: 'cancelled', facts: sold },
		{ id: 'R7', status: 'trash', facts: sold },
		{ id: 'R10', status: 'pos-open', facts: noSale },
		{ id: 'R10', status: 'pos-partial', facts: noSale },
		{ id: 'R10', status: 'pending', facts: noSale },
		{ id: 'R10', status: 'failed', facts: noSale },
	])('$id: fully paid $status without history', async ({ status, facts }) => {
		const input = await seed();
		const meta_data = [payments(cash(input.session.id, '1.09'))];
		const orders = [{ uuid: 'sale', payload: { ...goods, status, meta_data } }];
		expectFigures(await writeClosure({ ...input, movements: [], orders }), '1.0900', facts);
	});

	it('R11: only the last payment’s session counts the sale and gets tax, items and discounts', async () => {
		const first = await seed();
		const second = await seed();
		const early = { ...cash(first.session.id, '0.50'), created_at_gmt: '2026-10-28T14:00:00' };
		const late = { ...cash(second.session.id, '0.59'), created_at_gmt: '2026-10-28T15:00:00' };
		const meta_data = [payments(early, late)];
		const orders = [{ uuid: 'split', payload: { ...goods, status: 'completed', meta_data } }];
		const row1 = await writeClosure({ ...first, movements: [], orders });
		const row2 = await writeClosure({ ...second, movements: [], orders });
		expectFigures(row1, '0.5000', noSale);
		expectFigures(row2, '0.5900', sold);
	});

	it('R12: a payment does not complete an on-hold order with no total', async () => {
		const input = await seed();
		const meta_data = [payments(cash(input.session.id, '0.50'))];
		const payload = { ...goods, total: undefined, status: 'on-hold', meta_data };
		const orders = [{ uuid: 'sale', payload }];
		expectFigures(await writeClosure({ ...input, movements: [], orders }), '0.5000', noSale);
	});

	it('R13: a failed payment for the balance does not complete an on-hold order', async () => {
		const input = await seed();
		const session = input.session.id;
		const failed = { ...cash(session, '0.59'), id: 'failed-cash', status: 'failed' };
		const meta_data = [payments(cash(session, '0.50'), failed)];
		const orders = [{ uuid: 'sale', payload: { ...goods, status: 'on-hold', meta_data } }];
		expectFigures(await writeClosure({ ...input, movements: [], orders }), '0.5000', noSale);
	});

	describe('an order without completion history is one sale (#4271, #4262)', () => {
		const item = {
			status: 'completed',
			total: '1.09',
			line_items: [{ quantity: 1, total: '0.99', taxes: [{ id: 1, total: '0.10' }] }],
			tax_lines: [{ rate_id: 1, label: 'VAT', rate_percent: 10, tax_total: '0.10' }],
		};
		const sale = {
			...noSale,
			tax_rates: {
				'1': { rate: 10, name: 'VAT 10%', net: '0.9900', tax: '0.1000', gross: '1.0900' },
			},
			items_sold: '1',
			transaction_count: 1,
		};
		const time = '2026-10-28T14:00:00';
		const later = '2026-10-28T15:00:00';

		it.each([
			{ test: 'T1: split payment', at: later, reverse: false },
			{ test: 'T5: equal times', at: time, reverse: false },
			{ test: 'T5: equal times', at: time, reverse: true },
			{ test: 'T5: same instant with and without Z', at: `${time}Z`, reverse: false },
			{ test: 'T5: same instant with and without Z', at: `${time}Z`, reverse: true },
			{ test: 'T6: missing time', at: undefined, reverse: false },
			{ test: 'T6: missing time', at: undefined, reverse: true },
		])('$test, reversed ledger = $reverse', async ({ at, reverse }) => {
			const first = await seed();
			const second = await seed();
			const a = { ...cash(first.session.id, '0.30'), created_at_gmt: time };
			const b = { ...cash(second.session.id, '0.30'), ...(at && { created_at_gmt: at }) };
			const meta_data = [reverse ? payments(b, a) : payments(a, b)];
			const orders = [{ uuid: 'split', payload: { ...item, meta_data } }];
			const row1 = await writeClosure({ ...first, movements: [], orders });
			const row2 = await writeClosure({ ...second, movements: [], orders });
			expect(row1.till_expected.cash).toBe('100.3000');
			expect(row2.till_expected.cash).toBe('100.3000');
			expectFigures(row1, '0.3000', reverse ? sale : noSale);
			expectFigures(row2, '0.3000', reverse ? noSale : sale);
		});

		it.each([
			{ test: 'T2: later correction', sameSession: false, voided: false, history: false },
			{ test: 'T3: same-session correction', sameSession: true, voided: false, history: false },
			{ test: 'T4: only corrections captured', sameSession: false, voided: true, history: false },
			{ test: 'T7: completion in session 1', sameSession: false, voided: false, history: true },
		])('$test', async ({ sameSession, voided, history }) => {
			const first = await seed();
			const second = await seed();
			const amount = history ? '0.79' : '1.09';
			const original = {
				...cash(first.session.id, amount),
				status: voided ? 'voided' : 'captured',
				created_at_gmt: time,
			};
			const correction = {
				...cash(sameSession ? first.session.id : second.session.id, amount),
				entry: 'tender_correction',
				created_at_gmt: '2026-10-28T16:00:00',
			};
			const reversal = {
				...correction,
				id: 'reversal',
				reverses: original.id,
				amount: `-${amount}`,
			};
			const card = {
				...correction,
				id: 'card',
				kind: 'card',
				method_id: 'card',
				corrects: original.id,
			};
			const balance = { ...cash(second.session.id, '0.30'), created_at_gmt: later };
			const meta_data = history
				? [
						payments(original, balance, reversal, card),
						{ key: '_wcpos_completions', value: [{ session: first.session.id }] },
					]
				: [payments(original, reversal, card)];
			const orders = [{ uuid: 'corrected', payload: { ...item, meta_data } }];
			const row1 = await writeClosure({ ...first, movements: [], orders });
			const row2 = await writeClosure({ ...second, movements: [], orders });
			if (sameSession) {
				expect(row1.period_sales_total).toBe('1.0900');
				expect(row1.till_expected).toEqual({ cash: '100.0000', card: '1.0900' });
			} else if (!history) {
				expect(row1.period_sales_total).toBe(voided ? '0.0000' : '1.0900');
				expect(row1.till_expected.cash).toBe(voided ? '100.0000' : '101.0900');
				expect(row2.period_sales_total).toBe('0.0000');
				expect(row2.till_expected).toEqual({ cash: '98.9100', card: '1.0900' });
			}
			for (const [row, facts] of [
				[row1, voided ? noSale : sale],
				[row2, noSale],
			] as const) {
				expect(row.breakdowns.tax_rates).toEqual(facts.tax_rates);
				expect(row.breakdowns.items_sold).toBe(facts.items_sold);
				expect(row.breakdowns.discounts).toEqual(facts.discounts);
				expect(row.breakdowns.transaction_count).toBe(facts.transaction_count);
			}
		});
	});
});

it('U1: a close with nothing unsent stores an unsynced count of 0', async () => {
	let session = await openSession(db, {
		registerId: 'register',
		expectedFloat: '100',
		countedFloat: '100',
		openedBy: 7,
		businessDay: { year: 2026, month: 9, day: 16 },
	});
	const paidIn = await recordMovement(db, {
		sessionId: session.id,
		type: 'paid_in',
		amount: '5',
		reason: '',
		actor: 7,
	});
	await paidIn.incrementalPatch({ sync_status: 'synced' });
	session = await closeSession(db, session.id, { counted: { cash: '105' }, closedBy: 7 });
	expect(session.sync_status).toBe('pending');
	const row = await writeClosure({
		storeDB: db,
		userDB,
		siteUuid: 'site',
		session,
		counted: '105',
		otherTenders: {},
		movements: await db.cash_movements.find().exec(),
		orders: [
			{
				uuid: 'order',
				local: { dirty: false },
				payload: { meta_data: [{ key: '_wcpos_session', value: session.id }] },
			},
		],
	});
	expect(row.toJSON()).toMatchObject({ unsynced_count: 0, unsynced_total: '0.0000' });
});

// Revert the closure's failed-movement filter (#3271): a refused paid-out drops off the record.
it('records a refused movement as unsynced cash; a synced one beside it adds nothing', async () => {
	let session = await openSession(db, {
		registerId: 'register',
		expectedFloat: '100',
		countedFloat: '100',
		openedBy: 7,
		businessDay: { year: 2026, month: 9, day: 16 },
	});
	const refused = await recordMovement(db, {
		sessionId: session.id,
		type: 'paid_out',
		amount: '20',
		reason: '',
		actor: 7,
	});
	await refused.incrementalPatch({ sync_status: 'failed' });
	const synced = await recordMovement(db, {
		sessionId: session.id,
		type: 'paid_in',
		amount: '5',
		reason: '',
		actor: 7,
	});
	await synced.incrementalPatch({ sync_status: 'synced' });
	session = await closeSession(db, session.id, { counted: { cash: '85' }, closedBy: 7 });
	expect(session.sync_status).toBe('pending');
	const row = await writeClosure({
		storeDB: db,
		userDB,
		siteUuid: 'site',
		session,
		counted: '85',
		otherTenders: {},
		movements: await db.cash_movements.find().exec(),
		orders: [],
	});
	// Only the refused movement counts.
	expect(row.toJSON()).toMatchObject({ unsynced_count: 1, unsynced_total: '20.0000' });
});

it('resumes after the insert or perpetual write was interrupted without minting or adding twice', async () => {
	const input = await seed();
	const insert = jest.spyOn(db.closures, 'insert').mockRejectedValueOnce(new Error('disk write'));
	await expect(writeClosure(input)).rejects.toThrow('disk write');
	insert.mockRestore();
	const row = await writeClosure(input);
	expect(row.number).toBe(1);
	expect(await db.closures.count().exec()).toBe(1);
});

// Revert writeClosure's shared attribution/all-order ledger input: cross-session refunds disappear.
it('attributes cross-session split refunds once without importing the parent sale or taxes', async () => {
	const input = await seed();
	const allocation = (amount: string) => [{ id: 20, amount, status: 'succeeded' }];
	const refundRecords = [
		{
			id: 20,
			parent_id: 1,
			date_created_gmt: '2026-09-15T10:00:00',
			amount: '20',
			meta_data: [{ key: '_wcpos_session', value: input.session.id }],
		},
	];
	const orders = [
		{
			uuid: 'old-parent',
			payload: {
				status: 'completed',
				meta_data: [
					{
						key: '_wcpos_payments',
						value: {
							schema: 1,
							payments: [
								{
									id: 'cash',
									session_id: 'old-session',
									kind: 'cash',
									method_id: 'cash',
									status: 'captured',
									amount: '100',
									refunded_amount: '7',
									refunds: allocation('7'),
								},
								{
									id: 'card',
									session_id: 'old-session',
									kind: 'card',
									method_id: 'stripe',
									status: 'captured',
									amount: '30',
									refunded_amount: '13',
									refunds: allocation('13'),
								},
							],
						},
					},
				],
				tax_lines: [{ rate_id: 1, tax_total: '10' }],
			},
		},
	];
	const refundInput = { ...input, orders, movements: [], refundRecords };
	const row = await writeClosure(refundInput);
	expect(row.toJSON()).toMatchObject({
		till_expected: { cash: '93.0000', stripe: '-13.0000' },
		period_sales_total: '0.0000',
		period_refunds_total: '20.0000',
		order_ids: [],
		breakdowns: {
			transaction_count: 0,
			refund_count: 1,
			tax_rates: {},
			payment_methods: {
				cash: { sales: '0', refunds: '7.0000' },
				stripe: { sales: '0', refunds: '13.0000' },
			},
		},
	});
	// Removing the existing-closure return would rewrite this frozen snapshot after deletion.
	const deletedInput = { ...input, orders: [], movements: [], refundRecords: [] };
	const afterDelete = await writeClosure(deletedInput);
	expect(afterDelete.toJSON()).toEqual(row.toJSON());
});

// Revert refund_count to counting payment rows: one legacy split refund is counted twice.
it('counts distinct legacy refund identities across tenders', async () => {
	const input = await seed();
	const orders = [
		{
			uuid: 'sale',
			payload: {
				status: 'completed',
				meta_data: [
					{
						key: '_wcpos_payments',
						value: {
							schema: 1,
							payments: ['cash', 'card'].map((kind) => ({
								id: kind,
								session_id: input.session.id,
								kind,
								method_id: kind,
								status: 'captured',
								amount: '50',
								refunded_amount: '5',
								refunds: [{ id: 90, amount: '5', status: 'succeeded' }],
							})),
						},
					},
				],
			},
		},
	];
	const row = await writeClosure({ ...input, orders, movements: [] });
	expect(row.period_refunds_total).toBe('10.0000');
	expect(row.breakdowns.refund_count).toBe(1);
});

// Revert: omit business_day, closed_by, or snapshot labels when writeClosure builds its draft.
it('copies the opening business day unchanged when closing on a later day', async () => {
	const input = await seed();
	const closure = await writeClosure({
		...input,
		labels: { register_name: 'Front', closed_by_name: 'Pat' },
	});
	expect(closure.toJSON()).toMatchObject({
		business_day: '2026-09-16',
		closed_by: 7,
		breakdowns: { register_name: 'Front', closed_by_name: 'Pat' },
	});
});
// Revert: discard session actors and movement timestamps before their source rows are pruned.
it('retains the actor and movement data needed by the local closure document', async () => {
	const input = await seed();
	const row = await writeClosure(input);
	expect(row.breakdowns.opened_by).toBe(7);
	const movements = row.breakdowns.movements as Record<string, unknown>[];
	expect(movements[0]).toMatchObject({ created_by: 7, created_at_gmt: expect.any(String) });
	const { buildClosureDocument } =
		await import('../../../core/src/services/register-session/closure-document');
	const doc = buildClosureDocument(row.toMutableJSON(), {
		store: { name: 'Shop' },
		currency: 'USD',
		timezone: 'UTC',
		locale: 'en-US',
		printedAt: '2026-09-17T12:00:00Z',
		formatMoney: (v) => v,
		i18n: {},
	});
	expect(doc.closure).toMatchObject({ opened_by: 7, closed_by: 7 });
	expect(doc.closure.breakdowns.payment_methods.length).toBeGreaterThan(0);
	expect(doc.closure.breakdowns.movements[0].created_at.datetime).not.toBe('');
});

// Revert: omit business_day when writing a closure for an already-closed legacy session.
it('derives a legacy closure day from opening in store time', async () => {
	const input = await seed();
	const closure = await writeClosure({
		...input,
		session: {
			...input.session.toJSON(),
			business_day: undefined,
			opened_at_gmt: '2026-09-17T02:00:00Z',
		},
		...{ timezone: 'America/Los_Angeles' },
	});
	expect(closure.business_day).toBe('2026-09-16');
});

// #3251: a row stored in the server form before the fix still closes with an ISO opened_at.
it('writes an ISO opened_at for a session row holding the server form', async () => {
	const input = await seed();
	const closure = await writeClosure({
		...input,
		session: { ...input.session.toJSON(), opened_at_gmt: '2026-09-16 09:05:07' },
	});
	expect(closure.opened_at).toBe('2026-09-16T09:05:07.000Z');
});

it('patches only the receipt snapshot and corrections count, including server identity', async () => {
	const closure = await writeClosure(await seed());
	await closure.incrementalPatch({ server_closure_id: 'remote' });
	const before = closure.getLatest().toJSON();
	await setClosureReceiptSnapshot(db, closure.id, '{}');
	await refreshClosureRow(db, 'remote', 3);
	await expect(readClosure(db, { serverClosureId: 'remote' })).resolves.toMatchObject({
		id: closure.id,
	});
	expect(closure.getLatest().toJSON()).toEqual({
		...before,
		receipt_snapshot: '{}',
		corrections_count: 3,
	});
	await expect(setClosureReceiptSnapshot(null, closure.id, '{}')).rejects.toMatchObject({
		name: 'StoreDatabaseUnavailableError',
	});
	await expect(refreshClosureRow(null, 'remote', 3)).rejects.toMatchObject({
		name: 'StoreDatabaseUnavailableError',
	});
});

// Omitting close-time fields or counting voided/foreign movements loses the stored document contract.
it('stores closure counters, tender/tax labels and integer denomination amounts', async () => {
	const input = await seed();
	const first = input.orders[0];
	const orders = [
		{
			...first,
			payload: {
				...first.payload,
				payment_method: 'cash',
				payment_method_title: 'Cash drawer',
				discount_total: '1.0001',
				discount_tax: '0.2000',
				coupon_lines: [{ code: 'SAVE' }],
				line_items: [{ quantity: 2 }, { quantity: 1.5 }],
				tax_lines: [{ rate_id: 1, label: 'VAT', rate_percent: 20, tax_total: '10' }],
			},
		},
		{
			uuid: 'second',
			payload: {
				status: 'completed',
				payment_method: 'card',
				payment_method_title: 'Card',
				line_items: [{ quantity: 3 }],
				meta_data: [
					{ key: '_wcpos_session', value: input.session.id },
					{
						key: '_wcpos_payments',
						value: {
							schema: 1,
							payments: [
								{
									id: 'second-card',
									session_id: input.session.id,
									kind: 'card',
									method_id: 'card',
									status: 'captured',
									amount: '10.0001',
								},
							],
						},
					},
				],
				tax_lines: [{ rate_id: 2, label: 'Local tax', tax_total: '1' }],
			},
		},
	];
	const movement = {
		...input.movements[0].toJSON(),
		type: 'no_sale' as const,
		amount: '0',
		voided_by: null,
		voids: null,
	};
	const closure = await writeClosure({
		...input,
		orders,
		note: 'Found coins',
		denominations: [
			{ value: '0.1001', pieces: 3 },
			{ value: '50', pieces: 2 },
			{ value: '20', pieces: 0 },
		],
		movements: [
			movement,
			{ ...movement, id: 'voided', voided_by: 'v' },
			{ ...movement, id: 'foreign', session_id: 'other' },
		],
	});
	expect(closure.breakdowns).toMatchObject({
		discounts: { count: 1, amount: '1.2001' },
		items_sold: '6.5',
		average_sale: '45.0001',
		drawer_openings: 1,
		variance_note: 'Found coins',
		denominations: [
			{ value: '0.1001', pieces: 3, amount: '0.3003' },
			{ value: '50', pieces: 2, amount: '100.0000' },
		],
		payment_methods: {
			cash: { method: 'cash', name: 'Cash drawer' },
			card: { method: 'card', name: 'Card' },
		},
		tax_rates: { '1': { rate: 20, name: 'VAT 20%' }, '2': { name: 'Local tax' } },
	});
});
it('stores empty defaults for a session with no orders or count details', async () => {
	const input = await seed();
	const closure = await writeClosure({ ...input, orders: [], movements: [] });
	expect(closure.breakdowns).toMatchObject({
		discounts: { count: 0, amount: '0.0000' },
		items_sold: '0',
		average_sale: '0.0000',
		drawer_openings: 0,
		variance_note: '',
		denominations: [],
	});
});
it('keeps the first payment title and uses empty names for unknown methods', async () => {
	const input = await seed();
	const orders = ['First', 'Second'].map((name, i) => ({
		...input.orders[0],
		uuid: String(i),
		payload: { ...input.orders[0].payload, payment_method: 'card', payment_method_title: name },
	}));
	const closure = await writeClosure({ ...input, orders });
	expect(closure.breakdowns.payment_methods).toMatchObject({
		cash: { method: 'cash', name: '' },
		card: { method: 'card', name: 'First' },
	});
});

// Provenance alone is not a sale; deleted lines and binary float drift cannot inflate counters.
it('counts only captured sales and active product and coupon lines', async () => {
	const input = await seed();
	const sold = {
		...input.orders[0],
		payload: {
			...input.orders[0].payload,
			discount_total: '2',
			discount_tax: '0.4',
			coupon_lines: [{ code: 'SAVE' }, { code: null }, {}],
			line_items: [
				{ product_id: 0, quantity: 0.1 },
				{ product_id: 1, quantity: 0.2 },
				{ product_id: null, quantity: 50 },
			],
		},
	};
	const abandoned = {
		uuid: 'abandoned',
		payload: {
			meta_data: [{ key: '_wcpos_session', value: input.session.id }],
			discount_total: '100',
			discount_tax: '20',
			coupon_lines: [{ code: 'NOT-SOLD' }],
			line_items: [{ product_id: 1, quantity: 100 }],
		},
	};
	const closure = await writeClosure({ ...input, orders: [sold, abandoned] });
	expect(closure.breakdowns).toMatchObject({
		transaction_count: 1,
		items_sold: '0.3',
		discounts: { count: 1, amount: '2.4000' },
	});
	expect(closure.period_sales_total).toBe('80.0000');
});
it.each([
	[0.5, '0.5'],
	[1.5, '1.5'],
	[47, '47'],
	[47.5, '47.5'],
])('keeps quantity %s as trimmed decimal text', async (quantity, expected) => {
	const input = await seed();
	const closure = await writeClosure({
		...input,
		orders: [
			{ ...input.orders[0], payload: { ...input.orders[0].payload, line_items: [{ quantity }] } },
		],
	});
	expect(closure.breakdowns.items_sold).toBe(expected);
});
it('keeps the zero-rated sales base alongside a twenty-percent sale', async () => {
	const input = await seed();
	const closure = await writeClosure({
		...input,
		orders: [
			{
				...input.orders[0],
				payload: {
					...input.orders[0].payload,
					shipping_lines: [],
					line_items: [
						{ total: '10', taxes: [{ id: 0, total: '' }] },
						{ total: '20', taxes: [{ id: 1, total: '4' }] },
					],
					tax_lines: [
						{ rate_id: 0, rate_percent: 0, tax_total: '0' },
						{ rate_id: 1, rate_percent: 20, tax_total: '4' },
					],
				},
			},
		],
	});
	expect(closure.breakdowns.tax_rates).toMatchObject({
		'0': { net: '10.0000', tax: '0.0000', gross: '10.0000' },
		'1': { net: '20.0000', tax: '4.0000', gross: '24.0000' },
	});
});
it('adds active product, fee and shipping bases to every named rate', async () => {
	const input = await seed();
	const taxes = [
		{ id: 1, total: '0' },
		{ id: 2, total: '' },
	];
	const closure = await writeClosure({
		...input,
		orders: [
			{
				...input.orders[0],
				payload: {
					...input.orders[0].payload,
					line_items: [
						{ product_id: 0, total: '10', taxes },
						{ product_id: null, total: '100', taxes },
					],
					fee_lines: [
						{ name: 'Fee', total: '2', taxes },
						{ name: null, total: '100', taxes },
					],
					shipping_lines: [
						{ method_id: 'flat_rate', total: '3', taxes },
						{ method_id: null, total: '100', taxes },
					],
					tax_lines: [
						{ rate_id: 1, rate_percent: 0, tax_total: '0' },
						{ rate_id: 2, rate_percent: 20, tax_total: '2.4', shipping_tax_total: '0.6' },
					],
				},
			},
		],
	});
	expect(closure.breakdowns.tax_rates).toMatchObject({
		'1': { net: '15.0000', tax: '0.0000', gross: '15.0000' },
		'2': { net: '15.0000', tax: '3.0000', gross: '18.0000' },
	});
});
// Omitting session refunds leaves a fully refunded sale positive and a refund-only session empty.
it.each([
	{
		sameSession: true,
		amount: '120',
		net: '-100',
		tax: '-20',
		expected: ['0.0000', '0.0000', '0.0000'],
	},
	{
		sameSession: false,
		amount: '60',
		net: '-50',
		tax: '-10',
		expected: ['-50.0000', '-10.0000', '-60.0000'],
	},
])(
	'nets tax rows against refunds (same-session sale: $sameSession)',
	async ({ sameSession, amount, net, tax, expected }) => {
		const input = await seed();
		const saleSession = sameSession ? input.session.id : 'earlier-session';
		const refund = {
			id: 20,
			parent_id: 1,
			date_created_gmt: '2026-09-16T10:00:00',
			amount,
			meta_data: [{ key: '_wcpos_session', value: input.session.id }],
			line_items: [{ total: net, taxes: [{ id: 1, total: tax }] }],
			tax_lines: [{ rate_id: 1, rate_percent: 20, tax_total: tax }],
		};
		const closure = await writeClosure({
			...input,
			movements: [],
			orders: [
				{
					uuid: 'sale',
					payload: {
						status: 'completed',
						meta_data: [
							{ key: '_wcpos_session', value: saleSession },
							{
								key: '_wcpos_payments',
								value: {
									schema: 1,
									payments: [
										{
											id: 'cash',
											session_id: saleSession,
											kind: 'cash',
											method_id: 'cash',
											status: 'captured',
											amount: '120',
											refunded_amount: amount,
											refunds: [{ id: 20, amount, status: 'succeeded' }],
										},
									],
								},
							},
						],
						line_items: [{ total: '100', taxes: [{ id: 1, total: '20' }] }],
						tax_lines: [{ rate_id: 1, rate_percent: 20, tax_total: '20' }],
					},
				},
			],
			refundRecords: [
				refund,
				{ ...refund, id: 21, meta_data: [{ key: '_wcpos_session', value: 'another-session' }] },
				{ ...refund, id: 22, meta_data: [] },
			],
		});
		expect(closure.breakdowns.tax_rates).toEqual({
			'1': { rate: 20, name: ' 20%', net: expected[0], tax: expected[1], gross: expected[2] },
		});
	}
);
it('persists count details on close and clears them on back to selling', async () => {
	const { session } = await seed();
	await closeSession(db, session.id, {
		counted: { cash: '150' },
		note: 'Found coins',
		denominations: [{ value: '50', pieces: 3 }],
	});
	const stored = await db.register_sessions.findOne(session.id).exec();
	expect(stored!.toJSON()).toMatchObject({
		count_note: 'Found coins',
		count_denominations: [{ value: '50', pieces: 3 }],
	});
	await backToSelling(db, session.id);
	expect(stored!.getLatest().toJSON()).toMatchObject({
		count_note: null,
		count_denominations: null,
		approved_counted: null,
	});
});

describe('a refused close retried with revise (#2016, #3304)', () => {
	const sale = (uuid: string, sessionId: string, amount: string) => ({
		uuid,
		payload: {
			meta_data: [
				{ key: '_wcpos_session', value: sessionId },
				{ key: '_wcpos_completions', value: [{ session: sessionId }] },
				{
					key: '_wcpos_payments',
					value: {
						schema: 1,
						payments: [
							{
								id: uuid,
								session_id: sessionId,
								kind: 'cash',
								method_id: 'cash',
								status: 'captured',
								amount,
								refunded_amount: '0',
							},
						],
					},
				},
			],
		},
	});
	const register = async () => (await readRegister(userDB))?.sites.site.registers?.register;
	/** The first close is written, the cashier abandons it, and the session sells again. */
	async function abandoned() {
		const input = await seed();
		const first = await writeClosure(input);
		await backToSelling(db, input.session.id);
		return { input, first };
	}
	const reclose = (id: string, cash = '150') =>
		closeSession(db, id, { counted: { cash }, closedBy: 7 });

	// Revert writeClosure's revise branch: the retry returns the first close's period unchanged.
	it('a sale after the abandon reaches the retried closure and the perpetual counts it once', async () => {
		const { input, first } = await abandoned();
		const session = await reclose(input.session.id);
		const row = await writeClosure({
			...input,
			session,
			orders: [...input.orders, sale('late-sale', session.id, '25')],
			revise: true,
		});
		expect(row.toJSON()).toMatchObject({
			id: first.id,
			number: 1,
			period_sales_total: '105.0000',
			perpetual_sales_total: '105.0000',
			perpetual_refunds_total: '10.0000',
			order_ids: ['order', 'late-sale'],
			// The late sale adds no unsent work, leaving one order and four movements.
			unsynced_count: 5,
			sync_status: 'pending',
		});
		expect(await db.closures.count().exec()).toBe(1);
		expect(await register()).toMatchObject({
			last_closure_number: 1,
			perpetual_sales_total: '105.0000',
			perpetual_refunds_total: '10.0000',
		});
	});

	it('a cash movement after the abandon reaches the retried closure and its expected cash', async () => {
		const { input } = await abandoned();
		const paidIn = await recordMovement(db, {
			sessionId: input.session.id,
			type: 'paid_in',
			amount: '40',
			reason: '',
			actor: 7,
		});
		const session = await reclose(input.session.id);
		const row = await writeClosure({
			...input,
			session,
			movements: await db.cash_movements.find().exec(),
			revise: true,
		});
		expect(row.movement_ids).toContain(paidIn.id);
		expect(row.toJSON()).toMatchObject({
			till_expected: { cash: '195.0000' },
			variance: { cash: '-45.0000' },
			sync_status: 'pending',
		});
	});

	it('a failed closure retried with a corrected count comes back pending with that count', async () => {
		const { input, first } = await abandoned();
		await first.incrementalPatch({ sync_status: 'failed', sync_error: 'refused' });
		const session = await reclose(input.session.id, '160');
		const row = await writeClosure({ ...input, session, counted: '160', revise: true });
		expect(row.toJSON()).toMatchObject({
			counted: { cash: '160' },
			variance: { cash: '5.0000' },
			sync_status: 'pending',
			sync_error: null,
		});
	});

	it.each(['synced', 'superseded'] as const)(
		'revise leaves a %s closure and the register as they are',
		async (status) => {
			const { input, first } = await abandoned();
			await first.incrementalPatch({ sync_status: status });
			const before = first.getLatest().toJSON();
			const registerBefore = await register();
			const session = await reclose(input.session.id, '160');
			const row = await writeClosure({
				...input,
				session,
				counted: '160',
				orders: [...input.orders, sale('late-sale', session.id, '25')],
				revise: true,
			});
			expect(row.toJSON()).toEqual(before);
			expect(await register()).toEqual(registerBefore);
		}
	);

	it.each(['pending', 'failed'] as const)(
		'without revise (the recovery call) a %s closure is unchanged',
		async (status) => {
			const { input, first } = await abandoned();
			await first.incrementalPatch({ sync_status: status });
			const before = first.getLatest().toJSON();
			const session = await reclose(input.session.id, '160');
			const row = await writeClosure({
				...input,
				session,
				counted: '160',
				otherTenders: {},
				movements: [],
				orders: [],
			});
			expect(row.toJSON()).toEqual(before);
			expect(await register()).toMatchObject({ perpetual_sales_total: '80.0000' });
		}
	);

	// Keeping the snapshot shows the first close's figures on the closure pane after a retry.
	it('keeps the print markers and drops the receipt snapshot of the first close', async () => {
		const { input, first } = await abandoned();
		await first.incrementalPatch({
			printed_at: '2026-09-16T18:00:00.000Z',
			print_count: 2,
			printed_number: 1,
			receipt_snapshot: '{"old":true}',
		});
		const session = await reclose(input.session.id);
		const row = await writeClosure({
			...input,
			session,
			orders: [...input.orders, sale('late-sale', session.id, '25')],
			revise: true,
		});
		expect(row.toJSON()).toMatchObject({
			period_sales_total: '105.0000',
			printed_at: '2026-09-16T18:00:00.000Z',
			print_count: 2,
			printed_number: 1,
		});
		expect(row.toJSON().receipt_snapshot).toBeUndefined();
	});

	// Revert closeSession's hold: the status POST goes out and the outbox sends the old closure.
	it('closeSession holds a close back while its closure is unaccepted, and only then', async () => {
		const { input, first } = await abandoned();
		expect(input.session.toJSON()).toMatchObject({ status: 'closed', sync_status: 'pending' });
		expect((await reclose(input.session.id)).toJSON()).toMatchObject({
			status: 'closed',
			pending_status: 'closed',
			sync_status: 'failed',
		});
		await backToSelling(db, input.session.id);
		await first.incrementalPatch({ sync_status: 'synced' });
		expect((await reclose(input.session.id)).sync_status).toBe('pending');
	});

	// Revert the refused-window check: a sale attaches to a session the store is counting.
	it('no sale attaches to an abandoned refused close while the store is counting it', async () => {
		const { input, first } = await abandoned();
		const session = await db.register_sessions.findOne(input.session.id).exec();
		await session!.incrementalPatch({ server_status: 'counting' });
		await expect(findOpenSession(db, 'register', true)).rejects.toThrow(
			'register_session_not_open'
		);
		await first.incrementalPatch({ sync_status: 'synced' });
		expect((await findOpenSession(db, 'register', true))?.id).toBe(session!.id);
	});
	it('an offline abandon with no closure keeps selling', async () => {
		const { session } = await seed();
		await backToSelling(db, session.id);
		await session.getLatest().incrementalPatch({ server_status: 'counting' });
		expect((await findOpenSession(db, 'register', true))?.id).toBe(session.id);
	});
});
