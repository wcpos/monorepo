import { quoteStoredValue } from './quote';

import type { StoredValueExtension } from '../../../../hooks/use-pos-contract';

const pw: StoredValueExtension = {
	id: 'pimwick/pw-gift-cards',
	order_shape: 'reduces_total',
	tax: null,
	types: [],
};
const sc: StoredValueExtension = {
	id: 'storeapps/smart-coupons',
	order_shape: 'coupon_line',
	tax: 'after',
	types: ['smart_coupon'],
};
const saleId = 'sale:sv:0';
const code = '7KQ2-M9XD-4WPA-H3TB';
const instrument = {
	display: 'Gift card ••••H3TB',
	applied: '30.00',
	balance_after: '0.00',
	unavailable: null,
};
const quoted = {
	status: 'quoted',
	instrument,
	order_rev: 'sha256:example',
	amount_due: '49.50',
	remaining_to_collect_now: '19.50',
};
const post = jest.fn();
const wait = jest.fn(async (_ms: number) => {});
const check = (extensions = [pw]) =>
	quoteStoredValue({ post }, { saleId, orderId: 1842, code, extensions }, wait);
const ok = (data: unknown) => ({ status: 200, data });
const unavailable = (code: string) =>
	ok({ ...quoted, instrument: { ...instrument, unavailable: { code } } });
const refusal = (code: string, reason: string | null = null) => ({ kind: 'refused', code, reason });
beforeEach(() => {
	post.mockReset();
	wait.mockClear();
});

it('PW partial card', async () => {
	post.mockResolvedValue(ok(quoted));
	expect(await check()).toEqual({
		kind: 'quoted',
		saleId,
		extension: pw.id,
		code,
		display: instrument.display,
		applied: '30.00',
		balanceAfter: '0.00',
		remaining: '19.50',
		amountDue: '49.50',
		orderRev: quoted.order_rev,
	});
});

it('SC covering credit', async () => {
	post.mockResolvedValue(
		ok({
			...quoted,
			remaining_to_collect_now: '0.00',
			instrument: {
				...instrument,
				display: 'Store credit',
				applied: '49.50',
				balance_after: '10.50',
				capped: 'due',
			},
		})
	);
	expect(await check([sc])).toMatchObject({
		kind: 'quoted',
		display: 'Store credit',
		extension: sc.id,
		applied: '49.50',
		balanceAfter: '10.50',
		remaining: '0.00',
	});
});

it('tax before is refused and never held', async () => {
	post.mockResolvedValue(ok(quoted));
	expect(await check([{ ...sc, tax: 'before' }])).toEqual(
		refusal('instrument_unusable', 'apply_before_tax')
	);
	expect(post.mock.calls[0][1].hold).toBe(false);
});

it('held elsewhere', async () => {
	post.mockResolvedValue(unavailable('held_elsewhere'));
	expect(await check()).toEqual(refusal('held_elsewhere'));
});

it('tries the next extension after not found', async () => {
	post.mockResolvedValueOnce(unavailable('instrument_not_found')).mockResolvedValueOnce(ok(quoted));
	expect(await check([pw, sc])).toMatchObject({ kind: 'quoted', extension: sc.id });
	expect(post.mock.calls.map(([, body]) => body.instrument.extension)).toEqual([pw.id, sc.id]);
});

it('not found anywhere', async () => {
	post.mockResolvedValue(unavailable('instrument_not_found'));
	expect(await check([pw, sc])).toEqual(refusal('instrument_not_found'));
	expect(post).toHaveBeenCalledTimes(2);
});

it.each(['busy is retried twice then refused', '503 is retried like busy'])('%s', async (name) => {
	if (name.startsWith('503')) post.mockRejectedValue({ response: { status: 503 } });
	else post.mockResolvedValue(unavailable('instrument_busy'));
	expect(await check()).toEqual(refusal('instrument_busy'));
	expect(post).toHaveBeenCalledTimes(3);
	expect(wait.mock.calls).toEqual([[1000], [1000]]);
});

it.each([
	['500 is host_error', { response: { status: 500 } }, 'host_error'],
	['network failure is host_error', new Error('offline'), 'host_error'],
	['409 is order_changed', { response: { status: 409 } }, 'order_changed'],
	['400 is invalid_request', { response: { status: 400 } }, 'invalid_request'],
] as const)('%s', async (_name, error, expected) => {
	post.mockRejectedValue(error);
	expect(await check()).toEqual(refusal(expected));
	expect(post).toHaveBeenCalledTimes(1);
});

it('malformed quoted is never a quote', async () => {
	for (const data of [
		null,
		{},
		{ ...quoted, instrument: null },
		{ ...quoted, instrument: { ...instrument, unavailable: { reason: 'expired' } } },
		{ ...quoted, order_rev: null },
		...[0, '0.00', '1e2', '0x10'].map((applied) => ({
			...quoted,
			instrument: { ...instrument, applied },
		})),
	]) {
		post.mockResolvedValueOnce(ok(data));
		expect(await check()).toEqual(refusal('host_error'));
	}
});

it('rejected sale_closed', async () => {
	post.mockResolvedValue(ok({ status: 'rejected', code: 'sale_closed', sale_id: saleId }));
	expect(await check()).toEqual(refusal('sale_closed'));
});

it('posts follow mode with no amount and no draft_rev', async () => {
	post.mockResolvedValue(ok(quoted));
	await check();
	expect(post.mock.calls).toEqual([
		[
			'/pos/sales/sale%3Asv%3A0/quote',
			{
				order_id: 1842,
				hold: true,
				instrument: { extension: pw.id, identifier_type: 'code', code, mode: 'follow' },
			},
			{ quietErrors: true },
		],
	]);
});
