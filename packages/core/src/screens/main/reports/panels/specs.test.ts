import { createTestT } from '../../../../../jest/translate';
import { salesFigures } from '../report/sales-figures';
import { panelCsv } from './export-csv';
import { panelSpec } from './specs';
import { panelCsv } from './export-csv';

import type { RefundRow, ReportOrder } from '../context';

const money = (value: number | null | undefined) => `£${Number(value).toFixed(2)}`;
function inputs(orders: ReportOrder[], refunds?: RefundRow[]) {
	return {
		figures: salesFigures({ orders, refunds }),
		view: {
			orders,
			names: { cashier: { '7': 'Sam' }, register: {}, store: {} },
		} as Parameters<typeof panelSpec>[4],
		formats: {
			money,
			number: String,
			quantity: (n: number | null | undefined) => `qty:${n}`,
			percent: (n: number | null | undefined) => Number(n).toFixed(1),
		},
		t: createTestT(),
	};
}
const specOf = (id: Parameters<typeof panelSpec>[0], data: ReturnType<typeof inputs>) =>
	panelSpec(id, data.figures, data.formats, data.t, data.view);
// Wrong columns, truncation, monetary quantity formatting, and per-order rather than per-refund rows break these.
it('payments rows carry method, orders, amount and share with a total', () => {
	const spec = specOf(
		'payments',
		inputs([{ uuid: 'a', total: '10', payment_method: 'cash' }] as ReportOrder[])
	);
	expect(spec.head).toEqual(['Method', 'Orders', 'Amount', 'Share']);
	expect(spec.rows[0].cells).toEqual(['Cash', '1', '£10.00', '100.0%']);
	expect(spec.total).toEqual(['Total', '1', '£10.00', '']);
});
it('the products panel lists every product, not four', () => {
	const spec = specOf(
		'products',
		inputs([
			{
				uuid: 'a',
				total: '50',
				line_items: Array.from({ length: 5 }, (_, i) => ({
					product_id: i + 1,
					name: `Product ${i}`,
					quantity: 1.5,
					total: '10',
				})),
			},
		] as ReportOrder[])
	);
	expect(spec.rows).toHaveLength(5);
	expect(spec.rows[4].cells).toEqual(['Product 4', 'qty:1.5', '£10.00']);
	expect(spec.total).toEqual(['All products', 'qty:7.5', '£50.00']);
});
it('taxes gross is net plus tax and a dash without a net', () => {
	const data = inputs([]);
	data.figures = {
		...data.figures,
		taxesByRate: {
			rows: [
				{ rateId: 1, label: 'VAT', net: 10, tax: 2, share: 0.5 },
				{ rateId: 2, label: '', net: null, tax: 2, share: 0.5 },
			],
			net: 10,
			tax: 4,
			gross: 14,
		},
	};
	const spec = specOf('taxes', data);
	expect(spec.rows.map((row) => row.cells)).toEqual([
		['VAT', '£10.00', '£2.00', '£12.00'],
		['Tax', '—', '£2.00', '—'],
	]);
	expect(spec.total).toEqual(['Total', '£10.00', '£4.00', '£14.00']);
});
it("one row per period refund with the parent's number when local", () => {
	const data = inputs(
		[{ id: 4, uuid: 'a', number: '42', refunds: [{ total: '-90' }] }] as ReportOrder[],
		[
			{
				id: 1,
				parent_id: 4,
				parentNumber: '42',
				date_created_gmt: '2026-07-15T10:00:00',
				amount: '2',
				reason: 'Damaged',
			},
			{ id: 2, parent_id: 8, date_created_gmt: '2026-07-15T10:00:00', total: '-3' },
		]
	);
	data.view.orderTime = () => '12:00';
	const spec = specOf('refunds', data);
	expect(spec.rows.map((row) => row.cells)).toEqual([
		['#42', '12:00', 'Damaged', '£2.00'],
		['#8', '12:00', '—', '£3.00'],
	]);
	expect(spec.total).toEqual(['Refunded', '', '', '£5.00']);
});
it('cashiers average is amount over orders', () => {
	const data = inputs([]);
	data.view.orders = [{ uuid: 'a' }, { uuid: 'b' }] as ReportOrder[];
	data.figures = {
		...data.figures,
		byCashier: [{ key: '7', orders: 2, amount: 15, share: 1 }],
		gross: 15,
		average: 7.5,
	};
	const spec = specOf('cashiers', data);
	expect(spec.rows[0].cells).toEqual(['Sam', '2', '£7.50', '£15.00']);
	expect(spec.total).toEqual(['Total', '2', '£7.50', '£15.00']);
});
it('categories retain unknown and uncategorised rows and fractional quantities', () => {
	const data = inputs([]);
	const parts = [
		{ key: 'unknown', label: '', quantity: 1.5, amount: 3, share: 0.75 },
		{ key: 'uncategorised', label: '', quantity: 1, amount: 1, share: 0.25 },
	];
	data.figures = {
		...data.figures,
		categories: {
			...data.figures.categories,
			netOfRefunds: () => ({ parts, unknownLines: 0, totalLines: 0, total: 4 }),
		},
	};
	expect(specOf('categories', data).rows.map((row) => row.cells)).toEqual([
		['Unknown product', 'qty:1.5', '£3.00', '75.0%'],
		['Uncategorised', 'qty:1', '£1.00', '25.0%'],
	]);
});

it('the categories and brands Total row is the rounded total of the rows, net of refunds (F6)', () => {
	const data = inputs(
		[
			{
				total: '60.01',
				line_items: [
					{ product_id: 1, total: '40.005', quantity: 2 },
					{ product_id: 2, total: '20.005', quantity: 1 },
				],
			},
		] as ReportOrder[],
		[{ line_items: [{ product_id: 1, total: '-20', quantity: -1 }] }] as RefundRow[]
	);
	const directory = [
		{ id: 1, categories: [{ id: 2 }], brands: [{ id: 4 }] },
		{ id: 2, categories: [{ id: 3 }], brands: [{ id: 4 }] },
	];
	data.view.directory = directory;
	const total = data.figures.categories.netOfRefunds(directory).total;
	expect(total).toBe(40.01);
	for (const id of ['categories', 'brands'] as const) {
		const spec = specOf(id, data);
		expect(spec.totalRaw[2]).toBe(total);
		expect(spec.total[2]).toBe(money(total));
	}
});

const costInputs = () =>
	inputs([
		{
			uuid: 'a',
			line_items: [{ product_id: 1, total: '100', quantity: 2, cost_of_goods_sold: { value: 25 } }],
		},
	] as ReportOrder[]);

it('the margin columns appear only when the feature is on', () => {
	const data = costInputs();
	expect(specOf('products', data).keys).toEqual(['product', 'qty', 'amount']);
	data.view.orders[0].cost_of_goods_sold = { total_value: 25 };
	const spec = specOf('products', data);
	expect(spec.keys).toEqual(['product', 'qty', 'amount', 'cost', 'profit', 'margin']);
	expect(spec.rows[0].cells.slice(3)).toEqual(['£25.00', '£75.00', '75.0%']);
	expect(spec.rows[0].raw.slice(3)).toEqual([25, 75, 75]);
	expect(spec.types.slice(3)).toEqual(['money', 'money', 'number']);
	expect(spec.align.slice(3)).toEqual(['right', 'right', 'right']);
});

it('withholdCosts drops cost, profit and margin from the products, categories and brands panels', () => {
	const data = costInputs();
	data.view.orders[0].cost_of_goods_sold = { total_value: 25 };
	const keys = ['cost', 'profit', 'margin'];
	expect(specOf('products', data).keys).toEqual(expect.arrayContaining(keys));
	data.view.withholdCosts = true;
	for (const id of ['products', 'categories', 'brands'] as const) {
		const spec = specOf(id, data);
		for (const key of keys) expect(spec.keys).not.toContain(key);
		expect(spec.missing).toBeUndefined();
		expect(panelCsv(spec).split('\r\n')[0]).not.toContain('Cost');
	}
});
it('a row with every cost missing shows dashes', () => {
	const spec = specOf(
		'products',
		inputs([
			{
				uuid: 'a',
				cost_of_goods_sold: {},
				line_items: [{ product_id: 1, total: '50', quantity: 2 }],
			},
		] as ReportOrder[])
	);
	expect(spec.rows[0].cells.slice(3)).toEqual(['—', '—', '—']);
	expect(spec.rows[0].raw.slice(3)).toEqual(['', '', '']);
});
it('the total row sums cost and profit and carries the overall margin', () => {
	const spec = specOf(
		'products',
		inputs([
			{
				uuid: 'a',
				cost_of_goods_sold: {},
				line_items: [
					{ product_id: 1, total: '100', quantity: 1, cost_of_goods_sold: { value: 25 } },
					{ product_id: 2, total: '50', quantity: 2, cost_of_goods_sold: { value: 20 } },
					{ product_id: 3, total: '30', quantity: 1 },
				],
			},
		] as ReportOrder[])
	);
	expect(spec.total.slice(3)).toEqual(['£45.00', '£105.00', '70.0%']);
});
it('the brands spec', () => {
	const data = inputs([
		{
			uuid: 'a',
			cost_of_goods_sold: {},
			line_items: [{ product_id: 1, total: '10', quantity: 1.5, cost_of_goods_sold: { value: 4 } }],
		},
	] as ReportOrder[]);
	data.view.directory = [{ id: 1, brands: [{ id: 3, name: 'Acme' }] }];
	const spec = specOf('brands', data);
	expect(spec.head).toEqual(['Brand', 'Qty', 'Amount', 'Cost', 'Profit', 'Margin %', 'Share']);
	expect(spec.rows[0].cells).toEqual([
		'Acme',
		'qty:1.5',
		'£10.00',
		'£4.00',
		'£6.00',
		'60.0%',
		'100.0%',
	]);
});
it('category panels keep assigned categories and translated parent chains', () => {
	const data = inputs([
		{
			uuid: 'a',
			line_items: [
				{ product_id: 1, total: '10', quantity: 1 },
				{ product_id: 2, total: '20', quantity: 2 },
			],
		},
	] as ReportOrder[]);
	data.view.directory = [
		{ id: 1, categories: [{ id: 2, name: 'Beans' }] },
		{ id: 2, categories: [{ id: 3, name: 'Ground' }] },
	];
	data.view.categoryTree = new Map([
		[1, { id: 1, name: 'Coffee', parent: 0 }],
		[2, { id: 2, name: 'Beans', parent: 1 }],
		[3, { id: 3, name: 'Ground', parent: 1 }],
	]);
	const spec = specOf('categories', data);
	expect(spec.rows.map((row) => [row.key, row.cells[0]])).toEqual([
		['3', 'Coffee › Ground'],
		['2', 'Coffee › Beans'],
	]);
});
it('rounded totals sum their displayed rows at the store precision', () => {
	const data = inputs([
		{
			uuid: 'a',
			cost_of_goods_sold: {},
			line_items: [
				{ product_id: 1, total: '1', quantity: 1, cost_of_goods_sold: { value: 0.004 } },
				{ product_id: 2, total: '1', quantity: 1, cost_of_goods_sold: { value: 0.004 } },
			],
		},
	] as ReportOrder[]);
	const spec = specOf('products', data);
	expect(spec.totalRaw.slice(3)).toEqual([0, 2, 100]);
});

// Footers must describe their rows, not unrelated period totals; names must never expose ids.
it('channels spec: a row per channel, total sums its rows', () => {
	const data = inputs([
		{ total: '6', created_via: 'woocommerce-pos' },
		{ total: '4', created_via: 'checkout' },
	] as ReportOrder[]);
	data.figures = { ...data.figures, gross: 999 };
	const spec = specOf('channels', data);
	expect(spec.keys).toEqual(['channel', 'orders', 'amount', 'share']);
	expect(spec.head).toEqual(['Channel', 'Orders', 'Amount', 'Share']);
	expect(spec.rows.map((row) => row.cells)).toEqual([
		['In store', '1', '£6.00', '60.0%'],
		['Online', '1', '£4.00', '40.0%'],
	]);
	expect(spec.total).toEqual(['Total', '2', '£10.00', '100.0%']);
	expect(spec.totalRaw).toEqual(['Total', 2, 10, 100]);
	expect(spec.types).toEqual(['text', 'number', 'money', 'number']);
	expect(specOf('channels', inputs([])).totalRaw).toEqual(['Total', 0, 0, 0]);
});
it('registers spec: names through registerNames, unknown fallback', () => {
	const data = inputs([]);
	data.figures = {
		...data.figures,
		byRegister: [
			{ key: 'front', orders: 2, amount: 6, share: 0.6 },
			{ key: 'unresolved-id', orders: 1, amount: 4, share: 0.4 },
		],
	};
	data.view.names.register = { front: 'Front' };
	const spec = specOf('registers', data);
	expect(spec.keys).toEqual(['register', 'orders', 'avg_order', 'amount']);
	expect(spec.head).toEqual(['Register', 'Orders', 'Avg order', 'Amount']);
	expect(spec.rows.map((row) => row.cells)).toEqual([
		['Front', '2', '£3.00', '£6.00'],
		['Unknown', '1', '£4.00', '£4.00'],
	]);
	expect(spec.total).toEqual(['Total', '3', '£3.33', '£10.00']);
	expect(spec.totalRaw).toEqual(['Total', 3, 10 / 3, 10]);
	expect(spec.types).toEqual(['text', 'number', 'money', 'money']);
	expect(specOf('registers', inputs([])).totalRaw).toEqual(['Total', 0, 0, 0]);
});
it('registers spec: the online and no-register remainders are named rows, never Unknown', () => {
	const data = inputs([]);
	data.figures = {
		...data.figures,
		byRegister: [
			{ key: 'front', orders: 1, amount: 6, share: 0.6 },
			{ key: 'online', orders: 1, amount: 3, share: 0.3 },
			{ key: 'unregistered', orders: 1, amount: 1, share: 0.1 },
		],
	};
	data.view.names.register = { front: 'Front' };
	const spec = specOf('registers', data);
	expect(spec.rows.map((row) => row.cells[0])).toEqual(['Front', 'Online', 'No register']);
	expect(spec.total).toEqual(['Total', '3', '£3.33', '£10.00']);
});

it('stores spec names stores and remainders with averages and a total', () => {
	const data = inputs([]);
	data.figures = {
		...data.figures,
		byStore: [
			{ key: '7', orders: 2, amount: 10, share: 0.5 },
			{ key: '99', orders: 1, amount: 5, share: 0.25 },
			{ key: 'online', orders: 1, amount: 3, share: 0.15 },
			{ key: 'unassigned', orders: 1, amount: 2, share: 0.1 },
		],
	};
	data.view.names.store = { '7': 'Front shop' };
	const spec = specOf('stores', data);
	expect(spec.keys).toEqual(['store', 'orders', 'avg_order', 'amount']);
	expect(spec.head).toEqual(['Store', 'Orders', 'Avg order', 'Amount']);
	expect(spec.rows.map((row) => row.raw)).toEqual([
		['Front shop', 2, 5, 10],
		['Unknown', 1, 5, 5],
		['Online', 1, 3, 3],
		['No store', 1, 2, 2],
	]);
	expect(spec.totalRaw).toEqual(['Total', 5, 4, 20]);
	expect(specOf('stores', inputs([])).totalRaw).toEqual(['Total', 0, 0, 0]);
});

it('marks order rows through the view without adding cells or CSV columns', () => {
	const data = inputs([
		{
			uuid: 'a',
			number: '42',
			total: '10',
			payment_method: 'cash',
			meta_data: [{ key: '_pos_user', value: '7' }],
		},
	] as ReportOrder[]);
	data.view.orderTime = () => '09:12';
	const unmarked = specOf('orders', data);
	Object.assign(data.view, { orderLate: () => true });
	const marked = specOf('orders', data);
	expect(marked.rows[0]).toMatchObject({ late: true });
	expect(marked.rows[0].cells).toEqual(['#42', '09:12', 'Sam', 'Cash', '£10.00', 'Yes']);
	expect(marked.rows[0].cells).toEqual(unmarked.rows[0].cells);
	expect(marked.rows[0].raw).toEqual(unmarked.rows[0].raw);
	expect(panelCsv(marked)).toBe(panelCsv(unmarked));
});
