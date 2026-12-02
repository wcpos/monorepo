import type { EngineRecord } from '@wcpos/query';
import { pushRecord } from '@wcpos/query/mutations';
import { forgetVetoAnswers, recordVetoAnswer } from '@wcpos/query/testing';

import { readCouponContext } from '../hooks/use-coupon-context';
import { getOrderSaveState } from './checkout-mode';
import {
	forgetFailedStoreCreditPushes,
	readStoreCreditFacts,
	STORE_CREDIT_ACK_BUDGET_MS,
} from './store-credit-facts';
import { storeCreditGate } from './tender/tender-guards';

jest.mock('@wcpos/query/mutations', () => ({ pushRecord: jest.fn() }));
jest.mock('../hooks/use-coupon-context', () => ({ readCouponContext: jest.fn() }));
jest.mock('./checkout-mode', () => ({ getOrderSaveState: jest.fn(() => null) }));

const ctx = {
	runtime: {} as Parameters<typeof readStoreCreditFacts>[0]['runtime'],
	storeCalculatedTypes: new Set(['smart_coupon']),
};
const line = { code: 'SC50', discount: '50.000000', discount_tax: '0.000000' };
const ownerHint = { key: '_wcpos_money_owner_hint', value: 'server' };
const latest = {
	payload: { coupon_lines: [line], meta_data: [] as (typeof ownerHint)[] },
	sync: { revision: 'r1', adopted: { revision: 'r1', at: 2 } },
	local: { dirty: false, pendingMutationIds: [] },
};
const getLatest = jest.fn(() => latest);
const record = { uuid: 'order', getLatest } as unknown as EngineRecord<'orders'>;
const pass = { needsConnection: false, emptyCodes: [] };
const needsConnection = { needsConnection: true, emptyCodes: [] };
const declared = new Map<string, string>();
beforeEach(() => {
	forgetFailedStoreCreditPushes();
	forgetVetoAnswers();
	jest.clearAllMocks();
	latest.payload.coupon_lines = [line];
	latest.payload.meta_data = [];
	latest.sync = { revision: 'r1', adopted: { revision: 'r1', at: 2 } };
	latest.local.dirty = false;
	declared.clear();
	declared.set('sc50', 'smart_coupon');
	jest.mocked(readCouponContext).mockResolvedValue({
		coupons: new Map(),
		productCategories: new Map(),
		unsupportedTypes: new Map(),
		storeCalculated: declared,
	});
});
afterEach(() => jest.useRealTimers());

it('F1 an empty type set skips the record and catalog reads', async () => {
	await expect(
		readStoreCreditFacts({ ...ctx, storeCalculatedTypes: new Set() }, record, true)
	).resolves.toBeNull();
	expect(getLatest).not.toHaveBeenCalled();
	expect(readCouponContext).not.toHaveBeenCalled();
	expect(pushRecord).not.toHaveBeenCalled();
});

it('F2 no declared line skips save state and push', async () => {
	latest.payload.coupon_lines = [{ ...line, code: 'ordinary' }];
	await expect(readStoreCreditFacts(ctx, record, false)).resolves.toBeNull();
	expect(getOrderSaveState).not.toHaveBeenCalled();
	expect(pushRecord).not.toHaveBeenCalled();
});

it('F3 unreachable needs a connection without pushing', async () => {
	await expect(readStoreCreditFacts(ctx, record, false)).resolves.toEqual(needsConnection);
	expect(pushRecord).not.toHaveBeenCalled();
});

it.each(['queued-offline', 'rejected'] as const)(
	'F4 %s needs a connection without pushing',
	async (kind) => {
		jest
			.mocked(getOrderSaveState)
			.mockReturnValueOnce({ kind } as ReturnType<typeof getOrderSaveState>);
		await expect(readStoreCreditFacts(ctx, record, true)).resolves.toEqual(needsConnection);
		expect(pushRecord).not.toHaveBeenCalled();
	}
);

it('F5 a fresh ack with credit passes without a push', async () => {
	await expect(readStoreCreditFacts(ctx, record, true)).resolves.toEqual(pass);
	expect(pushRecord).not.toHaveBeenCalled();
});

it('F6 a dirty order pushes once and passes on the fresh ack', async () => {
	latest.local.dirty = true;
	latest.payload.coupon_lines = [{ ...line, discount: '0' }];
	jest.mocked(pushRecord).mockImplementationOnce(async () => {
		latest.local.dirty = false;
		latest.payload.coupon_lines = [{ ...line, discount: '25.000000' }];
		return record;
	});
	await expect(readStoreCreditFacts(ctx, record, true)).resolves.toEqual(pass);
	expect(pushRecord).toHaveBeenCalledTimes(1);
	expect(pushRecord).toHaveBeenCalledWith(ctx.runtime, record);
});

it('F7 a rejected push needs a connection', async () => {
	latest.local.dirty = true;
	jest.mocked(pushRecord).mockRejectedValueOnce(new Error('offline'));
	await expect(readStoreCreditFacts(ctx, record, true)).resolves.toEqual(needsConnection);
});

it('F8 an unsettled push needs a connection after 5000 ms and can reject late', async () => {
	jest.useFakeTimers();
	latest.local.dirty = true;
	let rejectLate!: (error: Error) => void;
	jest.mocked(pushRecord).mockImplementationOnce(
		() =>
			new Promise((_, reject) => {
				rejectLate = reject;
			})
	);
	const result = readStoreCreditFacts(ctx, record, true);
	await jest.advanceTimersByTimeAsync(STORE_CREDIT_ACK_BUDGET_MS);
	await expect(result).resolves.toEqual(needsConnection);
	expect(() => rejectLate(new Error('late rejection'))).not.toThrow();
});

it('F9 a resolved push with a still-dirty resident needs a connection', async () => {
	latest.local.dirty = true;
	jest.mocked(pushRecord).mockResolvedValueOnce(record);
	await expect(readStoreCreditFacts(ctx, record, true)).resolves.toEqual(needsConnection);
	expect(pushRecord).toHaveBeenCalledTimes(1);
});

it('F10 saving pushes a fresh-looking resident and needs a connection after 5000 ms', async () => {
	jest.useFakeTimers();
	jest.mocked(getOrderSaveState).mockReturnValueOnce({ kind: 'saving' });
	jest.mocked(pushRecord).mockImplementationOnce(() => new Promise(() => {}));
	const result = readStoreCreditFacts(ctx, record, true);
	await jest.advanceTimersByTimeAsync(STORE_CREDIT_ACK_BUDGET_MS);
	await expect(result).resolves.toEqual(needsConnection);
	expect(pushRecord).toHaveBeenCalledTimes(1);
});

it('F11 only the declared line without credit is empty', async () => {
	declared.set('sc0', 'smart_coupon');
	latest.payload.coupon_lines = [line, { ...line, code: 'sc0', discount: '0.000000' }];
	await expect(readStoreCreditFacts(ctx, record, true)).resolves.toEqual({
		needsConnection: false,
		emptyCodes: ['sc0'],
	});
});

it('F12 a budget timeout alone does not block the next push for the revision', async () => {
	jest.useFakeTimers();
	latest.local.dirty = true;
	let resolveLate!: (value: typeof record) => void;
	jest.mocked(pushRecord).mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				resolveLate = resolve;
			})
	);
	const result = readStoreCreditFacts(ctx, record, true);
	await jest.advanceTimersByTimeAsync(STORE_CREDIT_ACK_BUDGET_MS);
	await expect(result).resolves.toEqual(needsConnection);
	resolveLate(record);
	await jest.advanceTimersByTimeAsync(0);
	jest.mocked(pushRecord).mockResolvedValueOnce(record);
	await expect(readStoreCreditFacts(ctx, record, true)).resolves.toEqual(needsConnection);
	expect(pushRecord).toHaveBeenCalledTimes(2);
});

it('F13 joining a timed-out push does not push again when the resident stays dirty', async () => {
	jest.useFakeTimers();
	latest.local.dirty = true;
	let resolveLate!: (value: typeof record) => void;
	jest
		.mocked(pushRecord)
		.mockResolvedValue(record)
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveLate = resolve;
				})
		);
	const first = readStoreCreditFacts(ctx, record, true);
	await jest.advanceTimersByTimeAsync(STORE_CREDIT_ACK_BUDGET_MS);
	await expect(first).resolves.toEqual(needsConnection);
	const second = readStoreCreditFacts(ctx, record, true);
	resolveLate(record);
	await jest.advanceTimersByTimeAsync(0);
	await expect(second).resolves.toEqual(needsConnection);
	expect(pushRecord).toHaveBeenCalledTimes(1);
});

const zero = { store_credit: { code: 'SC50', applied_now: '0' } };
it.each([
	{ name: 'VZ1 the store vetoed the credit to zero', detail: zero },
	{ name: 'VZ2 no veto answer', detail: undefined, empty: true },
	{ name: 'VZ3 the line still has credit', detail: zero, discount: '50' },
	{
		name: 'VZ4 the veto names another code',
		detail: { store_credit: { code: 'OTHER', applied_now: '0' } },
		empty: true,
	},
	{
		name: 'VZ5 the veto left credit',
		detail: { store_credit: { code: 'SC50', applied_now: '20' } },
		empty: true,
	},
	{ name: 'VZ6 the money-owner hint changes nothing', detail: zero, server: true },
	{ name: 'VZ7 the resident moved on', detail: zero, revision: 'r2', empty: true },
	{ name: 'VZ8 the veto detail is malformed', detail: { store_credit: 'x' }, empty: true },
	{
		name: 'VZ13 the veto amount is null',
		detail: { store_credit: { code: 'SC50', applied_now: null } },
		empty: true,
	},
	{
		name: 'VZ14 the veto amount is an empty string',
		detail: { store_credit: { code: 'SC50', applied_now: '' } },
		empty: true,
	},
	{
		name: 'VZ15 the veto amount is blank',
		detail: { store_credit: { code: 'SC50', applied_now: '   ' } },
		empty: true,
	},
])('$name', async ({ detail, discount = '0', server = false, revision = 'r1', empty = false }) => {
	if (detail !== undefined) recordVetoAnswer(record.uuid, { revision: 'r1', detail });
	latest.sync = { revision, adopted: { revision, at: 2 } };
	latest.payload.meta_data = server ? [ownerHint] : [];
	latest.payload.coupon_lines = [{ ...line, discount }];
	await expect(readStoreCreditFacts(ctx, record, true)).resolves.toEqual({
		needsConnection: false,
		emptyCodes: empty ? ['SC50'] : [],
	});
});

it('VZ16 with two declared lines at zero only the vetoed code passes', async () => {
	declared.set('sc0b', 'smart_coupon');
	latest.payload.coupon_lines = [
		{ ...line, discount: '0' },
		{ code: 'SC0B', discount: '0.000000', discount_tax: '0.000000' },
	];
	recordVetoAnswer(record.uuid, { revision: 'r1', detail: zero });
	await expect(readStoreCreditFacts(ctx, record, true)).resolves.toEqual({
		needsConnection: false,
		emptyCodes: ['SC0B'],
	});
});

it('VZ12 after a reload the veto answer is gone and the zero credit is refused', async () => {
	latest.payload.coupon_lines = [{ ...line, discount: '0' }];
	recordVetoAnswer(record.uuid, { revision: 'r1', detail: zero });
	await expect(readStoreCreditFacts(ctx, record, true)).resolves.toEqual(pass);

	await jest.isolateModulesAsync(async () => {
		const fresh = jest.requireActual<typeof import('./store-credit-facts')>('./store-credit-facts');
		const { storeCreditGate, STORE_CREDIT_EMPTY_REASON } =
			jest.requireActual<typeof import('./tender/tender-guards')>('./tender/tender-guards');
		const storeCredit = await fresh.readStoreCreditFacts(ctx, record, true);
		expect(storeCredit).toEqual({ needsConnection: false, emptyCodes: ['SC50'] });

		const event = {
			event: 'checkout.tender.commit',
			payload: { storeCredit },
		} as Parameters<typeof storeCreditGate>[1];
		const denial = await storeCreditGate(
			{} as Parameters<typeof storeCreditGate>[0],
			event,
			jest.fn()
		);
		expect(denial).toEqual({
			deny: {
				reasonKey: STORE_CREDIT_EMPTY_REASON,
				detail: { event: event.event, codes: ['SC50'] },
			},
		});
	});
});

it('VZ17 a store veto to zero without the hint lets another tender through the store-credit gate', async () => {
	latest.payload.coupon_lines = [{ ...line, discount: '0' }];
	recordVetoAnswer(record.uuid, { revision: 'r1', detail: zero });
	const storeCredit = await readStoreCreditFacts(ctx, record, true);
	expect(storeCredit).toEqual(pass);

	const next = jest.fn(async () => 'next');
	const result = await storeCreditGate(
		{} as Parameters<typeof storeCreditGate>[0],
		{ event: 'checkout.tender.commit', payload: { storeCredit } } as Parameters<
			typeof storeCreditGate
		>[1],
		next as unknown as Parameters<typeof storeCreditGate>[2]
	);
	expect(result).toBe('next');
	expect(next).toHaveBeenCalledTimes(1);
});
