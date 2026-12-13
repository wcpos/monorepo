import { getLogger } from '@wcpos/utils/logger';

import type { StoredValueExtension } from '../../../../hooks/use-pos-contract';

const logger = getLogger(['wcpos', 'pos', 'stored-value']);
const refused = (code: string, reason: string | null = null) => ({
	kind: 'refused' as const,
	code,
	reason,
});
export type StoredValueQuote =
	| ReturnType<typeof refused>
	| {
			kind: 'quoted';
			saleId: string;
			extension: string;
			code: string;
			display: string;
			applied: string;
			balanceAfter: string | null;
			remaining: string;
			amountDue: string;
			orderRev: string;
	  };

const record = (value: unknown): Record<string, unknown> =>
	value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

function parse(
	data: unknown,
	saleId: string,
	extension: StoredValueExtension,
	code: string
): StoredValueQuote {
	const body = record(data);
	if (body.status === 'rejected' && typeof body.code === 'string') return refused(body.code);
	const { unavailable, applied, display, balance_after } = record(body.instrument);
	const failure = record(unavailable);
	const { remaining_to_collect_now: remaining, amount_due: amountDue, order_rev: orderRev } = body;
	if (body.status === 'quoted') {
		if (
			typeof failure.code === 'string' &&
			(failure.reason == null || typeof failure.reason === 'string')
		)
			return refused(failure.code, failure.reason ?? null);
		if (
			unavailable === null &&
			typeof applied === 'string' &&
			/^\d+(?:\.\d+)?$/.test(applied) &&
			Number(applied) > 0 &&
			typeof display === 'string' &&
			typeof remaining === 'string' &&
			typeof amountDue === 'string' &&
			typeof orderRev === 'string'
		) {
			if (extension.tax === 'before') return refused('instrument_unusable', 'apply_before_tax');
			return {
				kind: 'quoted',
				saleId,
				extension: extension.id,
				code,
				display,
				applied,
				balanceAfter: typeof balance_after === 'string' ? balance_after : null,
				remaining,
				amountDue,
				orderRev,
			};
		}
	}
	logger.warn('Malformed stored-value quote');
	return refused('host_error');
}

export async function quoteStoredValue(
	http: {
		post: (
			url: string,
			data: unknown,
			config?: Record<string, unknown>
		) => Promise<{ status: number; data: unknown }>;
	},
	{
		saleId,
		orderId,
		code,
		extensions,
	}: { saleId: string; orderId: number; code: string; extensions: readonly StoredValueExtension[] },
	wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
): Promise<StoredValueQuote> {
	try {
		const url = `/pos/sales/${encodeURIComponent(saleId)}/quote`;
		for (const extension of extensions) {
			const body = {
				order_id: orderId,
				hold: extension.tax !== 'before',
				instrument: {
					extension: extension.id,
					identifier_type: 'code',
					code,
					mode: 'follow',
				},
			};
			for (let attempt = 0; ; attempt++) {
				const { status, data } = await http
					.post(url, body, { quietErrors: true })
					.catch((error: unknown) => record(record(error).response));
				if (status === 409) return refused('order_changed');
				if (status === 400) return refused('invalid_request');
				if (status !== 503 && status !== 200) return refused('host_error');
				const answer =
					status === 503 ? refused('instrument_busy') : parse(data, saleId, extension, code);
				if (answer.kind === 'quoted') return answer;
				if (answer.code === 'instrument_not_found') break;
				if (answer.code !== 'instrument_busy' || attempt === 2) return answer;
				await wait(1000);
			}
		}
		return refused('instrument_not_found');
	} catch {
		return refused('host_error');
	}
}
