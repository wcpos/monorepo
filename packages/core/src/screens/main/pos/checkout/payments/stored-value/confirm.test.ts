import { postStoredValueConfirm, replayStoredValueConfirm, unconfirmStoredValue } from './confirm';

const http = { get: jest.fn(), post: jest.fn() };
const saleId = 'order:sv:0';
const url = '/pos/sales/order%3Asv%3A0';
const key = 'key/1';
const body = {
	confirm_key: key,
	order_id: 1842,
	draft_rev: 'sha256:r1',
	redeem: '30.00',
	instrument: {
		extension: 'pimwick/pw-gift-cards',
		identifier_type: 'code',
		code: '1234',
		mode: 'follow',
	},
} as const;
const quiet = { quietErrors: true };
const confirmed = {
	status: 'confirmed',
	line: { kind: 'pw_gift_card', line_id: '418', amount: '30.00' },
	remaining_to_collect_now: '19.50',
};
const expected = { kind: 'confirmed', lineId: '418', amount: '30.00', remaining: '19.50' };
const ok = (data: unknown) => ({ status: 200, data });
const post = () => postStoredValueConfirm(http, saleId, body);
const replay = () => replayStoredValueConfirm(http, saleId, key);
const unconfirm = () => unconfirmStoredValue(http, saleId, key);
beforeEach(() => {
	http.post.mockReset();
	http.get.mockReset();
});

it('PW confirmed parses line and remaining', async () => {
	http.post.mockResolvedValue(ok({ ...confirmed, order_rev: 'sha256:r2' }));
	expect(await post()).toEqual(expected);
	expect(http.post.mock.calls).toEqual([[`${url}/confirm`, body, quiet]]);
});

it('SC confirmed parses the coupon line', async () => {
	http.post.mockResolvedValue(
		ok({
			status: 'confirmed',
			line: { kind: 'coupon', line_id: '419', amount: '20.00' },
			remaining_to_collect_now: '0.00',
		})
	);
	expect(await post()).toEqual({
		kind: 'confirmed',
		lineId: '419',
		amount: '20.00',
		remaining: '0.00',
	});
});

it('not_confirmed is a recorded refusal', async () => {
	http.post.mockResolvedValue(ok({ status: 'not_confirmed', code: 'held_elsewhere' }));
	expect(await post()).toEqual({ kind: 'refused', code: 'held_elsewhere', reason: null });
	http.post.mockResolvedValue(
		ok({ status: 'not_confirmed', code: 'instrument_unusable', reason: 'expired' })
	);
	expect(await post()).toEqual({ kind: 'refused', code: 'instrument_unusable', reason: 'expired' });
});

it('409 is order_changed', async () => {
	http.post.mockRejectedValue({
		response: { status: 409, data: { status: 'not_confirmed', code: 'order_changed' } },
	});
	expect(await post()).toEqual({ kind: 'order_changed' });
});

it('503 and network failure are unknown', async () => {
	http.post.mockResolvedValueOnce({
		status: 503,
		data: { status: 'not_confirmed', code: 'instrument_busy' },
	});
	http.post.mockRejectedValueOnce(new Error('offline'));
	expect(await post()).toEqual({ kind: 'unknown' });
	expect(await post()).toEqual({ kind: 'unknown' });
});

it('confirmed with no line is unknown, never refused', async () => {
	http.post.mockResolvedValue(ok({ ...confirmed, line: null }));
	expect(await post()).toEqual({ kind: 'unknown' });
});

it('replay confirmed', async () => {
	http.get.mockResolvedValue(ok(confirmed));
	expect(await replay()).toEqual(expected);
	expect(http.get.mock.calls).toEqual([[`${url}/confirm/key%2F1`, quiet]]);
	expect(http.post).not.toHaveBeenCalled();
});

it('replay unconfirmed and cancelled are cancelled', async () => {
	for (const status of ['unconfirmed', 'cancelled']) {
		http.get.mockResolvedValue(ok({ status }));
		expect(await replay()).toEqual({ kind: 'cancelled' });
	}
});

it('replay 404 is not_found', async () => {
	http.get.mockRejectedValue({
		response: { status: 404, data: { status: 'rejected', code: 'sale_not_found' } },
	});
	expect(await replay()).toEqual({ kind: 'not_found' });
	http.get.mockResolvedValue({ status: 404, data: { code: 'sale_not_found' } });
	expect(await replay()).toEqual({ kind: 'unknown' });
});

it('unconfirm unconfirmed', async () => {
	http.post.mockResolvedValue(ok({ status: 'unconfirmed' }));
	expect(await unconfirm()).toEqual({ kind: 'unconfirmed' });
	expect(http.post.mock.calls).toEqual([[`${url}/unconfirm`, { confirm_key: key }, quiet]]);
});

it('unconfirm tender_taken is refused', async () => {
	http.post.mockResolvedValue(ok({ status: 'rejected', code: 'tender_taken' }));
	expect(await unconfirm()).toEqual({ kind: 'refused', code: 'tender_taken' });
});

it('unconfirm_failed is unknown', async () => {
	http.post.mockResolvedValue(ok({ status: 'unconfirm_failed', code: 'host_error' }));
	expect(await unconfirm()).toEqual({ kind: 'unknown' });
});
