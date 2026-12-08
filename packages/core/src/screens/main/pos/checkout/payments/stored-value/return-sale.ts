import { refreshOrderRecord } from '@wcpos/query/record-readers';
import {
	dropReturnedStoredValueSale,
	markStoredValueUnconfirming,
	readStoredValueSales,
	type StoredValueSale,
} from '@wcpos/query/store-local';
import { getLogger } from '@wcpos/utils/logger';

import { replayStoredValueConfirm, unconfirmStoredValue } from './confirm';
import { storedValueOfflineText, storedValueRefusalText } from './refusal';

export type ReturnedSale =
	| { kind: 'returned'; lineId: string | null }
	| { kind: 'refused'; code: string }
	| { kind: 'unknown' };

export async function returnStoredValueSale(
	http: Parameters<typeof unconfirmStoredValue>[0],
	storeDB: Parameters<typeof dropReturnedStoredValueSale>[0],
	sale: StoredValueSale
): Promise<ReturnedSale> {
	const {
		saleId,
		orderUuid,
		body: { confirm_key: key },
	} = sale;
	let lineId = sale.lineId;
	if (sale.state === 'sent') {
		const replay = await replayStoredValueConfirm(http, saleId, key);
		if (replay.kind === 'not_found' || replay.kind === 'cancelled' || replay.kind === 'refused') {
			await dropReturnedStoredValueSale(storeDB, orderUuid, key, null);
			return { kind: 'returned', lineId: null };
		}
		if (replay.kind !== 'confirmed') return { kind: 'unknown' };
		lineId = replay.lineId;
	}
	// Marked before the request: an unanswered one may have given the balance back (#4067).
	await markStoredValueUnconfirming(storeDB, orderUuid, key, true);
	const answer = await unconfirmStoredValue(http, saleId, key);
	if (answer.kind === 'unknown') return answer;
	const returnedLine = lineId;
	if (answer.kind === 'refused') {
		if (answer.code !== 'not_found' && answer.code !== 'not_confirmed') {
			await markStoredValueUnconfirming(storeDB, orderUuid, key, false);
			return answer;
		}
		lineId = null;
	}
	await dropReturnedStoredValueSale(storeDB, orderUuid, key, returnedLine);
	return { kind: 'returned', lineId };
}

export type ReturnedSales =
	{ kind: 'clear'; lineIds: string[] } | { kind: 'refused'; sentence: string };

export async function returnStoredValueSales(input: {
	enabled: boolean;
	storeDB: Parameters<typeof readStoredValueSales>[0];
	http: Parameters<typeof returnStoredValueSale>[0];
	runtime: { engine: Parameters<typeof refreshOrderRecord>[0] };
	online: boolean;
	t: (key: string, params?: Record<string, unknown>) => string;
	orderUuid: string;
	orderId: number | null;
}): Promise<ReturnedSales> {
	const { enabled, storeDB, http, runtime, online, t, orderUuid, orderId } = input;
	const lineIds: string[] = [];
	if (!enabled) return { kind: 'clear', lineIds };
	const sales = [...(await readStoredValueSales(storeDB, orderUuid))].sort((first, second) =>
		first.sentAt.localeCompare(second.sentAt)
	);
	if (!sales.length) return { kind: 'clear', lineIds };
	if (!online) return { kind: 'refused', sentence: storedValueOfflineText(t) };
	let returned = false;
	for (const sale of sales) {
		const answer = await returnStoredValueSale(http, storeDB, sale);
		if (answer.kind === 'returned') {
			returned = true;
			if (answer.lineId !== null) lineIds.push(answer.lineId);
			continue;
		}
		if (returned && orderId !== null) {
			try {
				await refreshOrderRecord(runtime.engine, orderId);
			} catch (error) {
				getLogger(['wcpos', 'pos', 'stored-value']).warn('Unconfirmed order refresh failed', {
					context: { error },
				});
			}
		}
		const code = answer.kind === 'refused' ? answer.code : 'host_error';
		return { kind: 'refused', sentence: storedValueRefusalText({ code }, t) };
	}
	return { kind: 'clear', lineIds };
}
