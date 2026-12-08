import { map } from 'rxjs/operators';

import { ensureLocalDocument, storeDatabase } from './ensure-local-document';

import type { StoreLocalDatabase } from '../reads/store-local';

export interface StoredValueConfirmBody {
	confirm_key: string;
	order_id: number;
	draft_rev: string;
	redeem: string;
	instrument: { extension: string; identifier_type: 'code'; code: string; mode: 'follow' };
}
export interface StoredValueSale {
	readonly orderUuid: string;
	readonly saleId: string;
	readonly body: StoredValueConfirmBody;
	readonly state: 'sent' | 'confirmed';
	readonly display: string;
	readonly balanceAfter: string | null;
	readonly lineId: string | null;
	readonly amount: string | null;
	readonly sentAt: string;
	/** Set before an unconfirm is sent, kept while its answer is unknown: the host may have returned it. */
	readonly unconfirming?: true;
}
type Sales = { orders: Record<string, StoredValueSale[]>; returned?: Record<string, string[]> };
type Sent = Omit<StoredValueSale, 'state' | 'lineId' | 'amount' | 'sentAt'>;
const ID = 'stored-value-sales';

async function update(
	db: StoreLocalDatabase,
	order: string | { uuid: string; confirmedLineId: string },
	change: (sales: StoredValueSale[]) => StoredValueSale[],
	lineId: string | null = null
) {
	const uuid = typeof order === 'string' ? order : order.uuid;
	const doc = await ensureLocalDocument<Sales>(db, ID, { orders: {} });
	await doc.incrementalModify((data) => {
		if (typeof order !== 'string' && data.returned?.[uuid]) {
			data.returned[uuid] = data.returned[uuid].filter((id) => id !== order.confirmedLineId);
			if (!data.returned[uuid].length) delete data.returned[uuid];
		}
		if (lineId !== null && !data.returned?.[uuid]?.includes(lineId))
			((data.returned ??= {})[uuid] ??= []).push(lineId);
		data.orders[uuid] = change(data.orders[uuid] ?? []).sort((first, second) =>
			first.sentAt.localeCompare(second.sentAt)
		);
		return data;
	});
}

export function recordStoredValueSent(db: StoreLocalDatabase, sale: Sent) {
	const sentAt = new Date().toISOString();
	return update(db, sale.orderUuid, (sales) => [
		...sales.filter((entry) => entry.body.confirm_key !== sale.body.confirm_key),
		{ ...sale, sentAt, state: 'sent', lineId: null, amount: null },
	]);
}

export function markStoredValueConfirmed(
	db: StoreLocalDatabase,
	uuid: string,
	key: string,
	line: { lineId: string; amount: string }
) {
	return update(db, { uuid, confirmedLineId: line.lineId }, (sales) =>
		sales.map((sale) =>
			sale.body.confirm_key === key ? { ...sale, ...line, state: 'confirmed' } : sale
		)
	);
}

export function markStoredValueUnconfirming(
	db: StoreLocalDatabase,
	uuid: string,
	key: string,
	unconfirming: boolean
) {
	return update(db, uuid, (sales) =>
		sales.map((sale) => {
			if (sale.body.confirm_key !== key) return sale;
			const { unconfirming: _, ...rest } = sale;
			return unconfirming ? { ...rest, unconfirming: true } : rest;
		})
	);
}

export function dropStoredValueSale(db: StoreLocalDatabase, uuid: string, key: string) {
	return dropReturnedStoredValueSale(db, uuid, key, null);
}

export function dropReturnedStoredValueSale(
	db: StoreLocalDatabase,
	uuid: string,
	key: string,
	lineId: string | null
) {
	return update(db, uuid, (sales) => sales.filter((row) => row.body.confirm_key !== key), lineId);
}

export async function readReturnedStoredValueLines(db: StoreLocalDatabase, uuid: string) {
	return (await storeDatabase(db).getLocal<Sales>(ID))?.toJSON(true).data.returned?.[uuid] ?? [];
}

export async function forgetReturnedStoredValueLines(
	db: StoreLocalDatabase,
	uuid: string,
	lineIds: readonly string[]
) {
	if (!lineIds.length) return;
	const doc = await storeDatabase(db).getLocal<Sales>(ID);
	await doc?.incrementalModify((data) => {
		if (data.returned?.[uuid]) {
			data.returned[uuid] = data.returned[uuid].filter((id) => !lineIds.includes(id));
			if (!data.returned[uuid].length) delete data.returned[uuid];
		}
		return data;
	});
}

export async function readStoredValueSales(db: StoreLocalDatabase, uuid: string) {
	return (await storeDatabase(db).getLocal<Sales>(ID))?.toJSON(true).data.orders[uuid] ?? [];
}

export function observeStoredValueSales(db: StoreLocalDatabase, uuid: string) {
	return storeDatabase(db)
		.getLocal$<Sales>(ID)
		.pipe(map((doc) => doc?.toJSON(true).data.orders[uuid] ?? []));
}
