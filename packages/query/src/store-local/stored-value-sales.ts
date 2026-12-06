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
}
type Sales = { orders: Record<string, StoredValueSale[]> };
type Sent = Omit<StoredValueSale, 'state' | 'lineId' | 'amount' | 'sentAt'>;
const ID = 'stored-value-sales';

async function update(
	db: StoreLocalDatabase,
	uuid: string,
	change: (sales: StoredValueSale[]) => StoredValueSale[]
) {
	const doc = await ensureLocalDocument<Sales>(db, ID, { orders: {} });
	await doc.incrementalModify((data) => {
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
	return update(db, uuid, (sales) =>
		sales.map((sale) =>
			sale.body.confirm_key === key ? { ...sale, ...line, state: 'confirmed' } : sale
		)
	);
}

export function dropStoredValueSale(db: StoreLocalDatabase, uuid: string, key: string) {
	return update(db, uuid, (sales) => sales.filter((sale) => sale.body.confirm_key !== key));
}

export async function readStoredValueSales(db: StoreLocalDatabase, uuid: string) {
	return (await storeDatabase(db).getLocal<Sales>(ID))?.toJSON(true).data.orders[uuid] ?? [];
}

export function observeStoredValueSales(db: StoreLocalDatabase, uuid: string) {
	return storeDatabase(db)
		.getLocal$<Sales>(ID)
		.pipe(map((doc) => doc?.toJSON(true).data.orders[uuid] ?? []));
}
