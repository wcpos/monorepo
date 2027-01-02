import { createCartConfig } from '@wcpos/order-math';

import { roundingFee } from './rounding-fee';

jest.mock('uuid', () => ({ v4: () => 'line-uuid' }));
// Nothing is journaled: a leg with no live row has a dead fee.
jest.mock('@wcpos/query/store-local', () => ({ readJournaledRecordIds: async () => [] }));

type Press = Parameters<typeof roundingFee>[0];
type Payload = Press['target']['payload'];

const cartConfig = createCartConfig({
	rates: [],
	allRates: [],
	calcTaxes: true,
	pricesIncludeTax: false,
	taxRoundAtSubtotal: false,
	dp: 2,
	shippingTaxClass: '',
	taxClassSlugs: ['standard'],
	calcDiscountsSequentially: false,
});

// The stored total (10.03) differs from the lines (9.00): the fee moves the stored one.
function setup({ roundingMinor = 2, writes = true } = {}) {
	let payload = {
		total: '10.03',
		meta_data: [],
		line_items: [{ name: 'Item', quantity: 1, total: '9.00', total_tax: '0.00' }],
	} as unknown as Payload;
	const target = { uuid: 'order-1', payload, getLatest: () => ({ payload }) };
	const calls: string[] = [];
	// Resolved on the order as it is at the write, as the ledger writer does.
	const write = jest.fn(
		async (resolve: (latest: Record<string, unknown>) => object, _?: object) => {
			const changes = resolve(payload as unknown as Record<string, unknown>) as { total: string };
			calls.push(`write ${changes.total}`);
			payload = { ...payload, ...changes } as Payload;
			return writes;
		}
	);
	const rounding = roundingFee({
		storeDB: {} as Press['storeDB'],
		target,
		dp: 2,
		roundingMinor,
		rounding: { increment: '0.05', mode: 'nearest' } as Press['rounding'],
		cartConfig,
		t: ((key: string) => key) as Press['t'],
		write,
	});
	const send = (outcome: { kind: string } | Error) => async () => {
		calls.push('send');
		if (outcome instanceof Error) throw outcome;
		return outcome;
	};
	return { rounding, write, calls, send, latest: () => payload };
}

const posData = (fee: unknown) =>
	(fee as { meta_data: { key: string; value: Record<string, unknown> }[] }).meta_data.find(
		({ key }) => key === '_woocommerce_pos_data'
	)?.value;

describe('roundingFee', () => {
	it("a close's changes add the fee with a null ref and move the stored total by it alone", () => {
		const { rounding, latest } = setup();
		const changes = rounding.closeChanges(latest()) as { fee_lines: unknown[]; total: string };
		expect(changes.total).toBe('10.05');
		expect(changes.fee_lines).toHaveLength(1);
		expect(changes.fee_lines[0]).toMatchObject({ name: 'pos_checkout.rounding', total: '0.02' });
		expect(posData(changes.fee_lines[0])).toMatchObject({
			amount: '0.02',
			rounding: { increment: '0.05', mode: 'nearest', payment_ref: null },
		});
	});

	it('a close with no rounding changes nothing', () => {
		const { rounding, latest } = setup({ roundingMinor: 0 });
		expect(rounding.closeChanges(latest())).toEqual({});
	});

	it('a recorded leg keeps the fee it wrote before the record', async () => {
		const { rounding, calls, send, latest } = setup();
		await expect(rounding.record('pay-1', send({ kind: 'recorded' }))).resolves.toEqual({
			kind: 'recorded',
		});
		expect(calls).toEqual(['write 10.05', 'send']);
		expect(posData(latest().fee_lines![0])).toMatchObject({ rounding: { payment_ref: 'pay-1' } });
	});

	it('an unanswered record keeps its fee: the journal re-sends it at the rounded amount', async () => {
		const { rounding, calls, send } = setup();
		await rounding.record('pay-1', send({ kind: 'unknown' }));
		expect(calls).toEqual(['write 10.05', 'send']);
	});

	it('a refused record takes its fee back off', async () => {
		const { rounding, calls, send, latest } = setup();
		await rounding.record('pay-1', send({ kind: 'refused' }));
		expect(calls).toEqual(['write 10.05', 'send', 'write 10.03']);
		expect(latest().fee_lines).toEqual([]);
	});

	// The payment's pre-flight pushes the fee; nothing pushes its removal, so an open cart's hold
	// would keep it from the store until the next press. The removal is the explicit write.
	it.each([
		['refused', { kind: 'refused' }],
		['thrown', new Error('boom')],
	] as const)('a %s record writes its fee unreleased and its removal explicit', async (_, out) => {
		const { rounding, write, send } = setup();
		await rounding.record('pay-1', send(out)).catch(() => undefined);
		expect(write.mock.calls.map(([, options]) => options)).toEqual([undefined, { explicit: true }]);
	});

	it('a thrown record takes its fee back off and rethrows', async () => {
		const { rounding, calls, send } = setup();
		await expect(rounding.record('pay-1', send(new Error('boom')))).rejects.toThrow('boom');
		expect(calls).toEqual(['write 10.05', 'send', 'write 10.03']);
	});

	it('a failed fee write throws before the record is sent', async () => {
		const { rounding, calls, send } = setup({ writes: false });
		await expect(rounding.record('pay-1', send({ kind: 'recorded' }))).rejects.toThrow(
			'rounding_fee_failed'
		);
		expect(calls).toEqual(['write 10.05']);
	});

	it('an unrounded leg, or one with no payment id, writes no fee', async () => {
		for (const [roundingMinor, paymentId] of [
			[0, 'pay-1'],
			[2, undefined],
		] as const) {
			const { rounding, write, send } = setup({ roundingMinor });
			await rounding.record(paymentId, send({ kind: 'recorded' }));
			expect(write).not.toHaveBeenCalled();
		}
	});
});
