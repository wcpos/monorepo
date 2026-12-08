import { isGuestCustomer } from '@wcpos/sync-core';
import type { CustomerLink, CustomerLinkIdentity } from '@wcpos/query/store-local';

/**
 * How long a link may wait for its customer's id or its records. A missing
 * order or customer is not proof the link is dead: a journal reset or resync
 * removes residents with no pending work and pulls them back later. So a link
 * waits through that, and so does one whose customer the store refused until
 * it is sent again. A month is far beyond any offline stretch or resend a
 * cashier would make, and keeps a journal nobody settles from growing forever.
 */
export const CUSTOMER_LINK_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Order statuses that mean the sale was voided. Linking a customer to one is
 * pointless, and writing to it must never look like the cashier undoing the void.
 */
const VOIDED_ORDER_STATUSES = new Set(['cancelled', 'trash']);

function text(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

/** The identity fields of a billing address, normalised so '' and absent compare equal. */
export function customerLinkIdentity(billing: unknown): CustomerLinkIdentity {
	const source = (billing && typeof billing === 'object' ? billing : {}) as Record<string, unknown>;
	return {
		first_name: text(source.first_name),
		last_name: text(source.last_name),
		email: text(source.email),
	};
}

/**
 * The email is compared only when the link carries one: a restricted cashier's store does not
 * echo it (roadmap#633), so such a link records ''. Woo requires an email on create, so a link
 * recorded by a cashier with contact details always has one and compares as before.
 */
function sameIdentity(order: CustomerLinkIdentity, link: CustomerLinkIdentity): boolean {
	return (
		order.first_name === link.first_name &&
		order.last_name === link.last_name &&
		(link.email === '' || order.email === link.email)
	);
}

export type CustomerLinkOutcome =
	/** The order now carries the customer's Woo id; the link stays until the store has it. */
	| 'stamped'
	/**
	 * Nothing to do yet: no id, another scope, a stamp that failed and will be
	 * retried, or a stamp the store does not hold yet.
	 */
	| 'waiting'
	/** The link no longer applies (voided, cashier moved on, already stamped, expired). */
	| 'dropped'
	/**
	 * The store refused the customer's create. The order stays a guest with the
	 * copied addresses; the link is kept, so a "Send again" from Store health
	 * that succeeds still stamps it.
	 */
	| 'rejected';

export interface CustomerLinkDeps {
	activeScopeId(): string | null;
	/** null when the customer is not resident; `remoteId` null until the create is acknowledged. */
	findCustomer(customerUuid: string): Promise<{ remoteId: number | null } | null>;
	/**
	 * The order as the cart holds it: the temporary template before its first line,
	 * else the resident. `dirty` while the resident has writes the store has not
	 * acknowledged.
	 */
	findOrder(
		orderUuid: string
	): Promise<{ document: unknown; payload: Record<string, unknown>; dirty: boolean } | null>;
	/**
	 * True when the order has a delete in the write queue, whatever its state: a
	 * void waiting to send, one in flight, or one the store refused.
	 */
	orderHasQueuedDelete(orderUuid: string): Promise<boolean>;
	/** Write `customer_id` through the normal order mutation path. False when the write failed. */
	/** The stamp runs inside the order's queue slot the bridge opened; `slot` is that slot's context. */
	stampCustomer(
		order: { uuid: string; document: unknown; payload: Record<string, unknown> },
		customerId: number,
		slot: unknown
	): Promise<boolean>;
	/** Serialise with the cart's own writes to this order (the template-to-resident birth). */
	serializeOrder<T>(orderUuid: string, run: (slot: unknown) => Promise<T>): Promise<T>;
	drop(orderUuid: string, expectAt: string): Promise<void>;
	now(): number;
}

/**
 * Settle one link. Idempotent: the stamp is an absolute `customer_id`, so a
 * replay writes the same value again or finds it already there.
 *
 * The stamp is an ordinary, non-explicit order update enqueued after the
 * customer's ack, so it lands behind anything already queued for the order.
 * While the order is `pos-open` the open-cart hold keeps it back on purpose,
 * even after the checkout push; it rides the next explicit push, and every
 * online payment makes one before any money moves (`persistSaleProvenance`:
 * "Online provenance must reach the store BEFORE payment"). An offline payment
 * rides the order write that moves the order off `pos-open`. Once the order is
 * paid, the stamp is a follow-up update that sets `customer_id` on the server copy.
 *
 * So a stamp is not delivered when it is written, and the link outlives it: it
 * is dropped only once the order has left `pos-open` and the resident carries
 * the id with nothing left to send, i.e. the store holds it. An ack that lands
 * after the pre-payment push leaves the stamp held, and on the gateway pay page
 * the adopted paid order retires held rows as moot (order-pull-guard's
 * `createOrderHeldRowDiscarder`) and brings the order back as a guest. The kept
 * link then stamps it again, as a follow-up update after payment.
 *
 * The stamp never writes to an order that is being voided. A delete in the
 * queue would absorb the stamp and turn into an update, which resurrects the
 * sale the cashier voided; queued behind a delete already sent, the stamp
 * would dead-letter. A voided status is the store's own void. Either way the
 * link is dropped without a write.
 *
 * A missing order or customer waits rather than drops: a journal reset or
 * resync removes residents and pulls them back later. A resident that never
 * returns (a void the store acknowledged, a customer create discarded from
 * Store health) leaves a link that expires after `CUSTOMER_LINK_LIFETIME_MS`.
 *
 * `rejected` means the store refused one of this customer's writes. If the
 * customer still has no id, it was the create: the order keeps the copied
 * addresses as a guest and never carries a local id. The link stays until the
 * customer is sent again (and stamped), or until it expires.
 */
export async function reconcileCustomerLink(
	deps: CustomerLinkDeps,
	orderUuid: string,
	link: CustomerLink,
	options: { rejected?: boolean } = {}
): Promise<CustomerLinkOutcome> {
	if (deps.activeScopeId() !== link.scopeId) return 'waiting';
	if (deps.now() - Date.parse(link.at) > CUSTOMER_LINK_LIFETIME_MS) {
		await deps.drop(orderUuid, link.at);
		return 'dropped';
	}
	const customer = await deps.findCustomer(link.customerUuid);
	if (!customer) return 'waiting';
	if (customer.remoteId === null) return options.rejected ? 'rejected' : 'waiting';
	const customerId = customer.remoteId;
	return deps.serializeOrder(orderUuid, async (slot) => {
		const order = await deps.findOrder(orderUuid);
		if (!order) return 'waiting';
		const current = order.payload.customer_id as number | null | undefined;
		if (current != null && Number(current) === customerId) {
			// Stamped. A held stamp can still be retired unsent, so wait for the store.
			if (order.payload.status === 'pos-open' || order.dirty) return 'waiting';
			await deps.drop(orderUuid, link.at);
			return 'dropped';
		}
		const guest = current == null || isGuestCustomer(current);
		if (
			!guest ||
			!sameIdentity(customerLinkIdentity(order.payload.billing), link.identity) ||
			VOIDED_ORDER_STATUSES.has(order.payload.status as string)
		) {
			await deps.drop(orderUuid, link.at);
			return 'dropped';
		}
		// Read last, right before the write, so a void made meanwhile is seen.
		if (await deps.orderHasQueuedDelete(orderUuid)) {
			await deps.drop(orderUuid, link.at);
			return 'dropped';
		}
		try {
			if (!(await deps.stampCustomer({ ...order, uuid: orderUuid }, customerId, slot)))
				return 'waiting';
		} catch (error) {
			if ((error as { code?: string })?.code !== 'write-superseded-by-delete') throw error;
			await deps.drop(orderUuid, link.at);
			return 'dropped';
		}
		return 'stamped';
	});
}
