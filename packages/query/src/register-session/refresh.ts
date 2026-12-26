import { Subject } from 'rxjs';

import type { RegisterSessionRow } from '@wcpos/database';

import { registerCollections, type RegisterStoreDatabase } from './store-database';
import { recordRegisterFact } from './audit';
import { SESSION_JOINED } from './drawer-rules';
import { answeredRows, type JoinedSession, setJoinedSessions } from './joined';
import {
	adoptMovementRow,
	adoptSessionRow,
	type ServerMovementRow,
	type SessionHttp,
} from './queue';
import { retryMovement } from './session-store';

export const sessionRefreshRequests = new Subject<{
	storeDB: RegisterStoreDatabase;
	registerId: string;
}>();

const pruneCutoff = () => new Date(Date.now() - 7 * 86400_000).toISOString();

const ALREADY_OPEN = 'wcpos_session_already_open';
/** Sessions this till holds as plainly refused, now known to be joined: their cash can be sent. */
async function repairJoined(storeDB: RegisterStoreDatabase, joined: readonly JoinedSession[]) {
	const { register_sessions: sessions, cash_movements: movements } = registerCollections(storeDB);
	const held = await sessions.findByIds(joined.map(({ id }) => id)).exec();
	for (const session of held.values()) {
		const { id, status, sync_status, sync_error } = session;
		if (status === 'closed' || sync_status !== 'failed' || sync_error !== ALREADY_OPEN) continue;
		const refused = await movements
			.find({ selector: { session_id: id, sync_status: 'failed', sync_error: ALREADY_OPEN } })
			.exec();
		for (const movement of refused) await retryMovement(storeDB, movement.id);
		// Marked last, so the next refresh finishes a repair that was interrupted.
		await session.incrementalPatch({ sync_error: SESSION_JOINED });
	}
}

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
	const rows = (response.data as RegisterSessionRow[]).slice(0, 30);
	// Avoid inserting expired sessions just to prune them again (#3340). Any local trace
	// (session, closure awaiting rows or movement) sends the session down the normal path.
	const cutoff = pruneCutoff();
	const candidates = rows.filter(
		(row) =>
			row.status === 'closed' &&
			row.register_id === registerId &&
			typeof row.closed_at_gmt === 'string' &&
			row.closed_at_gmt < cutoff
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
		let joined: JoinedSession[] | undefined;
		try {
			joined = answeredRows(detail.joined_sessions, 'joined_sessions');
		} catch (error) {
			// The last good list stands, and the rest of the refresh does not depend on this one.
			malformed ??= error;
		}
		if (joined) {
			setJoinedSessions(row.id, joined);
			await repairJoined(storeDB, joined);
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
