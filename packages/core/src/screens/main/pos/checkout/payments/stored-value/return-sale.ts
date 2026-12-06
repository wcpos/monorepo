import { dropStoredValueSale, type StoredValueSale } from '@wcpos/query/store-local';

import { replayStoredValueConfirm, unconfirmStoredValue } from './confirm';

export type ReturnedSale =
	| { kind: 'returned'; lineId: string | null }
	| { kind: 'refused'; code: string }
	| { kind: 'unknown' };

export async function returnStoredValueSale(
	http: Parameters<typeof unconfirmStoredValue>[0],
	storeDB: Parameters<typeof dropStoredValueSale>[0],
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
			await dropStoredValueSale(storeDB, orderUuid, key);
			return { kind: 'returned', lineId: null };
		}
		if (replay.kind !== 'confirmed') return { kind: 'unknown' };
		lineId = replay.lineId;
	}
	const answer = await unconfirmStoredValue(http, saleId, key);
	if (answer.kind === 'unknown') return answer;
	if (answer.kind === 'refused') {
		if (answer.code !== 'not_found' && answer.code !== 'not_confirmed') return answer;
		lineId = null;
	}
	await dropStoredValueSale(storeDB, orderUuid, key);
	return { kind: 'returned', lineId };
}
