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

		// Explicit: the open cart's hold never keeps the removal from the store.
		expect(write).toHaveBeenCalledWith({ fee_lines: [], total: '10.03' }, { explicit: true });
	});
});
