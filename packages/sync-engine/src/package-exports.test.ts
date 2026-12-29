import { describe, expect, it } from 'vitest';

import packageJson from '../package.json';

describe('package exports', () => {
	it('exposes only the public and testing entrypoints', () => {
		expect(Object.keys(packageJson.exports)).toEqual(['.', './testing']);
	});

	it("keeps the production door's runtime values curated", async () => {
		const production = await import('./index');
		expect(Object.keys(production).sort()).toEqual(
			[
				'createRxdbSyncEngine',
				// Typed queue consumers share the engine's complete status vocabulary.
				'QUEUE_ROW_STATUSES',
				// Human decisions partition backlog from terminal work.
				'TERMINAL_QUEUE_STATUSES',
				// The unresolved panel selects parked work without re-spelling statuses.
				'PARKED_QUEUE_STATUSES',
				// Health counters select network-waiting work.
				'BACKLOG_QUEUE_STATUSES',
				// The dead-letter panel selects permanent refusals.
				'REJECTED_QUEUE_STATUSES',
				// The checkout hold projects the resident through the enqueue seam to compare
				// it with a refused row (#2952).
				'sanitizeOutboundOrderPayload',
				// Register accounting shares the engine's definition of pending local work.
				'hasPendingLocalWork',
				// Register closures wait for the store's copy of a discarded edit.
				'ordersAwaitingRepull',
				// The one protected-order-meta rule (identity re-stamps, the one-way money-owner
				// hint, Woo ids kept): pull adoption, acknowledgement adoption and core's
				// mutation boundary must agree, so core imports the engine's merge (#2688).
				'mergeProtectedOrderMeta',
				'normalizeVariationAttributes',
				// The variation projector, exported so @wcpos/query's parity test can pin
				// the map face against it — the drift tripwire #1308 gave products/orders.
				'promotedVariationColumns',
				'SYNC_COLLECTION_NAMES',
				'MUTATION_QUEUE_RXDB_COLLECTION',
				// The Store health panel must decide "does discard delete this record?"
				// from the SAME rule the engine enforces (#832 follow-up, R7b).
				'rejectionSuggestsServerRecord',
				// Query descriptions and actual discard share the same consequence rule.
				'discardConsequence',
				// A scope generation bump opens a fresh database; the host drains the previous
				// generation's unsent sales through the engine's own write path before that
				// database is removed (SCOPE_DATABASE_GENERATION 5 -> 6).
				'drainLegacyScopeDatabase',
				// The app's engine fetcher hydrates census/query-total responses
				// through the same body-envelope seam the engine uses internally
				// (B9, hostile-headers program) — one unwrap rule, two seams.
				'hydrateResponse',
				// Which write events END a mutation: the engine emits them and
				// @wcpos/query's awaitWriteOutcome settles on them, so the set is
				// exported rather than mirrored. A mirrored copy that missed a new
				// terminal type would hang every waiter on it.
				'TERMINAL_WRITE_EVENT_TYPES',
				'WRITTEN_BEFORE_PROTOCOL_3',
				// The health counters must exclude the queue rows the write-drain lane
				// holds by design while a cart is open — decided by the ENGINE's rule,
				// never by a copy of it in the UI (#1546).
				'heldOpenCartMutations',
				'OPEN_CART_ORDER_STATUS',
				// The engine is published without @wcpos/utils, so the host hands it a
				// logger instead of the engine importing the app's: apps/main routes this
				// process-wide warn sink to the category the engine used before.
				'setSyncEngineLogger',
				// @wcpos/query's catalogue-search blob reads through it, so no
				// unsubscribed full-read RxQuery stays cached (#2502).
				'findAllUncached',
				// Who reports a failed request (#2671): the host marks the errors it
				// wrote a transport row for, and the cashier log reads the same
				// reported-status rule the lanes stamp by — one rule, both sides.
				'isReportedRequestStatus',
				'markTransportFailure',
				'requestStatusOf',
				// The one reader of an order resident's revision and adoption (#2879): @wcpos/query's
				// money poster and birth path read through it, so no copy re-spells `sync.adopted`.
				'residentRevision',
			].sort()
		);
	});

	it("keeps the testing door's runtime values curated", async () => {
		const testing = await import('./testing');
		expect(Object.keys(testing).sort()).toEqual([
			'createEngineHarness',
			// @wcpos/query's fake engine runs the real revision door over its in-memory database.
			'createOrderRevisionDoor',
			'customerBrowseWindowQueryKeyFromDimensions',
			'drainableGenerationCollectionCreators',
			'engineCollectionCreators',
			'engineSyncCollectionCreators',
			'existenceManifestDocument',
			'existenceManifestSchema',
			'memoryEngineStorage',
			'memoryStringStore',
			'orderBrowserQueryKey',
			'productBrowseWindowQueryKeyFromDimensions',
			// Core's checkout suites stand in for the engine's `unansweredOfflinePayments` port.
			'readUnansweredOfflineWith',
			'refundBrowserQueryKey',
			'remoteId',
			'schedulerTaskStateKey',
			'schedulerTaskStateSchema',
			'scriptedConnectivity',
			// The search lane key the require-plane hands out on a search handle (#1714):
			// @wcpos/query's fake engine imports it so the two can never spell it differently.
			'searchLaneQueryKey',
		]);
	});
});
