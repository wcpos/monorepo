import { log } from '@wcpos/utils/logger';
import { MoneyCommandError } from '@wcpos/query';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';
import { holdLiveTab, LiveTabNotOwnedError } from '@wcpos/database/live-tab';

import { RETIRE_RETRY_MS } from '../leg-finality';
import { VETO_VOID_MAX_ATTEMPTS, VETO_VOID_RETRY_MS, type VetoedHolds } from '../server/server-leg';
import { createDeviceLeg, type DeviceLegState } from './device-leg';
import { method, row } from './fixtures.test-utils';

import type {
	CollectResult,
	PaymentDriver,
} from '../../../../../../services/payment-drivers/types';

jest.mock('@wcpos/database/live-tab', () => ({
	...jest.requireActual('@wcpos/database/live-tab'),
	holdLiveTab: jest.fn(),
}));
const releaseHold = jest.fn();
beforeEach(() => {
	jest.mocked(holdLiveTab).mockReset().mockReturnValue(releaseHold);
	releaseHold.mockClear();
});

const approved: CollectResult = {
	outcome: 'captured',
	provider_refs: { payment_intent: 'pi', nested: { opaque: true } },
	receipt: { brand: 'visa' },
	amount: '11.00',
	transport: 'bluetooth',
};
function deferred<T>() {
	let resolve!: (v: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}
function setup(
	resume = false,
	missing?: 'driver' | 'method',
	pendingRow = row,
	retire?: (kind: 'intent', target: string) => Promise<void>,
	vetoedHolds?: VetoedHolds
) {
	const collection = deferred<CollectResult>();
	const driver: PaymentDriver = {
		provider: 'simulated',
		capabilities: { discovery: 'harness', cancel: 'app', refund: false },
		availability: () => ({ available: true }),
		status$: { get: () => ({ connection: 'connected', reader: null }), subscribe: () => () => {} },
		collect: jest.fn(() => collection.promise),
		cancel: jest.fn(async () => {}),
	};
	const post = jest.fn(async (url: string, _body: unknown): Promise<{ data: unknown }> => ({
		data: {
			payment: {
				...row,
				status: url.endsWith('/capture')
					? 'captured'
					: url.endsWith('/void')
						? 'voided'
						: 'pending',
			},
			dp: 3,
			handoff: { token: 'opaque' },
		},
	}));
	const get = jest.fn(async (_url: string): Promise<{ data: unknown }> => ({
		data: { payment: row },
	}));
	const mirror = jest.fn(async (_value: unknown) => {});
	const onFinal = jest.fn();
	const leg = createDeviceLeg(
		{
			post,
			get,
			driver: missing === 'driver' ? undefined : driver,
			mirror,
			now: Date.now,
			setTimeout,
			clearTimeout,
			onFinal,
			vetoedHolds,
			...(retire ? { retire } : {}),
		},
		{
			dp: 3,
			orderId: 42,
			row: pendingRow,
			method: missing === 'method' ? undefined : method,
			transport: 'bluetooth',
			tipEligibleMinor: 1000,
			resume,
		}
	);
	return { leg, driver, post, get, mirror, onFinal, collection };
}
beforeEach(() => {
	jest.useFakeTimers();
	jest.setSystemTime(new Date('2026-01-01T00:00:00Z'));
});
afterEach(() => {
	jest.clearAllTimers();
	jest.useRealTimers();
});
const tick = () => jest.advanceTimersByTimeAsync(0);

const captureVeto = {
	response: {
		status: 409,
		data: {
			code: 'wcpos_payment_vetoed',
			message: 'Store says no',
			data: { vetoed: true, status: 409 },
		},
	},
};
const providerRefusal = {
	response: {
		status: 502,
		data: {
			code: 'wcpos_provider_error',
			message: 'x',
			data: { status: 502 },
		},
	},
};

function refusedCapture(
	outcome: 'authorized' | 'captured',
	captureError: unknown = captureVeto,
	vetoedHolds?: VetoedHolds
) {
	const c = setup(false, undefined, row, undefined, vetoedHolds);
	c.post.mockResolvedValueOnce({ data: { payment: row } }).mockRejectedValueOnce(captureError);
	c.collection.resolve({ ...approved, outcome });
	const routes = () => c.post.mock.calls.map(([url]) => url.split('/').pop());
	return { ...c, routes };
}

it('VC9 a device void the store keeps refusing stops after VETO_VOID_MAX_ATTEMPTS posts and stalls', async () => {
	const c = refusedCapture('authorized');
	c.post.mockRejectedValue(providerRefusal);
	await c.leg.start();
	await tick();
	for (let retry = 0; retry < VETO_VOID_MAX_ATTEMPTS + 1; retry++)
		await jest.advanceTimersByTimeAsync(VETO_VOID_RETRY_MS);
	expect(c.routes().filter((route) => route === 'void')).toHaveLength(VETO_VOID_MAX_ATTEMPTS);
	expect(c.routes().filter((route) => route === 'capture')).toHaveLength(1);
	expect(c.leg.getState()).toMatchObject({
		phase: 'confirming',
		veto: { held: true, stalled: true },
	});
});

it('VC10 device voids lost in transport count toward the cap', async () => {
	const c = refusedCapture('authorized');
	c.post.mockRejectedValue(new Error('offline'));
	await c.leg.start();
	await tick();
	for (let retry = 0; retry < VETO_VOID_MAX_ATTEMPTS + 1; retry++)
		await jest.advanceTimersByTimeAsync(RETIRE_RETRY_MS);
	expect(c.routes().filter((route) => route === 'void')).toHaveLength(VETO_VOID_MAX_ATTEMPTS);
	expect(c.leg.getState().veto?.stalled).toBe(true);
});

it('VC11 releasing a stalled device leg ends released and keeps the veto', async () => {
	const c = refusedCapture('authorized');
	c.post.mockRejectedValue(providerRefusal);
	await c.leg.start();
	await tick();
	for (let retry = 0; retry < VETO_VOID_MAX_ATTEMPTS + 1; retry++)
		await jest.advanceTimersByTimeAsync(VETO_VOID_RETRY_MS);
	await c.leg.release();
	expect(c.mirror.mock.lastCall?.[0]).toMatchObject({
		payment: { status: 'voided', failure_reason: 'released' },
	});
	expect(c.leg.getState()).toMatchObject({
		phase: 'final',
		outcome: 'released',
		veto: { stalled: true },
	});
	expect(c.onFinal).toHaveBeenCalledTimes(1);
	expect(c.routes().filter((route) => route === 'void')).toHaveLength(VETO_VOID_MAX_ATTEMPTS);
});

it('VC12 device release is a no-op unless the veto is stalled', async () => {
	const collecting = setup();
	void collecting.leg.start();
	await tick();
	const held = refusedCapture('authorized');
	held.post.mockRejectedValueOnce(providerRefusal);
	await held.leg.start();
	expect(collecting.leg.getState().phase).toBe('collecting');
	expect(held.leg.getState().veto).toEqual({ message: 'Store says no', held: true });
	for (const context of [collecting, held]) {
		const state = context.leg.getState();
		const mirrors = context.mirror.mock.calls.length;
		await context.leg.release();
		expect(context.mirror).toHaveBeenCalledTimes(mirrors);
		expect(context.leg.getState()).toEqual(state);
	}
});

it('VC13 a failed local write on the device way out keeps the leg live and stalled', async () => {
	const c = refusedCapture('authorized');
	c.post.mockRejectedValue(providerRefusal);
	await c.leg.start();
	await tick();
	for (let retry = 0; retry < VETO_VOID_MAX_ATTEMPTS + 1; retry++)
		await jest.advanceTimersByTimeAsync(VETO_VOID_RETRY_MS);
	c.mirror.mockRejectedValueOnce(new Error('disk'));
	await c.leg.release();
	expect(c.leg.getState()).toMatchObject({
		phase: 'confirming',
		veto: { stalled: true },
		error: { message: 'disk' },
	});
});

it('DV1 voids a vetoed reader authorization and finishes on the answered row', async () => {
	const c = refusedCapture('authorized');
	await c.leg.start();
	expect(c.routes()).toEqual(['intent', 'capture', 'void']);
	expect(c.post).toHaveBeenLastCalledWith('orders/42/payments/leg/void', { reason: 'vetoed' });
	expect(c.leg.getState()).toMatchObject({
		phase: 'final',
		outcome: 'voided',
		captureFailed: false,
		veto: { message: 'Store says no', held: false },
	});
});

it('DV2 a definitive void refusal stays held until the slower void retry succeeds', async () => {
	const c = refusedCapture('authorized');
	c.post.mockRejectedValueOnce(providerRefusal);
	await c.leg.start();
	expect(c.leg.getState()).toMatchObject({
		phase: 'confirming',
		outcome: null,
		veto: { held: true },
		captureFailed: false,
	});
	await jest.advanceTimersByTimeAsync(RETIRE_RETRY_MS);
	expect(c.routes()).toEqual(['intent', 'capture', 'void']);
	await jest.advanceTimersByTimeAsync(VETO_VOID_RETRY_MS - RETIRE_RETRY_MS - 1);
	expect(c.routes()).toEqual(['intent', 'capture', 'void']);
	await jest.advanceTimersByTimeAsync(1);
	expect(c.routes()).toEqual(['intent', 'capture', 'void', 'void']);
	expect(c.leg.getState()).toMatchObject({ phase: 'final', outcome: 'voided' });
});

it('DV2 manual confirmation while held retries only the void', async () => {
	const c = refusedCapture('authorized');
	c.post.mockRejectedValueOnce(providerRefusal);
	await c.leg.start();
	await c.leg.capture();
	expect(c.routes()).toEqual(['intent', 'capture', 'void', 'void']);
});

it('DV3 an unanswered void retries after the retirement cadence and finishes voided', async () => {
	const c = refusedCapture('authorized');
	c.post.mockRejectedValueOnce(new Error('timeout'));
	await c.leg.start();
	expect(c.leg.getState()).toMatchObject({
		phase: 'confirming',
		outcome: null,
		veto: { held: true },
	});
	await jest.advanceTimersByTimeAsync(RETIRE_RETRY_MS - 1);
	expect(c.routes()).toEqual(['intent', 'capture', 'void']);
	await jest.advanceTimersByTimeAsync(1);
	expect(c.routes()).toEqual(['intent', 'capture', 'void', 'void']);
	expect(c.leg.getState()).toMatchObject({ phase: 'final', outcome: 'voided' });
});

it('DV4 a veto after the reader captured ends failed without voiding or retrying capture', async () => {
	const c = refusedCapture('captured');
	await c.leg.start();
	expect(c.leg.getState()).toMatchObject({
		phase: 'final',
		outcome: 'failed',
		captureFailed: false,
		veto: { message: 'Store says no', held: false },
		error: { message: 'Store says no' },
	});
	await c.leg.capture();
	expect(c.routes()).toEqual(['intent', 'capture']);
});

it('DV5 a non-vetoed capture refusal still offers confirmation retry and sends no void', async () => {
	const c = refusedCapture('authorized', providerRefusal);
	await c.leg.start();
	expect(c.leg.getState().captureFailed).toBe(true);
	expect(c.leg.getState().veto).toBeUndefined();
	expect(c.routes()).toEqual(['intent', 'capture']);
});

it('DV6 a non-final void answer stays held until the timed void retry succeeds', async () => {
	const c = refusedCapture('authorized');
	c.post.mockResolvedValueOnce({ data: { payment: { ...row, status: 'authorized' } } });
	await c.leg.start();
	expect(c.leg.getState()).toMatchObject({ phase: 'confirming', veto: { held: true } });
	expect(c.onFinal).not.toHaveBeenCalled();
	await jest.advanceTimersByTimeAsync(VETO_VOID_RETRY_MS - 1);
	expect(c.routes()).toEqual(['intent', 'capture', 'void']);
	await jest.advanceTimersByTimeAsync(1);
	expect(c.routes()).toEqual(['intent', 'capture', 'void', 'void']);
	expect(c.leg.getState()).toMatchObject({ phase: 'final', outcome: 'voided' });
});

it('DV7 an invalid void transition without a payment finishes on the status row', async () => {
	const c = refusedCapture('authorized');
	c.post.mockRejectedValueOnce({
		response: { status: 409, data: { code: 'wcpos_invalid_transition' } },
	});
	c.get.mockResolvedValueOnce({ data: { payment: { ...row, status: 'voided' } } });
	await c.leg.start();
	expect(c.routes()).toEqual(['intent', 'capture', 'void']);
	expect(c.get).toHaveBeenCalledWith('orders/42/payments/leg/status');
	expect(c.leg.getState()).toMatchObject({ phase: 'final', outcome: 'voided' });
});

it('DV8 a void refusal carrying the final row finishes without reading status', async () => {
	const c = refusedCapture('authorized');
	c.post.mockRejectedValueOnce({
		response: {
			status: 409,
			data: { code: 'wcpos_invalid_transition', data: { payment: { ...row, status: 'voided' } } },
		},
	});
	await c.leg.start();
	expect(c.routes()).toEqual(['intent', 'capture', 'void']);
	expect(c.get).not.toHaveBeenCalled();
	expect(c.leg.getState()).toMatchObject({ phase: 'final', outcome: 'voided' });
});

it('DV9 a not-found vetoed void finishes voided without another void post', async () => {
	const c = refusedCapture('authorized');
	c.post.mockRejectedValueOnce({
		response: { status: 404, data: { code: 'wcpos_payment_not_found' } },
	});
	await c.leg.start();
	expect(c.leg.getState()).toMatchObject({ phase: 'final', outcome: 'voided' });
	expect(c.routes()).toEqual(['intent', 'capture', 'void']);
	await jest.advanceTimersByTimeAsync(VETO_VOID_RETRY_MS);
	expect(c.routes()).toEqual(['intent', 'capture', 'void']);
});

it('DV10 a vetoed reader authorization records the hold before the void', async () => {
	const pending = deferred<void>();
	const record = jest.fn(() => pending.promise);
	const c = refusedCapture('authorized', captureVeto, {
		read: jest.fn(),
		record,
		clear: jest.fn(),
	});
	const start = c.leg.start();
	await tick();
	expect(record).toHaveBeenCalledWith('leg', 'Store says no');
	expect(c.routes()).toEqual(['intent', 'capture']);
	pending.resolve();
	await start;
	expect(c.post).toHaveBeenLastCalledWith('orders/42/payments/leg/void', { reason: 'vetoed' });
});

it('DV11 a resumed pending row with a recorded hold voids instead of ending reader_session_lost', async () => {
	const pending = deferred<{ message: string }>();
	const read = jest.fn(() => pending.promise);
	const c = setup(true, undefined, row, undefined, { read, record: jest.fn(), clear: jest.fn() });
	const start = c.leg.start();
	await c.leg.checkNow();
	expect(c.get).not.toHaveBeenCalled();
	expect(c.post).not.toHaveBeenCalled();
	expect(read).toHaveBeenCalledWith(row.id);
	pending.resolve({ message: 'Store said no' });
	await start;
	expect(c.post.mock.calls).toEqual([['orders/42/payments/leg/void', { reason: 'vetoed' }]]);
	expect(c.mirror).not.toHaveBeenCalledWith(
		expect.objectContaining({
			payment: expect.objectContaining({ failure_reason: 'reader_session_lost' }),
		})
	);
	expect(c.leg.getState()).toMatchObject({
		phase: 'final',
		outcome: 'voided',
		cancelRequested: true,
		veto: { message: 'Store said no' },
	});
});

it('DV12 a resumed authorized row with a recorded hold voids instead of only reading status', async () => {
	const vetoedHolds = {
		read: async () => ({ message: null }),
		record: jest.fn(),
		clear: jest.fn(),
	};
	const c = setup(true, undefined, { ...row, status: 'authorized' }, undefined, vetoedHolds);
	await c.leg.start();
	expect(c.post.mock.calls).toEqual([['orders/42/payments/leg/void', { reason: 'vetoed' }]]);
	expect(c.get).not.toHaveBeenCalled();
	expect(c.leg.getState()).toMatchObject({ phase: 'final', outcome: 'voided' });
});

it('DV13 a resumed pending row without a hold still ends reader_session_lost', async () => {
	const vetoedHolds = { read: async () => null, record: jest.fn(), clear: jest.fn() };
	const c = setup(true, undefined, row, undefined, vetoedHolds);
	await c.leg.start();
	expect(c.post).not.toHaveBeenCalled();
	expect(c.leg.getState()).toMatchObject({
		phase: 'final',
		outcome: 'failed',
		row: { failure_reason: 'reader_session_lost' },
	});
});

it('DV14 three rejected hold reads on a resumed pending row void unconfirmed, never end reader_session_lost', async () => {
	const read = jest.fn().mockRejectedValue(new Error('read failed'));
	const c = setup(true, undefined, row, undefined, {
		read,
		record: jest.fn(),
		clear: jest.fn(),
	});
	const start = c.leg.start();
	await jest.advanceTimersByTimeAsync(5000);
	await start;
	expect(read).toHaveBeenCalledTimes(3);
	expect(c.get.mock.calls).toEqual([['orders/42/payments/leg/status']]);
	expect(c.get.mock.invocationCallOrder[0]).toBeLessThan(c.post.mock.invocationCallOrder[0]);
	expect(c.post.mock.calls).toEqual([['orders/42/payments/leg/void', { reason: 'vetoed' }]]);
	expect(c.leg.getState().veto).toEqual({ message: null, held: true, unconfirmed: true });
	expect(c.leg.getState()).toMatchObject({ phase: 'final', outcome: 'voided' });
	expect(c.mirror).not.toHaveBeenCalledWith(
		expect.objectContaining({
			payment: expect.objectContaining({ failure_reason: 'reader_session_lost' }),
		})
	);
});

it('DV15 a device leg stopped mid-capture records a vetoed answer, sends nothing, and the resumed leg voids it', async () => {
	const records = new Map<string, { message: string | null }>();
	const holds: VetoedHolds = {
		read: async (id) => records.get(id) ?? null,
		record: async (id, message) => {
			records.set(id, { message });
		},
		clear: async (id) => {
			records.delete(id);
		},
	};
	const first = setup(false, undefined, row, undefined, holds);
	const capture = deferred<{ data: unknown }>();
	first.post
		.mockResolvedValueOnce({ data: { payment: row } })
		.mockImplementationOnce(() => capture.promise);
	first.collection.resolve({ ...approved, outcome: 'authorized' });
	const start = first.leg.start();
	const routes = () => first.post.mock.calls.map(([url]) => url.split('/').pop());
	await tick();
	expect(routes()).toEqual(['intent', 'capture']);
	first.leg.stop();
	capture.reject(captureVeto);
	await start;
	expect(records.get(row.id)).toEqual({ message: 'Store says no' });
	expect(routes()).toEqual(['intent', 'capture']);
	expect(first.get).not.toHaveBeenCalled();

	const resumed = setup(true, undefined, { ...row, status: 'authorized' }, undefined, holds);
	await resumed.leg.start();
	expect(resumed.post.mock.calls).toEqual([['orders/42/payments/leg/void', { reason: 'vetoed' }]]);
	expect(resumed.get).not.toHaveBeenCalled();
});

it('DV18 a rejected hold write logs the failure and the device leg still voids', async () => {
	const record = jest.fn().mockRejectedValue(new Error('write failed'));
	const device = refusedCapture('authorized', captureVeto, {
		read: jest.fn(),
		record,
		clear: jest.fn(),
	});
	await device.leg.start();
	expect(record).toHaveBeenCalledWith(row.id, 'Store says no');
	expect(log.warn).toHaveBeenCalledWith('Vetoed hold not persisted', {
		context: { rowId: row.id },
	});
	expect(device.post).toHaveBeenLastCalledWith('orders/42/payments/leg/void', { reason: 'vetoed' });
	expect(device.leg.getState()).toMatchObject({ phase: 'final', outcome: 'voided' });
});

const mark = { code: 'wcpos_payment_vetoed', message: 'Store says no', at: '2026-01-01T00:00:00Z' };

it('DV19 waits for a successful third hold read before checking the authorized row', async () => {
	const error = new Error('read failed');
	const read = jest
		.fn()
		.mockRejectedValueOnce(error)
		.mockRejectedValueOnce(error)
		.mockResolvedValue(null);
	const c = setup(true, undefined, { ...row, status: 'authorized' }, undefined, {
		read,
		record: jest.fn(),
		clear: jest.fn(),
	});
	c.get.mockResolvedValue({ data: { payment: { ...row, status: 'captured' } } });
	const start = c.leg.start();
	await tick();
	expect(read).toHaveBeenCalledTimes(1);
	expect(c.get).not.toHaveBeenCalled();
	expect(c.post).not.toHaveBeenCalled();
	await jest.advanceTimersByTimeAsync(2500);
	expect(read).toHaveBeenCalledTimes(2);
	expect(c.get).not.toHaveBeenCalled();
	expect(c.post).not.toHaveBeenCalled();
	await jest.advanceTimersByTimeAsync(2500);
	await start;
	expect(read).toHaveBeenCalledTimes(3);
	expect(c.get.mock.calls).toEqual([['orders/42/payments/leg/status']]);
	expect(c.post).not.toHaveBeenCalled();
	expect(c.leg.getState().outcome).toBe('captured');
});

it.each([
	[
		'DV20 a hold on the third read voids with its message',
		{ message: 'Local refusal' },
		null,
		{ message: 'Local refusal', held: true },
		0,
	],
	[
		'DV21 three failures void unconfirmed without capturing',
		null,
		null,
		{ message: null, held: true, unconfirmed: true },
		1,
	],
	[
		'DV24 the store mark decides when all three hold reads fail',
		null,
		mark,
		{ message: mark.message, held: true },
		1,
	],
] as const)('%s', async (_name, hold, capture_veto, veto, getCount) => {
	const error = new Error('read failed');
	const read = jest.fn().mockRejectedValue(error);
	if (hold) read.mockRejectedValueOnce(error).mockRejectedValueOnce(error).mockResolvedValue(hold);
	const c = setup(true, undefined, { ...row, status: 'authorized', capture_veto }, undefined, {
		read,
		record: jest.fn(),
		clear: jest.fn(),
	});
	const start = c.leg.start();
	await jest.advanceTimersByTimeAsync(5000);
	await start;
	expect(read).toHaveBeenCalledTimes(3);
	expect(c.get).toHaveBeenCalledTimes(getCount);
	if (getCount) {
		expect(c.get).toHaveBeenCalledWith('orders/42/payments/leg/status');
		expect(c.get.mock.invocationCallOrder[0]).toBeLessThan(c.post.mock.invocationCallOrder[0]);
	}
	expect(c.post.mock.calls).toEqual([['orders/42/payments/leg/void', { reason: 'vetoed' }]]);
	expect(c.leg.getState().veto).toEqual(veto);
	expect(c.leg.getState().outcome).toBe('voided');
});

it('DV22 stopping during the read window sends nothing and prevents more reads', async () => {
	const read = jest.fn().mockRejectedValue(new Error('read failed'));
	const c = setup(true, undefined, { ...row, status: 'authorized' }, undefined, {
		read,
		record: jest.fn(),
		clear: jest.fn(),
	});
	void c.leg.start();
	await tick();
	c.leg.stop();
	await jest.advanceTimersByTimeAsync(10000);
	expect(read).toHaveBeenCalledTimes(1);
	expect(c.get).not.toHaveBeenCalled();
	expect(c.post).not.toHaveBeenCalled();
});

it('DV23 an unconfirmed void stays unconfirmed when the store refusals stall it', async () => {
	const read = jest.fn().mockRejectedValue(new Error('read failed'));
	const c = setup(true, undefined, { ...row, status: 'authorized' }, undefined, {
		read,
		record: jest.fn(),
		clear: jest.fn(),
	});
	c.post.mockRejectedValue(providerRefusal);
	const start = c.leg.start();
	await jest.advanceTimersByTimeAsync(5000 + VETO_VOID_MAX_ATTEMPTS * VETO_VOID_RETRY_MS);
	await start;
	expect(read).toHaveBeenCalledTimes(3);
	expect(c.post).toHaveBeenCalledTimes(VETO_VOID_MAX_ATTEMPTS);
	expect(c.leg.getState().veto).toEqual({
		message: null,
		held: true,
		stalled: true,
		unconfirmed: true,
	});
});

it('VM12 a resumed pending row the store marked voids instead of ending reader_session_lost', async () => {
	const c = setup(true, undefined, { ...row, capture_veto: mark });
	await c.leg.start();
	expect(c.post.mock.calls).toEqual([['orders/42/payments/leg/void', { reason: 'vetoed' }]]);
	expect(c.get.mock.calls).toEqual([['orders/42/payments/leg/status']]);
	expect(c.get.mock.invocationCallOrder[0]).toBeLessThan(c.post.mock.invocationCallOrder[0]);
	expect(c.leg.getState()).toMatchObject({
		phase: 'final',
		outcome: 'voided',
		veto: { message: 'Store says no' },
	});
	expect(c.mirror).not.toHaveBeenCalledWith(
		expect.objectContaining({
			payment: expect.objectContaining({ failure_reason: 'reader_session_lost' }),
		})
	);
});

it('VM13 a resumed authorized marked row with no local entry reads status before voiding', async () => {
	const read = jest.fn(async () => null);
	const c = setup(
		true,
		undefined,
		{ ...row, status: 'authorized', capture_veto: mark },
		undefined,
		{ read, record: jest.fn(), clear: jest.fn() }
	);
	c.get.mockResolvedValueOnce({ data: { payment: { ...row, status: 'authorized' } } });
	await c.leg.start();
	expect(read).toHaveBeenCalledWith('leg');
	expect(c.post.mock.calls).toEqual([['orders/42/payments/leg/void', { reason: 'vetoed' }]]);
	expect(c.get.mock.calls).toEqual([['orders/42/payments/leg/status']]);
	expect(c.get.mock.invocationCallOrder[0]).toBeLessThan(c.post.mock.invocationCallOrder[0]);
	expect(c.leg.getState()).toMatchObject({ phase: 'final', outcome: 'voided' });
});

it('VM14 a marked row whose void meets invalid_transition and a captured status finishes captured (R12)', async () => {
	const c = setup(true, undefined, { ...row, status: 'authorized', capture_veto: mark });
	c.post.mockRejectedValueOnce({
		response: { status: 409, data: { code: 'wcpos_invalid_transition' } },
	});
	c.get
		.mockResolvedValueOnce({ data: { payment: { ...row, status: 'authorized' } } })
		.mockResolvedValueOnce({ data: { payment: { ...row, status: 'captured' } } });
	await c.leg.start();
	expect(c.leg.getState().outcome).toBe('captured');
	expect(c.post.mock.calls.map(([url]) => url)).toEqual(['orders/42/payments/leg/void']);
	expect(c.get.mock.calls).toEqual([
		['orders/42/payments/leg/status'],
		['orders/42/payments/leg/status'],
	]);
	expect(c.get.mock.invocationCallOrder[0]).toBeLessThan(c.post.mock.invocationCallOrder[0]);
	expect(c.post.mock.invocationCallOrder[0]).toBeLessThan(c.get.mock.invocationCallOrder[1]);
});

const stripeRow = {
	...row,
	provider: 'stripe',
	provider_refs: { payment_intent: 'pi_3935' },
	capture_veto: mark,
};
const sumupRow = {
	...row,
	provider: 'sumup',
	provider_refs: { foreign_transaction_id: 'ftx-3935' },
	capture_veto: mark,
};
const markedRows = [
	['stripe', stripeRow],
	['sumup', sumupRow],
] as const;

it.each(markedRows)(
	'T1 %s mirrors a captured status and finishes without posting',
	async (_shape, markedRow) => {
		const c = setup(true, undefined, markedRow);
		const captured = { ...markedRow, status: 'captured' };
		c.get.mockResolvedValueOnce({ data: { payment: captured } });
		await c.leg.start();
		expect(c.get.mock.calls).toEqual([['orders/42/payments/leg/status']]);
		expect(c.post).not.toHaveBeenCalled();
		expect(c.mirror).toHaveBeenCalledWith({ payment: captured });
		expect(c.leg.getState().outcome).toBe('captured');
		expect(c.onFinal).toHaveBeenCalledTimes(1);
	}
);

describe.each(['pending', 'authorized'])('store answers %s', (status) => {
	it.each(markedRows)(
		'T2 %s reads status before sending the veto void',
		async (_shape, markedRow) => {
			const c = setup(true, undefined, markedRow);
			c.get.mockResolvedValueOnce({ data: { payment: { ...markedRow, status } } });
			await c.leg.start();
			expect(c.get.mock.calls).toEqual([['orders/42/payments/leg/status']]);
			expect(c.post.mock.calls).toEqual([['orders/42/payments/leg/void', { reason: 'vetoed' }]]);
			expect(c.get.mock.invocationCallOrder[0]).toBeLessThan(c.post.mock.invocationCallOrder[0]);
			expect(c.leg.getState().outcome).toBe('voided');
		}
	);
});

describe.each(['voided', 'failed'])('store answers %s', (status) => {
	it.each(markedRows)(
		'T3 %s preserves the final status without posting',
		async (_shape, markedRow) => {
			const c = setup(true, undefined, markedRow);
			c.get.mockResolvedValueOnce({ data: { payment: { ...markedRow, status } } });
			await c.leg.start();
			expect(c.get.mock.calls).toEqual([['orders/42/payments/leg/status']]);
			expect(c.post).not.toHaveBeenCalled();
			expect(c.leg.getState().outcome).toBe(status);
		}
	);
});

describe.each([
	['503', { response: { status: 503 } }],
	['timeout', new Error('timeout')],
])('status read rejects: %s', (_failure, error) => {
	it.each(markedRows)('T4 %s retries the read without posting', async (_shape, markedRow) => {
		const c = setup(true, undefined, markedRow);
		c.get
			.mockRejectedValueOnce(error)
			.mockResolvedValueOnce({ data: { payment: { ...markedRow, status: 'captured' } } });
		await c.leg.start();
		expect(c.leg.getState()).toMatchObject({ veto: { held: true }, outcome: null });
		expect(c.post).not.toHaveBeenCalled();
		await jest.advanceTimersByTimeAsync(RETIRE_RETRY_MS - 1);
		expect(c.get).toHaveBeenCalledTimes(1);
		await jest.advanceTimersByTimeAsync(1);
		expect(c.get.mock.calls).toEqual([
			['orders/42/payments/leg/status'],
			['orders/42/payments/leg/status'],
		]);
		expect(c.leg.getState().outcome).toBe('captured');
		expect(c.post).not.toHaveBeenCalled();
	});
});

it.each(markedRows)(
	'T5 %s stalls at the failed-read cap and permits release',
	async (_shape, markedRow) => {
		const c = setup(true, undefined, markedRow);
		c.get.mockRejectedValue(new Error('timeout'));
		await c.leg.start();
		await jest.advanceTimersByTimeAsync(VETO_VOID_MAX_ATTEMPTS * RETIRE_RETRY_MS);
		expect(c.get).toHaveBeenCalledTimes(VETO_VOID_MAX_ATTEMPTS + 1);
		expect(c.leg.getState()).toMatchObject({ veto: { held: true, stalled: true }, outcome: null });
		await c.leg.release();
		expect(c.leg.getState().outcome).toBe('released');
		expect(c.post).not.toHaveBeenCalled();
	}
);

it.each(markedRows)(
	'T6 %s re-reads after a refused void and finishes paid',
	async (_shape, markedRow) => {
		const c = setup(true, undefined, markedRow);
		c.get
			.mockResolvedValueOnce({ data: { payment: markedRow } })
			.mockResolvedValueOnce({ data: { payment: { ...markedRow, status: 'captured' } } });
		c.post.mockRejectedValueOnce(providerRefusal);
		await c.leg.start();
		expect(c.get).toHaveBeenCalledTimes(1);
		expect(c.post).toHaveBeenCalledTimes(1);
		expect(c.leg.getState().outcome).toBeNull();
		await jest.advanceTimersByTimeAsync(VETO_VOID_RETRY_MS);
		expect(c.get.mock.calls).toEqual([
			['orders/42/payments/leg/status'],
			['orders/42/payments/leg/status'],
		]);
		expect(c.post.mock.calls).toEqual([['orders/42/payments/leg/void', { reason: 'vetoed' }]]);
		const state = c.leg.getState();
		expect(state.outcome).toBe('captured');
		expect(state.veto?.stalled).not.toBe(true);
		expect(state.error).toBeNull();
		expect(c.onFinal).toHaveBeenCalledTimes(1);
		expect(c.onFinal).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'captured' }));
	}
);

it('T7 a local hold takes precedence over a store mark and voids without a GET', async () => {
	const c = setup(true, undefined, stripeRow, undefined, {
		read: async () => ({ message: 'Local says no' }),
		record: jest.fn(),
		clear: jest.fn(),
	});
	await c.leg.start();
	expect(c.get).not.toHaveBeenCalled();
	expect(c.post.mock.calls).toEqual([['orders/42/payments/leg/void', { reason: 'vetoed' }]]);
});

it('T8 a live veto on a reader authorization voids without a GET', async () => {
	const c = refusedCapture('authorized');
	await c.leg.start();
	expect(c.get).not.toHaveBeenCalled();
	expect(c.routes()).toEqual(['intent', 'capture', 'void']);
});

it('T9 checkNow and capture cannot duplicate an in-flight status read or race its void', async () => {
	const c = setup(true, undefined, stripeRow);
	const status = deferred<{ data: unknown }>();
	c.get.mockReturnValueOnce(status.promise);
	const start = c.leg.start();
	expect(c.get).toHaveBeenCalledTimes(1);
	await c.leg.checkNow();
	await c.leg.capture();
	expect(c.get).toHaveBeenCalledTimes(1);
	expect(c.post).not.toHaveBeenCalled();
	status.resolve({ data: { payment: stripeRow } });
	await start;
	expect(c.post.mock.calls).toEqual([['orders/42/payments/leg/void', { reason: 'vetoed' }]]);
	expect(c.leg.getState().outcome).toBe('voided');
});

it('T10 an unconfirmed hold reads status and finishes captured without posting', async () => {
	const read = jest.fn().mockRejectedValue(new Error('read failed'));
	const c = setup(true, undefined, row, undefined, { read, record: jest.fn(), clear: jest.fn() });
	c.get.mockResolvedValueOnce({ data: { payment: { ...row, status: 'captured' } } });
	const start = c.leg.start();
	await jest.advanceTimersByTimeAsync(5000);
	await start;
	expect(read).toHaveBeenCalledTimes(3);
	expect(c.get.mock.calls).toEqual([['orders/42/payments/leg/status']]);
	expect(c.post).not.toHaveBeenCalled();
	expect(c.leg.getState()).toMatchObject({ outcome: 'captured', veto: { unconfirmed: true } });
});

it('T11 stopping during the status read sends no void', async () => {
	const device = setup(true, undefined, stripeRow);
	const status = deferred<{ data: unknown }>();
	device.get.mockReturnValueOnce(status.promise);
	const start = device.leg.start();
	expect(device.get).toHaveBeenCalledWith('orders/42/payments/leg/status');
	device.leg.stop();
	status.resolve({ data: { payment: stripeRow } });
	await start;
	expect(device.post).not.toHaveBeenCalled();
});

it.each(markedRows)(
	'T12 %s finds a capture after the last refused void',
	async (_shape, marked) => {
		const device = setup(true, undefined, marked);
		device.get.mockResolvedValue({ data: { payment: marked } });
		device.post.mockRejectedValue(providerRefusal);
		await device.leg.start();
		await jest.advanceTimersByTimeAsync((VETO_VOID_MAX_ATTEMPTS - 1) * VETO_VOID_RETRY_MS);
		expect(device.get).toHaveBeenCalledTimes(VETO_VOID_MAX_ATTEMPTS);
		device.get.mockResolvedValueOnce({ data: { payment: { ...marked, status: 'captured' } } });
		await device.leg.checkNow();
		expect(device.get).toHaveBeenCalledTimes(VETO_VOID_MAX_ATTEMPTS + 1);
		expect(device.post).toHaveBeenCalledTimes(VETO_VOID_MAX_ATTEMPTS);
		expect(device.onFinal).toHaveBeenCalledTimes(1);
		expect(device.leg.getState().outcome).toBe('captured');
	}
);

async function unreadStall(marked: typeof row) {
	const device = setup(true, undefined, marked);
	device.get.mockRejectedValue(new Error('timeout'));
	await device.leg.start();
	await jest.advanceTimersByTimeAsync(VETO_VOID_MAX_ATTEMPTS * RETIRE_RETRY_MS);
	expect(device.leg.getState().veto?.stalled).toBe(true);
	return device;
}

it.each(markedRows)('T13 %s reads once per stalled check-now', async (_shape, marked) => {
	const device = await unreadStall(marked);
	device.get.mockClear();
	await device.leg.checkNow();
	expect(device.get.mock.calls).toEqual([['orders/42/payments/leg/status']]);
	expect(device.leg.getState().outcome).toBeNull();
	device.get.mockResolvedValueOnce({ data: { payment: { ...marked, status: 'captured' } } });
	await device.leg.checkNow();
	expect(device.get).toHaveBeenCalledTimes(2);
	expect(device.post).not.toHaveBeenCalled();
	expect(device.leg.getState()).toMatchObject({ outcome: 'captured', error: null });
});

it.each(markedRows)(
	'T14 %s reports an unknown outcome when no read answered',
	async (_, marked) => {
		const device = await unreadStall(marked);
		expect(device.leg.getState().error?.code).toBe('PAYMENT201');
	}
);

it.each(markedRows)(
	'T15 %s remembers a pending answer through a failed cap read',
	async (_, marked) => {
		const device = setup(true, undefined, marked);
		device.get.mockResolvedValue({ data: { payment: marked } });
		device.post.mockRejectedValue(providerRefusal);
		await device.leg.start();
		await jest.advanceTimersByTimeAsync((VETO_VOID_MAX_ATTEMPTS - 1) * VETO_VOID_RETRY_MS);
		device.get.mockRejectedValueOnce(new Error('timeout'));
		await jest.advanceTimersByTimeAsync(VETO_VOID_RETRY_MS);
		expect(device.get).toHaveBeenCalledTimes(VETO_VOID_MAX_ATTEMPTS + 1);
		expect(device.leg.getState()).toMatchObject({ veto: { stalled: true }, error: null });
	}
);

it.each(markedRows)(
	'T16a %s release finds a capture without mirroring released',
	async (_, marked) => {
		const device = await unreadStall(marked);
		const payment = { ...marked, status: 'captured' };
		device.get.mockResolvedValueOnce({ data: { payment } });
		await device.leg.release();
		expect(device.mirror.mock.calls).toEqual([[{ payment }]]);
		expect(device.leg.getState()).toMatchObject({ outcome: 'captured', error: null });
	}
);

it.each(markedRows)('T16b %s release after a pending answer has no error', async (_, marked) => {
	const device = await unreadStall(marked);
	device.get.mockResolvedValueOnce({ data: { payment: marked } });
	await device.leg.release();
	expect(device.mirror.mock.calls).toMatchObject([
		[{ payment: marked }],
		[{ payment: { status: 'voided', failure_reason: 'released' } }],
	]);
	expect(device.leg.getState()).toMatchObject({ outcome: 'released', error: null });
});

it.each(markedRows)(
	'T16c %s release after a failed read reports PAYMENT201 once',
	async (_, marked) => {
		const device = setup(true, undefined, marked);
		device.get.mockResolvedValue({ data: { payment: marked } });
		device.post.mockRejectedValue(providerRefusal);
		await device.leg.start();
		await jest.advanceTimersByTimeAsync(VETO_VOID_MAX_ATTEMPTS * VETO_VOID_RETRY_MS);
		device.get.mockRejectedValueOnce(new Error('timeout'));
		jest.mocked(log.error).mockClear();
		await device.leg.release();
		expect(device.leg.getState()).toMatchObject({
			outcome: 'released',
			error: { code: 'PAYMENT201' },
		});
		expect(device.mirror.mock.lastCall?.[0]).toMatchObject({
			payment: { status: 'voided', failure_reason: 'released' },
		});
		expect(log.error).toHaveBeenCalledTimes(1);
		expect(log.error).toHaveBeenCalledWith('Device hold released without a status answer', {
			code: 'PAYMENT201',
			context: { type: 'payment.void-unknown', rowId: marked.id, orderId: 42 },
		});
	}
);

it('T17 a local hold makes no status read at the cap or on release', async () => {
	const device = setup(true, undefined, stripeRow, undefined, {
		read: async () => ({ message: 'Local says no' }),
		record: jest.fn(),
		clear: jest.fn(),
	});
	device.post.mockRejectedValue(providerRefusal);
	await device.leg.start();
	await jest.advanceTimersByTimeAsync(VETO_VOID_MAX_ATTEMPTS * VETO_VOID_RETRY_MS);
	expect(device.leg.getState().veto?.stalled).toBe(true);
	await device.leg.release();
	expect(device.leg.getState().outcome).toBe('released');
	expect(device.get).not.toHaveBeenCalled();
});

it.each(markedRows)(
	'T18a %s keeps PAYMENT201 when the release mirror fails without a status answer',
	async (_, marked) => {
		const device = await unreadStall(marked);
		device.mirror.mockRejectedValueOnce(new Error('disk'));
		await device.leg.release();
		expect(device.leg.getState().phase).not.toBe('final');
		expect(device.leg.getState().veto?.stalled).toBe(true);
		expect(device.leg.getState().error?.code).toBe('PAYMENT201');
		await device.leg.release();
		expect(device.leg.getState()).toMatchObject({ phase: 'final', outcome: 'released' });
	}
);

it.each(markedRows)(
	'T18b %s keeps the release mirror error after an earlier pending answer',
	async (_, marked) => {
		const device = setup(true, undefined, marked);
		device.get.mockResolvedValue({ data: { payment: marked } });
		device.post.mockRejectedValue(providerRefusal);
		await device.leg.start();
		await jest.advanceTimersByTimeAsync((VETO_VOID_MAX_ATTEMPTS - 1) * VETO_VOID_RETRY_MS);
		device.get.mockRejectedValue(new Error('timeout'));
		await jest.advanceTimersByTimeAsync(VETO_VOID_RETRY_MS);
		expect(device.leg.getState().veto?.stalled).toBe(true);
		device.mirror.mockRejectedValueOnce(new Error('disk'));
		await device.leg.release();
		expect(device.leg.getState().error).toEqual({ code: 'device_error', message: 'disk' });
	}
);

it.each(markedRows)(
	'T19 %s refuses another read while the release mirror is pending',
	async (_, marked) => {
		const device = await unreadStall(marked);
		const reads = device.get.mock.calls.length;
		const mirror = deferred<void>();
		device.get.mockResolvedValueOnce({ data: { payment: marked } });
		device.mirror.mockResolvedValueOnce(undefined).mockReturnValueOnce(mirror.promise);
		const released = device.leg.release();
		await tick();
		expect(device.mirror.mock.lastCall?.[0]).toMatchObject({
			payment: { failure_reason: 'released' },
		});
		await device.leg.checkNow();
		await device.leg.release();
		expect(device.get).toHaveBeenCalledTimes(reads + 1);
		expect(device.post).not.toHaveBeenCalled();
		mirror.resolve();
		await released;
		expect(device.leg.getState()).toMatchObject({ outcome: 'released', error: null });
	}
);

it.each(markedRows)('T20 %s shows PAYMENT201 until the first status answer', async (_, marked) => {
	const device = setup(true, undefined, marked);
	const status = deferred<{ data: unknown }>();
	device.get.mockReturnValueOnce(status.promise);
	device.post.mockRejectedValue(providerRefusal);
	const started = device.leg.start();
	await tick();
	expect(device.leg.getState().error?.code).toBe('PAYMENT201');
	expect(device.leg.getState().veto?.stalled).toBeFalsy();
	status.resolve({ data: { payment: marked } });
	await started;
	expect(device.leg.getState().error).toBeNull();
});

it('T21 an unreadable-hold leg whose reads all fail stalls with PAYMENT201', async () => {
	const device = setup(true, undefined, row, undefined, {
		read: jest.fn().mockRejectedValue(new Error('read failed')),
		record: jest.fn(),
		clear: jest.fn(),
	});
	device.get.mockRejectedValue(new Error('timeout'));
	const start = device.leg.start();
	await jest.advanceTimersByTimeAsync(5000);
	await start;
	await jest.advanceTimersByTimeAsync(VETO_VOID_MAX_ATTEMPTS * RETIRE_RETRY_MS);
	expect(device.leg.getState().veto).toMatchObject({ unconfirmed: true, stalled: true });
	expect(device.leg.getState().error?.code).toBe('PAYMENT201');
	expect(device.post).not.toHaveBeenCalled();
});

it('VM15 a resumed pending row with a null mark still ends reader_session_lost', async () => {
	const c = setup(true, undefined, { ...row, capture_veto: null });
	await c.leg.start();
	expect(c.post).not.toHaveBeenCalled();
	expect(c.leg.getState()).toMatchObject({
		phase: 'final',
		outcome: 'failed',
		row: { failure_reason: 'reader_session_lost' },
	});
});

it('VM17 a local hold entry decides a marked row: its message, one void', async () => {
	const read = jest.fn(async () => ({ message: 'Local says no' }));
	const c = setup(true, undefined, { ...row, capture_veto: mark }, undefined, {
		read,
		record: jest.fn(),
		clear: jest.fn(),
	});
	const started = c.leg.start();
	expect(c.leg.getState().veto?.message).toBeUndefined();
	await started;
	expect(c.post.mock.calls).toEqual([['orders/42/payments/leg/void', { reason: 'vetoed' }]]);
	expect(c.leg.getState()).toMatchObject({
		phase: 'final',
		outcome: 'voided',
		veto: { message: 'Local says no' },
	});
});

it.each([
	{
		name: 'DV16 a device leg stopped mid-capture records nothing for a non-veto failure',
		outcome: 'authorized',
		error: providerRefusal,
	},
	{
		name: 'DV17 a device leg stopped after the reader captured records no hold for a veto',
		outcome: 'captured',
		error: captureVeto,
	},
] as const)('$name', async ({ outcome, error }) => {
	const record = jest.fn();
	const holds = { read: async () => null, record, clear: jest.fn() };
	const first = setup(false, undefined, row, undefined, holds);
	const capture = deferred<{ data: unknown }>();
	first.post
		.mockResolvedValueOnce({ data: { payment: row } })
		.mockImplementationOnce(() => capture.promise);
	first.collection.resolve({ ...approved, outcome });
	const start = first.leg.start();
	const routes = () => first.post.mock.calls.map(([url]) => url.split('/').pop());
	await tick();
	expect(routes()).toEqual(['intent', 'capture']);
	first.leg.stop();
	capture.reject(error);
	await start;
	expect(record).not.toHaveBeenCalled();
	expect(routes()).toEqual(['intent', 'capture']);
	expect(first.get).not.toHaveBeenCalled();
});

it('mirrors intent before collect and sends exactly the driver context for server verification', async () => {
	const c = setup();
	const start = c.leg.start();
	await tick();
	expect(c.post).toHaveBeenCalledWith('orders/42/payments/leg/intent', {
		payment: row,
		context: { transport: 'bluetooth' },
	});
	expect(c.mirror).toHaveBeenCalled();
	expect(c.driver.collect).toHaveBeenCalledWith({
		row,
		method,
		transport: 'bluetooth',
		dp: 3,
		handoff: { token: 'opaque' },
		tipEligibleMinor: 1000,
	});
	c.collection.resolve(approved);
	await start;
	expect(c.post).toHaveBeenLastCalledWith('orders/42/payments/leg/capture', {
		context: {
			provider_refs: approved.provider_refs,
			receipt: approved.receipt,
			transport: approved.transport,
			amount: approved.amount,
		},
	});
	expect(c.leg.getState()).toMatchObject({ phase: 'final', outcome: 'captured' });
	expect(c.onFinal).toHaveBeenCalledTimes(1);
});
it('publishes the captured row and outcome together before checkout can unmount', async () => {
	const c = setup();
	const start = c.leg.start();
	await tick();
	const summary = {
		status: 'completed',
		total: '11.00',
		paid: '11.00',
		balance: '0.00',
		payment_method: 'device',
		payment_method_title: 'Reader',
	};
	c.post.mockResolvedValueOnce({
		data: { payment: { ...row, status: 'captured', tip: '1.00' }, order: summary },
	});
	const captured: DeviceLegState[] = [];
	c.leg.subscribe(() => {
		const state = c.leg.getState();
		if (state.row.status === 'captured') captured.push(state);
	});
	c.collection.resolve(approved);
	await start;
	expect(captured).toHaveLength(1);
	expect(captured[0]).toMatchObject({
		phase: 'final',
		outcome: 'captured',
		row: { tip: '1.00' },
		order: summary,
	});
	expect(c.mirror).toHaveBeenLastCalledWith({ payment: captured[0].row, order: summary });
	expect(c.onFinal).toHaveBeenCalledTimes(1);
});
it('reconciles a reported decline through status without voiding a failed row', async () => {
	const c = setup();
	const start = c.leg.start();
	await tick();
	c.get.mockResolvedValueOnce({
		data: { payment: { ...row, status: 'failed', failure_reason: 'card_declined' } },
	});
	c.collection.resolve({ ...approved, outcome: 'declined', failure_reason: 'card_declined' });
	await start;
	expect(c.get).toHaveBeenCalledWith('orders/42/payments/leg/status');
	expect(c.post).toHaveBeenCalledTimes(1);
	expect(c.leg.getState()).toMatchObject({
		phase: 'final',
		outcome: 'failed',
		failureReason: 'card_declined',
		row: { status: 'failed', failure_reason: 'card_declined' },
	});
});
it.each(['pending', 'authorized'] as const)(
	'voids a declined row only after status is still %s',
	async (status) => {
		const c = setup();
		const start = c.leg.start();
		await tick();
		const statusRead = deferred<{ data: unknown }>();
		c.get.mockReturnValueOnce(statusRead.promise);
		c.collection.resolve({ ...approved, outcome: 'declined', failure_reason: 'card_declined' });
		await tick();
		expect(c.get).toHaveBeenCalledWith('orders/42/payments/leg/status');
		expect(c.post).toHaveBeenCalledTimes(1);
		statusRead.resolve({ data: { payment: { ...row, status } } });
		await start;
		expect(c.post).toHaveBeenLastCalledWith('orders/42/payments/leg/void', {
			reason: 'card_declined',
		});
		expect(c.leg.getState()).toMatchObject({
			phase: 'final',
			outcome: 'failed',
			failureReason: 'card_declined',
			row: { status: 'voided' },
		});
	}
);
it.each(['declined', 'cancelled'] as const)(
	'voids %s without asserting a capture',
	async (outcome) => {
		const c = setup();
		const start = c.leg.start();
		await tick();
		c.collection.resolve({ ...approved, outcome, failure_reason: 'card_declined' });
		await start;
		expect(c.post).toHaveBeenLastCalledWith('orders/42/payments/leg/void', {
			reason: outcome === 'declined' ? 'card_declined' : 'cashier',
		});
		expect(c.leg.getState().outcome).toBe(outcome === 'declined' ? 'failed' : 'voided');
		if (outcome === 'cancelled') expect(c.get).not.toHaveBeenCalled();
	}
);
// Tap to Pay on a Pixel 10 (2026-10-13): the SDK's own collect window ran out with no card.
it('voids a reader time-out as timed_out, not as a cashier cancel', async () => {
	const c = setup();
	const start = c.leg.start();
	await tick();
	c.collection.resolve({ ...approved, outcome: 'cancelled', failure_reason: 'timed_out' });
	await start;
	expect(c.post).toHaveBeenLastCalledWith('orders/42/payments/leg/void', { reason: 'timed_out' });
	expect(c.leg.getState()).toMatchObject({ outcome: 'voided', failureReason: 'timed_out' });
});
it('does not report paid from a successful HTTP response with a pending row', async () => {
	const c = setup();
	c.post.mockResolvedValue({ data: { payment: row } });
	const start = c.leg.start();
	await tick();
	c.collection.resolve(approved);
	await start;
	expect(c.leg.getState().outcome).toBeNull();
	expect(c.leg.getState().captureFailed).toBe(true);
});
it('retries capture using the same driver result, never collecting twice', async () => {
	const c = setup();
	const start = c.leg.start();
	await tick();
	c.post.mockRejectedValueOnce({
		response: {
			data: {
				code: 'wcpos_provider_error',
				message: 'Try again',
				data: { payment: { ...row, status: 'authorized' } },
			},
		},
	});
	c.collection.resolve(approved);
	await start;
	expect(c.leg.getState()).toMatchObject({
		outcome: null,
		captureFailed: true,
		row: { status: 'authorized' },
	});
	await c.leg.capture();
	expect(c.leg.getState().outcome).toBe('captured');
	expect(c.driver.collect).toHaveBeenCalledTimes(1);
});
it('a capture the store refuses as a repeat is settled from the status route', async () => {
	// Stripe's webhook landed before the till's capture: the row is already captured there.
	const c = setup();
	const start = c.leg.start();
	await tick();
	c.post.mockRejectedValueOnce({
		response: {
			data: { code: 'wcpos_invalid_transition', message: 'Payment transition is invalid.' },
		},
	});
	c.get.mockResolvedValueOnce({ data: { payment: { ...row, status: 'captured' } } });
	c.collection.resolve(approved);
	await start;
	expect(c.get).toHaveBeenCalledWith('orders/42/payments/leg/status');
	expect(c.leg.getState()).toMatchObject({ outcome: 'captured', captureFailed: false });
	expect(c.driver.collect).toHaveBeenCalledTimes(1);
});
it('a refused capture the store cannot explain stays held for retry', async () => {
	const c = setup();
	const start = c.leg.start();
	await tick();
	c.post.mockRejectedValueOnce({
		response: {
			data: { code: 'wcpos_invalid_transition', message: 'Payment transition is invalid.' },
		},
	});
	c.get.mockRejectedValueOnce(new Error('offline'));
	c.collection.resolve(approved);
	await start;
	expect(c.leg.getState()).toMatchObject({ outcome: null, captureFailed: true });
});
it('a cashier cancel that lands as the reader times out still voids as cashier', async () => {
	const c = setup();
	const start = c.leg.start();
	await tick();
	await c.leg.cancel();
	c.collection.resolve({
		outcome: 'cancelled',
		failure_reason: 'timed_out',
		provider_refs: {},
		receipt: {},
		amount: null,
		transport: 'bluetooth',
	});
	await start;
	expect(c.leg.getState().outcome).toBe('voided');
	const voidCall = c.post.mock.calls.find(([url]) => url.endsWith('/void'));
	expect(voidCall?.[1]).toEqual({ reason: 'cashier' });
});
it('a reader-side cancel with no reason is named cancelled at confirm, and voids as cashier', async () => {
	const c = setup();
	const start = c.leg.start();
	await tick();
	c.collection.resolve({
		outcome: 'cancelled',
		provider_refs: {},
		receipt: {},
		amount: null,
		transport: 'bluetooth',
	});
	await start;
	expect(c.leg.getState()).toMatchObject({ outcome: 'voided', failureReason: 'cancelled' });
	const voidCall = c.post.mock.calls.find(([url]) => url.endsWith('/void'));
	expect(voidCall?.[1]).toEqual({ reason: 'cashier' });
});
it('cancel waits for collection; a late successful result is still verified', async () => {
	const c = setup();
	const start = c.leg.start();
	await tick();
	await c.leg.cancel();
	expect(c.driver.cancel).toHaveBeenCalledTimes(1);
	expect(c.leg.getState().outcome).toBeNull();
	c.collection.resolve(approved);
	await start;
	expect(c.leg.getState().outcome).toBe('captured');
	expect(c.post.mock.calls.some(([url]) => url.endsWith('/void'))).toBe(false);
});
it('cancel during intent waits for intent, then voids without starting a collection', async () => {
	const c = setup();
	const intent = deferred<{ data: unknown }>();
	c.post.mockImplementationOnce(() => intent.promise);
	const start = c.leg.start();
	await c.leg.cancel();
	expect(c.post).toHaveBeenCalledTimes(1);
	intent.resolve({ data: { payment: row } });
	await start;
	expect(c.driver.collect).not.toHaveBeenCalled();
	expect(c.leg.getState().outcome).toBe('voided');
});
it('cancel during confirmation does not race a void against the capture', async () => {
	const c = setup();
	const start = c.leg.start();
	await tick();
	const capture = deferred<{ data: unknown }>();
	c.post.mockImplementationOnce(() => capture.promise);
	c.collection.resolve(approved);
	await tick();
	await c.leg.cancel();
	expect(c.driver.cancel).not.toHaveBeenCalled();
	capture.resolve({ data: { payment: { ...row, status: 'captured' } } });
	await start;
	expect(c.leg.getState().outcome).toBe('captured');
});
// The store refused the intent (wrong currency, unsupported reader…): nothing reached the reader,
// so the leg ends failed on the step it was on, carrying the store's words — and tries a void in
// case the store minted a row before refusing.
it.each([
	{ name: 'void succeeds', voidFails: false },
	{ name: 'void answers payment-not-found', voidFails: true },
])(
	'a refused intent ends the leg failed with the store’s message ($name)',
	async ({ voidFails }) => {
		const c = setup();
		c.post.mockRejectedValueOnce({
			response: {
				data: { code: 'unsupported_currency', message: 'GBP is not supported by this account' },
			},
		});
		if (voidFails)
			c.post.mockRejectedValueOnce({
				response: {
					status: 404,
					data: { code: 'wcpos_payment_not_found', message: 'Payment not found' },
				},
			});
		const states: DeviceLegState['phase'][] = [];
		c.leg.subscribe(() => states.push(c.leg.getState().phase));
		await c.leg.start();
		expect(c.driver.collect).not.toHaveBeenCalled();
		expect(c.post.mock.calls.map(([url]) => url.split('/').pop())).toEqual(['intent', 'void']);
		expect(c.leg.getState()).toMatchObject({
			phase: 'final',
			outcome: 'failed',
			captureFailed: false,
			error: { code: 'unsupported_currency', message: 'GBP is not supported by this account' },
		});
		// Never through confirming/capturing: the stepper must not advance past "sent".
		expect(states).not.toContain('confirming');
		expect(states).not.toContain('collecting');
		expect(c.onFinal).toHaveBeenCalledTimes(1);
	}
);
// The SDK was re-initialised under the leg (or the reader is gone): cancel throws and no result
// will ever come. After a grace period for a result that might have been seconds away, the leg
// voids the intent and finishes instead of waiting forever.
it.each(['cashier', 'deadline'] as const)(
	'when the reader cannot be cancelled (%s), the leg voids the intent and ends',
	async (who) => {
		const c = setup();
		jest.mocked(c.driver.cancel!).mockRejectedValueOnce(new Error('Stripe Terminal is not ready'));
		const start = c.leg.start();
		await tick();
		const cancelled = who === 'deadline' ? jest.advanceTimersByTimeAsync(120000) : c.leg.cancel();
		await tick();
		// Inside the grace period the leg still waits, and says why.
		expect(c.leg.getState()).toMatchObject({
			phase: 'collecting',
			cancelRequested: true,
			error: { message: 'Stripe Terminal is not ready' },
		});
		expect(c.post).toHaveBeenCalledTimes(1);
		await jest.advanceTimersByTimeAsync(30000);
		await cancelled;
		await tick();
		expect(c.post.mock.calls.map(([url]) => url.split('/').pop())).toEqual(['intent', 'void']);
		expect(c.post.mock.calls[1][1]).toEqual({ reason: who });
		expect(c.leg.getState()).toMatchObject({
			phase: 'final',
			outcome: 'voided',
			deadlineHandled: who === 'deadline',
			failureReason: 'reader_unresponsive',
		});
		// The hold around collect() is released with finality, not left to a collect that may
		// never answer.
		expect(releaseHold).toHaveBeenCalledTimes(1);
		// The orphaned collection resolving later changes nothing.
		c.collection.resolve(approved);
		await start;
		expect(c.leg.getState().outcome).toBe('voided');
		expect(c.post.mock.calls.some(([url]) => url.endsWith('/capture'))).toBe(false);
		expect(releaseHold).toHaveBeenCalledTimes(1);
	}
);
// Rule 9: the cancel "failed" because the reader already had the card — the result wins.
it('a result that arrives during the cancel grace period is captured, not voided', async () => {
	const c = setup();
	jest.mocked(c.driver.cancel!).mockRejectedValueOnce(new Error('CANCEL_FAILED'));
	const start = c.leg.start();
	await tick();
	const cancelled = c.leg.cancel();
	await tick();
	await jest.advanceTimersByTimeAsync(5000);
	c.collection.resolve(approved);
	await start;
	await jest.advanceTimersByTimeAsync(30000);
	await cancelled;
	expect(c.leg.getState().outcome).toBe('captured');
	expect(c.post.mock.calls.map(([url]) => url.split('/').pop())).toEqual(['intent', 'capture']);
});
it('the deadline does not claim a cancel the cashier already asked for', async () => {
	const c = setup();
	const start = c.leg.start();
	await tick();
	await c.leg.cancel();
	await jest.advanceTimersByTimeAsync(120000);
	expect(c.leg.getState().deadlineHandled).toBe(false);
	expect(c.driver.cancel).toHaveBeenCalledTimes(1);
	c.collection.resolve({ ...approved, outcome: 'cancelled' });
	await start;
	const voidCall = c.post.mock.calls.find(([url]) => url.endsWith('/void'));
	expect(voidCall?.[1]).toEqual({ reason: 'cashier' });
});
it('deadline requests cancellation at 120 seconds, and waits for the reader', async () => {
	const c = setup();
	const start = c.leg.start();
	await tick();
	await jest.advanceTimersByTimeAsync(119000);
	expect(c.driver.cancel).not.toHaveBeenCalled();
	await jest.advanceTimersByTimeAsync(1000);
	expect(c.driver.cancel).toHaveBeenCalledTimes(1);
	expect(c.leg.getState()).toMatchObject({ deadlineHandled: true, outcome: null });
	c.collection.resolve({ ...approved, outcome: 'cancelled' });
	await start;
	expect(c.leg.getState().outcome).toBe('voided');
});
it('on-device cancellation only publishes the request', async () => {
	const c = setup();
	c.driver.capabilities.cancel = 'on_device';
	const start = c.leg.start();
	await tick();
	await c.leg.cancel();
	expect(c.driver.cancel).not.toHaveBeenCalled();
	expect(c.leg.getState().cancelRequested).toBe(true);
	c.collection.resolve({ ...approved, outcome: 'cancelled' });
	await start;
});
it('a resumed pending row the store has captured is paid, not lost', async () => {
	const c = setup(true);
	c.get.mockResolvedValueOnce({ data: { payment: { ...row, status: 'captured' } } });
	await c.leg.start();
	expect(c.driver.collect).not.toHaveBeenCalled();
	expect(c.post).not.toHaveBeenCalled();
	expect(c.mirror).toHaveBeenCalledWith({
		payment: expect.objectContaining({ status: 'captured' }),
	});
	expect(c.leg.getState().outcome).toBe('captured');
});
it('a resumed pending row recorded offline asks no store and ends lost', async () => {
	const c = setup(true, undefined, { ...row, recorded_offline: true });
	await c.leg.start();
	expect(c.get).not.toHaveBeenCalled();
	expect(c.post).not.toHaveBeenCalled();
	expect(c.mirror).toHaveBeenCalledWith({
		payment: expect.objectContaining({ status: 'failed', failure_reason: 'reader_session_lost' }),
	});
	expect(c.leg.getState().outcome).toBe('failed');
});
it('lost pending sessions fail locally without restarting the driver', async () => {
	const c = setup(true);
	await c.leg.start();
	expect(c.driver.collect).not.toHaveBeenCalled();
	expect(c.post).not.toHaveBeenCalled();
	expect(c.get).toHaveBeenCalledWith('orders/42/payments/leg/status');
	expect(c.mirror).toHaveBeenCalledWith({
		payment: expect.objectContaining({
			status: 'failed',
			events: [expect.objectContaining({ message: 'Reader session was lost' })],
		}),
	});
	expect(c.leg.getState().outcome).toBe('failed');
});
it('stop ignores a late collect result', async () => {
	const c = setup();
	const start = c.leg.start();
	await tick();
	c.leg.stop();
	c.collection.resolve(approved);
	await start;
	expect(c.post).toHaveBeenCalledTimes(1);
	expect(c.onFinal).not.toHaveBeenCalled();
});
it('an SDK rejection is confirmed by void instead of leaving a dead cancel button', async () => {
	const c = setup();
	c.driver.collect = jest.fn(async () => {
		throw new Error('Reader disconnected');
	});
	await c.leg.start();
	expect(c.post).toHaveBeenLastCalledWith('orders/42/payments/leg/void', {
		reason: 'reader_error',
	});
	expect(c.leg.getState().phase).toBe('final');
});
it('resumes an online authorization by checking the server, never recollecting or claiming it paid', async () => {
	const c = setup(true);
	const leg = createDeviceLeg(
		{
			post: c.post,
			get: async () => ({ data: { payment: { ...row, status: 'authorized' } } }),
			driver: c.driver,
			mirror: c.mirror,
			now: Date.now,
			setTimeout,
			clearTimeout,
		},
		{
			dp: 3,
			orderId: 42,
			row: { ...row, status: 'authorized' },
			resume: true,
			method,
			transport: 'bluetooth',
			tipEligibleMinor: null,
		}
	);
	await leg.start();
	expect(leg.getState()).toMatchObject({ outcome: null, captureFailed: true });
	expect(c.driver.collect).not.toHaveBeenCalled();
	await leg.cancel();
	expect(c.post).toHaveBeenLastCalledWith('orders/42/payments/leg/void', { reason: 'cashier' });
	expect(leg.getState().outcome).toBe('voided');
});

it.each(['driver', 'method'] as const)(
	'finalizes instead of rejecting when %s is missing',
	async (missing) => {
		const c = setup(false, missing);
		await expect(c.leg.start()).resolves.toBeUndefined();
		expect(c.leg.getState()).toMatchObject({
			phase: 'final',
			outcome: 'failed',
			error: { code: 'device_driver_missing' },
		});
		expect(c.onFinal).toHaveBeenCalledTimes(1);
		expect(c.post).not.toHaveBeenCalled();
	}
);

it.each(['success', 'rejection'])(
	'holds the awaited external capture through %s, not preparation',
	async (outcome) => {
		const c = setup();
		const pending = deferred<{ data: unknown }>();
		c.post.mockImplementation(async (url) => {
			if (!url.endsWith('/capture')) {
				expect(holdLiveTab).not.toHaveBeenCalled();
				return { data: { payment: row } };
			}
			expect(holdLiveTab).toHaveBeenLastCalledWith('payment');
			expect(releaseHold).not.toHaveBeenCalled(); // collection stays held through confirmation
			await pending.promise;
			if (outcome === 'rejection') throw new Error('transport failed');
			return { data: { payment: { ...row, status: 'captured' } } };
		});
		const start = c.leg.start();
		await tick();
		expect(holdLiveTab).toHaveBeenCalledTimes(1); // driver.collect can return captured
		expect(releaseHold).not.toHaveBeenCalled();
		c.collection.resolve(approved);
		await tick();
		expect(holdLiveTab).toHaveBeenCalledTimes(2);
		expect(releaseHold).not.toHaveBeenCalled();
		pending.resolve({ data: {} });
		await start;
		expect(releaseHold).toHaveBeenCalledTimes(2);
		c.leg.dispose();
	}
);

it('releases the collection hold when the reader rejects', async () => {
	const c = setup();
	jest.mocked(c.driver.collect).mockRejectedValueOnce(new Error('reader disconnected'));
	await c.leg.start();
	expect(holdLiveTab).toHaveBeenCalledTimes(1);
	expect(releaseHold).toHaveBeenCalledTimes(1);
	c.leg.dispose();
});

it.each(['collect', 'capture'])(
	'abandons device %s silently when ownership is refused',
	async (stage) => {
		const c = setup();
		jest.mocked(log.info).mockClear();
		if (stage === 'collect')
			jest.mocked(holdLiveTab).mockImplementation(() => {
				throw new LiveTabNotOwnedError();
			});
		const start = c.leg.start();
		await tick();
		if (stage === 'capture') {
			c.post.mockClear(); // The preparation intent is not a capture.
			jest.mocked(holdLiveTab).mockImplementation(() => {
				throw new LiveTabNotOwnedError();
			});
			c.collection.resolve(approved);
		}
		await start;
		await c.leg.capture();
		// Only the preparation intent left the till: no capture, no void.
		expect(c.post.mock.calls.map(([url]) => url)).toEqual(
			stage === 'collect' ? ['orders/42/payments/leg/intent'] : []
		);
		if (stage === 'collect') expect(c.driver.collect).not.toHaveBeenCalled();
		expect(c.leg.getState().error).toBeNull();
		expect(log.info).toHaveBeenCalledTimes(1);
		expect(log.info).toHaveBeenCalledWith(expect.any(String), {
			code: ERROR_CODES.REGISTER_TAB_NOT_OWNED,
		});
		c.leg.dispose();
	}
);

// An intent the store never confirmed (a held lock, a transport failure) whose cleanup void then
// shows no live intent (voided, or not found) is retired from the journal before the leg is
// final: a later recovery must never re-send it into a pending device payment no reader collects.
it.each([
	['not found', 'not_found'],
	['voided', 'voided'],
])(
	'an unanswered intent whose cleanup void shows it %s is retired before the leg ends',
	async (_, voidAnswer) => {
		const retire = jest.fn(async () => undefined);
		const c = setup(false, undefined, row, retire);
		c.post.mockRejectedValueOnce({
			response: { status: 409, data: { code: 'wcpos_payment_locked', data: { status: 409 } } },
		});
		if (voidAnswer === 'not_found')
			c.post.mockRejectedValueOnce({
				response: { status: 404, data: { code: 'wcpos_payment_not_found', data: { status: 404 } } },
			});
		await c.leg.start();
		expect(retire).toHaveBeenCalledWith('intent', row.id);
		expect(c.leg.getState()).toMatchObject({ phase: 'final', outcome: 'failed' });
		expect(retire.mock.invocationCallOrder[0]).toBeLessThan(c.onFinal.mock.invocationCallOrder[0]);
	}
);

// A retirement whose journal write fails keeps the leg live and retries: a final leg with its
// intent still journaled would let recovery mint a pending device payment no reader collects.
it('a failed intent retirement keeps the leg live and retries before the leg ends', async () => {
	const retire = jest
		.fn(async (_kind: 'intent', _target: string) => undefined)
		.mockRejectedValueOnce(new Error('journal write failed'));
	const c = setup(false, undefined, row, retire);
	c.post.mockRejectedValueOnce({
		response: { status: 409, data: { code: 'wcpos_payment_locked', data: { status: 409 } } },
	});
	c.post.mockRejectedValueOnce({
		response: { status: 404, data: { code: 'wcpos_payment_not_found', data: { status: 404 } } },
	});
	const started = c.leg.start();
	await jest.advanceTimersByTimeAsync(0);
	expect(retire).toHaveBeenCalledTimes(1);
	expect(c.leg.getState().phase).not.toBe('final');
	expect(c.leg.getState().error?.code).toBe('retire_failed');
	expect(c.onFinal).not.toHaveBeenCalled();
	await jest.advanceTimersByTimeAsync(RETIRE_RETRY_MS);
	await started;
	expect(retire).toHaveBeenCalledTimes(2);
	expect(c.leg.getState()).toMatchObject({ phase: 'final', outcome: 'failed' });
	// The cashier reads the store's refusal of the intent, not the journal's bookkeeping.
	expect(c.leg.getState().error?.code).toBe('wcpos_payment_locked');
	expect(retire.mock.invocationCallOrder[1]).toBeLessThan(c.onFinal.mock.invocationCallOrder[0]);
});

// The cleanup void of an unanswered intent is re-sent until the store decides it. A void lost in
// transit, rate-limited, failing on the store, locked, or refused before it left the till proves
// nothing, so the leg stays live; once the void lands, the intent is retired and the leg ends.
it.each([
	['lost in transit', new Error('Network Error')],
	['rate-limited', { response: { status: 429, data: { code: 'rest_limited', data: {} } } }],
	['failing on the store', { response: { status: 503, data: {} } }],
	['locked', { response: { status: 409, data: { code: 'wcpos_payment_locked', data: {} } } }],
	['refused before it left the till', new MoneyCommandError('preflight_failed', {} as never)],
])('a cleanup void %s is re-sent until the store decides it', async (_, voidFailure) => {
	const retire = jest.fn(async (_kind: 'intent', _target: string) => undefined);
	const c = setup(false, undefined, row, retire);
	c.post.mockRejectedValueOnce(new Error('Network Error')); // the intent's answer is lost
	c.post.mockRejectedValueOnce(voidFailure);
	const started = c.leg.start();
	await jest.advanceTimersByTimeAsync(0);
	expect(c.leg.getState().phase).not.toBe('final');
	expect(retire).not.toHaveBeenCalled();
	await jest.advanceTimersByTimeAsync(RETIRE_RETRY_MS);
	await started;
	expect(c.post.mock.calls.map(([url]) => url.split('/').pop())).toEqual([
		'intent',
		'void',
		'void',
	]);
	expect(retire).toHaveBeenCalledWith('intent', row.id);
	expect(c.leg.getState()).toMatchObject({ phase: 'final', outcome: 'failed' });
});
