import { permissionRefusalOf, WOO_REST_CANNOT_DELETE } from '@wcpos/sync-core';
import { getErrorMessage, getLogger } from '@wcpos/utils/logger';

import { whileEditing } from './open-edits';
import { requestServerDelete } from './request-server-delete';
import {
	findEngineResident,
	insertEngineResident,
	patchAndEnqueueEngineResident,
	patchEngineResident,
} from './resident';
import { awaitWriteOutcome, WriteOutcomeError } from '../await-write-outcome';

import type { useQueryRuntime } from '../provider';

type QueryManager = ReturnType<typeof useQueryRuntime>;

const voidLogger = getLogger(['wcpos', 'pos', 'cart', 'void']);

/**
 * One bounded second watch after `awaitWriteOutcome`'s helper timeout: a slow
 * shop or a drain queued behind earlier work can answer after 15s, and a late
 * `woocommerce_rest_cannot_delete` must still convert the void to a status
 * change. Beyond this window the offline-class accepted gap applies (#864).
 */
export const LATE_OUTCOME_TIMEOUT_MS = 120_000;

export interface VoidOrderInput {
	recordId: string;
	/** Captured by the caller before any await (buttons ledger 8). */
	registerId: string | undefined;
	/** Read by the late watch: an Undo in the meantime cancels a late conversion. */
	undone: () => boolean;
	/**
	 * The store is known to refuse this delete (a server-held order and a user with no
	 * order-delete capability), so the void cancels on the store without sending it. A hint:
	 * when it is wrong the delete goes out and a refusal still falls back below.
	 */
	deleteRefused?: boolean;
}

export type VoidOrderResult =
	| {
			kind: 'removed';
			/**
			 * True when the removal is settled from this device's point of view: the store
			 * acknowledged the delete, or the write plane annihilated a never-pushed local chain.
			 * False when the store has not answered (offline, the first watch ran out) or answered
			 * with something other than a refusal, which the engine's conflict surfaces own.
			 */
			confirmed: boolean;
			/**
			 * Set only when the first watch was non-terminal: resolves `kept-cancelled` if a late
			 * refusal converted the void, the `refused` answer if the store refused it for the
			 * cashier's permission (the sale stands), `null` otherwise; rejects if that conversion
			 * failed.
			 */
			late: Promise<'kept-cancelled' | VoidRefused | null> | null;
	  }
	| { kind: 'kept-cancelled' }
	| VoidRefused;

/**
 * The store refused the void for the cashier's permission: nothing changed, the sale stands.
 * `message` is the store's own sentence, for a code the app has no line for.
 */
export type VoidRefused = { kind: 'refused'; reason: string; message?: string };

function voidRefusedOf(error: WriteOutcomeError): VoidRefused {
	return {
		kind: 'refused',
		reason: error.reason ?? '',
		...(error.serverMessage ? { message: error.serverMessage } : {}),
	};
}

/**
 * What a refused delete means for a void: the store keeps a sale it cannot delete
 * (`kept-cancelled`, converted to a cancel), or refuses the cashier the void itself
 * (`refused`, roadmap#627: no cancel, the sale stays open). Null for any other answer.
 */
export function voidRefusalKind(error: unknown): 'kept-cancelled' | 'refused' | null {
	if (!(error instanceof WriteOutcomeError)) return null;
	if (error.reason === WOO_REST_CANNOT_DELETE) return 'kept-cancelled';
	// An unknown `*_not_permitted` code is the store's permission refusal too (roadmap#625/#626
	// may add codes before the table knows them): the sale stays, never "Order removed".
	const reason = error.reason;
	return permissionRefusalOf(reason) ||
		(typeof reason === 'string' && /_not_permitted$/.test(reason))
		? 'refused'
		: null;
}

/**
 * The one writer for voiding an order: the sanctioned delete, then the store's answer. A store
 * that refuses the delete keeps the order, so the fallback cancels it on the store: an atomic
 * patch-and-enqueue to status `cancelled` (WooCommerce's void). Never `pending`: that is an open
 * cart status, so the voided cart would stay open and take the next sale's lines. Throws when the
 * delete or the fallback could not be enqueued; never toasts.
 */
export async function voidOrder(
	manager: QueryManager,
	input: VoidOrderInput
): Promise<VoidOrderResult> {
	const { recordId, registerId } = input;
	// A refused delete is answered once the order is converted or restored, so its dead letter is
	// settled: left in the queue it reads as "Save refused" on the order's tab for ever. Discard
	// keeps the resident (a delete is never a born-local create) and drops only the delete's own
	// bookkeeping; the queued pending or restoring update still protects the record from the
	// re-pull that discard schedules. Not awaited: the outcome stands either way, and the re-pull
	// is a fetch.
	const settleRefusedDelete = (deleteMutationId: string) => {
		void manager.engine.resolveConflict(deleteMutationId, 'discard').catch((error: unknown) => {
			voidLogger.warn('Could not settle the refused delete of a void', {
				context: { orderId: recordId, mutationId: deleteMutationId, error: getErrorMessage(error) },
			});
		});
	};
	// The refused delete leaves the order resident (removal only happens at delete-ACK), so the
	// fallback is an atomic patch-and-enqueue to status 'cancelled' — the shared rollback path
	// unwinds the resident if the enqueue fails, and the failure surfaces instead of a success.
	const cancelOnStore = async (deleteMutationId: string | null) => {
		await patchAndEnqueueEngineResident({
			manager,
			collection: 'orders',
			recordId,
			changes: { status: 'cancelled' },
			registerId,
		});
		if (deleteMutationId !== null) settleRefusedDelete(deleteMutationId);
	};

	if (input.deleteRefused) {
		await cancelOnStore(null);
		return { kind: 'kept-cancelled' };
	}

	const receipt = await requestServerDelete(manager.engine, { collection: 'orders', recordId });

	// Only a truly offline engine skips the outcome watch (the accepted gap): the write drain
	// still pushes while 'degraded', so a degraded refusal must convert exactly like an online one.
	if (receipt.annihilated || manager.engine.status().connectivity === 'offline') {
		return { kind: 'removed', confirmed: receipt.annihilated === true, late: null };
	}

	try {
		await awaitWriteOutcome(manager.engine, receipt.mutationId);
		return { kind: 'removed', confirmed: true, late: null };
	} catch (error) {
		const refusal = voidRefusalKind(error);
		if (refusal === 'kept-cancelled') {
			await cancelOnStore(receipt.mutationId);
			return { kind: 'kept-cancelled' };
		}
		// Refused for the cashier's permission: settle the delete as above, but never cancel.
		// The store keeps the open sale, and so does the till.
		if (refusal === 'refused') {
			settleRefusedDelete(receipt.mutationId);
			return voidRefusedOf(error as WriteOutcomeError);
		}
		// A terminal-but-different outcome (conflict, other rejection) is owned by the engine's
		// conflict/dead-letter surfaces — the void stands and nothing more is watched.
		if (error instanceof WriteOutcomeError)
			return { kind: 'removed', confirmed: false, late: null };
		// Non-terminal rejection (helper timeout / drain kick failure): the push may still land.
		// One bounded second watch so a late refusal still converts — unless the cashier undid it.
		const late = awaitWriteOutcome(manager.engine, receipt.mutationId, {
			timeoutMs: LATE_OUTCOME_TIMEOUT_MS,
		}).then(
			() => null,
			async (lateError) => {
				const lateRefusal = voidRefusalKind(lateError);
				if (!lateRefusal) return null;
				// Undone already: the order is restored, so only the dead letter needs settling.
				if (input.undone()) {
					settleRefusedDelete(receipt.mutationId);
					return null;
				}
				if (lateRefusal === 'refused') {
					settleRefusedDelete(receipt.mutationId);
					return voidRefusedOf(lateError as WriteOutcomeError);
				}
				await cancelOnStore(receipt.mutationId);
				return 'kept-cancelled' as const;
			}
		);
		return { kind: 'removed', confirmed: false, late };
	}
}

/**
 * Undo of a void: put the order back as it was. A resident the store kept (refused or still
 * queued delete) is patched and re-sent as an update; one already removed is re-inserted as a
 * new local order and sent as a create.
 */
export async function restoreVoidedOrder(
	manager: QueryManager,
	recordId: string,
	orderPayload: Record<string, unknown>
): Promise<void> {
	return whileEditing(recordId, () => restore(manager, recordId, orderPayload));
}

async function restore(
	manager: QueryManager,
	recordId: string,
	orderPayload: Record<string, unknown>
): Promise<void> {
	const existing = await findEngineResident(manager, 'orders', recordId);
	if (existing) {
		const restored = await patchEngineResident({
			manager,
			collection: 'orders',
			recordId,
			changes: orderPayload,
		});
		// Plain snapshot, not `.get('payload')` — that returns an RxDB Proxy, which cannot cross
		// postMessage into the storage worker.
		const { payload } = restored.toMutableJSON() as { payload: Record<string, unknown> };
		await manager.engine.write({ collection: 'orders', operation: 'update', recordId, payload });
		return;
	}
	const resident = await insertEngineResident({
		manager,
		collection: 'orders',
		recordId,
		payload: { ...orderPayload, id: 0 },
	});
	// Plain snapshot, not `.get('payload')` — see above.
	const { payload } = resident.toMutableJSON() as { payload: Record<string, unknown> };
	await manager.engine.write({ collection: 'orders', operation: 'create', recordId, payload });
}
