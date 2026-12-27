import { BehaviorSubject } from 'rxjs';
import { deepEqual } from 'rxdb/plugins/utils';

import type { CashMovementDocument } from '@wcpos/database';
import { cashMovementsLiteral } from '@wcpos/database/collections/schemas/cash-movements';
import { LEDGER_META_KEY } from '@wcpos/order-math';
import { POS_META_KEYS } from '@wcpos/sync-core';

import type { writeClosure } from './session-store';

export type JoinedSession = {
	id: string;
	opened_at_gmt: string;
	opened_by?: number | null;
	counted_float?: string | null;
};

/** Sessions the store joined to each session, as last answered. Memory only: learned again at every refresh. */
export const joinedSessions = new BehaviorSubject<ReadonlyMap<string, readonly JoinedSession[]>>(
	new Map()
);

const text = (value: unknown) => typeof value === 'string';
const movementTypes: readonly unknown[] = cashMovementsLiteral.properties.type.enum;
/** What a closure needs of each row. The store may withhold other fields from a cashier. */
const NEEDED: Record<
	'joined_sessions' | 'movements',
	Record<string, (value: unknown) => boolean>
> = {
	// The opening time starts the accounting window: without it earlier sales can be missed.
	joined_sessions: { id: text, opened_at_gmt: text },
	movements: {
		id: text,
		session_id: text,
		type: (value) => movementTypes.includes(value),
		created_at_gmt: text,
	},
};

/** A list of rows as the store answered it: none when it sent none, an error when it is malformed. */
export function answeredRows<T extends { id: string }>(
	rows: T[] | null | undefined,
	field: keyof typeof NEEDED
): T[] {
	if (rows == null) return [];
	const needed = Object.entries(NEEDED[field]);
	const valid = (row: T) => needed.every(([key, fits]) => fits(row?.[key as keyof T]));
	if (Array.isArray(rows) && rows.every(valid)) return rows;
	throw new Error(`The store answered a malformed ${field}`);
}

export function setJoinedSessions(sessionId: string, joined: readonly JoinedSession[]): void {
	const current = joinedSessions.value;
	if (!deepEqual(current.get(sessionId) ?? [], joined))
		joinedSessions.next(new Map(current).set(sessionId, joined));
}

type ClosureInput = Parameters<typeof writeClosure>[0];
type Lists = Required<Pick<ClosureInput, 'orders' | 'refundRecords' | 'movements'>>;
/** Copies of the records with every joined session's id replaced by `sessionId`; ids and amounts stand. */
export function asOneSession(
	sessionId: string,
	joined: readonly JoinedSession[],
	given: Partial<Lists>
): Lists {
	const lists: Lists = { orders: [], refundRecords: [], movements: [], ...given };
	if (!joined.length) return lists;
	const ids = new Set(joined.map(({ id }) => id));
	const stamp = <T extends { key?: string; value?: unknown }>(entry: T) =>
		entry.key === POS_META_KEYS.session && typeof entry.value === 'string' && ids.has(entry.value)
			? { ...entry, value: sessionId }
			: entry;
	const remap = <T extends { session_id?: string | null }>(row: T) =>
		row?.session_id && ids.has(row.session_id) ? { ...row, session_id: sessionId } : row;
	const orders = lists.orders.map(({ uuid, remoteId, local, payload }) => {
		const meta_data = payload.meta_data?.map((entry) => {
			const { key, value } = entry;
			if (key !== LEDGER_META_KEY && key !== '_wcpos_completions') return stamp(entry);
			const encoded = typeof value === 'string';
			let data;
			try {
				data = encoded ? JSON.parse(value) : value;
			} catch {
				return entry;
			}
			if (key === LEDGER_META_KEY && Array.isArray(data?.payments)) {
				data = { ...data, payments: data.payments.map(remap) };
			} else if (key === '_wcpos_completions' && Array.isArray(data)) {
				// All of them: each completion in a joined session is one more sale of this one.
				data = data.map((completion) =>
					ids.has(completion?.session) ? { ...completion, session: sessionId } : completion
				);
			} else return entry;
			return { ...entry, value: encoded ? JSON.stringify(data) : data };
		});
		return { uuid, remoteId, local, payload: { ...payload, meta_data } };
	});
	const refundRecords = lists.refundRecords.map((refund) => ({
		...refund,
		meta_data: refund.meta_data?.map(stamp),
	}));
	const movements = lists.movements.map((row) =>
		remap('toJSON' in row ? (row as CashMovementDocument).toJSON() : row)
	);
	return { orders, refundRecords, movements };
}
