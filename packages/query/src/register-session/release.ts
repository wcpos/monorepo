import {
	fromMinor,
	readCompletions,
	readLedger,
	samePaymentId,
	toMinor,
	withLedger,
} from '@wcpos/order-math';

import { closureWait, readOrderWaits } from './closure-wait';
import { closureHeld, closureReleased, type ReleasedPayment } from './drawer-rules';
import { settleSessionAccounting } from './reads';
import { fetchSessionRecords, type SessionListing, withTrashed } from './session-records';
import { registerCollections } from './store-database';
import { engineCollection } from '../records/engine-collection';
import { commandState } from '../store-local/money-commands';

import type { CloseContext } from './close';
import type { ClosureOrder } from './session-store';
import type { EngineRecord } from '../records/engine-record';

export type ReleaseItem = Omit<ReleasedPayment, 'released_by' | 'released_by_name' | 'released_at'>;

export class ClosureReleaseError extends Error {
	constructor(readonly code: 'no_answer' | 'busy' | 'changed') {
		super(code);
	}
}

export async function releaseLedgerRows(
	ctx: CloseContext,
	session: Parameters<typeof fetchSessionRecords>[2],
	scope: string | null,
	orderIds: readonly string[],
	waits: Awaited<ReturnType<typeof readOrderWaits>>,
	listing: SessionListing
) {
	const others = new Set<string>();
	for (const { entry, orderUuid, sessionId } of waits.awaiting) {
		if (
			entry.kind === 'record' &&
			sessionId &&
			sessionId !== session.id &&
			// This session's listing already carries its joined sessions' rows.
			!listing.joined.some(({ id }) => id === sessionId) &&
			orderIds.includes(orderUuid)
		)
			others.add(sessionId);
	}
	const rows = [...listing.ledgerRows];
	for (const id of others) {
		const other = await fetchSessionRecords(
			ctx.engine,
			ctx.http,
			{ id, opened_at_gmt: session.opened_at_gmt },
			scope,
			true
		);
		if (!other) throw new ClosureReleaseError('no_answer');
		rows.push(...other.ledgerRows);
	}
	return rows;
}

export function countedPayment(
	{ kind, payment_id, order_uuid }: Pick<ReleaseItem, 'kind' | 'payment_id' | 'order_uuid'>,
	ledgerRows: SessionListing['ledgerRows'],
	record: boolean,
	orders: readonly ClosureOrder[]
) {
	return (
		kind === 'payment' &&
		payment_id !== null &&
		(!record || ledgerRows.some(({ id }) => samePaymentId(id, payment_id))) &&
		orders.some(
			({ uuid, payload }) =>
				uuid === order_uuid &&
				readLedger(payload.meta_data).some(
					(row) => row.status === 'captured' && samePaymentId(row.id, payment_id)
				)
		)
	);
}

export function releaseItems(
	waits: Awaited<ReturnType<typeof readOrderWaits>>,
	residents: ReadonlyMap<string, EngineRecord<'orders'> | null | undefined>,
	released: ReleasedPayment[],
	ledgerRows: SessionListing['ledgerRows'],
	orders: readonly ClosureOrder[]
): ReleaseItem[] {
	const items: ReleaseItem[] = [];
	for (const { id, entry, orderUuid } of waits.awaiting) {
		const resident = residents.get(orderUuid);
		if (!resident || released.some((r) => r.command_id === id)) continue;
		if (commandState(entry).kind === 'in-flight') throw new ClosureReleaseError('busy');
		const { body, approval, kind, target } = entry;
		const payment_id =
			kind === 'record'
				? id
				: kind === 'submit'
					? ((body.attempt_id as string | undefined) ?? null)
					: kind === 'cancel' || kind === 'close'
						? null
						: target;
		const row = readLedger(resident.payload.meta_data).find(
			(row) => payment_id && samePaymentId(row.id, payment_id)
		);
		let balance = 0;
		if (!row && kind !== 'close') {
			balance = toMinor(approval.total, 4);
			for (const payment of readLedger(resident.payload.meta_data))
				if (payment.status === 'captured') balance -= toMinor(payment.amount, 4);
		}
		const payment = body.payment as { amount?: string } | undefined;
		const amount =
			payment?.amount ?? body.amount ?? row?.amount ?? (balance > 0 ? fromMinor(balance, 4) : null);
		const item: ReleaseItem = {
			command_id: id,
			kind: ['record', 'intent', 'capture', 'submit'].includes(kind) ? 'payment' : 'change',
			payment_id,
			order_uuid: orderUuid,
			order_number: String(resident.payload.number || resident.payload.id),
			amount: amount === null ? null : String(amount),
			currency: approval.currency,
			counted: false,
		};
		item.counted = countedPayment(item, ledgerRows, kind === 'record', orders);
		items.push(item);
	}
	if (!items.length) throw new ClosureReleaseError('changed');
	return items;
}

export async function readClosureRelease(ctx: CloseContext, sessionId: string) {
	const { closures, register_sessions } = registerCollections(ctx.storeDB);
	const row = await closures.findOne(sessionId).exec();
	const session = await register_sessions.findOne(sessionId).exec();
	if (!row || !closureHeld(row) || !session) throw new ClosureReleaseError('changed');
	const active = ctx.engine.active();
	const scope = active?.scopeId ?? null;
	const listing = await fetchSessionRecords(ctx.engine, ctx.http, session, scope, true);
	if (!listing) throw new ClosureReleaseError('no_answer');
	const settled = await settleSessionAccounting(
		ctx.engine,
		session,
		listing.trashed.orders.map((o) => o.payload.id!),
		listing.joined
	);
	const orders = engineCollection(active?.database, 'orders');
	const residents = await Promise.all(
		row.order_ids.map((id) => orders?.findOne(id).exec() ?? null)
	);
	const waits = await readOrderWaits(active?.database, ctx.storeDB);
	const ledgerRows = await releaseLedgerRows(ctx, session, scope, row.order_ids, waits, listing);
	const released = closureReleased(row);
	if (
		ctx.engine.active()?.scopeId !== scope ||
		!closureHeld(row.getLatest()) ||
		closureWait(row.order_ids, residents, released, waits) !== 'payment'
	)
		throw new ClosureReleaseError('changed');
	return releaseItems(
		waits,
		new Map(row.order_ids.map((id, i) => [id, residents[i]])),
		released,
		ledgerRows,
		withTrashed(settled, listing).orders
	);
}

/** Only the closure's copy loses an unanswered payment and any sale it completed. */
export function releasedOrder(
	order: ClosureOrder,
	released: ReleasedPayment[],
	sessionId: string
): ClosureOrder {
	const { uuid, payload, local } = order;
	const rows = readLedger(payload.meta_data);
	const kept = rows.filter(
		(row) =>
			!released.some(
				(r) =>
					r.order_uuid === uuid &&
					r.kind === 'payment' &&
					!r.counted &&
					r.payment_id &&
					samePaymentId(row.id, r.payment_id)
			)
	);
	if (kept.length === rows.length) return order;
	const meta_data = withLedger(payload.meta_data, kept);
	const captured = kept.reduce(
		(sum, row) => sum + (row.status === 'captured' ? toMinor(row.amount, 4) : 0),
		0
	);
	if (captured >= toMinor(payload.total, 4))
		return { uuid, local, payload: { ...payload, meta_data } };
	const history = readCompletions(meta_data);
	const { session, payment_ids: ids } = history[history.length - 1] ?? {};
	const removed = rows.filter((row) => !kept.includes(row));
	// Without payment_ids, the released payment may have completed the sale.
	if (
		session === sessionId &&
		(!Array.isArray(ids) || ids.some((id) => removed.some((row) => samePaymentId(row.id, id))))
	) {
		const index = meta_data.findIndex(({ key }) => key === '_wcpos_completions');
		meta_data[index] = { ...meta_data[index], value: history.slice(0, -1) };
	}
	return {
		uuid,
		local,
		payload: { ...payload, meta_data, status: 'pending', date_paid_gmt: undefined },
	};
}
