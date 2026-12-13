import type { PaymentMethodDescriptor } from '@wcpos/order-math';

import { method as deviceMethod } from '../payments/device/fixtures.test-utils';
import { startTerminalLeg, type TerminalLegPress } from './start-terminal-leg';

import type { TerminalPaymentsService } from '../../../../../services/terminal-payments';
import type { StampedSale } from '../commit-sale';

let mockDriverStatus: { connection: string; reader: { id: string; transport: string } | null };
jest.mock('../../../../../services/payment-drivers/registry', () => ({
	getDriver: () => ({
		availability: () => ({ available: true }),
		status$: { get: () => mockDriverStatus },
	}),
}));
let mockUuid = 0;
jest.mock('uuid', () => ({ v4: () => `row-${++mockUuid}` }));

const serverMethod = {
	...deviceMethod,
	id: 'terminal',
	capabilities: { ...deviceMethod.capabilities, tips: 'none' },
	capture: {
		mode: 'server',
		provider: 'stripe',
		hardware: {
			discovery: 'server',
			readers: [{ id: 'front', label: 'Front', status: 'online', default: true }],
			default_reader: 'front',
			lock_to_default: false,
		},
		webview_available: false,
	},
} satisfies PaymentMethodDescriptor;

const sale = {
	registerId: 7,
	sessionId: 'session',
	amountMinor: 1250,
	lane: 'online',
	orderId: 42,
} as unknown as StampedSale;

function setup(method: PaymentMethodDescriptor, overrides: Partial<TerminalLegPress> = {}) {
	const calls: string[] = [];
	const intentRow = { current: null as string | null };
	const begin = jest.fn(() => calls.push(`begin:${intentRow.current}`));
	const service = {
		begin,
		readersInUse: () => new Map<string, { orderUuid: string; orderNumber: string }>(),
	} as unknown as TerminalPaymentsService;
	const press: TerminalLegPress = {
		method,
		sale,
		orderId: 42,
		orderUuid: 'order-uuid',
		orderNumber: undefined,
		service,
		deviceTransport: 'bluetooth',
		readerId: 'front',
		approval: { total: '12.50', currency: 'USD' },
		currency: 'USD',
		dp: 2,
		cashierId: 3,
		storeId: 1,
		saveProvenance: jest.fn(async (id: string) => void calls.push(`provenance:${id}`)),
		legPressed: jest.fn((id: string) => void calls.push(`picks:${id}`)),
		intentRow,
		t: (key, values) => (values ? `${key} ${JSON.stringify(values)}` : key),
		...overrides,
	};
	return { press, begin, calls, intentRow };
}

beforeEach(() => {
	mockUuid = 0;
	mockDriverStatus = { connection: 'connected', reader: { id: 'sim', transport: 'bluetooth' } };
});

describe('startTerminalLeg', () => {
	it.each([
		['connecting', 'pos_checkout.reader_connecting'],
		['disconnected', 'pos_checkout.reader_disconnected'],
	])(
		'refuses a device leg while the reader is %s, before anything is minted',
		async (connection, sentence) => {
			mockDriverStatus = { connection, reader: null };
			const { press, begin } = setup(deviceMethod);
			await expect(startTerminalLeg(press)).resolves.toEqual({ kind: 'refused', sentence });
			expect(press.saveProvenance).not.toHaveBeenCalled();
			expect(begin).not.toHaveBeenCalled();
		}
	);

	it('refuses a device leg whose connected reader is on another transport', async () => {
		const { press } = setup(deviceMethod, { deviceTransport: 'tap_to_pay' });
		await expect(startTerminalLeg(press)).resolves.toEqual({
			kind: 'refused',
			sentence: 'pos_checkout.reader_disconnected',
		});
	});

	it('refuses a server leg with no chosen reader, or one another order holds', async () => {
		const unchosen = setup(serverMethod, { readerId: null });
		await expect(startTerminalLeg(unchosen.press)).resolves.toEqual({
			kind: 'refused',
			sentence: 'pos_checkout.choose_a_terminal',
		});
		const held = setup(serverMethod);
		held.press.service = {
			...held.press.service,
			readersInUse: () => new Map([['front', { orderUuid: 'other', orderNumber: '41' }]]),
		} as unknown as TerminalPaymentsService;
		await expect(startTerminalLeg(held.press)).resolves.toEqual({
			kind: 'refused',
			sentence: 'pos_checkout.reader_in_use {"number":"41"}',
		});
	});

	it('throws when there is no terminal service to begin on', async () => {
		const { press } = setup(deviceMethod, { service: null });
		await expect(startTerminalLeg(press)).rejects.toThrow('terminal_service_unavailable');
	});

	it('starts a device leg: provenance, frozen picks and the intent row, then begin', async () => {
		const { press, begin, calls } = setup(deviceMethod);
		await expect(startTerminalLeg(press)).resolves.toEqual({ kind: 'started', rowId: 'row-1' });
		expect(calls).toEqual(['provenance:row-1', 'picks:row-1', 'begin:row-1']);
		expect(begin).toHaveBeenCalledWith(
			expect.objectContaining({
				orderUuid: 'order-uuid',
				orderId: 42,
				orderNumber: '',
				reader: 'sim',
				transport: 'bluetooth',
				offline: false,
				approval: press.approval,
				tipEligibleMinor: 1250,
				row: expect.objectContaining({ id: 'row-1', amount: '12.50', capture_mode: 'device' }),
			})
		);
	});

	it('starts a server leg and names its reader for the hook to remember', async () => {
		const { press, begin, calls } = setup(serverMethod);
		const started = await startTerminalLeg(press);
		expect(started).toEqual({
			kind: 'started',
			rowId: 'row-1',
			reader: expect.objectContaining({ id: 'front', label: 'Front' }),
		});
		expect(calls).toEqual(['provenance:row-1', 'picks:row-1', 'begin:row-1']);
		expect(begin).toHaveBeenCalledWith({
			dp: 2,
			orderUuid: 'order-uuid',
			orderId: 42,
			orderNumber: '42',
			row: expect.objectContaining({ id: 'row-1', capture_mode: 'server' }),
			reader: 'front',
			approval: press.approval,
		});
	});
});
