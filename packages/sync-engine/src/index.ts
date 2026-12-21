/** RxDB replication for apps/main; this production door and `./testing` are the complete surface. */
export {
	createRxdbSyncEngine,
	type CensusTotal,
	type CensusTotals,
	type CollectionCheckReport,
	type ConflictResolutionChoice,
	type CoverageOutcome,
	type EngineConflict,
	type EngineConnectivity,
	type EngineEvent,
	type EngineFetcher,
	type EngineRequirement,
	type EngineStatus,
	type CustomerBrowseDimensions,
	type OrderBrowseDimensions,
	type RefundBrowseDimensions,
	type ProductBrowseDimensions,
	type RequirementHandle,
	type RxdbSyncEngine,
	type StoreScopeIdentity,
	type SyncCollectionName,
	TERMINAL_WRITE_EVENT_TYPES,
} from './create-rxdb-sync-engine';
export {
	setSyncEngineLogger,
	type SyncEngineLogger,
	type SyncEngineLogMeta,
} from './engine-logger';
export type { UpdateRequiredDetails } from './update-required';
export {
	hydrateResponse,
	type ResponseEnvelopeTransportState,
} from './transport/response-envelope';
/** Who reports a failed request: the host marks the errors it wrote a transport
 * row for, and the cashier log reads the same rule the lanes stamp by. */
export {
	isReportedRequestStatus,
	markTransportFailure,
	requestStatusOf,
} from './transport-failure';
export {
	discardConsequence,
	rejectionSuggestsServerRecord,
} from './write-path/conflict-resolution';
/** A scope generation bump strands the previous generation's unsent sales in its old
 * database: the host drains it through this before anything removes it. */
export {
	drainLegacyScopeDatabase,
	type LegacyScopeDatabaseFiles,
	type LegacyScopeDrainOutcome,
	type LegacyScopeDrainPorts,
	WRITTEN_BEFORE_PROTOCOL_3,
} from './write-path/legacy-scope-drain';
/** The open-cart hold (see the module essay): the drain wiring and the health
 * counters must decide "is this row held?" by the same rule, never by two. The
 * per-row predicate stays inside — the door exposes the set-level answer the
 * counter needs, so no caller can rebuild the rule from half of it. */
export {
	heldOpenCartMutations,
	type HoldCandidate,
	OPEN_CART_ORDER_STATUS,
} from './write-path/open-cart-hold';
export { findAllUncached } from './collections/find-all-uncached';
export {
	normalizeVariationAttributes,
	promotedVariationColumns,
} from './collections/variation-schema';

// prettier-ignore
export { MUTATION_QUEUE_RXDB_COLLECTION, SYNC_COLLECTION_NAMES } from './collections/engine-collections';

// The coverage TABLES stay private: `coverageChanges` answers the questions their rows were
// being read for, so no caller re-implements the engine's precedence/freshness rules.
export type { CoverageTarget, CoverageVerdict } from './local-coverage/coverage-verdicts';
/** PORT type: the request contract of `ports.queryTotal`, implemented host-side
 * (apps/main/lib/engine-fetcher.ts) — not a storage document. */
export type { QueryTotalWooRequest } from './scheduler';
/** The reference-lane wire sort vocabulary (#1347) — what a `refresh`
 * requirement's `orderby` may spell for terms and coupons. */
export type { CouponReferenceOrderby, TermReferenceOrderby } from './scheduler';

export type { WooRefundPayload, LocalRefundDocument } from './collections/refund-schema';

export { ordersAwaitingRepull } from './scheduler';
export { hasPendingLocalWork } from './write-path/local-work-guard';

export { mergeProtectedOrderMeta } from './write-path/merge-protected-order-meta';

export { residentRevision } from './write-path/order-revision';

export { sanitizeOutboundOrderPayload } from './materialization/sanitize-outbound-order-payload';
export {
	type QueueRow,
	type QueueRowStatus,
	QUEUE_ROW_STATUSES,
	TERMINAL_QUEUE_STATUSES,
	PARKED_QUEUE_STATUSES,
	BACKLOG_QUEUE_STATUSES,
	REJECTED_QUEUE_STATUSES,
} from './queue-rows';
