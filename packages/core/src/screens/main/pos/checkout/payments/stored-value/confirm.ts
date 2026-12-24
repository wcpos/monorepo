import type { StoredValueConfirmBody } from '@wcpos/query/store-local';
import { getLogger } from '@wcpos/utils/logger';

import type { useRestHttpClient } from '../../../../hooks/use-rest-http-client';

type Http = Pick<ReturnType<typeof useRestHttpClient>, 'get' | 'post'>;
type Answer = Partial<Awaited<ReturnType<Http['get']>>>;
const quiet = { quietErrors: true };
const sale = (id: string) => `/pos/sales/${encodeURIComponent(id)}`;
const unknown = { kind: 'unknown' } as const;
export type StoredValueConfirmOutcome =
	| { kind: 'confirmed'; lineId: string; amount: string; remaining: string }
	| { kind: 'refused'; code: string; reason: string | null }
	| { kind: 'order_changed' }
	| typeof unknown
	| { kind: 'pending' };

async function answer(send: () => Promise<Answer>): Promise<Answer> {
	try {
		return (await send()) ?? {};
	} catch (error) {
		return (error as { response?: Answer } | null)?.response ?? {};
	}
}

function confirm({ status, data }: Answer): StoredValueConfirmOutcome {
	const { status: state, code, reason, line, remaining_to_collect_now: remaining } = data ?? {};
	if (status === 400) return { kind: 'refused', code: 'invalid_request', reason: null };
	if (status === 409 && state === 'not_confirmed' && code === 'order_changed')
		return { kind: 'order_changed' };
	if (status !== 200) return unknown;
	if (state === 'confirmed') {
		const { line_id: lineId, amount } = line ?? {};
		if (typeof lineId === 'string' && typeof amount === 'string' && typeof remaining === 'string')
			return { kind: 'confirmed', lineId, amount, remaining };
		getLogger(['wcpos', 'pos', 'stored-value']).warn('Malformed stored-value confirmation');
	}
	if (state === 'rejected' || state === 'not_confirmed') {
		if (typeof code === 'string' && (reason == null || typeof reason === 'string'))
			return { kind: 'refused', code, reason: reason ?? null };
	}
	return unknown;
}

export async function postStoredValueConfirm(http: Http, id: string, body: StoredValueConfirmBody) {
	return confirm(await answer(() => http.post(`${sale(id)}/confirm`, body, quiet)));
}

export async function replayStoredValueConfirm(http: Http, id: string, key: string) {
	const { status, data } = await answer(() =>
		http.get(`${sale(id)}/confirm/${encodeURIComponent(key)}`, quiet)
	);
	if (status === 404 && data?.status === 'rejected' && data.code === 'sale_not_found')
		return { kind: 'not_found' } as const;
	if (status === 200) {
		if (data?.status === 'pending') return { kind: 'pending' } as const;
		if (['unconfirmed', 'cancelled'].includes(data?.status)) return { kind: 'cancelled' } as const;
	}
	return confirm({ status, data });
}

export async function unconfirmStoredValue(http: Http, id: string, key: string) {
	const { status, data } = await answer(() =>
		http.post(`${sale(id)}/unconfirm`, { confirm_key: key }, quiet)
	);
	if (status === 200 && data?.status === 'unconfirmed') return { kind: 'unconfirmed' } as const;
	if (status === 200 && data?.status === 'rejected' && typeof data.code === 'string')
		return { kind: 'refused', code: data.code } as const;
	return unknown;
}
