import {
	type Correction,
	deriveSettled,
	type RecordedFigures,
	settledRow,
} from './settled-figures';

const recorded = {
	expected: { cash: '100.0000', card: '20.0000' },
	counted: { cash: '98.0000', card: '20.0000' },
	variance: { cash: '-2.0000', card: '0.0000' },
	period_sales_total: '120.0000',
	period_refunds_total: '5.0000',
	perpetual_sales_total: '1000.0000',
	perpetual_refunds_total: '50.0000',
};
const correction = (
	id: number,
	type: Correction['type'],
	figures: Correction['figures'],
	created_at = '2026-09-17 12:00:00'
): Correction => ({
	id,
	type,
	figures,
	created_at,
	actor: { id: 1, name: 'Pat' },
	approver: null,
	reason: 'Audit',
});
// Revert: mutate the recorded baseline or emit unchanged comparison fields.
it('preserves the baseline and omits untouched figures', () => {
	const result = deriveSettled(recorded, []);
	expect(result.settled).toEqual(recorded);
	expect([...result.touched]).toEqual([]);
});
// Revert: omit late activity deltas or update only period, not perpetual totals.
it('adds late cash/card sales and refund deltas to both total pairs', () => {
	const result = deriveSettled(recorded, [
		correction(1, 'late_sale', {
			expected_delta: { cash: '0.0001', card: '2.1000' },
			sales_delta: '2.2001',
			refunds_delta: '0.1000',
		}),
	]);
	expect(result.settled.expected).toEqual({ cash: '100.0001', card: '22.1000' });
	expect(result.settled.variance).toEqual({ cash: '-2.0001', card: '-2.1000' });
	expect(result.settled.period_sales_total).toBe('122.2001');
	expect(result.settled.perpetual_sales_total).toBe('1002.2001');
	expect(result.settled.period_refunds_total).toBe('5.1000');
	expect(result.settled.perpetual_refunds_total).toBe('50.1000');
	expect(result.touched.has('counted.cash')).toBe(false);
	expect(recorded.expected.cash).toBe('100.0000');
});
// Revert: ignore late_refund corrections (the plugin sends them since roadmap#329).
it('takes a late refund off expected and adds it to both refund totals', () => {
	const result = deriveSettled(recorded, [
		correction(1, 'late_refund', { expected_delta: { cash: '-5.0000' }, refunds_delta: '5.0000' }),
	]);
	expect(result.settled.expected).toEqual({ cash: '95.0000', card: '20.0000' });
	expect(result.settled.variance.cash).toBe('3.0000');
	expect(result.settled.period_refunds_total).toBe('10.0000');
	expect(result.settled.perpetual_refunds_total).toBe('55.0000');
	expect(result.settled.period_sales_total).toBe('120.0000');
	expect(result.touched.has('expected.cash')).toBe(true);
});
// Revert: infer movement signs from raw amounts instead of applying server-normalized cash_delta.
it.each([
	['paid in', '3.0000', '103.0000'],
	['paid out', '-3.0000', '97.0000'],
	['void paid out', '3.0000', '103.0000'],
])('%s uses the signed cash delta', (_, delta, expected) => {
	expect(
		deriveSettled(recorded, [correction(1, 'late_movement', { cash_delta: delta })]).settled
			.expected.cash
	).toBe(expected);
});
// Revert: add recounts, trust their stale variance, process duplicates, or retain arrival order.
it('orders by timestamp/id, deduplicates, replaces supplied counts and recomputes variance once', () => {
	const recount = correction(2, 'recount', {
		counted: { cash: '105.0000' },
		variance: { cash: '999.0000' },
	});
	const result = deriveSettled(recorded, [
		correction(3, 'late_movement', { cash_delta: '0.0002' }, '2026-09-17 13:00:00'),
		recount,
		correction(1, 'recount', { counted: { cash: '101.0000' } }),
		recount,
	]);
	expect(result.settled.counted).toEqual({ cash: '105.0000', card: '20.0000' });
	expect(result.settled.variance.cash).toBe('4.9998');
	expect([...result.touched].sort()).toEqual(['counted.cash', 'expected.cash', 'variance.cash']);
});
// Revert: flag every correction field rather than only final changes.
it('omits figures whose corrections cancel', () => {
	expect([
		...deriveSettled(recorded, [
			correction(1, 'late_movement', { cash_delta: '0.1000' }),
			correction(2, 'late_movement', { cash_delta: '-0.1000' }),
		]).touched,
	]).toEqual([]);
});
// Revert: enumerate the whole server/local row instead of only financial fields (nullable metadata crashes).
it('accepts a complete closure row without inspecting nonfinancial metadata', () => {
	const row = { ...recorded, server_number: null, approved_by: null, corrections: [] };
	expect([...deriveSettled(row, []).touched]).toEqual([]);
});

// Revert: apply recount as a delta, trust its old variance, or mutate the recorded template envelope.
it('projects the overnight corrections fixture without changing the recorded document', () => {
	const local = require('./__fixtures__/closure-local-row.json');
	const fixture = require('./__fixtures__/corrections-dst.json');
	const before = JSON.stringify(local);
	const result = deriveSettled(local, fixture.corrections);
	expect(result.settled).toMatchObject(fixture.settled);
	expect([...result.touched].sort()).toEqual(fixture.touched);
	expect(JSON.stringify(local)).toBe(before);
});

// Revert: recalculate variance only for counted tenders.
it('reports a shortfall for a tender introduced after counting', () => {
	const result = deriveSettled(recorded, [
		correction(1, 'late_sale', { expected_delta: { voucher: '12.3400' } }),
	]);
	expect(result.settled.variance.voucher).toBe('-12.3400');
	expect(result.touched.has('variance.voucher')).toBe(true);
});

// Revert: settle a row with no corrections, or a blind view that carries no expected figures.
it('settles a row only by the corrections it carries, and never a blind view', () => {
	const recount = correction(1, 'recount', { counted: { cash: '101.0000' } });
	expect(settledRow({ ...recorded, corrections: [recount] })).toMatchObject({
		counted: { cash: '101.0000' },
		variance: { cash: '1.0000' },
	});
	const plain = { ...recorded, corrections: [] };
	expect(settledRow(plain)).toBe(plain);
	const blind = { ...recorded, expected: undefined, corrections: [recount] };
	expect(settledRow(blind as unknown as typeof recorded)).toBe(blind);
});

// Revert: drop the null guard in the touched loop (Object.entries(null) throws on a blind doc).
it('skips null and absent totals without throwing (Sentry 7838448400)', () => {
	const doc: Record<string, unknown> = {
		...recorded,
		period_sales_total: null,
		period_refunds_total: null,
	};
	delete doc.perpetual_sales_total;
	delete doc.perpetual_refunds_total;
	let touched: string[] = [];
	expect(() => {
		touched = [...deriveSettled(doc as unknown as typeof recorded, []).touched];
	}).not.toThrow();
	expect(touched).toEqual([]);
});

// Revert: drop the optional chaining on the recorded per-tender lookup.
it('compares a corrected tender against a null recorded figure set without throwing', () => {
	const doc = { ...recorded, expected: null } as unknown as typeof recorded;
	let touched = new Set<string>();
	expect(() => {
		touched = deriveSettled(doc, [
			correction(1, 'late_sale', { expected_delta: { cash: '5.0000' } }),
		]).touched;
	}).not.toThrow();
	expect(touched.has('expected.cash')).toBe(true);
});

describe('sale facts of a late sale (#4265, #4262)', () => {
	const sale = { rate: 10, name: 'VAT 10%', net: '0.9900', tax: '0.1000', gross: '1.0900' };
	const twice = { ...sale, net: '1.9800', tax: '0.2000', gross: '2.1800' };
	const empty = { transaction_count: 0, items_sold: '0', tax_rates: {}, average_sale: '0.0000' };
	const sold = {
		transaction_count: 1,
		items_sold: '1',
		tax_rates: { '1': sale },
		average_sale: '1.0900',
	};
	const partial = { ...recorded, period_sales_total: '0.5000', breakdowns: empty };
	const paid = { ...recorded, period_sales_total: '1.0900', breakdowns: sold };
	const balance = { expected_delta: { cash: '0.5900' }, sales_delta: '0.5900' };
	const storeRate = { ...sale, rate: 1 };
	const facts = {
		transaction_count: 1,
		items_sold: '1',
		discounts: { count: 0, amount: '0.0000' },
		tax_rates: { '1': storeRate },
	};
	const completionFigures = { ...balance, sale_facts: facts };
	const completion = correction(1, 'late_sale', completionFigures);
	const noTenders = {
		expected_delta: { cash: '0.0000' },
		sales_delta: '0.0000',
		refunds_delta: '0.0000',
		tender_rows: [],
	};
	const movedFigures = {
		...noTenders,
		sale_facts: {
			transaction_count: 0,
			items_sold: '-1',
			tax_rates: { '1': { ...storeRate, net: '-0.9900', tax: '-0.1000', gross: '-1.0900' } },
		},
	};
	const moved = correction(1, 'late_sale', movedFigures);

	function settle<R extends RecordedFigures>(row: R, ...corrections: Correction[]) {
		const before = JSON.stringify(row);
		const { settled, touched } = deriveSettled(row, corrections);
		expect(JSON.stringify(row)).toBe(before);
		return { settled: settled as R, touched };
	}

	it('F1: adds the sale when the balance is paid after closing', () => {
		const { settled } = settle(partial, completion);
		expect(settled.period_sales_total).toBe('1.0900');
		expect(settled.breakdowns).toEqual({ ...sold, tax_rates: { '1': storeRate } });
	});

	it.each([
		{ id: 'F2', sales: '0.0000', items: '1', rate: sale, total: '1.0900' },
		{ id: 'F3', sales: '1.0900', items: '2', rate: twice, total: '2.1800' },
	])(
		'$id: a sale completed again keeps its first count and gives its facts to its last closure',
		({ sales, items, rate, total }) => {
			const { settled, touched } = settle(paid, moved);
			expect(settled.period_sales_total).toBe('1.0900');
			expect(settled.breakdowns).toEqual({
				...empty,
				transaction_count: 1,
				average_sale: '1.0900',
			});
			expect([...touched]).toEqual([]);
			const second = {
				...recorded,
				period_sales_total: sales,
				breakdowns: { transaction_count: 1, items_sold: items, tax_rates: { '1': rate } },
			};
			const first = settled.breakdowns;
			const last = second.breakdowns;
			expect(Number(first.tax_rates?.['1']?.tax ?? 0) + Number(last.tax_rates['1'].tax)).toBe(
				Number(rate.tax)
			);
			expect(Number(first.items_sold) + Number(last.items_sold)).toBe(Number(items));
			expect(first.transaction_count + last.transaction_count).toBe(2);
			expect(Number(settled.period_sales_total) + Number(second.period_sales_total)).toBe(
				Number(total)
			);
		}
	);

	it('F4: leaves every breakdown as recorded for a money-only correction', () => {
		const { settled } = settle(partial, correction(1, 'late_sale', balance));
		expect(settled.period_sales_total).toBe('1.0900');
		expect(settled.breakdowns).toEqual(empty);
	});

	it('F5: empty tender rows without facts leave the closure unchanged', () => {
		const { settled } = settle(paid, correction(1, 'late_sale', noTenders));
		expect(settled).toEqual(paid);
	});

	it('F6: adds items and tax even when the count delta is zero', () => {
		const figures = {
			expected_delta: { cash: '1.0900' },
			sales_delta: '1.0900',
			sale_facts: { ...facts, transaction_count: 0 },
		};
		const { settled } = settle(paid, correction(1, 'late_sale', figures));
		expect(settled.period_sales_total).toBe('2.1800');
		expect(settled.breakdowns).toEqual({
			transaction_count: 1,
			items_sold: '2',
			tax_rates: { '1': twice },
			average_sale: '2.1800',
		});
	});

	it('F7: leaves unrecorded figures absent', () => {
		const row = { ...recorded, period_sales_total: '0.5000' };
		const { settled } = settle({ ...row, breakdowns: { transaction_count: 0 } }, completion);
		expect(settled.period_sales_total).toBe('1.0900');
		expect(settled.breakdowns).toStrictEqual({ transaction_count: 1 });
		const bare = settle(row, completion).settled;
		expect(bare.period_sales_total).toBe('1.0900');
		expect(bare).not.toHaveProperty('breakdowns');
	});

	it('F8: applies each discount delta once and keeps the new rate’s name and ID', () => {
		const discounts = { count: 2, amount: '1.0000' };
		const other = { rate: 2, name: 'VAT 5%', net: '1.0000', tax: '0.0500', gross: '1.0500' };
		const added = {
			sales_delta: '0',
			sale_facts: { discounts: { count: 1, amount: '0.2500' }, tax_rates: { '2': other } },
		};
		const reduced = {
			sales_delta: '0',
			sale_facts: { discounts: { count: -1, amount: '-0.1000' } },
		};
		const first = correction(1, 'late_sale', added);
		const second = correction(2, 'late_sale', reduced);
		const { settled } = settle(
			{ ...paid, breakdowns: { ...sold, discounts } },
			first,
			first,
			second
		);
		expect(settled.period_sales_total).toBe('1.0900');
		expect(settled.breakdowns).toEqual({
			...sold,
			discounts: { count: 2, amount: '1.1500' },
			tax_rates: { '1': sale, '2': other },
		});
	});

	it('F9: settles the sale facts carried by a row', () => {
		const row = { ...partial, corrections: [completion] };
		const before = JSON.stringify(row);
		const settled = settledRow(row);
		expect(JSON.stringify(row)).toBe(before);
		expect(settled.period_sales_total).toBe('1.0900');
		expect(settled.breakdowns).toEqual({ ...sold, tax_rates: { '1': storeRate } });
	});

	it('F10: adds a sale without tax and keeps the recorded tax', () => {
		const tax_rates = [] as unknown as Record<string, typeof sale>;
		const figures = {
			sales_delta: '1.0900',
			sale_facts: { transaction_count: 1, items_sold: '1', tax_rates },
		};
		const { settled } = settle(paid, correction(1, 'late_sale', figures));
		expect(settled.breakdowns.transaction_count).toBe(2);
		expect(settled.breakdowns.items_sold).toBe('2');
		expect(settled.breakdowns.tax_rates).toEqual(sold.tax_rates);
	});
});
