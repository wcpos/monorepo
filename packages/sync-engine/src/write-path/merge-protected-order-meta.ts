import {
	type MetaDataEntry,
	POS_META_KEYS,
	PROTECTED_ORDER_META_KEYS,
	SERVER_OWNED_ORDER_META_KEYS,
} from '@wcpos/sync-core';

/** POS identity and money-ownership metadata protected on ack adoption;
 * reads adopt the server's cashier and store while preserving money-ownership rules. */
export const POS_ORDER_IDENTITY_META_KEYS = [
	POS_META_KEYS.user,
	POS_META_KEYS.store,
	POS_META_KEYS.taxBasedOn,
	'_wcpos_money_owner_hint',
] as const;

/** The host's journal reader (`unansweredOfflinePayments` port); none keeps nothing. */
let unansweredOffline: ((orderUuid: string) => ReadonlySet<string> | null) | undefined;
export const readUnansweredOfflineWith = (reader: typeof unansweredOffline) => {
	unansweredOffline = reader;
};

const LEDGER_KEY = '_wcpos_payments';
type Row = { id?: unknown };
function ledgerOf(meta: MetaDataEntry[]) {
	const entry = meta.find((item) => item?.key === LEDGER_KEY);
	let value = entry?.value;
	try {
		if (typeof value === 'string') value = JSON.parse(value);
	} catch {
		return null;
	}
	const payments = (value as { payments?: Row[] } | undefined)?.payments;
	return entry && Array.isArray(payments) ? { entry, value: value as object, payments } : null;
}

/**
 * The till's ledger keeps its own rows for offline payments the store has not answered (ADR 0040
 * Decided 1 rule 3): the store's copy lacks them until their own command is answered. Each goes
 * back after the row that precedes it in the till's ledger. Matched by payment id, so an answered
 * payment counts once; one the journal no longer holds as deferred (refused) goes.
 */
export function keepUnansweredOfflineRows(
	localMeta: MetaDataEntry[],
	incomingMeta: MetaDataEntry[],
	orderUuid: string | null
): MetaDataEntry[] {
	const unanswered = orderUuid ? unansweredOffline?.(orderUuid) : null;
	const local = unanswered?.size ? ledgerOf(localMeta) : null;
	if (!local) return incomingMeta;
	const incoming = ledgerOf(incomingMeta);
	const id = (row: Row | undefined) => String(row?.id ?? '').toLowerCase();
	const rows = [...(incoming?.payments ?? [])];
	const held = (row: Row) => rows.some((other) => id(other) === id(row));
	const kept = local.payments.filter((row) => unanswered!.has(id(row)) && !held(row));
	for (const row of kept) {
		const before = local.payments.slice(0, local.payments.indexOf(row)).reverse().find(held);
		rows.splice(before ? rows.findIndex((other) => id(other) === id(before)) + 1 : 0, 0, row);
	}
	if (kept.length === 0) return incomingMeta;
	const value = { ...(incoming?.value ?? local.value), payments: rows };
	return incoming
		? incomingMeta.map((item) => (item === incoming.entry ? { ...item, value } : item))
		: [...incomingMeta, { ...local.entry, value }];
}

export function mergeProtectedOrderMeta(
	localMeta: MetaDataEntry[],
	incomingMeta: MetaDataEntry[],
	source: 'server' | 'read' | 'mutation',
	/** Required: the order whose unanswered offline rows a server or read merge keeps; null decides none. */
	orderUuid: string | null
) {
	let serverMeta = [...incomingMeta];
	const keys = source === 'mutation' ? PROTECTED_ORDER_META_KEYS : POS_ORDER_IDENTITY_META_KEYS;
	for (const key of keys) {
		const localRows = localMeta.filter((meta) => meta?.key === key);
		const incomingRows = serverMeta.filter((meta) => meta?.key === key);
		const localEntry = localRows.find((meta) => meta.id != null) ?? localRows[0];
		const incoming =
			incomingRows.find((meta) => meta.id != null && meta.id === localEntry?.id) ??
			incomingRows.find((meta) => meta.id != null) ??
			incomingRows[0];
		if (!localEntry && !incoming) continue;
		const index = incoming
			? serverMeta.slice(0, serverMeta.indexOf(incoming)).filter((meta) => meta?.key !== key).length
			: source === 'mutation'
				? localMeta.indexOf(localEntry)
				: serverMeta.length;
		serverMeta = serverMeta.filter((meta) => meta?.key !== key);

		if (SERVER_OWNED_ORDER_META_KEYS.includes(key)) {
			if (localEntry) serverMeta.splice(index, 0, localEntry);
			continue;
		}

		// Editor changes win; a server read adopts the server's cashier and store;
		// an ack retains the resident identity.
		// Money ownership is one-way at either boundary.
		const moneyOwner = key === '_wcpos_money_owner_hint';
		const takeIncoming = moneyOwner
			? incoming?.value === 'server' ||
				(localEntry?.value !== 'server' && source === 'mutation' && incoming?.value != null)
			: incoming?.value != null &&
				(source === 'mutation' ||
					(source === 'read' &&
						(key === POS_META_KEYS.user || key === POS_META_KEYS.store) &&
						incoming.value !== ''));
		const winner = (takeIncoming ? incoming : localEntry) ?? incoming!;
		// A Woo-assigned id is kept whichever value wins: a resident entry written before
		// its acknowledgement has none, and a later full meta save without the id would
		// make Woo append a duplicate row.
		serverMeta.splice(index, 0, {
			...winner,
			...(moneyOwner && [...localRows, ...incomingRows].some((meta) => meta.value === 'server')
				? { value: 'server' }
				: {}),
			id: winner.id ?? localEntry?.id ?? incoming?.id,
		});
	}
	return source === 'mutation'
		? serverMeta
		: keepUnansweredOfflineRows(localMeta, serverMeta, orderUuid);
}
