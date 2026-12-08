import { holdLiveTab, LiveTabNotOwnedError } from '@wcpos/database/live-tab';
import { getLogger } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';
import type { PaymentRow } from '@wcpos/order-math';

import { createDeviceLeg } from '../../screens/main/pos/checkout/payments/device/device-leg';
import {
	method as deviceMethod,
	row as deviceRow,
} from '../../screens/main/pos/checkout/payments/device/fixtures.test-utils';
import {
	createServerLeg,
	VETO_VOID_MAX_ATTEMPTS,
	VETO_VOID_RETRY_MS,
} from '../../screens/main/pos/checkout/payments/server/server-leg';
import { registerDriver } from '../payment-drivers/registry';
import { createSimulatedDriver } from '../payment-drivers/simulated-driver';
import { passThroughPoster } from './pass-through-poster.test-utils';
import { TerminalPaymentsService } from './service';
import {
	getTerminalPaymentsService,
	getTerminalPaymentsServiceStartVersion,
	startTerminalPaymentsService,
	stopTerminalPaymentsService,
	subscribeTerminalPaymentsServiceStart,
} from './index';

import type { CollectResult } from '../payment-drivers/types';
jest.mock('@wcpos/database/live-tab', () => ({
	...jest.requireActual('@wcpos/database/live-tab'),
	holdLiveTab: jest.fn(() => jest.fn()),
}));

const row: PaymentRow = {
	id: 'leg',
	source: 'app',
	order_id: 42,
	method_id: 'terminal',
	provider: 'square',
	kind: 'card',
	capture_mode: 'server',
	transport: null,
	recorded_offline: false,
	amount: '10.00',
	currency: 'USD',
	tendered: null,
	change: null,
	tip: null,
	status: 'pending',
	failure_reason: null,
	refunded_amount: '0.00',
	refunds: [],
	provider_refs: {},
	receipt: {},
	cashier_id: 1,
	store_id: 1,
	created_at_gmt: '2026-01-01T00:00:00Z',
	captured_at_gmt: null,
	updated_at_gmt: '2026-01-01T00:00:00Z',
};
const input = { dp: 3, orderUuid: 'order', orderId: 42, orderNumber: '42', row, reader: 'reader' };
function setup() {
	const summary = {
		status: 'completed',
		total: '10',
		paid: '10',
		balance: '0',
		payment_method: 'terminal',
		payment_method_title: 'Terminal',
	};
	const http = {
		get: jest.fn(async (_url: string) => ({ data: { payment: row, order: summary } })),
		post: jest.fn(async (_url: string, _body: unknown) => ({ data: { payment: row } })),
	};
	const mirror = jest.fn(async (_uuid: string, _response: unknown, _poster?: unknown) => {});
	const completeOrder = jest.fn(async () => {});
	// The leg posts through the poster; this one goes straight to `http.post`.
	const commandPoster = () =>
		passThroughPoster((url: string, body: unknown) => http.post(url, body));
	const options = { http, mirror, completeOrder, commandPoster, sessionVetoedHolds: new Map() };
	return {
		service: new TerminalPaymentsService(options),
		options,
		http,
		mirror,
		completeOrder,
		summary,
	};
}
beforeEach(() => {
	jest.useFakeTimers();
	jest.setSystemTime(new Date('2026-01-01T00:00:00Z'));
});
afterEach(() => {
	stopTerminalPaymentsService();
	jest.clearAllTimers();
	jest.useRealTimers();
});
it('VC14 a released vetoed leg reports that its hold may remain and keeps the hold', async () => {
	const { options, http } = setup();
	const clear = jest.fn(async () => {});
	const onHoldMayRemain = jest.fn();
	const service = new TerminalPaymentsService({
		...options,
		onHoldMayRemain,
		vetoedHolds: { read: async () => ({ message: null }), record: jest.fn(), clear },
	});
	const authorized = { ...row, status: 'authorized' as const };
	http.post.mockResolvedValueOnce({ data: { payment: authorized } });
	const leg = service.resume({ ...input, row: authorized });
	await jest.advanceTimersByTimeAsync(0);
	await leg?.release();
	expect(onHoldMayRemain).toHaveBeenCalledTimes(1);
	expect(onHoldMayRemain).toHaveBeenCalledWith({
		rowId: row.id,
		orderUuid: input.orderUuid,
		orderId: input.orderId,
		orderNumber: input.orderNumber,
	});
	expect(clear).not.toHaveBeenCalled();
	service.stop();
});

it('TS7 releasing a stalled unconfirmed void reports the uncertainty to Orders', async () => {
	const { options, http } = setup();
	const onHoldMayRemain = jest.fn();
	const read = jest.fn().mockRejectedValue(new Error('read failed'));
	const service = new TerminalPaymentsService({
		...options,
		onHoldMayRemain,
		vetoedHolds: { read, record: jest.fn(), clear: jest.fn() },
	});
	http.post.mockRejectedValue({
		response: {
			status: 502,
			data: { code: 'wcpos_provider_error', message: 'Refused', data: { status: 502 } },
		},
	});
	const leg = service.resume({ ...input, row: { ...row, status: 'authorized' } });
	await jest.advanceTimersByTimeAsync(70_000);
	expect(leg?.getState().veto?.stalled).toBe(true);
	await leg?.release();
	expect(onHoldMayRemain).toHaveBeenCalledWith({
		rowId: row.id,
		orderUuid: input.orderUuid,
		orderId: input.orderId,
		orderNumber: input.orderNumber,
		unconfirmed: true,
	});
	service.stop();
});

it('VC15 a released leg without a veto, or a vetoed leg that ends voided, reports nothing', async () => {
	const { options, http } = setup();
	const onHoldMayRemain = jest.fn();
	const service = new TerminalPaymentsService({ ...options, onHoldMayRemain });
	const authorized = { ...row, status: 'authorized' as const };
	const leg = service.resume({
		...input,
		row: { ...authorized, void_requested_at: '2026-01-01T00:00:00Z' },
	});
	await leg?.release();
	expect(leg?.getState()).toMatchObject({ phase: 'final', outcome: 'released' });
	expect(onHoldMayRemain).not.toHaveBeenCalled();
	service.stop();

	const resumed = new TerminalPaymentsService({
		...options,
		onHoldMayRemain,
		vetoedHolds: {
			read: async () => ({ message: null }),
			record: jest.fn(),
			clear: async () => {},
		},
	});
	http.post.mockResolvedValueOnce({ data: { payment: { ...row, status: 'voided' } } });
	const held = resumed.resume({ ...input, row: authorized });
	await jest.advanceTimersByTimeAsync(0);
	expect(held?.getState()).toMatchObject({
		phase: 'final',
		outcome: 'voided',
		veto: { held: true },
	});
	expect(onHoldMayRemain).not.toHaveBeenCalled();
	resumed.stop();
});

it("TS1 legs get the service's vetoedHolds and a final leg clears its row's hold", async () => {
	const { options, http } = setup();
	const read = jest.fn(async () => ({ message: null }));
	const clear = jest.fn(async () => {});
	const service = new TerminalPaymentsService({
		...options,
		vetoedHolds: { read, record: jest.fn(), clear },
	});
	http.post.mockResolvedValueOnce({ data: { payment: { ...row, status: 'voided' } } });
	const leg = service.resume({ ...input, row: { ...row, status: 'authorized' } });
	await jest.advanceTimersByTimeAsync(0);
	expect(read).toHaveBeenCalledWith(row.id);
	expect(http.post.mock.calls).toEqual([['orders/42/payments/leg/void', { reason: 'vetoed' }]]);
	expect(leg?.getState()).toMatchObject({ phase: 'final', outcome: 'voided' });
	expect(clear).toHaveBeenCalledWith(row.id);
	service.stop();
});

it('SC1 a final leg clears its cashier cancel record', async () => {
	const { options } = setup();
	const clear = jest.fn(async () => {});
	const service = new TerminalPaymentsService({
		...options,
		cancelRequests: { read: async () => null, record: jest.fn(), clear },
	});
	const leg = service.resume({
		...input,
		row: { ...row, void_requested_at: '2026-01-01T00:00:00Z' },
	});
	await leg?.release();
	expect(leg?.getState()).toMatchObject({ phase: 'final', outcome: 'released' });
	expect(clear).toHaveBeenCalledWith(row.id);
	service.stop();
});

it('SC2 a final leg that joined a live row clears both ids', async () => {
	const { options, http, summary } = setup();
	const clear = jest.fn(async () => {});
	const service = new TerminalPaymentsService({
		...options,
		cancelRequests: { read: async () => null, record: jest.fn(), clear },
	});
	http.post.mockRejectedValueOnce({
		response: {
			status: 409,
			data: { code: 'wcpos_payment_in_flight', data: { payment_id: 'live-1' } },
		},
	});
	http.get.mockResolvedValueOnce({
		data: { payment: { ...row, id: 'live-1', status: 'voided' }, order: summary },
	});
	const leg = service.begin(input);
	await jest.advanceTimersByTimeAsync(0);
	expect(leg.getState()).toMatchObject({ phase: 'final', outcome: 'voided' });
	expect(clear).toHaveBeenCalledWith(row.id);
	expect(clear).toHaveBeenCalledWith('live-1');
	service.stop();
});

it('TS2 a hold is cleared only when the row is final', async () => {
	const { options, http, summary } = setup();
	const read = jest
		.fn<Promise<{ message: string | null } | null>, [string]>()
		.mockResolvedValue({ message: 'Refused' });
	const clear = jest.fn(async () => {});
	const deps = { ...options, vetoedHolds: { read, record: jest.fn(), clear } };
	const live = { ...input, row: { ...row, status: 'authorized' as const } };
	const service = new TerminalPaymentsService(deps);
	http.post.mockResolvedValue({ data: { payment: live.row } });
	const switched = service.resume(live);
	await jest.advanceTimersByTimeAsync(0);
	expect(switched?.getState()).toMatchObject({ phase: 'polling', veto: { held: true } });
	service.scopeSwitched('cashier-b');
	expect(service.leg(input.orderUuid)).toBeUndefined();
	expect(clear).not.toHaveBeenCalled();
	const stopped = service.resume(live);
	await jest.advanceTimersByTimeAsync(0);
	expect(stopped?.getState()).toMatchObject({ phase: 'polling', veto: { held: true } });
	service.stop();
	expect(clear).not.toHaveBeenCalled();

	const resumed = new TerminalPaymentsService(deps);
	const paid = { ...row, id: 'paid', status: 'captured' as const };
	read.mockResolvedValueOnce(null);
	http.get.mockResolvedValueOnce({ data: { payment: paid, order: summary } });
	const captured = resumed.resume({ ...input, row: { ...live.row, id: paid.id } });
	await jest.advanceTimersByTimeAsync(0);
	expect(captured?.getState()).toMatchObject({ phase: 'final', outcome: 'captured' });
	expect(clear.mock.calls).toEqual([[paid.id]]);

	http.post.mockRejectedValueOnce({
		response: {
			status: 404,
			data: { code: 'wcpos_payment_not_found', message: 'Refused', data: { status: 404 } },
		},
	});
	const missing = resumed.resume(live);
	await jest.advanceTimersByTimeAsync(0);
	expect(http.post).toHaveBeenLastCalledWith('orders/42/payments/leg/void', { reason: 'vetoed' });
	expect(missing?.getState()).toMatchObject({ phase: 'final', outcome: 'voided' });
	expect(clear.mock.calls).toEqual([[paid.id], [row.id]]);
	resumed.stop();
});

it('TS3 a released leg keeps its hold', async () => {
	const { options, http } = setup();
	const clear = jest.fn(async () => {});
	const service = new TerminalPaymentsService({
		...options,
		vetoedHolds: { read: async () => ({ message: null }), record: jest.fn(), clear },
	});
	const authorized = { ...row, status: 'authorized' as const };
	http.post.mockResolvedValueOnce({ data: { payment: authorized } });
	const leg = service.resume({ ...input, row: authorized });
	await jest.advanceTimersByTimeAsync(0);
	await leg?.release();
	expect(leg?.getState()).toMatchObject({ phase: 'final', outcome: 'released' });
	expect(clear).not.toHaveBeenCalled();
	service.stop();
});

it('begin starts one intent and refuses another live leg for the order', async () => {
	const c = setup();
	const leg = c.service.begin(input);
	expect(c.service.get('order')).toMatchObject({
		phase: 'creating',
		orderNumber: '42',
		reader: 'reader',
	});
	expect(() => c.service.begin(input)).toThrow();
	expect(c.service.resume(input)).toBe(leg);
	expect(() => c.service.resume({ ...input, row: { ...row, id: 'another' } })).toThrow();
	await jest.advanceTimersByTimeAsync(0);
	expect(c.http.post).toHaveBeenCalledTimes(1);
	expect(c.mirror).toHaveBeenCalledWith('order', { payment: row }, expect.anything());
});
// A cashier switch moves the till to another scope, where the leg's order is not resident: the
// leg stops (no poll, no capture, no void) and is dropped; its journaled command re-sends through
// the scope-bound recovery, and the leg resumes when that cashier's scope is active again.
it('a scope switch stops and drops every live leg without ending the service', async () => {
	const c = setup();
	c.service.resume(input);
	await jest.advanceTimersByTimeAsync(0);
	const reads = c.http.get.mock.calls.length;
	c.service.scopeSwitched('cashier-b');
	expect(c.service.get('order')).toBeNull();
	expect(c.service.leg('order')).toBeUndefined();
	await jest.advanceTimersByTimeAsync(60_000);
	expect(c.http.get).toHaveBeenCalledTimes(reads);
	expect(c.http.post).not.toHaveBeenCalled();
	// The service still takes legs: the order resumes when its scope is active again.
	expect(c.service.resume(input)).toBeDefined();
	c.service.stop();
});

// Codex 4343940257 on #2834: the reader can still charge after a cashier switch. The collecting
// leg is kept with its reader; its result waits, and the capture goes out once its own scope is
// back, journaled there (4333445290 on #2798), then the reader is released.
it('a device leg collecting through a scope switch confirms its result in its own scope', async () => {
	const c = setup();
	let scope = 'cashier-a';
	let collected!: (result: CollectResult) => void;
	registerDriver({
		...createSimulatedDriver(),
		collect: () =>
			new Promise((resolve) => {
				collected = resolve;
			}),
	});
	const scopes: string[] = [];
	const service = new TerminalPaymentsService({
		...c.options,
		scopeId: () => scope,
		commandPoster: () =>
			passThroughPoster(async (url: string, body: unknown) => {
				scopes.push(`${url.split('/').at(-1)}@${scope}`);
				return c.http.post(url, body);
			}),
	});
	c.http.post.mockImplementation(async (url) => ({
		data: {
			payment: { ...deviceRow, status: url.endsWith('/capture') ? 'captured' : 'pending' },
			order: c.summary,
		},
	}));
	service.begin({ ...input, row: deviceRow, method: deviceMethod, transport: 'bluetooth' });
	await jest.advanceTimersByTimeAsync(0);
	expect(service.get('order')).toMatchObject({ phase: 'collecting' });
	scope = 'cashier-b';
	service.scopeSwitched('cashier-b');
	expect(service.readersInUse().has('device:simulated')).toBe(true);
	collected({
		outcome: 'authorized',
		provider_refs: { payment_intent: 'pi' },
		receipt: {},
		amount: '10.00',
		transport: 'bluetooth',
	});
	await jest.advanceTimersByTimeAsync(0);
	// The result waits: nothing is sent in another cashier's scope, and the reader stays held.
	expect(scopes).toEqual(['intent@cashier-a']);
	expect(service.readersInUse().has('device:simulated')).toBe(true);
	scope = 'cashier-a';
	service.scopeSwitched('cashier-a');
	await jest.advanceTimersByTimeAsync(0);
	expect(scopes).toEqual(['intent@cashier-a', 'capture@cashier-a']);
	expect(c.mirror).toHaveBeenLastCalledWith(
		'order',
		expect.objectContaining({ payment: expect.objectContaining({ status: 'captured' }) }),
		expect.anything()
	);
	expect(c.completeOrder).toHaveBeenCalledTimes(1);
	expect(service.readersInUse().size).toBe(0);
	service.stop();
});

it('the leg’s command poster carries the session its row was minted under', () => {
	const c = setup();
	const commandPoster = jest.fn((_uuid: string, _options: unknown) =>
		passThroughPoster((url: string, body: unknown) => c.http.post(url, body))
	);
	const service = new TerminalPaymentsService({ ...c.options, commandPoster });
	const approval = { total: '10.00', currency: 'USD' };
	service.begin({ ...input, row: { ...row, session_id: 'session-7' }, approval });
	expect(commandPoster).toHaveBeenCalledWith('order', { approval, sessionId: 'session-7' });
	service.stop();
});
it('begin hands fields to the server leg (contract 1.4, #3992)', () => {
	const c = setup();
	const server = jest.fn(
		(
			deps: Parameters<typeof createServerLeg>[0],
			legInput: Parameters<typeof createServerLeg>[1]
		) => createServerLeg(deps, legInput)
	);
	const service = new TerminalPaymentsService({ ...c.options, factories: { server } });
	service.begin({ ...input, fields: { moto: true } });
	expect(server.mock.calls[0][1]).toMatchObject({ reader: 'reader', fields: { moto: true } });
	service.dismiss('order');
	service.stop();
	const older = new TerminalPaymentsService({ ...c.options, factories: { server } });
	older.begin({ ...input, orderUuid: 'older' });
	expect(server.mock.calls[1][1]).not.toHaveProperty('fields');
	older.stop();
});
it('resume is idempotent for the row, polls without intent and leaves unknown reader unclaimed', async () => {
	const c = setup();
	const leg = c.service.resume(input)!;
	expect(c.service.resume(input)).toBe(leg);
	await jest.advanceTimersByTimeAsync(0);
	expect(c.http.post).not.toHaveBeenCalled();
	expect(c.http.get).toHaveBeenCalledTimes(1);
	expect(c.service.readersInUse().size).toBe(0);
});
it('readers only include live legs, and dismiss only removes final legs', async () => {
	const c = setup();
	c.service.begin(input);
	expect(c.service.readersInUse()).toEqual(
		new Map([['reader', { orderUuid: 'order', orderNumber: '42' }]])
	);
	c.service.dismiss('order');
	expect(c.service.get('order')).not.toBeNull();
	c.http.get.mockResolvedValue({
		data: { payment: { ...row, status: 'captured' }, order: c.summary },
	});
	await jest.advanceTimersByTimeAsync(0);
	expect(c.service.readersInUse().size).toBe(0);
	c.service.dismiss('order');
	expect(c.service.get('order')).toBeNull();
});
it('publishes final state and releases the reader when a dismissed settlement is resumed', async () => {
	const c = setup();
	const pending = { ...row, provider_refs: { reader: 'reader' } };
	c.mirror.mockRejectedValue(new Error('local write failed'));
	c.http.get.mockResolvedValue({
		data: { payment: { ...pending, status: 'captured' }, order: c.summary },
	});
	const info = getLogger([]).info as jest.Mock;
	info.mockClear();
	c.service.resume({ ...input, row: pending });
	await jest.advanceTimersByTimeAsync(0);
	c.service.dismiss('order');
	expect(c.service.get('order')).toBeNull();
	const resumed = c.service.resume({ ...input, row: pending })!;
	expect(c.service.readersInUse().has('reader')).toBe(true);
	await jest.advanceTimersByTimeAsync(0);
	expect(resumed.getState().phase).toBe('final');
	expect(c.service.get('order')?.phase).toBe('final');
	expect(c.service.readersInUse().has('reader')).toBe(false);
	expect(c.completeOrder).toHaveBeenCalledTimes(1);
	expect(
		info.mock.calls.filter(([, options]) => options.context?.type === 'payment.captured')
	).toHaveLength(1);
	c.service.stop();
});
it('a resumed leg names the reader the server recorded on the row', () => {
	const c = setup();
	c.service.resume({
		...input,
		row: { ...row, provider_refs: { reader: 'till-two', action: 'act_1' } },
	});
	expect(c.service.readersInUse()).toEqual(
		new Map([['till-two', { orderUuid: 'order', orderNumber: '42' }]])
	);
});
it('snapshot and per-order state keep identity until a change; subscriptions unsubscribe', async () => {
	const c = setup();
	const listener = jest.fn();
	const unsubscribe = c.service.subscribe(listener);
	const empty = c.service.getSnapshot();
	expect(c.service.getSnapshot()).toBe(empty);
	const leg = c.service.begin(input);
	const creating = c.service.getSnapshot();
	expect(creating).not.toBe(empty);
	expect(c.service.getSnapshot()).toBe(creating);
	expect(c.service.get('order')).toBe(c.service.get('order'));
	await jest.advanceTimersByTimeAsync(0);
	expect(c.service.getSnapshot()).not.toBe(creating);
	unsubscribe();
	const count = listener.mock.calls.length;
	await leg.checkNow();
	expect(listener).toHaveBeenCalledTimes(count);
});
it('captured callback fires once with authoritative summary and a final leg can be replaced', async () => {
	const c = setup();
	c.http.get.mockResolvedValue({
		data: { payment: { ...row, status: 'captured' }, order: c.summary },
	});
	const leg = c.service.resume(input)!;
	await jest.advanceTimersByTimeAsync(0);
	await leg.checkNow();
	expect(c.completeOrder).toHaveBeenCalledTimes(1);
	expect(c.completeOrder).toHaveBeenCalledWith(
		'order',
		undefined,
		expect.objectContaining({
			source: 'terminal',
			row: expect.objectContaining({ recorded_offline: false }),
		})
	);
	expect(c.service.get('order')).toBeNull();
	expect(c.service.begin({ ...input, row: { ...row, id: 'new-leg' } })).not.toBe(leg);
});
it('retires a completed capture after owner completion without forgetting its narration', async () => {
	const c = setup();
	const info = getLogger([]).info as jest.Mock;
	info.mockClear();
	let finish!: () => void;
	c.completeOrder.mockImplementation(
		() =>
			new Promise<void>((resolve) => {
				finish = resolve;
			})
	);
	c.http.get.mockResolvedValue({
		data: { payment: { ...row, status: 'captured' }, order: c.summary },
	});
	try {
		c.service.begin(input);
		expect(c.service.readersInUse().has('reader')).toBe(true);
		await jest.advanceTimersByTimeAsync(0);
		expect(c.service.get('order')?.settlement?.saleComplete).toBe(true);
		finish();
		await jest.advanceTimersByTimeAsync(0);
		expect(c.service.get('order')).toBeNull();
		expect(c.service.readersInUse().has('reader')).toBe(false);
		c.service.resume(input);
		await jest.advanceTimersByTimeAsync(0);
		expect(c.completeOrder).toHaveBeenCalledTimes(1);
		expect(
			info.mock.calls.filter(([, options]) => options.context?.type === 'payment.captured')
		).toHaveLength(1);
	} finally {
		c.service.stop();
	}
});
it('drops a released settlement on adoption and records the live capture', async () => {
	const c = setup();
	const info = getLogger([]).info as jest.Mock;
	info.mockClear();
	const first = c.service.begin(input);
	await jest.advanceTimersByTimeAsync(0);
	await first.cancel();
	await first.release();
	expect(c.service.get('order')?.settlement).toMatchObject({
		outcome: 'released',
		payment: { id: 'leg' },
	});
	c.http.post.mockRejectedValueOnce({
		response: {
			status: 409,
			data: { code: 'wcpos_payment_in_flight', data: { payment_id: 'leg' } },
		},
	});
	let respond!: (response: Awaited<ReturnType<typeof c.http.get>>) => void;
	c.http.get.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				respond = resolve;
			})
	);
	const published = jest.fn();
	c.service.subscribe(() => published(c.service.get('order')?.settlement));
	c.service.begin({ ...input, row: { ...row, id: 'new-leg' } });
	await jest.advanceTimersByTimeAsync(0);
	expect(c.service.get('order')).toMatchObject({
		intentId: 'new-leg',
		row: { id: 'leg' },
		phase: 'polling',
	});
	expect(c.service.get('order')?.settlement).toBeUndefined();
	respond({ data: { payment: { ...row, status: 'captured' }, order: c.summary } });
	await jest.advanceTimersByTimeAsync(0);
	expect(published).toHaveBeenCalledWith(
		expect.objectContaining({
			outcome: 'captured',
			payment: expect.objectContaining({ id: 'leg' }),
		})
	);
	expect(published.mock.calls.some(([settlement]) => settlement?.outcome === 'released')).toBe(
		false
	);
	expect(info).toHaveBeenCalledWith(
		'Card payment taken',
		expect.objectContaining({ context: expect.objectContaining({ paymentId: 'leg' }) })
	);
	expect(c.completeOrder).toHaveBeenCalledTimes(1);
	expect(c.service.get('order')).toBeNull();
	c.service.stop();
});
it('keeps an adopted captured settlement without narrating or completing twice', async () => {
	const c = setup();
	const info = getLogger([]).info as jest.Mock;
	info.mockClear();
	let finish!: () => void;
	c.completeOrder.mockImplementation(
		() =>
			new Promise<void>((resolve) => {
				finish = resolve;
			})
	);
	c.http.get.mockResolvedValue({
		data: { payment: { ...row, status: 'captured' }, order: c.summary },
	});
	c.service.begin(input);
	await jest.advanceTimersByTimeAsync(0);
	const captured = c.service.get('order')?.settlement;
	expect(captured?.outcome).toBe('captured');
	c.service.dismiss('order');
	c.http.post.mockRejectedValueOnce({
		response: {
			status: 409,
			data: { code: 'wcpos_payment_in_flight', data: { payment_id: 'leg' } },
		},
	});
	c.service.begin({ ...input, row: { ...row, id: 'new-leg' } });
	await jest.advanceTimersByTimeAsync(0);
	expect(c.service.get('order')).toMatchObject({
		intentId: 'new-leg',
		row: { id: 'leg' },
		phase: 'final',
		outcome: 'captured',
	});
	expect(c.service.get('order')?.settlement).toBe(captured);
	expect(c.completeOrder).toHaveBeenCalledTimes(1);
	expect(
		info.mock.calls.filter(([, options]) => options.context?.type === 'payment.captured')
	).toHaveLength(1);
	finish();
	await jest.advanceTimersByTimeAsync(0);
	c.service.stop();
});
it('stop clears every timer but does not void or alter live rows', async () => {
	const c = setup();
	c.service.resume(input);
	c.service.resume({ ...input, orderUuid: 'other' });
	c.service.stop();
	await jest.advanceTimersByTimeAsync(600000);
	expect(c.http.get).not.toHaveBeenCalled();
	expect(c.http.post).not.toHaveBeenCalled();
	expect(c.service.get('order')).toMatchObject({ phase: 'polling', row: { status: 'pending' } });
});
it('singleton start/replacement/stop all notify, with a monotonic version', () => {
	const c = setup();
	const listener = jest.fn();
	const unsubscribe = subscribeTerminalPaymentsServiceStart(listener);
	const version = getTerminalPaymentsServiceStartVersion();
	const first = startTerminalPaymentsService(c.options);
	first.resume(input);
	expect(getTerminalPaymentsService()).toBe(first);
	const next = startTerminalPaymentsService(c.options);
	expect(next).not.toBe(first);
	expect(jest.getTimerCount()).toBe(0);
	stopTerminalPaymentsService();
	expect(getTerminalPaymentsService()).toBeNull();
	expect(getTerminalPaymentsServiceStartVersion()).toBe(version + 3);
	expect(listener).toHaveBeenCalledTimes(3);
	unsubscribe();
});

it('selects the device factory and reserves its method, not a server reader', async () => {
	const c = setup();
	registerDriver(createSimulatedDriver());
	const factory = jest.fn(createDeviceLeg);
	const service = new TerminalPaymentsService({ ...c.options, factories: { device: factory } });
	service.resume({ ...input, row: deviceRow });
	await jest.advanceTimersByTimeAsync(0);
	expect(factory).toHaveBeenCalledTimes(1);
	expect(factory.mock.calls[0][1]).toMatchObject({ dp: 3 });
	expect(service.get('order')).toMatchObject({
		outcome: 'failed',
		row: { failure_reason: 'reader_session_lost' },
	});
	expect(c.http.post).not.toHaveBeenCalled();
	expect(service.readersInUse().size).toBe(0);
});
it('online device capture notifies once without tracking or writing an offline settlement', async () => {
	const c = setup();
	registerDriver({
		...createSimulatedDriver(),
		collect: async () => ({
			outcome: 'captured',
			provider_refs: { payment_intent: 'pi' },
			receipt: {},
			amount: '10.00',
			transport: 'bluetooth',
		}),
	});
	const patchAndEnqueue = jest.fn();
	const service = new TerminalPaymentsService({
		...c.options,
		patchAndEnqueue,
		isOnline: () => true,
	});
	const trackOffline = jest.spyOn(service, 'trackOffline');
	c.http.post.mockImplementation(async (url) => ({
		data: {
			payment: { ...deviceRow, status: url.endsWith('/capture') ? 'captured' : 'pending' },
			order: c.summary,
		},
	}));
	service.subscribe(() => {
		if (service.get('order')?.outcome === 'captured') service.dismiss('order');
	});
	service.begin({
		...input,
		row: deviceRow,
		method: deviceMethod,
		transport: 'bluetooth',
		offline: false,
	});
	await jest.advanceTimersByTimeAsync(0);
	await service.flushOffline();
	expect(service.get('order')).toBeNull();
	expect(c.completeOrder).toHaveBeenCalledTimes(1);
	expect(c.completeOrder).toHaveBeenCalledWith(
		'order',
		undefined,
		expect.objectContaining({
			source: 'terminal',
			row: expect.objectContaining({ recorded_offline: false }),
		})
	);
	expect(trackOffline).not.toHaveBeenCalled();
	expect(patchAndEnqueue).not.toHaveBeenCalled();
	expect(c.http.post.mock.calls.map(([url]) => url)).toEqual([
		'orders/42/payments/leg/intent',
		'orders/42/payments/leg/capture',
	]);
	service.stop();
});
// CodeRabbit 4343945871 on #2834: a device tender does not queue offline (ADR 0040 Decided 1
// rule 2: only manual `offline: 'record'` methods journal; a device `queue` is a later slice).
// An offline reader payment would be authorized with no journaled row, so no leg starts.
it('an offline device begin throws offline_unavailable and never asks the reader', async () => {
	const c = setup();
	const collect = jest.fn();
	registerDriver({ ...createSimulatedDriver(), collect });
	expect(() =>
		c.service.begin({
			...input,
			row: { ...deviceRow, recorded_offline: true },
			method: deviceMethod,
			transport: 'bluetooth',
			offline: true,
		})
	).toThrow('offline_unavailable');
	await jest.advanceTimersByTimeAsync(1000);
	expect(collect).not.toHaveBeenCalled();
	expect(c.http.post).not.toHaveBeenCalled();
	expect(c.service.get('order')).toBeNull();
	expect(c.service.readersInUse().size).toBe(0);
	c.service.stop();
});
it('authorized offline rows never occupy a live leg on resume', async () => {
	const c = setup();
	expect(
		c.service.resume({
			...input,
			row: { ...deviceRow, status: 'authorized', recorded_offline: true },
		})
	).toBeUndefined();
	expect(c.service.get('order')).toBeNull();
	expect(c.service.readersInUse().size).toBe(0);
});

function offlineSetup(refs: PaymentRow['provider_refs'] = { payment_intent: 'pi' }) {
	const c = setup();
	let emit!: (event: { rowId: string; provider_refs: Record<string, unknown> }) => void;
	registerDriver({
		...createSimulatedDriver(),
		settleOffline$: {
			subscribe: (listener) => {
				emit = listener;
				return () => {};
			},
		},
	});
	const schedule = jest.fn((callback: () => void, ms: number) => setTimeout(callback, ms));
	const clear = jest.fn((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));
	const patch = jest.fn(async (_uuid: string, _row: PaymentRow) => {});
	const service = new TerminalPaymentsService({
		...c.options,
		isOnline: () => true,
		setTimeout: schedule,
		clearTimeout: clear,
		patchAndEnqueue: patch,
	});
	service.trackOffline({
		...input,
		row: { ...deviceRow, status: 'authorized', recorded_offline: true, provider_refs: refs },
	});
	return { ...c, service, emit, schedule, clear, patch };
}
it('recovers transaction-id-only settlement and ignores all-null references', async () => {
	const c = offlineSetup({ transaction_id: 'txn' });
	await c.service.flushOffline();
	expect(c.http.post).toHaveBeenCalledWith('orders/42/payments/leg/capture', {
		context: { provider_refs: { transaction_id: 'txn' } },
	});
	const empty = offlineSetup({ transaction_id: null });
	await empty.service.flushOffline();
	empty.emit({ rowId: 'leg', provider_refs: { transaction_id: null } });
	await jest.advanceTimersByTimeAsync(0);
	expect(empty.http.post).not.toHaveBeenCalled();
	c.service.stop();
	empty.service.stop();
});
it('a row that only names its reader is not ready to settle, and keeps the reader when it is', async () => {
	// The reader is minted onto the row before any collection; capturing on it alone
	// would fail until the driver emits the transaction reference and burn the retries.
	const c = offlineSetup({ reader: 'sn-1' });
	await c.service.flushOffline();
	expect(c.options.http.post).not.toHaveBeenCalled();
	c.emit({ rowId: 'leg', provider_refs: { transaction_id: 'txn' } });
	await c.service.flushOffline();
	expect(c.options.http.post).toHaveBeenCalledWith(expect.stringContaining('/capture'), {
		context: { provider_refs: { transaction_id: 'txn' } },
	});
	expect(c.patch).toHaveBeenCalledWith(
		expect.any(String),
		expect.objectContaining({ provider_refs: { reader: 'sn-1', transaction_id: 'txn' } })
	);
});
it('retries failed settlement at 5, 30 and 120 seconds then waits for another trigger', async () => {
	const c = offlineSetup();
	c.http.post.mockRejectedValue(new Error('capture unavailable'));
	await c.service.flushOffline();
	expect(c.http.post).toHaveBeenCalledTimes(1);
	for (const [index, delay] of [5000, 30000, 120000].entries()) {
		expect(c.schedule).toHaveBeenLastCalledWith(expect.any(Function), delay);
		expect(jest.getTimerCount()).toBe(1);
		await jest.advanceTimersByTimeAsync(delay - 1);
		expect(c.http.post).toHaveBeenCalledTimes(index + 1);
		await jest.advanceTimersByTimeAsync(1);
		expect(c.http.post).toHaveBeenCalledTimes(index + 2);
	}
	await jest.advanceTimersByTimeAsync(600000);
	expect(c.http.post).toHaveBeenCalledTimes(4);
	expect(jest.getTimerCount()).toBe(0);
	// Mid-arc attempts stay forensic; only the exhausted arc is an error the merchant
	// must act on — the card holds an authorization the store will never capture.
	expect(getLogger([]).debug).toHaveBeenCalledWith(
		'Offline payment settlement attempt failed',
		expect.objectContaining({
			// All three rows of one settlement carry the same type, so the Logs screen
			// titles attempt, failure and recovery as the same story.
			context: expect.objectContaining({
				type: 'payment.settlement',
				paymentId: 'leg',
				error: 'capture unavailable',
			}),
		})
	);
	expect(getLogger([]).warn).not.toHaveBeenCalled();
	expect(getLogger([]).error).toHaveBeenCalledWith(
		'Offline payment settlement failed',
		expect.objectContaining({
			code: 'PAYMENT201',
			// The settled-record shape is what puts an authorization the store will never
			// capture into the health header's stuck list.
			terminal: expect.objectContaining({
				operationId: 'leg',
				operationType: 'sync.record',
				outcome: 'failed',
			}),
			// Keyed on the payment, so one settling authorization cannot clear another's
			// stuck row on a split order.
			context: expect.objectContaining({ collection: 'payments', recordId: 'leg' }),
		})
	);
	await c.service.flushOffline();
	expect(c.http.post).toHaveBeenCalledTimes(5);
	expect(c.schedule).toHaveBeenLastCalledWith(expect.any(Function), 5000);
	c.service.stop();
});
it('stop clears the one pending settlement retry', async () => {
	const c = offlineSetup();
	c.http.post.mockRejectedValue(new Error('capture unavailable'));
	await c.service.flushOffline();
	await c.service.flushOffline();
	expect(jest.getTimerCount()).toBe(1);
	c.service.stop();
	expect(c.clear).toHaveBeenCalled();
	expect(jest.getTimerCount()).toBe(0);
	await jest.advanceTimersByTimeAsync(600000);
	expect(c.http.post).toHaveBeenCalledTimes(2);
});
it('coalesces concurrent flushes and drains one follow-up using updated refs', async () => {
	const c = offlineSetup();
	let reject!: (error: Error) => void;
	c.http.post.mockImplementationOnce(
		() =>
			new Promise((_resolve, no) => {
				reject = no;
			})
	);
	const first = c.service.flushOffline();
	await jest.advanceTimersByTimeAsync(0);
	c.emit({ rowId: 'leg', provider_refs: { transaction_id: 'updated' } });
	const second = c.service.flushOffline();
	const third = c.service.flushOffline();
	expect(c.http.post).toHaveBeenCalledTimes(1);
	reject(new Error('stale refs'));
	await Promise.all([first, second, third]);
	expect(c.http.post).toHaveBeenCalledTimes(2);
	expect(c.http.post).toHaveBeenLastCalledWith('orders/42/payments/leg/capture', {
		context: { provider_refs: { transaction_id: 'updated' } },
	});
	// Settlement refs merge into the row's own (which name its reader) rather than replace them.
	expect(c.patch).toHaveBeenCalledWith(
		'order',
		expect.objectContaining({
			provider_refs: expect.objectContaining({ transaction_id: 'updated' }),
		})
	);
	c.service.stop();
});
it('reserves one driver across two different methods', async () => {
	const c = setup();
	registerDriver({ ...createSimulatedDriver(), collect: () => new Promise(() => {}) });
	c.service.begin({ ...input, row: deviceRow, method: deviceMethod });
	expect(c.service.readersInUse().has('device:simulated')).toBe(true);
	expect(() =>
		c.service.begin({
			...input,
			orderUuid: 'other',
			row: { ...deviceRow, id: 'other-leg', method_id: 'other-method' },
			method: { ...deviceMethod, id: 'other-method' },
		})
	).toThrow();
	c.service.stop();
});
it.each([{ token: 'reader-token', method_id: 'wrong' }, null, undefined])(
	'bootstraps connection material with the requested method identity',
	async (handoff) => {
		const post = jest.fn(async () => ({ data: { handoff } }));
		const service = new TerminalPaymentsService({
			http: { post, get: jest.fn() },
			commandPoster: () => passThroughPoster(post),
			mirror: async () => {},
		});
		expect(await service.bootstrap('device', { transport: 'bluetooth' })).toEqual(
			handoff ? { token: 'reader-token', method_id: 'device' } : null
		);
		expect(post).toHaveBeenCalledWith('payment-methods/device/bootstrap', {
			context: { transport: 'bluetooth' },
		});
		service.stop();
	}
);

it('restores transaction references when an already tracked row hydrates', async () => {
	const c = offlineSetup({ transaction_id: null });
	c.service.trackOffline({
		...input,
		row: {
			...deviceRow,
			status: 'authorized',
			recorded_offline: true,
			provider_refs: { transaction_id: 'hydrated' },
		},
	});
	await c.service.flushOffline();
	expect(c.http.post).toHaveBeenCalledWith('orders/42/payments/leg/capture', {
		context: { provider_refs: { transaction_id: 'hydrated' } },
	});
	c.service.stop();
});

it('records an unobserved failure immediately and retains its settlement across subscribers', async () => {
	const c = setup();
	const error = getLogger([]).error as jest.Mock;
	error.mockClear();
	c.http.get.mockResolvedValue({
		data: {
			payment: { ...row, status: 'failed', failure_reason: 'card_declined' },
			order: c.summary,
		},
	});
	c.service.resume(input);
	await jest.advanceTimersByTimeAsync(0);
	expect(error).toHaveBeenCalledTimes(1);
	expect(error).toHaveBeenCalledWith(
		expect.any(String),
		expect.objectContaining({
			code: ERROR_CODES.PAYMENT_TERMINAL_REFUSED,
			context: expect.objectContaining({ type: 'payment.declined', reason: 'card_declined' }),
		})
	);
	expect(c.service.get('order')).toMatchObject({
		settlement: {
			outcome: 'failed',
			payment: { id: 'leg' },
			saleComplete: false,
		},
	});
	const unsub = c.service.subscribe(jest.fn());
	c.service.resume(input);
	unsub();
	c.service.subscribe(jest.fn());
	expect(error).toHaveBeenCalledTimes(1);
});

it('retains capture before refresh, narrates once across duplicate/stale delivery and remounts', async () => {
	const c = setup();
	const info = getLogger([]).info as jest.Mock;
	info.mockClear();
	const { createServerLeg } =
		await import('../../screens/main/pos/checkout/payments/server/server-leg');
	let deliver:
		| ((
				state: import('../../screens/main/pos/checkout/payments/server/server-leg').ServerLegState
		  ) => void)
		| undefined;
	let finish!: () => void;
	const completeOrder = jest.fn(
		() =>
			new Promise<void>((resolve) => {
				finish = resolve;
			})
	);
	let actor = { id: '7', name: 'Pat' };
	const service = new TerminalPaymentsService({
		...c.options,
		completeOrder,
		getActor: () => actor,
		factories: {
			server: (deps, input) => {
				deliver = deps.onFinal;
				return createServerLeg(deps, input);
			},
		},
	});
	c.http.get.mockResolvedValue({
		data: { payment: { ...row, status: 'captured' }, order: c.summary },
	});
	const leg = service.resume(input)!;
	actor = { id: '9', name: 'Sam' };
	const first = service.subscribe(jest.fn());
	service.subscribe(jest.fn());
	await jest.advanceTimersByTimeAsync(0);
	const settled = { ...leg.getState(), phase: 'final' as const };
	const replay = deliver!;
	expect(service.get('order')?.settlement).toMatchObject({
		outcome: 'captured',
		order: c.summary,
		saleComplete: true,
	});
	expect(completeOrder).toHaveBeenCalledWith(
		'order',
		{ id: '9', name: 'Sam' },
		expect.objectContaining({
			source: 'terminal',
			row: expect.objectContaining({ recorded_offline: false }),
		})
	);
	expect(info).toHaveBeenCalledWith(
		'Card payment taken',
		expect.objectContaining({ actor: { id: '9', name: 'Sam' } })
	);
	first();
	service.subscribe(jest.fn());
	replay(settled);
	service.dismiss('order');
	service.resume(input);
	await jest.advanceTimersByTimeAsync(0);
	replay(settled);
	service.begin({ ...input, row: { ...row, id: 'next' } });
	replay(settled);
	expect(completeOrder).toHaveBeenCalledTimes(1);
	expect(
		info.mock.calls.filter(([, options]) => options.context?.type === 'payment.captured')
	).toHaveLength(1);
	finish();
	await Promise.resolve();
	service.stop();
});

it.each(['mirror', 'completion'] as const)(
	'retains known capture and reports a local %s failure without recollection',
	async (failure) => {
		const c = setup();
		const warning = getLogger([]).error as jest.Mock;
		warning.mockClear();
		const error = new Error('local write failed');
		if (failure === 'mirror') c.mirror.mockRejectedValue(error);
		else c.completeOrder.mockRejectedValue(error);
		c.http.get.mockResolvedValue({
			data: { payment: { ...row, status: 'captured' }, order: c.summary },
		});
		const leg = c.service.resume(input)!;
		await jest.advanceTimersByTimeAsync(0);
		expect(c.service.get('order')?.settlement).toMatchObject({
			outcome: 'captured',
			finishingError: 'local write failed',
		});
		expect(warning).toHaveBeenCalledTimes(1);
		expect(warning).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({
				code: ERROR_CODES.PAYMENT_CAPTURED_ORDER_UNFINISHED,
				showToast: true,
			})
		);
		await leg.start();
		await leg.capture();
		expect(c.http.post).not.toHaveBeenCalled();
		c.service.stop();
	}
);

it.each(['provider_declined', 'wcpos_amount_exceeds_balance', 'expired'])(
	'records every settled refusal with no display subscribers (%s)',
	async (code) => {
		const c = setup();
		const error = getLogger([]).error as jest.Mock;
		error.mockClear();
		c.http.post.mockRejectedValue({
			response: {
				status: 400,
				data: {
					code: 'wcpos_provider_error',
					message: 'Refused',
					data: {
						detail: { code, message: 'Bank says no' },
						payment: { ...row, status: 'failed' },
					},
				},
			},
		});
		c.service.begin(input);
		await jest.advanceTimersByTimeAsync(0);
		expect(error).toHaveBeenCalledTimes(1);
		expect(error).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({
				code: ERROR_CODES.PAYMENT_TERMINAL_REFUSED,
				context: expect.objectContaining({ type: 'payment.declined', serverCode: code }),
			})
		);
		expect(error.mock.calls[0][1].context).not.toHaveProperty('errorCode');
		expect(c.completeOrder).not.toHaveBeenCalled();
	}
);

it("a captured status without the store's summary does not complete the sale", async () => {
	const c = setup();
	const error = getLogger([]).error as jest.Mock;
	error.mockClear();
	c.http.post.mockResolvedValue({ data: { payment: { ...row, status: 'captured' } } });
	const published = jest.fn();
	c.service.subscribe(() => published(c.service.get('order')?.settlement));
	c.service.begin(input);
	await jest.advanceTimersByTimeAsync(0);
	expect(published).toHaveBeenCalledWith(
		expect.objectContaining({ outcome: 'captured', saleComplete: false })
	);
	expect(c.completeOrder).not.toHaveBeenCalled();
	expect(c.service.get('order')).not.toBeNull();
	expect(error).not.toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({ code: ERROR_CODES.PAYMENT_CAPTURED_ORDER_UNFINISHED })
	);
	c.service.stop();
});

function vetoedAuthorization() {
	const { options, http, summary } = setup();
	const live = { ...input, row: { ...row, status: 'authorized' as const } };
	http.get.mockResolvedValue({ data: { payment: live.row, order: summary } });
	http.post
		.mockRejectedValueOnce({
			response: {
				status: 409,
				data: {
					code: 'wcpos_payment_vetoed',
					message: 'Refused',
					data: { status: 409, vetoed: true, current: {}, currentRevision: '2-x', order: summary },
				},
			},
		})
		.mockRejectedValue({
			response: {
				status: 502,
				data: { code: 'wcpos_provider_error', message: 'Refused', data: { status: 502 } },
			},
		});
	const vetoedHolds = {
		read: jest.fn(async () => null),
		record: jest.fn().mockRejectedValue(new Error('write failed')),
		clear: jest.fn(async () => {}),
	};
	const deps = { ...options, vetoedHolds, onHoldMayRemain: jest.fn() };
	return { deps, service: new TerminalPaymentsService(deps), live, http, vetoedHolds };
}

it('TS4 a veto that could not be persisted raises attention and voids without capture after restart', async () => {
	const { deps, service, live, http } = vetoedAuthorization();
	const first = service.resume(live);
	await jest.advanceTimersByTimeAsync(0);
	expect(http.post).toHaveBeenNthCalledWith(1, 'orders/42/payments/leg/capture', { context: {} });
	expect(first?.getState()).toMatchObject({ veto: { held: true } });
	expect(deps.onHoldMayRemain.mock.calls).toEqual([
		[
			{
				rowId: row.id,
				orderUuid: input.orderUuid,
				orderId: input.orderId,
				orderNumber: input.orderNumber,
			},
		],
	]);
	service.stop();
	const restarted = new TerminalPaymentsService(deps);
	http.post.mockClear();
	const resumed = restarted.resume(live);
	await jest.advanceTimersByTimeAsync(0);
	expect(http.post.mock.calls).toEqual([['orders/42/payments/leg/void', { reason: 'vetoed' }]]);
	expect(resumed?.getState()).toMatchObject({ veto: { held: true } });
	restarted.stop();
});

it('TS5 a failed hold write lands on retry and is not written again', async () => {
	const { service, live, vetoedHolds } = vetoedAuthorization();
	vetoedHolds.record.mockRejectedValueOnce(new Error('write failed')).mockResolvedValue(undefined);
	service.resume(live);
	await jest.advanceTimersByTimeAsync(0);
	expect(vetoedHolds.record).toHaveBeenCalledTimes(1);
	await jest.advanceTimersByTimeAsync(5000);
	expect(vetoedHolds.record).toHaveBeenCalledTimes(2);
	service.stop();
	await jest.advanceTimersByTimeAsync(20000);
	expect(vetoedHolds.record).toHaveBeenCalledTimes(2);
});

it('TS5b stopping before the retry prevents a second write', async () => {
	const { service, live, vetoedHolds } = vetoedAuthorization();
	service.resume(live);
	await jest.advanceTimersByTimeAsync(0);
	expect(vetoedHolds.record).toHaveBeenCalledTimes(1);
	service.stop();
	await jest.advanceTimersByTimeAsync(20000);
	expect(vetoedHolds.record).toHaveBeenCalledTimes(1);
});

it('TS6 a successful void clears the hold and cancels its retry, even across a restart', async () => {
	const { service, deps, http, live, vetoedHolds } = vetoedAuthorization();
	http.post.mockResolvedValue({ data: { payment: { ...row, status: 'voided' } } });
	const first = service.resume(live);
	await jest.advanceTimersByTimeAsync(0);
	expect(first?.getState()).toMatchObject({ phase: 'final', outcome: 'voided' });
	expect(vetoedHolds.clear).toHaveBeenCalledWith(row.id);
	expect(vetoedHolds.record).toHaveBeenCalledTimes(1);
	await jest.advanceTimersByTimeAsync(20000);
	expect(vetoedHolds.record).toHaveBeenCalledTimes(1);
	service.stop();
	const restarted = new TerminalPaymentsService(deps);
	http.post.mockClear().mockResolvedValue({ data: { payment: { ...row, status: 'captured' } } });
	const resumed = restarted.resume(live);
	await jest.advanceTimersByTimeAsync(0);
	expect(http.post.mock.calls).toEqual([['orders/42/payments/leg/capture', { context: {} }]]);
	expect(resumed?.getState()).toMatchObject({ phase: 'final', outcome: 'captured' });
	restarted.stop();
});

it('TS8 the default session map preserves and retries an unwritten veto on restart', async () => {
	const { deps, live, http, vetoedHolds } = vetoedAuthorization();
	const { sessionVetoedHolds: _sessionVetoedHolds, ...options } = deps;
	const first = new TerminalPaymentsService(options);
	const leg = first.resume(live);
	await jest.advanceTimersByTimeAsync(0);
	expect(leg?.getState()).toMatchObject({ veto: { held: true } });
	expect(vetoedHolds.record).toHaveBeenCalledTimes(1);
	expect(options.onHoldMayRemain).toHaveBeenCalledTimes(1);
	first.stop();
	const restarted = new TerminalPaymentsService(options);
	http.post.mockClear().mockResolvedValue({ data: { payment: { ...row, status: 'voided' } } });
	const resumed = restarted.resume(live);
	await jest.advanceTimersByTimeAsync(0);
	expect(http.post.mock.calls).toEqual([['orders/42/payments/leg/void', { reason: 'vetoed' }]]);
	expect(vetoedHolds.record).toHaveBeenCalledTimes(2);
	expect(resumed?.getState()).toMatchObject({ phase: 'final', outcome: 'voided' });
	expect(vetoedHolds.clear).toHaveBeenCalledWith(row.id);
	restarted.stop();
});

it('TS9 a released vetoed leg whose writes keep failing still raises attention on later retries', async () => {
	const { deps, service, live } = vetoedAuthorization();
	deps.onHoldMayRemain.mockRejectedValue(new Error('attention failed'));
	const leg = service.resume(live);
	await jest.advanceTimersByTimeAsync(VETO_VOID_MAX_ATTEMPTS * VETO_VOID_RETRY_MS);
	await leg?.release();
	expect(leg?.getState()).toMatchObject({ phase: 'final', outcome: 'released' });
	const callsAtRelease = deps.onHoldMayRemain.mock.calls.length;
	await jest.advanceTimersByTimeAsync(5000);
	expect(deps.onHoldMayRemain.mock.calls.length).toBeGreaterThan(callsAtRelease);
	expect(deps.onHoldMayRemain).toHaveBeenLastCalledWith({
		rowId: row.id,
		orderUuid: input.orderUuid,
		orderId: input.orderId,
		orderNumber: input.orderNumber,
	});
	service.stop();
});

it('TS10 a failed hold write after adoption raises attention for the adopted payment', async () => {
	const { options, http, summary } = setup();
	const vetoedHolds = {
		read: jest.fn(async () => null),
		record: jest.fn().mockRejectedValue(new Error('write failed')),
		clear: jest.fn(async () => {}),
	};
	const onHoldMayRemain = jest.fn();
	const service = new TerminalPaymentsService({ ...options, vetoedHolds, onHoldMayRemain });
	http.post
		.mockRejectedValueOnce({
			response: {
				status: 409,
				data: { code: 'wcpos_payment_in_flight', data: { payment_id: 'leg' } },
			},
		})
		.mockRejectedValueOnce({
			response: {
				status: 409,
				data: {
					code: 'wcpos_payment_vetoed',
					message: 'Refused',
					data: { status: 409, vetoed: true, current: {}, currentRevision: '2-x', order: summary },
				},
			},
		});
	http.get.mockResolvedValue({
		data: { payment: { ...row, status: 'authorized' }, order: summary },
	});
	service.begin({ ...input, row: { ...row, id: 'new-leg' } });
	await jest.advanceTimersByTimeAsync(0);
	expect(vetoedHolds.record).toHaveBeenCalledWith('leg', 'Refused');
	expect(onHoldMayRemain).toHaveBeenCalledWith({
		rowId: 'leg',
		orderUuid: input.orderUuid,
		orderId: input.orderId,
		orderNumber: input.orderNumber,
	});
	service.stop();
});

it('TS11 a device leg whose veto could not be persisted voids without capture after restart', async () => {
	const { options, http, summary } = setup();
	registerDriver({
		...createSimulatedDriver(),
		collect: async () => ({
			outcome: 'authorized',
			provider_refs: { payment_intent: 'pi' },
			receipt: {},
			amount: deviceRow.amount,
			transport: 'bluetooth',
		}),
	});
	const vetoedHolds = {
		read: jest.fn(async () => null),
		record: jest.fn().mockRejectedValue(new Error('write failed')),
		clear: jest.fn(async () => {}),
	};
	const deps = { ...options, vetoedHolds, onHoldMayRemain: jest.fn() };
	const service = new TerminalPaymentsService(deps);
	http.post
		.mockResolvedValueOnce({ data: { payment: deviceRow } })
		.mockRejectedValueOnce({
			response: {
				status: 409,
				data: {
					code: 'wcpos_payment_vetoed',
					message: 'Refused',
					data: { status: 409, vetoed: true, current: {}, currentRevision: '2-x', order: summary },
				},
			},
		})
		.mockRejectedValue({
			response: {
				status: 502,
				data: { code: 'wcpos_provider_error', message: 'Refused', data: { status: 502 } },
			},
		});
	const first = service.begin({
		...input,
		row: deviceRow,
		method: deviceMethod,
		transport: 'bluetooth',
	});
	await jest.advanceTimersByTimeAsync(0);
	expect(http.post.mock.calls.filter(([url]) => url.endsWith('/capture'))).toHaveLength(1);
	expect(first.getState()).toMatchObject({ veto: { held: true } });
	expect(vetoedHolds.record).toHaveBeenCalledWith(deviceRow.id, 'Refused');
	expect(deps.onHoldMayRemain).toHaveBeenCalled();
	service.stop();
	const restarted = new TerminalPaymentsService(deps);
	http.post.mockClear();
	const resumed = restarted.resume({ ...input, row: { ...deviceRow, status: 'authorized' } });
	await jest.advanceTimersByTimeAsync(0);
	expect(http.post.mock.calls).toEqual([['orders/42/payments/leg/void', { reason: 'vetoed' }]]);
	expect(resumed?.getState()).toMatchObject({ veto: { held: true } });
	restarted.stop();
});

it.each(['success', 'rejection'])(
	'holds background external capture through %s',
	async (outcome) => {
		const release = jest.fn();
		jest.mocked(holdLiveTab).mockReset().mockReturnValue(release);
		const c = offlineSetup();
		let settle!: () => void;
		const pending = new Promise<void>((resolve) => {
			settle = resolve;
		});
		c.http.post.mockImplementation(async () => {
			expect(holdLiveTab).toHaveBeenCalledWith('payment');
			expect(release).not.toHaveBeenCalled();
			await pending;
			if (outcome === 'rejection') throw new Error('transport failed');
			return { data: { payment: { ...deviceRow, status: 'captured' } } };
		});
		const flushing = c.service.flushOffline();
		await Promise.resolve();
		expect(holdLiveTab).toHaveBeenCalledTimes(1);
		expect(release).not.toHaveBeenCalled();
		settle();
		await flushing;
		expect(release).toHaveBeenCalledTimes(1);
		c.service.stop();
	}
);

it('abandons settlement without HTTP or retries when the registry refuses ownership', async () => {
	const c = offlineSetup();
	const logger = getLogger(['wcpos', 'payments', 'terminal']);
	jest.mocked(logger.info).mockClear();
	jest.mocked(logger.error).mockClear();
	jest.mocked(holdLiveTab).mockImplementation(() => {
		throw new LiveTabNotOwnedError();
	});
	await c.service.flushOffline();
	await c.service.flushOffline();
	await jest.advanceTimersByTimeAsync(60000);
	expect(c.http.post).not.toHaveBeenCalled();
	expect(c.schedule).not.toHaveBeenCalled();
	expect(logger.error).not.toHaveBeenCalled();
	expect(logger.info).toHaveBeenCalledTimes(1);
	expect(logger.info).toHaveBeenCalledWith(expect.any(String), {
		code: ERROR_CODES.REGISTER_TAB_NOT_OWNED,
	});
	c.service.stop();
});
