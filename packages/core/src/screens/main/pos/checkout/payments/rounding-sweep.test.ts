import { sweepDeadRounding } from './rounding-sweep';

let journal: Promise<ReadonlySet<string>> = Promise.resolve(new Set());
jest.mock('@wcpos/query/store-local', () => ({ readJournaledRecordIds: () => journal }));

type Order = Parameters<typeof sweepDeadRounding>[1];
type Payload = Order['payload'];

const roundingFee = (ref: string) => ({
	id: 0,
	name: 'Rounding',
	total: '0.02',
	total_tax: '0.00',
	meta_data: [{ key: '_woocommerce_pos_data', value: { rounding: { payment_ref: ref } } }],
});

describe('sweepDeadRounding', () => {
	it('leaves a fee a press writes while the journal is read (Greptile on #4166)', async () => {
		let payload = { total: '10.03', meta_data: [], fee_lines: [] } as unknown as Payload;
		const order = { uuid: 'order-1', payload, getLatest: () => ({ payload }) };
		let answer!: (ids: ReadonlySet<string>) => void;
		journal = new Promise((resolve) => (answer = resolve));
		const write = jest.fn(async () => true);

		const sweep = sweepDeadRounding({} as never, order, 2, write);
		// Take: its fee lands before its record is journaled or in the ledger.
		payload = { ...payload, total: '10.05', fee_lines: [roundingFee('leg-new')] } as Payload;
		answer(new Set());
		await sweep;

		expect(write).not.toHaveBeenCalled();
	});

	it("still takes off a dead leg's fee that was there before the sweep", async () => {
		const payload = {
			total: '10.05',
			meta_data: [],
			fee_lines: [roundingFee('leg-dead')],
		} as unknown as Payload;
		journal = Promise.resolve(new Set());
		const write = jest.fn(async () => true);

		await sweepDeadRounding({} as never, { uuid: 'order-1', payload }, 2, write);

		const [[resolve, options]] = write.mock.calls as unknown as [
			[(latest: object) => object, object],
		];
		expect(resolve(payload)).toEqual({ fee_lines: [], total: '10.03' });
		// Explicit: the open cart's hold never keeps the removal from the store.
		expect(options).toEqual({ explicit: true });
	});

	// CodeRabbit on #4313: the order slot does not hold back the engine's adoption of the store's
	// paid copy, so it can land between the sweep's read and its write.
	it('a sale adopted paid between the read and the write keeps its fees and total', async () => {
		let payload = {
			total: '10.05',
			status: 'pos-open',
			meta_data: [],
			fee_lines: [roundingFee('leg-dead')],
		} as unknown as Payload;
		const order = { uuid: 'order-1', payload, getLatest: () => ({ payload }) };
		journal = Promise.resolve(new Set());
		// The writer applies what it is handed on the order as it is when the write lands.
		const write = jest.fn(async (change: unknown) => {
			payload = { ...payload, status: 'completed', date_paid_gmt: '2026-12-24T10:00:00' };
			const changes = typeof change === 'function' ? change(payload) : change;
			payload = { ...payload, ...changes };
		});

		await sweepDeadRounding({} as never, order, 2, write);

		expect(payload).toMatchObject({ total: '10.05', fee_lines: [roundingFee('leg-dead')] });
	});
});
