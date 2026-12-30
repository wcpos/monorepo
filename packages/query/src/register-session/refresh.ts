import { Subject } from 'rxjs';

import type { RegisterSessionRow } from '@wcpos/database';

import { registerCollections, type RegisterStoreDatabase } from './store-database';
import { recordRegisterFact } from './audit';
import { answeredRows, type JoinedSession, setJoinedSessions } from './joined';
import {
	adoptMovementRow,
	adoptSessionRow,
	repairJoined,
	type ServerMovementRow,
	type SessionHttp,
} from './queue';

export const sessionRefreshRequests = new Subject<{
	storeDB: RegisterStoreDatabase;
	registerId: string;
}>();

const pruneCutoff = () => new Date(Date.now() - 7 * 86400_000).toISOString();

export async function refreshSessions({
	registerId,
	http,
	storeDB,
}: {
	registerId: string;
	http: SessionHttp;
	storeDB: RegisterStoreDatabase;
}) {
	const {
		register_sessions: sessions,
		cash_movements: movements,
		closures,
	} = registerCollections(storeDB);
	const response = await http.get('sessions', {
		params: { register_id: registerId, status: 'all', per_page: 30 },
	});
	// A 200 can come from something else, and a row without its id is written over another
	// session: only the store's own list, then its answer for the session asked for (#4473).
	if (!Array.isArray(response.data)) throw new Error('store_answer_unknown');
	const rows = (response.data as RegisterSessionRow[]).slice(0, 30);
	const register = registerId.toLowerCase();
	const own = (row: RegisterSessionRow | null) =>
		!!row?.id && typeof row.id === 'string' && String(row.register_id).toLowerCase() === register;
	if (!rows.every(own)) throw new Error('store_answer_unknown');
	// Avoid inserting expired sessions just to prune them again (#3340). Any local trace
	// (session, closure awaiting rows or movement) sends the session down the normal path.
	const cutoff = pruneCutoff();
	const candidates = rows.filter(
		(row) =>
			row.status === 'closed' && typeof row.closed_at_gmt === 'string' && row.closed_at_gmt < cutoff
	);
	const skip = new Set<RegisterSessionRow>();
	if (candidates.length) {
		const ids = candidates.map((row) => row.id);
		const [local, relatedClosures, relatedMovements] = await Promise.all([
			sessions.findByIds(ids).exec(),
			closures.find({ selector: { session_id: { $in: ids } } }).exec(),
			movements.find({ selector: { session_id: { $in: ids } } }).exec(),
		]);
		const held = new Set(local.keys());
		for (const closure of relatedClosures) {
			if (!closure.synced_rows_at) held.add(closure.session_id);
		}
		for (const movement of relatedMovements) held.add(movement.session_id);
		for (const row of candidates) if (!held.has(row.id)) skip.add(row);
	}
	let malformed: unknown;
	for (const row of rows) {
		if (skip.has(row)) continue;
		await adoptSessionRow(sessions, row);
		if (row.status === 'closed') continue;
		const detailResponse = await http.get(`sessions/${row.id}`);
		const detail = detailResponse.data as RegisterSessionRow & {
			joined_sessions?: JoinedSession[];
			as_of_gmt?: string;
			order_ids?: number[];
			// The orders `sales_count` counted, legs or not; older plugins send only `order_ids`.
			sale_order_ids?: number[];
			ledger_row_ids?: string[];
			refund_ids?: number[];
			ledger_rows?: RegisterSessionRow['server_ledger_rows'];
			refunds?: RegisterSessionRow['server_refunds'];
			movements: ServerMovementRow[];
			// Omitted for a cashier without the reports capability: the count is blind.
			expected?: Record<string, string>;
			// The same snapshot's drawer terms, under the same gate; older plugins omit them.
			terms?: RegisterSessionRow['server_terms'];
			sales_count?: number;
		};
		if (detail?.id !== row.id) throw new Error('store_answer_unknown');
		let joined: JoinedSession[] | undefined;
		try {
			joined = answeredRows(detail.joined_sessions, 'joined_sessions');
		} catch (error) {
			// The last good list stands, and the rest of the refresh does not depend on this one.
			malformed ??= error;
		}
		if (joined) {
			setJoinedSessions(row.id, joined);
			await repairJoined(
				storeDB,
				joined.map(({ id }) => id)
			);
		}
		// Capture the server snapshot boundary before any local persistence awaits.
		const boundary = detail.as_of_gmt
			? detail.as_of_gmt.replace(/Z?$/, 'Z')
			: detailResponse.headers?.date;
		const serverExpectedAt = typeof boundary === 'string' ? new Date(boundary).toISOString() : null;
		await adoptSessionRow(sessions, {
			...detail,
			// A cashier counting blind is not served the expected figure at all.
			server_expected: detail.expected ?? null,
			server_terms: detail.terms ?? null,
			server_expected_at: serverExpectedAt,
			server_movement_ids: (detail.movements ?? []).map(({ id }) => id),
			// The sales count merges by the orders the store counted, else by its leg orders.
			server_order_ids: detail.sale_order_ids ?? detail.order_ids ?? null,
			server_ledger_row_ids: detail.ledger_row_ids ?? null,
			server_refund_ids: detail.refund_ids ?? null,
			server_ledger_rows: detail.ledger_rows ?? null,
			server_refunds: detail.refunds ?? null,
			server_sales_count: detail.sales_count ?? null,
		});
		for (const movement of detail.movements ?? []) await adoptMovementRow(movements, movement);
	}
	const expired = await sessions
		.find({
			selector: {
				register_id: registerId,
				status: 'closed',
				sync_status: 'synced',
				closed_at_gmt: { $lt: pruneCutoff() },
			},
		})
		.exec();
	for (const row of expired) {
		const closure = await closures.findOne({ selector: { session_id: row.id } }).exec();
		if (closure && !closure.synced_rows_at) continue;
		const associated = await movements.find({ selector: { session_id: row.id } }).exec();
		// A movement the server never accepted exists only here. Pruning it — with the session
		// that gives it meaning — is a silent deletion of the record of cash that has moved.
		if (associated.some((movement) => movement.getLatest().sync_status !== 'synced')) continue;
		for (const movement of associated) await movement.remove();
		await row.remove();
		recordRegisterFact({ kind: 'session-pruned', sessionId: row.id, registerId });
	}
	if (malformed) throw malformed;
}
