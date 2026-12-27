import { firstValueFrom } from 'rxjs';

import type { RefundDocumentType, RegisterSessionRow } from '@wcpos/database';
import { readLedger, samePaymentId, upsertPaymentRow, withLedger } from '@wcpos/order-math';
import { RECORD_UUID_META_KEY, remoteIdOrNull } from '@wcpos/sync-core';
import { hasPendingLocalWork } from '@wcpos/sync-engine';
import type { EngineRequirement, RequirementHandle, RxdbSyncEngine } from '@wcpos/sync-engine';
import { getErrorMessage, getLogger } from '@wcpos/utils/logger';

import { failureFacts } from './failure-facts';
import { isoGmt } from './register-document';
import { afterBaseline, type ClosureRefund } from './baseline';
import { answeredRows, type JoinedSession, joinedSessions } from './joined';
import { observeEngineQuery } from '../engine-query';
import { mergeAnsweredRow } from '../mutations/money-answer';

import type { ServerMovementRow, SessionHttp } from './queue';
import type { settleSessionAccounting } from './reads';
import type { ClosureOrder } from './session-store';
import type { PayloadOf } from '../records/engine-record';

const logger = getLogger(['wcpos', 'registerSession']);
// A close never blocks on the network beyond this one deadline.
const SESSION_RECORDS_WAIT_MS = 15_000;

export type SessionListing = {
	joined: JoinedSession[];
	movements: ServerMovementRow[];
	orderIds: number[];
	refundIds: number[];
	ledgerRows: { id: string; updated_at_gmt?: string | null }[];
	trashed: { orders: ClosureOrder[]; refunds: ClosureRefund[] };
};

export function withTrashed(
	accounting: Awaited<ReturnType<typeof settleSessionAccounting>>,
	listing: SessionListing | null
) {
	const trash = listing?.trashed;
	if (!trash || (!trash.orders.length && !trash.refunds.length)) return accounting;
	const orderIds = new Set(accounting.orders.map(({ payload }) => payload.id));
	const byUuid = new Map<string, number>(accounting.orders.map(({ uuid }, i) => [uuid, i]));
	const refundIds = new Set(accounting.refundRecords.map(({ id }) => id));
	const orders: ClosureOrder[] = [...accounting.orders];
	for (const order of trash.orders) {
		if (orderIds.has(order.payload.id!)) continue;
		const index = order.uuid ? byUuid.get(order.uuid) : undefined;
		if (index === undefined) orders.push(order);
		else {
			if (!orders[index].payload.id && !hasPendingLocalWork(orders[index])) {
				orders[index] = order;
				continue;
			}
			const { uuid, local, payload } = orders[index];
			let rows = readLedger(payload.meta_data);
			const trashedRows = readLedger(order.payload.meta_data);
			if (!trashedRows.length) continue;
			// A re-created order and its trashed original are two sales unless they share a payment.
			if (!trashedRows.some((row) => rows.some((r) => samePaymentId(r.id, row.id)))) {
				orders.push(order);
				continue;
			}
			// Keep the till's lines and payments while applying the store's refunds.
			for (const row of trashedRows)
				rows = upsertPaymentRow(
					rows,
					mergeAnsweredRow(
						rows.find((r) => samePaymentId(r.id, row.id)),
						row
					)
				);
			const meta_data = withLedger(payload.meta_data, rows);
			orders[index] = { uuid, local, payload: { ...payload, meta_data } };
		}
	}
	const refunds = trash.refunds.filter(({ payload }) => !refundIds.has(payload.id));
	return {
		orders,
		refundRecords: [...accounting.refundRecords, ...refunds.map(({ payload }) => payload)],
		refundSources: [...accounting.refundSources, ...refunds],
	};
}

async function held(engine: RxdbSyncEngine, collection: 'orders' | 'refunds', ids: number[]) {
	if (!ids.length) return [];
	const { hits } = await firstValueFrom(
		observeEngineQuery(engine, {
			collection,
			selector: { id: { $in: ids } },
			limit: Number.MAX_SAFE_INTEGER,
		})
	);
	return hits.map(({ record }) => record.payload);
}

function missingRow(rows: ReturnType<typeof readLedger>) {
	const ledger = new Map(rows.map((row) => [row.id, row]));
	return ({ id, updated_at_gmt }: SessionListing['ledgerRows'][number]) => {
		const local = ledger.get(id);
		return !local || afterBaseline(updated_at_gmt, local.updated_at_gmt);
	};
}

export async function missingSessionRecords(engine: RxdbSyncEngine, listing: SessionListing) {
	const { orderIds, refundIds, ledgerRows, trashed } = listing;
	const refunds: RefundDocumentType[] = await held(engine, 'refunds', refundIds);
	refunds.push(...trashed.refunds.map(({ payload }) => payload));
	const ids = [...new Set([...orderIds, ...refunds.map((refund) => refund.parent_id)])];
	const orders: ClosureOrder['payload'][] = await held(engine, 'orders', ids);
	orders.push(...trashed.orders.map(({ payload }) => payload));
	const heldOrders = new Set(orders.map((order) => order.id));
	const heldRefunds = new Set(refunds.map((refund) => refund.id));
	const rows = orders.flatMap((order) => readLedger(order.meta_data));
	const order_ids = ids.filter((id) => !heldOrders.has(id));
	const refund_ids = refundIds.filter((id) => !heldRefunds.has(id));
	const ledger_row_ids = ledgerRows.filter(missingRow(rows)).map((row) => row.id);
	return order_ids.length || refund_ids.length || ledger_row_ids.length
		? { order_ids, refund_ids, ledger_row_ids }
		: null;
}

export async function fetchSessionRecords(
	engine: RxdbSyncEngine,
	http: SessionHttp,
	session: Pick<RegisterSessionRow, 'id' | 'opened_at_gmt'>,
	scope: string | null,
	// A release needs the store to confirm that the session itself is missing.
	strict404 = false
): Promise<SessionListing | null> {
	let listing: SessionListing | null = null;
	const sessionId = session.id;
	const warn = (error: unknown) =>
		logger.warn('Session records unavailable; closing with available accounting', {
			context: { sessionId, error: getErrorMessage(error) },
		});
	let timer: ReturnType<typeof setTimeout>;
	let timedOut = false;
	let pending: RequirementHandle | undefined;
	const release = () => {
		const handle = pending;
		pending = undefined;
		handle?.release();
	};
	const demand = (request: EngineRequirement) => {
		pending = engine.require(request);
		return pending.ready.finally(release);
	};
	const deadline = new Promise<void>((resolve) => {
		timer = setTimeout(() => {
			timedOut = true;
			// The next accounting step shares this serial lane.
			release();
			logger.warn('Session records wait timed out; closing with available accounting', {
				context: { sessionId },
			});
			resolve();
		}, SESSION_RECORDS_WAIT_MS);
	});

	async function load() {
		const current = () => !timedOut && (engine.active()?.scopeId ?? null) === scope;
		if (!current()) return;
		const { data } = await http.get(`sessions/${sessionId}`).catch((error) => {
			if (!error || failureFacts(error).status !== 404) throw error;
			if (strict404 && failureFacts(error).errorCode !== 'wcpos_session_not_found') throw error;
			// The store joined tills to this session before, so a 404 is not "nothing to add".
			if (joinedSessions.value.get(sessionId)?.length) throw error;
			warn(error);
			return { data: {} };
		});
		const detail = data as {
			joined_sessions?: JoinedSession[];
			movements?: ServerMovementRow[];
			order_ids?: number[];
			sale_order_ids?: number[];
			refund_ids?: number[];
			ledger_row_ids?: string[];
			ledger_rows?: SessionListing['ledgerRows'];
		};
		const orderIds = [...new Set([...(detail.order_ids ?? []), ...(detail.sale_order_ids ?? [])])];
		const refundIds = detail.refund_ids ?? [];
		const ledgerRows =
			detail.ledger_rows ??
			(detail.ledger_row_ids ?? []).map((id) => ({
				id,
				updated_at_gmt: null,
			}));
		if (!current()) return;
		const trashed: SessionListing['trashed'] = { orders: [], refunds: [] };
		const joined = answeredRows(detail.joined_sessions, 'joined_sessions');
		const movements = answeredRows(detail.movements, 'movements');
		listing = {
			joined,
			movements,
			orderIds,
			refundIds: [...new Set(refundIds)],
			ledgerRows,
			trashed,
		};
		if (!orderIds.length && !refundIds.length) return;

		const refunds: RefundDocumentType[] = await held(engine, 'refunds', refundIds);
		const heldRefunds = new Set(refunds.map(({ id }) => id));
		const missing = refundIds.filter((id) => !heldRefunds.has(id));
		const parents: number[] = [];
		for (let i = 0; i < missing.length; i += 100) {
			if (!current()) return;
			try {
				const { data } = await http.get('refunds', {
					params: { include: missing.slice(i, i + 100).join(','), per_page: 100 },
				});
				for (const row of data as { parent_id: number }[]) parents.push(row.parent_id);
			} catch (error) {
				warn(error);
			}
		}

		if (!current()) return;
		const ids = new Set([...orderIds, ...parents, ...refunds.map((refund) => refund.parent_id)]);
		const orders = await held(engine, 'orders', [...ids]);
		const heldOrders = new Set(orders.map((order) => order.id));
		const rows = orders.flatMap((order) => readLedger(order.meta_data));
		const short = orderIds.some((id) => !heldOrders.has(id)) || ledgerRows.some(missingRow(rows));
		const allocated = new Set(rows.flatMap((row) => (row.refunds ?? []).map(({ id }) => id)));
		const wooIds = new Set(short ? [...orderIds, ...parents] : parents);
		for (const refund of refunds) {
			if (!allocated.has(refund.id)) wooIds.add(refund.parent_id);
		}
		// Refresh orders first because the engine rejects a refund absent from its held parent's list.
		if (wooIds.size && current()) {
			await demand({
				id: 'register-session:session-orders',
				collection: 'orders',
				kind: 'targeted-records',
				remoteIds: [...wooIds].map(remoteIdOrNull).filter((remoteId) => remoteId !== null),
				forceRefresh: true,
			}).catch(warn);
		}
		if (!current()) return;
		const nowHeld = new Set((await held(engine, 'orders', [...ids])).map(({ id }) => id));
		const absent = [...ids].filter((id) => !nowHeld.has(id));
		for (let i = 0; i < absent.length; i += 100) {
			if (!current()) return;
			try {
				const { data } = await http.get('orders', {
					params: { include: absent.slice(i, i + 100).join(','), per_page: 100, status: 'trash' },
				});
				const group = data as PayloadOf<'orders'>[];
				// Even an unlisted allocation needs its refund's session stamp.
				const children = group.flatMap((order) => (order.refunds ?? []).map(({ id }) => id));
				const fetched: ClosureRefund[] = [];
				for (let j = 0; j < children.length; j += 100) {
					if (!current()) return;
					const { data } = await http.get('refunds', {
						params: { include: children.slice(j, j + 100).join(','), per_page: 100 },
					});
					for (const payload of data as RefundDocumentType[])
						fetched.push({ remoteId: remoteIdOrNull(payload.id), payload });
				}
				if (!current()) return;
				for (const payload of group) {
					const uuid = payload.meta_data?.find(({ key }) => key === RECORD_UUID_META_KEY)?.value;
					trashed.orders.push({ uuid: String(uuid ?? ''), payload });
				}
				trashed.refunds.push(...fetched);
			} catch (error) {
				warn(error);
			}
		}
		if (missing.length && current()) {
			try {
				const starts = [session, ...joined].map((row) => isoGmt(row.opened_at_gmt));
				const opened = Date.parse(starts.sort()[0].replace(/Z?$/, 'Z'));
				await demand({
					id: 'register-session:session-refunds',
					collection: 'refunds',
					kind: 'refunds-browse',
					after: Math.floor(opened / 1000) - 3600,
					before: Math.floor(Date.now() / 1000) + 3600,
					limit: 'all',
					forceRefresh: true,
				});
			} catch (error) {
				warn(error);
			}
		}
	}

	try {
		await Promise.race([load().catch(warn), deadline]);
		return listing;
	} finally {
		clearTimeout(timer!);
	}
}
