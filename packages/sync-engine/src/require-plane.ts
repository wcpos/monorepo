/**
 * The demand plane: `require(requirement) → RequirementHandle`
 * — a component-declared data requirement as data (CONTEXT.md), resolved
 * coverage-aware for apps/main. The engine owns both local coverage evidence
 * and its persisted scheduler tier; callers interact only through typed
 * requirements and handles. Concretely:
 *
 *  - `targeted-records` (targeted-shape collections, remoteIds required): missing
 *    ids are pulled directly through the descriptor machinery; all-present
 *    resolves serve-local WITHOUT a fetch.
 *  - `refresh` (greedy-prunable / upsert-refresh collections): one re-pull of
 *    the small collection (that IS the lane's coverage contract).
 *  - A higher-priority requirement enqueued behind a lower one runs FIRST
 *    within its lane — typed searches and everything else pump separately
 *    (the queue re-sorts on every enqueue; only an explicit release aborts
 *    in-flight foreground scheduler work).
 *  - `release()` removes queued work or aborts an active foreground execution;
 *    either way `ready` resolves `{ action: 'released' }`.
 *
 * The two bounded browse windows accept typed dimensions. Their persisted scheduler
 * descriptors are an internal encoding, derived behind this interface.
 */

/**
 * Durability follows the requirement's ANCHORING, not its collection:
 * UI-declared requirements are re-declared on every render (self-healing →
 * the in-memory queue is correct); workflow-anchored requirements are one-shot
 * with nothing re-declaring them (→ the durable persisted queue — exactly the
 * orders paths). Convergence trigger: a requirement kind that becomes
 * workflow-anchored moves to the durable queue per-kind.
 */

import {
	type Fetcher,
	type RemoteId,
	remoteIdOrNull,
	type ScopeBound,
	type StoreScopeManager,
	type SyncObserver,
	webCryptoUuid,
	wooIdOf,
} from '@wcpos/sync-core';

import {
	COLLECTION_DESCRIPTORS,
	type GreedyPrunableDescriptor,
	type UpsertRefreshDescriptor,
} from './collections/collection-descriptors';
import { pullTargetedByIds, refreshCollection } from './change-signal/change-signal-handlers';
import {
	BROWSE_WINDOW_ABSOLUTE_MAX_LIMIT,
	censusQueryKey,
	type CustomerBrowseWindowOrderby,
	customerBrowseWindowQueryKeyFromDimensions,
	emptyPersistedSchedulerTaskRunnerResult,
	emptySeedPersistedSchedulerTasksResult,
	type FetchTask,
	isCouponReferenceOrderby,
	isTermReferenceOrderby,
	laneKeyFor,
	mintSchedulerOwnerId,
	ORDER_SCHEDULER_LEASE_FOR_MS,
	orderBrowserQueryKey,
	parseCustomerBrowseWindowDescriptor,
	parseOrderBrowserSchedulerDescriptor,
	parseProductBrowseWindowDescriptor,
	parseRefundBrowserSchedulerDescriptor,
	type PersistedSchedulerTaskOutcomeKind,
	type PersistedSchedulerTaskRunnerResult,
	type ProductBrowseWindowOrderby,
	productBrowseWindowQueryKeyFromDimensions,
	type ReferenceLaneDescriptor,
	referenceLaneQueryKey,
	refundBrowserQueryKey,
	type RefundHistoryCheckpointStore,
	refundParentQueryKey,
	runEngineSchedulerDrain,
	runEngineSchedulerTask,
	type SchedulerDrainDatabase,
	seedCustomerBrowseWindowSchedulerTask,
	seedOrderFilterSchedulerTask,
	seedOrderSchedulerTasks,
	type SeedPersistedSchedulerTasksResult,
	seedProductBrowseWindowSchedulerTask,
	seedReferenceLanes,
	seedRefundBrowseSchedulerTask,
	seedRefundParentLane,
	seedRefundWindowLane,
	seedTargetedOrderSchedulerTask,
} from './scheduler';
import { createDemandFloodDetector } from './demand-flood-detector';
import { withOrderReadopt } from './write-path/order-revision';
import { REFERENCE_DEMAND_REFRESH_DEDUPE_MS } from './maintenance/maintenance-lanes';
import { RxQueryTotalCacheRepository } from './collections/rx-query-total-cache-repository';
import { withLedgerRecovery } from './local-coverage/ledger-storage-recovery';
import { type FailureStreak, scopeBoundFailureStreak } from './failure-streak';
import { isReportedRequestStatus, requestStatusOf } from './transport-failure';

import type { SyncCollectionName } from './collections/engine-collections';
import type { EngineSourceFetcher } from './change-signal/change-signal-source';
import type { RxCollection, RxDatabase } from 'rxdb';
import type { LocalCoverage } from './local-coverage/local-coverage';
import type { BarcodeSelectors, BarcodeSelectorsReader } from './materialization/barcode-selectors';

const ACTIVE_ORDER_WAIT_TIMEOUT_MS = ORDER_SCHEDULER_LEASE_FOR_MS * 2;

/**
 * A require execution that has made no drain progress for this long is STALLED and is
 * abandoned: its entry is aborted, its declarers are rejected, and the pump moves on.
 *
 * Each lane's pump below is a SERIAL loop, so before this existed one execution whose await never
 * settled starved every queued requirement forever, with no diagnostic at all. Run
 * 33445432662 (Android phone, flow 07, 2026-08-31): after the last search outcome at
 * 23:41:54 the pump completed ZERO requirements for the job's final 38 minutes — the
 * variations popover's targeted pull and both of its forced syncs queued behind a stalled
 * execution while every other engine lane stayed healthy. The stall was pre-wire (no
 * transport, no error, no outcome), i.e. a storage promise that never settled.
 *
 * 90s because it must sit ABOVE the longest legitimate no-progress window — the orders
 * targeted branch waits out another owner's active claim for up to
 * ACTIVE_ORDER_WAIT_TIMEOUT_MS (60s) without emitting progress — and far above any healthy
 * execution (0.5–12s observed on the same run). The clock resets on drain progress events
 * AND on every settled demand-path request (the requirementFetcher seam), so a legitimately
 * long multi-page or multi-chunk walk never trips; and it is armed only AFTER admission
 * settles, so the queue-before-ready startup wait is never counted as a stall.
 */
export const REQUIRE_STALL_TIMEOUT_MS = 90_000;

/** Race marker: the stall watchdog fired before the execution settled. */
const STALLED = Symbol('require-stalled');

/**
 * The pump's per-execution stall clock: `reset()` on declaration start and on every drain
 * progress event; `onStall` fires once when {@link REQUIRE_STALL_TIMEOUT_MS} passes with no
 * reset; `cancel()` disarms it when the execution settles. Exported for its unit test only —
 * it is not part of the package surface.
 */
export function createRequireStallWatchdog(input: { timeoutMs: number; onStall: () => void }): {
	reset(): void;
	cancel(): void;
} {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let done = false;
	const clear = () => {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
	};
	return {
		reset() {
			if (done) return;
			clear();
			timer = setTimeout(() => {
				done = true;
				timer = undefined;
				input.onStall();
			}, input.timeoutMs);
		},
		cancel() {
			done = true;
			clear();
		},
	};
}

type EngineRequirementCommon = {
	/** Caller-chosen id (diagnostics only; concurrent identical searches coalesce regardless of id). */
	id: string;
	/** Higher runs first. Default 500 (the web scheduler's browse-lane band). */
	priority?: number;
	/** Re-fetch targeted records even when they are already resident. Used by
	 * explicit refresh/re-anchor flows; ordinary requirements stay coverage-aware. */
	forceRefresh?: boolean;
	/** Orders only, with `forceRefresh`: adopt the fetched documents even under an equal stamp
	 * (ADR 0040 §1.3's corrective refresh). */
	readopt?: boolean;
	/** Run only the tasks this walk seeded so a fetch the caller gave up on cannot use up its wait. */
	ownTasksOnly?: boolean;
};

export type RefundBrowseDimensions = {
	after: number;
	before: number;
	limit?: number | 'all';
};

export type OrderBrowseDimensions = {
	/** WooCommerce order status, or 'all'. Default 'all'. */
	status?: string;
	/** Raw cashier search text. Default ''. */
	search?: string;
	/**
	 * Result-window size. 'all' = ranged fetch-to-completion (Reports). Default 10.
	 * Quantized past one Woo page; uncapped otherwise (#957) — the old 200-record clamp
	 * made every window past 200 collide on one lane key and dead-end the grid.
	 */
	limit?: number | 'all';
	customerId?: number;
	cashierId?: number;
	registerId?: string;
	/** Gateway id: 1–64 case-preserving letters, digits, underscores, dots or hyphens. */
	paymentMethod?: string;
	/** Numeric store id or created_via slug (/^[a-z0-9_-]+$/). */
	store?: string;
	/** date_created_gmt range bounds, epoch seconds. */
	afterSeconds?: number;
	beforeSeconds?: number;
	/**
	 * Ranged (`limit: 'all'`) lanes only: after the created-in-range walk, also walk orders
	 * created at or before afterSeconds and modified after this instant (epoch seconds).
	 * Used by Reports, which count on the sale moment.
	 */
	modifiedAfterSeconds?: number;
	/** Server advertises corrected sale-day range filtering for this sales demand. */
	saleDayCorrection?: boolean;
	/** Supported orders orderby values. Both orderby and order, or neither. */
	orderby?: 'date' | 'modified' | 'id' | 'status' | 'customer_id' | 'payment_method' | 'total';
	order?: 'asc' | 'desc';
};

export type ProductBrowseDimensions = {
	/**
	 * Requested window size, raw — the engine quantizes it to steps of 100. There is no
	 * product ceiling (#948): the window grows for as long as the cashier scrolls, and only
	 * the runaway backstop (BROWSE_WINDOW_ABSOLUTE_MAX_LIMIT) refuses. Default 100.
	 */
	limit?: number;
	/** Supported products orderby values. Both orderby and order, or neither. */
	orderby?: ProductBrowseWindowOrderby;
	order?: 'asc' | 'desc';
	category?: number[];
	tag?: number[];
	brand?: number[];
	featured?: boolean;
	on_sale?: boolean;
	stock_status?: 'instock' | 'outofstock' | 'onbackorder';
	min_price?: number;
	max_price?: number;
	type?: 'simple' | 'variable' | 'grouped' | 'external';
};

/**
 * The customers browse window (#951). Demand-driven only — a mounted, sorted grid declares
 * it; nothing seeds it at boot or on idle, so the customers-on-demand ruling (#865) stands.
 * The window is UNCAPPED (R8): it grows with the grid's limit as the cashier scrolls, and the
 * per-request cost stays bounded by the Performance dial instead.
 */
export type CustomerBrowseDimensions = {
	/** Requested window size, raw — the engine quantizes into steps of 100. Default 100. */
	limit?: number;
	/** Supported customers orderby values. Both orderby and order, or neither. */
	orderby?: CustomerBrowseWindowOrderby;
	order?: 'asc' | 'desc';
};

/**
 * Dedicated search and browse kinds accept typed caller dimensions; callers never
 * construct their lane keys.
 */
export type EngineRequirement = EngineRequirementCommon &
	(
		| { kind: 'refunds-by-parent'; collection: 'refunds'; parentRemoteId: RemoteId }
		| { kind: 'targeted-records'; collection: SyncCollectionName; remoteIds: RemoteId[] }
		// The current bridge narrows this with a runtime Set that TypeScript cannot follow.
		| { kind: 'search'; collection: SyncCollectionName; term: string; limit?: number }
		| {
				kind: 'refresh';
				collection: SyncCollectionName;
				limit?: number;
				orderby?: string;
				order?: 'asc' | 'desc';
		  }
		| ({ kind: 'refunds-browse'; collection: 'refunds' } & RefundBrowseDimensions)
		| ({ kind: 'orders-browse'; collection: 'orders' } & OrderBrowseDimensions)
		| ({ kind: 'product-browse'; collection: 'products' } & ProductBrowseDimensions)
		| ({ kind: 'customer-browse'; collection: 'customers' } & CustomerBrowseDimensions)
	);

export type CoverageOutcome = {
	/** Remote IDs confirmed by targeted pulls, not merely requested or received. */
	appliedRecordIds?: string[];
	prunedRecordIds?: string[];
	action: 'serve-local' | 'fetched' | 'released';
	missingRecordIds: RemoteId[];
	reason: string;
	documents?: number;
	requests?: number;
};

export type RequirementHandle = {
	ready: Promise<CoverageOutcome>;
	release(): void;
	/** Canonical persisted lane identity when the requirement maps to one; null otherwise. */
	readonly queryKey: string | null;
};

export type RequirePlaneDeps = {
	/** Captures the scope after initial startup and scope activation settle — require() before ready
	 * must queue, not reject with 'no active scope'. */
	admitted: () => Promise<ScopeBound>;
	manager: StoreScopeManager;
	databaseFor: (scopeId: string) => RxDatabase | null;
	storeIdFor?: (scopeId: string) => string | number | undefined;
	coverageFor: (scopeId: string) => LocalCoverage | null;
	fetcher: EngineSourceFetcher;
	syncBaseUrl: string;
	diagnostics: SyncObserver;
	onActivityChange?: (collection: SyncCollectionName, delta: 1 | -1) => void;
	pullBatchSize?: () => number | undefined;
	now?: () => number;
	censusFreshForMs?: number;
	/** A persisted census from an earlier engine session cannot prove that the remote catalogue
	 * stayed unchanged while this client was closed. */
	catalogCensusTrustedAfterMs?: number;
	customerSearchCatalogComplete?: () => Promise<boolean>;
	/** The per-scope barcode carriers a demand pull materializes products/variations by. */
	barcodeSelectorsFor?: (scopeId: string) => BarcodeSelectors | null;
	exactSkuLeg?: () => boolean;
	/** The scope's refund history walk checkpoint (#3340); absent means every history walk is full. */
	refundHistoryCheckpointFor?: (scopeId: string) => RefundHistoryCheckpointStore;
};

/** Rows a `search` requirement walks to when the declarer names no limit. */
const DEFAULT_SEARCH_LIMIT = 25;

/**
 * The coverage lane a `search` requirement walks into — the ONE place the key is spelled.
 *
 * Products/variations keys carry no limit (#1221: the walk pages to `limit` and stops on a
 * short page, so limit is not lane identity); customers keys do (`customers:search=…:limit=N`).
 * Handed out on the requirement handle so core can observe the lane's verdict without
 * constructing a key itself (CONTEXT.md: callers never construct lane keys). Null for a
 * requirement the walk would reject anyway (empty term, invalid limit, unsupported collection).
 */
export function searchLaneQueryKey(
	requirement: Pick<Extract<EngineRequirement, { kind: 'search' }>, 'collection' | 'term' | 'limit'>
): string | null {
	const term = (requirement.term ?? '').trim();
	const limit = requirement.limit ?? DEFAULT_SEARCH_LIMIT;
	if (
		term.length === 0 ||
		!Number.isSafeInteger(limit) ||
		limit <= 0 ||
		!['products', 'customers', 'variations'].includes(requirement.collection)
	) {
		return null;
	}
	let encodedTerm: string;
	try {
		encodedTerm = encodeURIComponent(term);
	} catch {
		return null;
	}
	return requirement.collection === 'customers'
		? `customers:search=${encodedTerm}:limit=${limit}`
		: `${requirement.collection}:search:${encodedTerm}`;
}

type InternalRequirement =
	| EngineRequirement
	| (EngineRequirementCommon & {
			kind: 'query';
			collection: 'orders' | 'products' | 'customers' | 'refunds';
			queryKey: string;
	  });

type QueuedRequirement = {
	requirement: InternalRequirement;
	priority: number;
	seq: number;
	subscribers: Set<RequirementSubscriber>;
	dedupeKey: string | null;
	predecessor?: QueuedRequirement;
	released: boolean;
	started: boolean;
	abortController: AbortController;
};

type RequirementSubscriber = {
	resolve: (outcome: CoverageOutcome) => void;
	reject: (error: unknown) => void;
	released: boolean;
};

/**
 * The drain arguments that genuinely differ between requirement kinds. Everything else a
 * drain tick needs — scope database, coverage, transport, owner id, abort signal, progress
 * observer, batch-size dial — is invariant across every seeded requirement and is supplied
 * once, by the runner.
 */
type RequirementDrainOverrides = Pick<
	Parameters<typeof runEngineSchedulerDrain>[0],
	| 'taskId'
	| 'referenceLanes'
	| 'refundHistory'
	| 'targetedOrders'
	| 'keepTaskIds'
	| 'maxRequestsPerTask'
	| 'refreshBrowseWindowKey'
	| 'nowMs'
>;

/**
 * One kind's seed: the result, plus any drain argument the seed itself decided (the shared
 * `nowMs` a reference refresh pins across BOTH halves of its tick, notably).
 */
type SeedTick = {
	seed: SeedPersistedSchedulerTasksResult;
	drain?: RequirementDrainOverrides;
};

/**
 * A seed→drain→verdict requirement as data — the whole per-kind variation surface of
 * `runSeedDrain`. The protocol itself (seed inside one guarded write, an active lane
 * releases instead of draining, a dropped write throws, a mid-drain ledger rebuild
 * releases, the verdict comes from `requirementDrainOutcome` over OUR task ids) is
 * invariant and lives in the runner, once.
 */
type SeedDrainRequirement = {
	/** Seed this kind's task(s) inside the guarded write. */
	seed: () => Promise<SeedTick>;
	/** Per-kind drain arguments, merged under whatever the seed returns. */
	drain?: RequirementDrainOverrides;
	/** Thrown when the scope moved mid-tick and the writes were dropped. */
	droppedMessage: string;
	/** Released when another owner already holds this lane (`skippedActive`). */
	activeReason: string;
	/**
	 * Only the reference lanes (#952) treat a COMPLETED lane inside the dedupe window as a
	 * short-circuit: they serve local without draining at all. Every other kind drains and
	 * lets `requirementDrainOutcome` fold `skippedCompleted` into its `freshReason`.
	 */
	dedupedReason?: string;
	fetchedReason: string;
	freshReason: string;
};

export type RequirePlane = {
	require(requirement: EngineRequirement): RequirementHandle;
	hasPendingWork(): boolean;
	/**
	 * The lane identity of the LAST products browse window a grid declared — the cashier's
	 * current effective catalog sort and filters, in the engine's own grammar.
	 *
	 * Paul's ruling, 2026-08-19: the idle catalog backfill must download products in the
	 * order the merchant/cashier actually cares about, not by id. "The store owner will set a
	 * default sort order and that should be the governing principle of which products come
	 * down first… and then if they change the sort order to created first, then that should
	 * be the order that the products are coming down."
	 *
	 * The maintenance lane runs inside the engine and has no view of UI state, but it does
	 * not need one: the grid ALREADY declares its effective sort and representable filters
	 * here on every render, and `require()` already derives the canonical window key from
	 * them. The merchant's default `pos-products` sort arrives the same way — it is what the
	 * grid mounts with — so no host settings port is involved.
	 *
	 * In memory, per scope, and last-write-wins: null until a products grid has declared in
	 * the active scope, and the POS grid and the Products screen overwrite each other there
	 * (the grid the cashier last had open is the one that governs). A caller must treat null
	 * as "use the default window".
	 */
	lastProductBrowseQueryKey(): string | null;
	/**
	 * Distinct declared, unreleased orders browse keys in the active scope, reference-counted
	 * per key. Like lastProductBrowseQueryKey, pre-ready declarations belong to the first
	 * active scope that reads them; later scope switches never carry them across.
	 */
	liveOrderBrowseQueryKeys(): readonly string[];
	refreshLiveOrderBrowseWindows(): Promise<void>;
	/**
	 * The customers sibling of {@link lastProductBrowseQueryKey} — the lane identity of the
	 * LAST customers browse window a grid declared, and therefore the sort the idle customer
	 * backfill walks (maintenance/customer-trickle.ts). Same ruling, same mechanism, same
	 * per-scope last-write-wins semantics; null means "use the default window".
	 */
	lastCustomerBrowseQueryKey(): string | null;
};

/**
 * Per-scope last-write-wins memory for a browse window's lane identity — the signal the idle
 * backfills read to walk the cashier's own ordering.
 *
 * A window can be DECLARED before the initial scope open settles (a grid mounted against a
 * cold engine), so a pre-ready declaration parks in `beforeReady` and is adopted by the first
 * scope that reads it. It is deliberately NOT carried across a later scope switch: another
 * store's grid ordering is not this store's.
 */
function createBrowseWindowKeyMemory(activeScope: () => string | null) {
	const byScope = new Map<string, string>();
	let beforeReady: string | null = null;
	return {
		record(key: string): void {
			const scopeId = activeScope();
			if (scopeId === null) beforeReady = key;
			else byScope.set(scopeId, key);
		},
		read(): string | null {
			const scopeId = activeScope();
			if (scopeId === null) return beforeReady;
			if (beforeReady !== null) {
				byScope.set(scopeId, beforeReady);
				beforeReady = null;
			}
			return byScope.get(scopeId) ?? null;
		},
	};
}

type RefreshRequirement = Extract<EngineRequirement, { kind: 'refresh' }>;

/**
 * A refresh with NO stated orderby (or one the wire enum rejects) returns null:
 * "no opinion", which preserves whatever lane already exists rather than
 * superseding it back to the default and restarting its walk. Only a stated,
 * enum-valid sort may re-point a lane.
 */
function referenceSortFor(
	requirement: RefreshRequirement,
	diagnostics?: SyncObserver
): ReferenceLaneDescriptor | null {
	if (requirement.orderby === undefined) return null;
	const order = requirement.order ?? 'asc';
	if (requirement.collection === 'coupons' && isCouponReferenceOrderby(requirement.orderby)) {
		return { orderby: requirement.orderby, order };
	}
	if (requirement.collection !== 'coupons' && isTermReferenceOrderby(requirement.orderby)) {
		return { orderby: requirement.orderby, order };
	}
	diagnostics?.({
		type: 'coverage.require.log',
		level: 'debug',
		collection: requirement.collection,
		message: `Ignored unsupported reference orderby "${requirement.orderby}"`,
	});
	return null;
}

export function createRequirePlane(deps: RequirePlaneDeps): RequirePlane {
	// #1134 item 2 (owner ruling 2026-08-14): the demand path stays UNCAPPED —
	// no request is ever delayed, queued, or dropped here — but a passive
	// detector counts every request this plane executes and raises a durable
	// alarm when the sustained volume exceeds what any legitimate burst
	// produces (a runaway declare/refetch loop, the #888 class).
	const floodDetector = createDemandFloodDetector({
		diagnostics: deps.diagnostics,
		...(deps.now !== undefined ? { now: deps.now } : {}),
	});
	const queue: QueuedRequirement[] = [];
	const activeByDedupeKey = new Map<string, QueuedRequirement>();
	/** See RequirePlane.lastProductBrowseQueryKey — the idle backfills' ordering signal. */
	const activeScope = () => deps.manager.activeScope;
	const productBrowseWindowKeys = createBrowseWindowKeyMemory(activeScope);
	const customerBrowseWindowKeys = createBrowseWindowKeyMemory(activeScope);
	type LiveOrderKey = {
		count: number;
		requirement: Extract<EngineRequirement, { kind: 'orders-browse' }>;
	};
	const liveOrderKeys = new Map<string | null, Map<string, LiveOrderKey>>();
	let beforeReadyOrders = { scopeId: null as string | null };
	// Demand-path reference refreshes dedupe ONLY against their own last pull
	// (#1302 round 2): the persisted task timestamp is shared with the idle
	// maintenance lane, and a maintenance completion landing shortly before a
	// picker open suppressed the open's pull — a record created in that gap
	// stayed invisible (field-confirmed within hours of the shared-window
	// attempt). In-memory and per scope+collection: a fresh app boot always
	// pulls on first open, remount churn within the window still costs nothing,
	// and maintenance completions never count.
	const lastDemandReferencePullMs = new Map<string, number>();
	// One scheduler owner per plane, carrying this runtime's boot id, so the next launch can tell
	// a claim this plane left behind when it was killed from a live owner's (#3500). Minted on the
	// first drain, not at construction: a read-only engine may open on a host without Web Crypto.
	let schedulerOwnerId: string | null = null;
	let seq = 0;
	// Four lanes, each one execution at a time. A typed search must not queue behind the
	// boot window or a refresh (live runs: >10 s with no search request on a slow host).
	// Searches stay serial among themselves, so a newer search still supersedes the older
	// one through release → abandonIfUnclaimed → abort (#1221). Running a search beside a
	// durable execution is allowed: the demand plane is uncapped by ruling (#1134 item 2).
	// A refund history refresh runs on its own lane so its walk holds neither a browse window nor a picker refresh (#3782).
	type Lane = 'search' | 'durable' | 'reference' | 'refunds';
	const running: Record<Lane, boolean> = {
		search: false,
		durable: false,
		reference: false,
		refunds: false,
	};
	const laneOf = (entry: QueuedRequirement): Lane => {
		if (entry.requirement.kind === 'search') return 'search';
		if (entry.requirement.kind === 'refresh' && entry.requirement.collection === 'refunds')
			return 'refunds';
		if (
			entry.requirement.kind === 'refresh' &&
			descriptorFor(entry.requirement.collection)?.shape === 'greedy-prunable'
		) {
			return 'reference';
		}
		return 'durable';
	};
	// Requirement stalls with no requirement completing in between, stamped on
	// coverage.require.stalled: the screen re-declares a stalled requirement, so
	// one stall is an attempt; repeated ones (storage that never settles, a walk
	// that never progresses) have no other row and must reach the merchant.
	// Replaced on every scope activation; each execution settles the instance it
	// started with, so a scope-A execution timing out after the switch to B
	// never counts toward B's streak. One per lane: a search completing must not
	// reset a durable lane's streak of stalls.
	const stallStreaks = {
		search: scopeBoundFailureStreak(deps.manager),
		durable: scopeBoundFailureStreak(deps.manager),
		reference: scopeBoundFailureStreak(deps.manager),
		refunds: scopeBoundFailureStreak(deps.manager),
	};
	const defaultSearchLimit = DEFAULT_SEARCH_LIMIT;
	const searchLimitOf = (requirement: InternalRequirement): number =>
		requirement.kind === 'search' ? (requirement.limit ?? defaultSearchLimit) : 0;
	// The limit is deliberately NOT part of the key (#1221): the walk pages to `limit` and
	// stops on a short page, so the limit is not wire-request identity — a queued entry
	// coalesces to the widest requested window, and a started entry absorbs any declaration
	// its walk already covers. Wider-than-started declarations queue a successor instead.
	// Invalid limits stay outside coalescing so every declaration keeps its own validation
	// outcome; force-refresh is part of identity because it must never inherit serve-local.
	const dedupeKeyOf = (requirement: InternalRequirement): string | null => {
		// Browse windows get the same rejoin-within-grace as searches: they are UI-declared
		// (re-declared on every render) and their queryKey IS the wire identity, so a grid
		// re-render while the boot window is in flight rejoins it instead of aborting it and
		// re-sending page=1. Kinds with no such key (targeted-records, refresh, refunds-by-
		// parent) keep the immediate abort: nothing could rejoin them within the grace.
		// The (scope, epoch) ticket guardWrite checks: a declaration after a store switch must
		// never join the previous scope's execution, whose writes that switch drops.
		const scope = `${deps.manager.activeScope}\u0000${deps.manager.epoch}`;
		if (requirement.kind === 'query') {
			return `${scope}\u0000query\u0000${requirement.collection}\u0000${requirement.queryKey}\u0000${requirement.forceRefresh ? 'force' : 'normal'}`;
		}
		if (requirement.kind !== 'search') return null;
		const limit = searchLimitOf(requirement);
		if (!Number.isSafeInteger(limit) || limit <= 0) return null;
		return `${scope}\u0000${requirement.collection}\u0000${(requirement.term ?? '').trim()}\u0000${requirement.forceRefresh ? 'force' : 'normal'}`;
	};
	const forgetDedupeKey = (item: QueuedRequirement): void => {
		if (item.dedupeKey && activeByDedupeKey.get(item.dedupeKey) === item) {
			activeByDedupeKey.delete(item.dedupeKey);
		}
	};
	const abandon = (entry: QueuedRequirement): void => {
		entry.released = true;
		forgetDedupeKey(entry);
		entry.abortController.abort(
			new DOMException('Requirement released during drain', 'AbortError')
		);
		if (
			entry.predecessor &&
			!entry.predecessor.released &&
			entry.predecessor.subscribers.size === 0
		) {
			abandon(entry.predecessor);
		}
	};
	/**
	 * The deferred half of `release()` for dedupeable entries (#1221). By the time this
	 * microtask runs, a same-tick redeclare (React releases the old handles and redeclares
	 * in one synchronous effect pass) has either rejoined the entry — keep it — or queued a
	 * wider successor behind it — let the in-flight walk finish, because its pages record
	 * the coverage lane the successor's serve-local gate reads first, and aborting it is
	 * exactly the abort-and-refetch churn this exists to prevent.
	 */
	const abandonIfUnclaimed = (entry: QueuedRequirement): void => {
		if (entry.released || entry.subscribers.size > 0) return;
		if (
			entry.started &&
			entry.dedupeKey !== null &&
			activeByDedupeKey.get(entry.dedupeKey) !== entry
		) {
			return;
		}
		abandon(entry);
	};
	const progressObserver = (requirement: InternalRequirement, onActivity?: () => void) => {
		let documents = 0;
		let requests = 0;
		return (progress: { collection: string; documents: number; requests: number }): void => {
			onActivity?.();
			deps.diagnostics({
				type: 'queue.drain.progress',
				level: 'info',
				collection: progress.collection,
				fields: {
					requirementId: requirement.id,
					documents: progress.documents - documents,
					requests: progress.requests - requests,
				},
			});
			documents = progress.documents;
			requests = progress.requests;
		};
	};

	const descriptorFor = (collection: SyncCollectionName) =>
		COLLECTION_DESCRIPTORS.find((d) => d.collection === collection);

	const emptyDrainResult = emptyPersistedSchedulerTaskRunnerResult;
	const emptySeedResult = emptySeedPersistedSchedulerTasksResult;

	/**
	 * Task outcomes that mean "another owner took this row mid-flight" rather than "this work
	 * failed". They release the declarer instead of rejecting it.
	 */
	const LOST_TASK_OUTCOMES = new Set<PersistedSchedulerTaskOutcomeKind>([
		'claim-lost',
		'completion-lost',
		'failure-lost',
		'renewal-lost',
	]);

	/**
	 * Turn a drain tick into THIS requirement's outcome.
	 *
	 * A drain runs every runnable task, so its scalar counters describe the tick. Reading them
	 * as if they described one declarer's work meant an unrelated collection's failure rejected
	 * a browse that had actually succeeded, and an unrelated lost claim reported it released.
	 * The seed tells us which task ids are ours; the drain now reports per task; we read only
	 * our own rows.
	 *
	 * `documents`/`requests` are likewise summed over OUR tasks, so a requirement no longer
	 * reports another lane's transfer as its own.
	 */
	const requirementDrainOutcome = (input: {
		drain: PersistedSchedulerTaskRunnerResult;
		seed: SeedPersistedSchedulerTasksResult;
		fetchedReason: string;
		freshReason: string;
	}): CoverageOutcome => {
		const owned = new Set(input.seed.taskIds);
		const mine = input.drain.tasks.filter((outcome) => owned.has(outcome.taskId));
		const failed = mine.filter((outcome) => outcome.kind === 'failed');
		if (failed.length > 0) {
			// Keep the cause: when every failed task died on a request the transport
			// already reported, the requirement error carries that status so the log
			// does not report the same incident as a local failure.
			const reported = failed.every((outcome) => isReportedRequestStatus(outcome.requestStatus));
			throw Object.assign(new Error(`require: scheduler drain failed ${failed.length} task(s)`), {
				...(reported ? { status: failed[0]!.requestStatus } : {}),
			});
		}
		const documents = mine.reduce((total, outcome) => total + outcome.documents, 0);
		const requests = mine.reduce((total, outcome) => total + outcome.requests, 0);
		if (mine.some((outcome) => LOST_TASK_OUTCOMES.has(outcome.kind))) {
			return {
				action: 'released',
				missingRecordIds: [],
				reason: 'claim lost to another owner',
				documents,
				requests,
			};
		}
		if (mine.length === 0) {
			// Our task was never scanned, so it was not RUNNABLE this tick. That covers several
			// states — completed inside its seed's dedupe window, failed and still inside its
			// retry backoff, claimed by another owner between our seed and our drain, or (the
			// pathological case) a persisted row no registered fetcher supports.
			//
			// All of them mean the same thing to the declarer: nothing of ours ran, so serve what
			// is already local. `released` would be wrong here — a UI binding re-declares on
			// every render, and a row that is never runnable (a stale unsupported task, or one
			// parked in a long backoff) would keep answering "not met" forever and hold readiness
			// barriers open. The old aggregate code effectively served local too; it just
			// mislabelled it `fetched` and claimed a fetch that never happened.
			return {
				action: 'serve-local',
				missingRecordIds: [],
				reason:
					input.seed.skippedCompleted > 0 ? input.freshReason : 'no task of ours ran this tick',
				documents: 0,
				requests: 0,
			};
		}
		return {
			action: 'fetched',
			missingRecordIds: [],
			reason: input.fetchedReason,
			documents,
			requests,
		};
	};

	const releasedOutcome = (): CoverageOutcome => ({
		action: 'released',
		missingRecordIds: [],
		reason: 'released during drain',
	});

	/**
	 * The stall watchdog fired: this execution's await never settled, or its walk stopped
	 * making progress (see REQUIRE_STALL_TIMEOUT_MS for the run this is anchored to). Abort
	 * the entry, tell the declarers, and record whichever way the abandoned promise
	 * eventually settles — without ever letting it speak for the requirement again (its
	 * subscribers are settled here, and settling is one-shot).
	 */
	const abandonStalledExecution = (
		entry: QueuedRequirement,
		startedAt: number,
		executionStreak: FailureStreak,
		execution: Promise<CoverageOutcome>
	): void => {
		const durationMs = Date.now() - startedAt;
		entry.abortController.abort(new DOMException('Requirement stalled during drain', 'AbortError'));
		// The same terminal state abandon() establishes: a later release() on a
		// surviving handle must find the entry already abandoned rather than
		// re-running abandonment (or cascading it to a predecessor).
		entry.released = true;
		const consecutiveStalls = executionStreak.fail();
		deps.diagnostics({
			type: 'coverage.require.stalled',
			level: 'warn',
			collection: entry.requirement.collection,
			message: `require: stalled after ${durationMs}ms with no progress`,
			fields: {
				requirementId: entry.requirement.id,
				kind: entry.requirement.kind,
				durationMs,
				consecutiveStalls,
			},
		});
		const stallError = new Error(`require: stalled after ${durationMs}ms with no progress`);
		for (const subscriber of entry.subscribers) {
			if (!subscriber.released) subscriber.reject(stallError);
		}
		// A stall can be transient (a storage promise that settles minutes later): record
		// which way the abandoned execution eventually went, so an artifact can tell a
		// permanent hang (no stall-settled line) from a slow settle.
		const settled = (action: string) =>
			deps.diagnostics({
				type: 'coverage.require.stall-settled',
				level: 'debug',
				collection: entry.requirement.collection,
				fields: {
					requirementId: entry.requirement.id,
					kind: entry.requirement.kind,
					action,
					durationMs: Date.now() - startedAt,
				},
			});
		void execution.then(
			(outcome) => settled(outcome.action),
			() => settled('error')
		);
	};

	async function missingRemoteIds(
		db: RxDatabase,
		d: { collection: SyncCollectionName; wooIdField: 'remoteId' },
		remoteIds: RemoteId[]
	): Promise<RemoteId[]> {
		const collection = db.collections[d.collection] as RxCollection;
		const docs = await collection
			.find({ selector: { remoteKey: { $in: remoteIds } } as never })
			.exec();
		const present = new Set(
			docs
				.map((doc) => remoteIdOrNull((doc.toJSON() as Record<string, unknown>)[d.wooIdField]))
				.filter((remoteId): remoteId is RemoteId => remoteId !== null)
		);
		return remoteIds.filter((id) => !present.has(id));
	}

	async function executeOne(
		item: QueuedRequirement,
		bound: ScopeBound,
		onProgressActivity?: () => void
	): Promise<CoverageOutcome> {
		return (async () => {
			const database = deps.databaseFor(bound.scopeId);
			if (!database) throw new Error('require: scope database not open');
			const coverage = deps.coverageFor(bound.scopeId);
			if (!coverage) throw new Error('require: local coverage not open');
			const descriptor = descriptorFor(item.requirement.collection);
			if (!descriptor)
				throw new Error(`require: unknown collection "${item.requirement.collection}"`);
			// Combine the requirement and scheduler-ticket signals below bindFetch,
			// then absorb helper-provided signals above it. Passing init.signal to a
			// scope-bound fetcher forces AbortSignal.any, which Hermes lacks.
			const requirementFetcher: Fetcher = async (url, init) => {
				// EVERY demand-path request funnels through this fetcher (targeted
				// pulls, refreshes, searches, and scheduler drains all bind it), so
				// this is THE counting seam. Count-then-proceed: detection only.
				floodDetector.countRequest(bound.scopeId);
				const ticketSignal = init?.signal;
				const combined = new AbortController();
				const abort = () => combined.abort();
				if (ticketSignal?.aborted || item.abortController.signal.aborted) abort();
				else {
					ticketSignal?.addEventListener('abort', abort, { once: true });
					item.abortController.signal.addEventListener('abort', abort, { once: true });
				}
				try {
					return await (deps.fetcher as Fetcher)(url, { ...init, signal: combined.signal });
				} finally {
					ticketSignal?.removeEventListener('abort', abort);
					item.abortController.signal.removeEventListener('abort', abort);
					// Every settled demand-path request is progress to the pump's stall
					// watchdog — this seam covers the branches with no drain-progress
					// events (pullTargetedByIds chunks, refreshCollection pages), so a
					// large-but-moving pull is never mistaken for a stall.
					onProgressActivity?.();
				}
			};
			const rawBoundFetch = bound.bindFetch(requirementFetcher);
			const boundFetch: Fetcher = (url, init) => {
				const { signal: _absorbed, ...rest } = (init ?? {}) as { signal?: AbortSignal } & Record<
					string,
					unknown
				>;
				return rawBoundFetch(url, rest as never);
			};
			// A reader, not a snapshot: a demand drain walks many pages and the
			// change-signal lane can publish a new carrier mid-walk (see
			// barcode-selectors). `ctx` takes the VALUE — its projections run
			// synchronously per chunk — so it re-reads at each use below.
			const barcodeSelectors: BarcodeSelectorsReader | undefined =
				deps.barcodeSelectorsFor === undefined
					? undefined
					: () => deps.barcodeSelectorsFor!(bound.scopeId) ?? undefined;
			const ctx = {
				database,
				fetch: boundFetch,
				syncBaseUrl: deps.syncBaseUrl,
				persistState: async () => undefined,
				log: (line: string) =>
					deps.diagnostics({ type: 'coverage.require.log', level: 'debug', message: line }),
				observe: deps.diagnostics,
				...(deps.pullBatchSize !== undefined ? { pullBatchSize: deps.pullBatchSize } : {}),
				...(barcodeSelectors !== undefined ? { barcodeSelectors } : {}),
			};

			// The ONE site that asserts the scope database into the scheduler's structural shape.
			// Both describe the same object; reconciling their types is the cycle this file
			// deliberately does not enter, so the assertion is made once and named.
			const schedulerDb = database as unknown as SchedulerDrainDatabase;
			const schedulerFetcher = boundFetch as never;

			/** One drain tick carrying the require-plane's invariant arguments. */
			const drainScheduler = (overrides: RequirementDrainOverrides = {}) =>
				runEngineSchedulerDrain({
					scope: { storeId: deps.storeIdFor?.(bound.scopeId) },
					db: schedulerDb,
					coverage,
					baseUrl: deps.syncBaseUrl,
					ownerId: (schedulerOwnerId ??= mintSchedulerOwnerId('require-plane', webCryptoUuid)),
					...(barcodeSelectors !== undefined ? { barcodeSelectors } : {}),
					...(deps.exactSkuLeg !== undefined ? { exactSkuLeg: deps.exactSkuLeg } : {}),
					...(deps.refundHistoryCheckpointFor !== undefined
						? { refundHistoryCheckpoint: deps.refundHistoryCheckpointFor(bound.scopeId) }
						: {}),
					fetcher: schedulerFetcher,
					diagnostics: deps.diagnostics,
					...(deps.pullBatchSize !== undefined ? { pullBatchSize: deps.pullBatchSize } : {}),
					...(deps.censusFreshForMs !== undefined
						? { censusFreshForMs: deps.censusFreshForMs }
						: {}),
					// Snapshot for the tick's fixed decisions; the live function so in-fetch
					// lease heartbeats track an injected clock instead of rewriting the
					// snapshot's claimedUntilMs forever (#1175 review P2).
					...(deps.now !== undefined ? { nowMs: deps.now(), now: deps.now } : {}),
					signal: item.abortController.signal,
					onProgress: progressObserver(item.requirement, onProgressActivity),
					referenceLanes: 'exclude',
					refundHistory: 'exclude',
					targetedOrders: 'exclude',
					...overrides,
				});

			/**
			 * Seed → drain → verdict, once, for every requirement kind that runs on the durable
			 * scheduler (the two browse windows, the orders query, the full order refresh, the
			 * on-demand reference lanes). Each of those used to re-implement this protocol inline,
			 * which is how the #956 invariant below came to be written five times — and how a branch
			 * could quietly be written a sixth time without it.
			 *
			 * The order of the verdicts is itself the contract:
			 *  1. a dropped guarded write means the scope moved mid-tick — nothing is trustworthy;
			 *  2. an ACTIVE lane means another owner is mid-pull — release, do not report met;
			 *  3. a COMPLETED lane inside the dedupe window (reference lanes only) is genuinely
			 *     fresh — serve local without draining;
			 *  4. a ledger rebuild (#956) aborted the tick — nothing was claimed and nothing was
			 *     fetched, so release rather than report the requirement met;
			 *  5. only then is the drain readable, and only through OUR seeded task ids.
			 */
			const runSeedDrain = async (spec: SeedDrainRequirement): Promise<CoverageOutcome> => {
				let drainResult = emptyDrainResult();
				let seedOutcome = emptySeedResult();
				let skippedActive = false;
				let deduped = false;
				const applied = await bound.guardWrite(async () => {
					const tick = await spec.seed();
					seedOutcome = tick.seed;
					// `skippedActive` and `skippedCompleted` are NOT the same answer. An active lane
					// means another owner is mid-pull, which releases this caller. Only a completed
					// lane inside a dedupe window is a genuine "your data is already fresh".
					if (tick.seed.skippedActive > 0) {
						skippedActive = true;
						return;
					}
					if (spec.dedupedReason !== undefined && tick.seed.skippedCompleted > 0) {
						deduped = true;
						return;
					}
					drainResult = await drainScheduler({ ...spec.drain, ...tick.drain });
				});
				if (applied === 'dropped') throw new Error(spec.droppedMessage);
				if (skippedActive)
					return {
						action: 'released',
						missingRecordIds: [],
						reason: spec.activeReason,
					};
				if (deduped && spec.dedupedReason !== undefined) {
					return {
						action: 'serve-local',
						missingRecordIds: [],
						reason: spec.dedupedReason,
						documents: 0,
						requests: 0,
					};
				}
				// #956: a derivable-ledger rebuild aborted the tick — nothing was claimed and
				// nothing was fetched, so release instead of reporting the requirement met.
				if (drainResult.ledgerRebuilt)
					return {
						action: 'released',
						missingRecordIds: [],
						reason: 'local sync bookkeeping was rebuilt mid-drain',
					};
				return requirementDrainOutcome({
					drain: drainResult,
					seed: seedOutcome,
					fetchedReason: spec.fetchedReason,
					freshReason: spec.freshReason,
				});
			};

			if (
				item.requirement.collection === 'refunds' &&
				(item.requirement.kind === 'refresh' || item.requirement.kind === 'refunds-by-parent')
			) {
				const requirement = item.requirement;
				return runSeedDrain({
					seed: async () => {
						const input = {
							database,
							nowMs: deps.now?.() ?? Date.now(),
							completedDedupeForMs: requirement.forceRefresh
								? 0
								: REFERENCE_DEMAND_REFRESH_DEDUPE_MS,
						};
						const seed = await (requirement.kind === 'refunds-by-parent'
							? seedRefundParentLane({ ...input, parentRemoteId: requirement.parentRemoteId })
							: seedRefundWindowLane(input));
						return { seed, drain: { taskId: seed.taskIds[0], nowMs: input.nowMs } };
					},
					droppedMessage: 'require: scope moved mid-refund refresh (writes dropped)',
					activeReason: 'refund refresh already in progress',
					dedupedReason: 'refund lane refreshed within the dedupe window',
					fetchedReason: 'drained refund refresh',
					freshReason: 'refund lane refreshed within the dedupe window',
				});
			}

			if (item.requirement.collection === 'refunds' && item.requirement.kind === 'query') {
				const requirement = item.requirement;
				const descriptor = parseRefundBrowserSchedulerDescriptor(requirement.queryKey);
				if (!descriptor)
					throw new Error(`require: unsupported refund query ${requirement.queryKey}`);
				return runSeedDrain({
					seed: async () => ({
						seed: await seedRefundBrowseSchedulerTask({
							descriptor,
							database,
							nowMs: deps.now?.() ?? Date.now(),
							completedDedupeForMs: requirement.forceRefresh ? 0 : undefined,
						}),
					}),
					...(requirement.forceRefresh
						? { drain: { refreshBrowseWindowKey: requirement.queryKey } }
						: {}),
					droppedMessage: 'require: scope moved mid-refund query (writes dropped)',
					activeReason: 'refund query refresh already in progress',
					fetchedReason: `drained refund query ${requirement.queryKey}`,
					freshReason: 'refund query refreshed within the dedupe window',
				});
			}

			if (item.requirement.collection === 'orders' && item.requirement.kind === 'query') {
				// Captured here: the guardWrite closure below loses this narrowing.
				const browseQueryKey = item.requirement.queryKey;
				const decision = parseOrderBrowserSchedulerDescriptor(item.requirement.queryKey ?? '');
				if (!decision || 'skipReason' in decision) {
					throw new Error(
						`require: unsupported order query (${decision?.skipReason ?? 'missing queryKey'})`
					);
				}
				return runSeedDrain({
					seed: async () => ({
						seed: await seedOrderFilterSchedulerTask({
							...decision.descriptor,
							completedDedupeForMs: item.requirement.forceRefresh ? 0 : undefined,
							database: database,
						}),
					}),
					// An explicit user sync must re-walk THIS window from page 1; without it the
					// scroll continuation (#948/#957) would serve it straight back from coverage.
					// Scoped to the one lane key so a drain's other queued windows keep theirs.
					...(item.requirement.forceRefresh
						? { drain: { refreshBrowseWindowKey: browseQueryKey } }
						: {}),
					droppedMessage: 'require: scope moved mid-query (writes dropped)',
					activeReason: 'order query refresh already in progress',
					fetchedReason: `drained order query ${decision.descriptor.queryKey}`,
					freshReason: 'order query refreshed within the dedupe window',
				});
			}

			if (item.requirement.collection === 'products' && item.requirement.kind === 'query') {
				// The products BROWSE WINDOW (ADR 0027 §2, #909). Same durable shape as the
				// orders query above: seed the windowed task, drain it. This is what makes the
				// grid's own limit and sort reach the wire — before it existed, an empty-selector
				// products browse declared no demand at all, so infinite scroll past the cold
				// 100-row seed fetched nothing and a sort change re-sorted the wrong local slice.
				// Captured here: the guardWrite closure below loses this narrowing.
				const browseQueryKey = item.requirement.queryKey;
				const browseWindow = parseProductBrowseWindowDescriptor(item.requirement.queryKey ?? '');
				if (!browseWindow) {
					throw new Error(
						`require: unsupported product query (${item.requirement.queryKey ?? 'missing queryKey'})`
					);
				}
				return runSeedDrain({
					seed: async () => ({
						seed: await seedProductBrowseWindowSchedulerTask({
							// Spread the WHOLE descriptor, as the orders branch above does. Cherry-picking
							// limit/orderby/order silently dropped every filter dimension: the seeder then
							// rebuilt an UNFILTERED key, so filtered demand could never reach the wire and
							// its coverage lane collided with the unfiltered window's.
							...browseWindow,
							priority: item.priority,
							...(item.requirement.forceRefresh ? { completedDedupeForMs: 0 } : {}),
							database: database,
						}),
					}),
					// An explicit user sync must re-walk THIS window from page 1; without it the
					// scroll continuation (#948/#957) would serve it straight back from coverage.
					// Scoped to the one lane key so a drain's other queued windows keep theirs.
					...(item.requirement.forceRefresh
						? { drain: { refreshBrowseWindowKey: browseQueryKey } }
						: {}),
					droppedMessage: 'require: scope moved mid-query (writes dropped)',
					activeReason: 'product browse window already in progress',
					fetchedReason: `drained product browse window ${item.requirement.queryKey}`,
					freshReason: 'product browse window refreshed within the dedupe window',
				});
			}

			if (item.requirement.collection === 'customers' && item.requirement.kind === 'query') {
				// The customers BROWSE WINDOW (#951) — same durable shape as the products window
				// above. This is what makes a SORTED customers grid reach the wire: before it
				// existed, a customers browse declared no demand at all, so sorting by anything
				// re-ordered whichever residents the idle trickle happened to have walked to.
				const browseQueryKey = item.requirement.queryKey ?? '';
				const browseWindow = parseCustomerBrowseWindowDescriptor(browseQueryKey);
				if (!browseWindow) {
					throw new Error(
						`require: unsupported customer query (${item.requirement.queryKey ?? 'missing queryKey'})`
					);
				}
				return runSeedDrain({
					seed: async () => ({
						seed: await seedCustomerBrowseWindowSchedulerTask({
							...browseWindow,
							priority: item.priority,
							...(item.requirement.forceRefresh ? { completedDedupeForMs: 0 } : {}),
							database: database,
						}),
					}),
					// Work ISOLATION, orthogonal to outcome purity: the customers browse drains
					// only its own row, so a foreground grid never drags an unrelated lane onto
					// the wire. Per-task outcomes make the VERDICT correct for every lane; this
					// keeps the customers path from doing other lanes' work at all. The other
					// sites still drain opportunistically — generalizing this is a separate
					// throughput decision, not a correctness one.
					drain: { taskId: `${browseQueryKey}:windowed` },
					droppedMessage: 'require: scope moved mid-query (writes dropped)',
					activeReason: 'customer browse window already in progress',
					fetchedReason: `drained customer browse window ${item.requirement.queryKey}`,
					freshReason: 'customer browse window refreshed within the dedupe window',
				});
			}

			if (item.requirement.collection === 'orders' && item.requirement.kind === 'refresh') {
				const refreshRequirement = item.requirement;
				return runSeedDrain({
					seed: async () => ({
						seed: await seedOrderSchedulerTasks({
							perPage: refreshRequirement.limit ?? 250,
							priority: item.priority,
							completedDedupeForMs: item.requirement.forceRefresh ? 0 : undefined,
							database: database,
						}),
					}),
					// The explicit full refresh runs its tasks to completion instead of taking the
					// bounded per-task request budget a background drain keeps.
					drain: { maxRequestsPerTask: Number.POSITIVE_INFINITY },
					droppedMessage: 'require: scope moved mid-refresh (writes dropped)',
					activeReason: 'full order refresh already in progress',
					fetchedReason: 'drained full order refresh',
					freshReason: 'order refresh completed within the dedupe window',
				});
			}

			// On-demand reference pull (#952). Categories/tags/brands/coupons are no longer
			// seeded at boot; the mounted picker/screen/cart binding that needs one declares a
			// `refresh` and the greedy lane runs HERE, at open. The short
			// `REFERENCE_DEMAND_REFRESH_DEDUPE_MS` collapses remount churn into one pull
			// while guaranteeing a deliberate open revalidates — the idle lane's 4-minute
			// `REFERENCE_REFRESH_DEDUPE_MS` must never suppress a picker open (#1302).
			if (item.requirement.kind === 'refresh' && descriptor.shape === 'greedy-prunable') {
				const demandNowMs = deps.now?.() ?? Date.now();
				const sort = referenceSortFor(item.requirement, deps.diagnostics);
				// A sortless demand dedupes under the default spelling — the same key a
				// default-sorted demand uses, which is exactly today's per-collection window.
				const demandKey = `${bound.scopeId}\u0000${
					sort
						? referenceLaneQueryKey(descriptor.collection, sort)
						: referenceLaneQueryKey(descriptor.collection)
				}`;
				const lastOwnPull = lastDemandReferencePullMs.get(demandKey);
				if (
					!item.requirement.forceRefresh &&
					lastOwnPull !== undefined &&
					demandNowMs - lastOwnPull < REFERENCE_DEMAND_REFRESH_DEDUPE_MS
				) {
					return {
						action: 'serve-local',
						missingRecordIds: [],
						reason: `${descriptor.collection} refreshed by demand within the dedupe window`,
						requests: 0,
						documents: 0,
					};
				}
				const outcome = await runSeedDrain({
					seed: async () => {
						// One clock reading for BOTH halves of the tick: the dedupe window the seed
						// measures and the runnability the drain measures must agree.
						const nowMs = deps.now?.();
						return {
							// completedDedupeForMs 0: the persisted task timestamp is shared with
							// the idle maintenance lane and must never answer for a demand open —
							// the in-memory own-window check above is the only demand dedupe.
							seed: await seedReferenceLanes({
								collections: [descriptor.collection],
								...(sort ? { sorts: { [descriptor.collection]: sort } } : {}),
								completedDedupeForMs: 0,
								database: database,
								...(nowMs !== undefined ? { nowMs } : {}),
							}),
							drain: {
								referenceLanes: 'only',
								...(nowMs !== undefined ? { nowMs } : {}),
							},
						};
					},
					droppedMessage: 'require: scope moved mid-refresh (writes dropped)',
					activeReason: `${descriptor.collection} refresh already in progress`,
					dedupedReason: `${descriptor.collection} refreshed within the dedupe window`,
					fetchedReason: `drained ${descriptor.collection} refresh`,
					freshReason: `${descriptor.collection} refreshed within the dedupe window`,
				});
				if (outcome.action === 'fetched') {
					lastDemandReferencePullMs.set(demandKey, deps.now?.() ?? Date.now());
				}
				return outcome;
			}

			if (item.requirement.kind === 'search') {
				// Products/customers/variations search is UI-anchored (#473): construct the same FetchTask shape
				// in memory and invoke only its registered fetcher. It never enters durable scheduler
				// state, so a periodic drain cannot reclaim it after the declarers release it.
				const searchCollection = item.requirement.collection;
				if (!['products', 'customers', 'variations'].includes(searchCollection)) {
					throw new Error(
						`require: 'search' supports products/customers/variations; "${searchCollection}" is unsupported`
					);
				}
				const term = (item.requirement.term ?? '').trim();
				if (term.length === 0) {
					throw new Error("require: 'search' needs a non-empty term");
				}
				const limit = item.requirement.limit ?? defaultSearchLimit;
				if (!Number.isSafeInteger(limit) || limit <= 0) {
					throw new Error("require: 'search' limit must be a positive integer");
				}
				const encodedTerm = encodeURIComponent(term);
				const queryKey = searchLaneQueryKey(item.requirement)!;
				if (!item.requirement.forceRefresh) {
					const lane = await coverage.readLane(searchCollection, queryKey);
					const equivalentCustomerLanes =
						searchCollection === 'customers' && !(lane?.complete && lane.fresh)
							? await Promise.all(
									(await coverage.listLanes(searchCollection))
										.filter(
											(candidate) =>
												candidate.complete &&
												candidate.queryKey !== queryKey &&
												candidate.queryKey.startsWith(`customers:search=${encodedTerm}:limit=`)
										)
										.map((candidate) => coverage.readLane(searchCollection, candidate.queryKey))
								)
							: [];
					if (
						(lane?.fresh && (lane.complete || lane.expectedRecordIds.length >= limit)) ||
						equivalentCustomerLanes.some((candidate) => candidate?.complete && candidate.fresh)
					) {
						return {
							action: 'serve-local',
							missingRecordIds: [],
							reason: `${searchCollection} search fetched within the coverage window`,
							documents: 0,
							requests: 0,
						};
					}
					if (searchCollection === 'products') {
						const now = deps.now ?? Date.now;
						const [entry] = await withLedgerRecovery({
							database,
							trigger: 'query-total',
							create: () => new RxQueryTotalCacheRepository(database as never),
						}).readForQueryKeys([censusQueryKey('products')]);
						if (
							entry &&
							entry.freshUntilMs > now() &&
							entry.updatedAtMs >= (deps.catalogCensusTrustedAfterMs ?? Number.NEGATIVE_INFINITY) &&
							(await database.collections.products.count().exec()) >= entry.totalMatchingRecords
						) {
							return {
								action: 'serve-local',
								missingRecordIds: [],
								reason: 'products catalogue is fully resident locally',
							};
						}
					} else if (
						searchCollection === 'customers' &&
						(await deps.customerSearchCatalogComplete?.())
					) {
						return {
							action: 'serve-local',
							missingRecordIds: [],
							reason: 'customers catalogue is fully resident locally',
						};
					}
				}
				const task: FetchTask = {
					id: `${queryKey}:windowed`,
					requirementId: item.requirement.id,
					collection: searchCollection,
					queryKey,
					limit,
					priority: item.priority,
					mode: 'windowed',
					...(item.requirement.forceRefresh ? { forceRefresh: true } : {}),
				};
				let result: Awaited<ReturnType<typeof runEngineSchedulerTask>> | undefined;
				const applied = await bound.guardWrite(async () => {
					result = await runEngineSchedulerTask({
						db: schedulerDb,
						coverage,
						baseUrl: deps.syncBaseUrl,
						fetcher: schedulerFetcher,
						...(deps.pullBatchSize !== undefined ? { pullBatchSize: deps.pullBatchSize } : {}),
						signal: item.abortController.signal,
						task,
						onProgress: progressObserver(item.requirement, onProgressActivity),
						...(barcodeSelectors !== undefined ? { barcodeSelectors } : {}),
						...(deps.exactSkuLeg !== undefined ? { exactSkuLeg: deps.exactSkuLeg } : {}),
					});
				});
				if (applied === 'dropped')
					throw new Error('require: scope moved mid-search (writes dropped)');
				if (item.abortController.signal.aborted) return releasedOutcome();
				if (!result) throw new Error('require: search completed without a fetch result');
				return {
					action: 'fetched',
					missingRecordIds: [],
					reason: `fetched ${searchCollection} search`,
					documents: result.documentCount,
					requests: result.requestCount,
				};
			}

			if (
				item.requirement.kind === 'targeted-records' &&
				item.requirement.collection === 'orders'
			) {
				// Orders: the DURABLE path — a persisted targeted task the
				// scheduler drain completes, so a crash mid-fetch never loses the
				// requirement (the drain lane finishes it later). Presence gate first.
				//
				// This one does NOT go through `runSeedDrain`: presence requests use RESIDENCY;
				// forced refreshes require owned completions. It re-checks after every tick,
				// waits out another owner's active claim with a bounded backoff instead of
				// releasing on it, and reports the ids it pulled. Forced requests share the
				// drain outcome classifier, but keep this residency/active-wait loop.
				const remoteIds = item.requirement.remoteIds ?? [];
				if (remoteIds.length === 0) {
					throw new Error("require: 'targeted-records' needs remoteIds");
				}
				const orderWooIdLookup = {
					collection: 'orders' as const,
					wooIdField: 'remoteId' as const,
				};
				const missing = item.requirement.forceRefresh
					? remoteIds
					: await missingRemoteIds(database, orderWooIdLookup, remoteIds);
				if (missing.length === 0) {
					return {
						action: 'serve-local' as const,
						missingRecordIds: [],
						reason: 'every required record is resident',
					};
				}
				const now = deps.now ?? Date.now;
				const activeOrderDeadlineMs = now() + ACTIVE_ORDER_WAIT_TIMEOUT_MS;
				const remainingActiveOrderWaitMs = (remainingCount: number): number => {
					const waitMs = activeOrderDeadlineMs - now();
					if (waitMs <= 0) {
						throw new Error(
							`require: timed out waiting for an active order task after ${ACTIVE_ORDER_WAIT_TIMEOUT_MS}ms; ${remainingCount} required order(s) remain absent`
						);
					}
					return waitMs;
				};
				const appliedRecordIds: string[] = [];
				let remaining = missing;
				let activeOrderWaitStep = 0;
				const activeOrderWaitStepsMs = [50, 250, 1_000] as const;
				while (remaining.length > 0) {
					if (item.abortController.signal.aborted) return releasedOutcome();
					remainingActiveOrderWaitMs(remaining.length);
					let skippedActive = 0;
					let failed = 0;
					let refreshOutcome: CoverageOutcome | undefined;
					let refreshPending = false;
					const applied = await bound.guardWrite(async () => {
						const nowMs = now();
						const seedResult = await seedTargetedOrderSchedulerTask({
							wakeFailed: item.requirement.forceRefresh,
							remoteIds: remaining,
							priority: item.priority,
							completedDedupeForMs: 0,
							nowMs,
							database: database,
						});
						skippedActive = seedResult.skippedActive;
						const ownedTaskIds = new Set(seedResult.taskIds);
						const drainResult = await withOrderReadopt(
							database,
							item.requirement.readopt ? remaining : [],
							// A targeted walk drains every runnable orders:ids: task, including
							// any left behind by an earlier walk that was released. A readopt walk
							// (a cashier waits on it after every money command, #4052) drains only
							// its own seeds, at any priority, and write-path repulls (>= 1000).
							() =>
								drainScheduler(
									item.requirement.readopt || item.requirement.ownTasksOnly
										? { nowMs, targetedOrders: 'exclude', keepTaskIds: seedResult.taskIds }
										: { nowMs, targetedOrders: undefined }
								)
						);
						appliedRecordIds.push(
							...drainResult.tasks
								.filter((task) => ownedTaskIds.has(task.taskId) && task.kind === 'succeeded')
								.flatMap((task) => task.appliedRecordIds ?? [])
						);
						// Only OUR targeted tasks count: an unrelated collection failing in the same
						// tick must not abort a pull whose own tasks are fine.
						failed = drainResult.tasks.filter(
							(outcome) => ownedTaskIds.has(outcome.taskId) && outcome.kind === 'failed'
						).length;
						if (item.requirement.forceRefresh && failed === 0) {
							refreshOutcome = drainResult.ledgerRebuilt
								? {
										action: 'released',
										missingRecordIds: [],
										reason: 'local sync bookkeeping was rebuilt mid-drain',
									}
								: requirementDrainOutcome({
										drain: drainResult,
										seed: seedResult,
										fetchedReason: 'orders refreshed',
										freshReason: 'orders already fresh',
									});
							refreshPending = !seedResult.taskIds.every((id) =>
								drainResult.tasks.some((task) => task.taskId === id && task.kind === 'succeeded')
							);
						}
					});
					if (applied === 'dropped') {
						throw new Error('require: scope moved mid-pull — writes dropped');
					}
					if (item.abortController.signal.aborted) return releasedOutcome();
					const absent = await missingRemoteIds(database, orderWooIdLookup, remaining);
					if (item.requirement.forceRefresh && failed > 0) {
						throw new Error(
							`require: forced refresh failed ${failed} task(s) for ${remoteIds.length - absent.length} resident order(s)`
						);
					}
					// Forced resident refreshes are fetched only after every seeded task has an owned
					// completion. Other outcomes use the shared classification; active tasks wait.
					if (refreshOutcome?.action === 'released') return refreshOutcome;
					if (refreshPending && skippedActive === 0 && refreshOutcome) {
						return refreshOutcome.action === 'fetched' ? releasedOutcome() : refreshOutcome;
					}
					if (!refreshPending) remaining = absent;
					if (remaining.length === 0) break;
					if (failed > 0) {
						throw new Error(
							`require: scheduler drain failed ${failed} task(s); ${remaining.length} required order(s) remain absent`
						);
					}
					if (skippedActive === 0) {
						throw new Error(
							`require: scheduler drain completed but ${remaining.length} required order(s) remain absent`
						);
					}
					const backoffMs =
						activeOrderWaitStepsMs[
							Math.min(activeOrderWaitStep, activeOrderWaitStepsMs.length - 1)
						];
					activeOrderWaitStep += 1;
					const waitMs = Math.min(backoffMs, remainingActiveOrderWaitMs(remaining.length));
					await new Promise<void>((resolve) => {
						const signal = item.abortController.signal;
						let timer: ReturnType<typeof setTimeout>;
						const settle = (): void => {
							clearTimeout(timer);
							signal.removeEventListener('abort', settle);
							resolve();
						};
						timer = setTimeout(settle, waitMs);
						signal.addEventListener('abort', settle);
						if (signal.aborted) settle();
					});
					if (item.abortController.signal.aborted) return releasedOutcome();
					if (!bound.isCurrent()) {
						throw new Error('require: scope moved while waiting for an active order task');
					}
					if (!item.requirement.forceRefresh)
						remaining = await missingRemoteIds(database, orderWooIdLookup, remaining);
				}
				return {
					action: 'fetched' as const,
					missingRecordIds: missing,
					reason: `pulled ${missing.length} missing order(s) via the persisted scheduler`,
					appliedRecordIds,
					prunedRecordIds: [],
				};
			}

			if (item.requirement.kind === 'targeted-records') {
				if (descriptor.shape !== 'targeted') {
					throw new Error(
						`require: 'targeted-records' needs a targeted collection; "${descriptor.collection}" is ${descriptor.shape}`
					);
				}
				const remoteIds = item.requirement.remoteIds ?? [];
				if (remoteIds.length === 0) {
					throw new Error("require: 'targeted-records' needs remoteIds");
				}
				const missing = item.requirement.forceRefresh
					? remoteIds
					: await missingRemoteIds(database, descriptor, remoteIds);
				if (missing.length === 0) {
					return {
						action: 'serve-local' as const,
						missingRecordIds: [],
						reason: 'every required record is resident',
					};
				}
				if (item.abortController.signal.aborted) return releasedOutcome();
				let delivery: Awaited<ReturnType<typeof pullTargetedByIds>> | undefined;
				const applied = await bound.guardWrite(async () => {
					delivery = await pullTargetedByIds(ctx, descriptor, missing.map(wooIdOf));
				});
				if (applied === 'dropped') {
					throw new Error('require: scope moved mid-pull — writes dropped');
				}
				if (item.abortController.signal.aborted) return releasedOutcome();
				return {
					action: 'fetched' as const,
					missingRecordIds: missing,
					reason: `pulled ${missing.length} missing record(s)`,
					...delivery,
				};
			}

			// kind === 'refresh'
			if (descriptor.shape !== 'greedy-prunable' && descriptor.shape !== 'upsert-refresh') {
				throw new Error(
					`require: 'refresh' covers greedy-prunable/upsert-refresh collections; "${descriptor.collection}" is ${descriptor.shape}`
				);
			}
			if (item.abortController.signal.aborted) return releasedOutcome();
			const applied = await bound.guardWrite(async () => {
				await refreshCollection(
					ctx,
					descriptor as GreedyPrunableDescriptor | UpsertRefreshDescriptor
				);
			});
			if (applied === 'dropped') {
				throw new Error('require: scope moved mid-refresh — writes dropped');
			}
			if (item.abortController.signal.aborted) return releasedOutcome();
			return {
				action: 'fetched' as const,
				missingRecordIds: [],
				reason: `refreshed ${descriptor.collection}`,
			};
		})();
	}

	async function pump(lane: Lane): Promise<void> {
		if (running[lane]) return;
		running[lane] = true;
		try {
			for (;;) {
				// Re-sort each pass: a higher-priority requirement enqueued while this
				// pump was busy PREEMPTS everything still queued in its lane.
				queue.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
				const index = queue.findIndex((entry) => laneOf(entry) === lane);
				const next = index < 0 ? undefined : queue.splice(index, 1)[0];
				if (!next) return;
				if (next.released) {
					forgetDedupeKey(next);
					continue; // release() already resolved it — just drop the entry.
				}
				// Startup/activation waits are not stalls. Admission failures use the
				// same per-entry settlement path as execution errors below.
				let bound: ScopeBound | undefined;
				let admissionError: unknown;
				try {
					// Await admission before arming the stall watchdog: a >90 s database open belongs to engine.ready-stalled.
					bound = await deps.admitted();
				} catch (error) {
					admissionError = error;
				}
				if (next.released) {
					forgetDedupeKey(next);
					continue; // released while waiting for readiness — same drop as above.
				}
				next.started = true;
				const startedAt = Date.now();
				const executionStreak = stallStreaks[lane]();
				// The start line is the stall watchdog's evidence twin: when a stall IS hit, the
				// started-without-outcome line with the stalled line's requirementId and kind names
				// exactly which requirement wedged — the line run 33445432662 did not have. Pair by
				// id, not by "last started": the search lane runs beside the durable lane.
				deps.diagnostics({
					type: 'coverage.require.started',
					level: 'debug',
					collection: next.requirement.collection,
					fields: { requirementId: next.requirement.id, kind: next.requirement.kind, lane },
				});
				let declareStalled!: () => void;
				const stallBarrier = new Promise<typeof STALLED>((resolve) => {
					declareStalled = () => resolve(STALLED);
				});
				const watchdog = createRequireStallWatchdog({
					timeoutMs: REQUIRE_STALL_TIMEOUT_MS,
					onStall: declareStalled,
				});
				watchdog.reset();
				const execution = bound
					? executeOne(next, bound, watchdog.reset)
					: Promise.reject<CoverageOutcome>(admissionError);
				const raced = await Promise.race([
					execution.then(
						(outcome) => ({ outcome }) as const,
						(error: unknown) => ({ error }) as const
					),
					stallBarrier,
				]);
				watchdog.cancel();
				if (raced === STALLED) {
					// One hung await must never starve its lane (each lane's pump is serial):
					// abandon this execution and keep draining.
					abandonStalledExecution(next, startedAt, executionStreak, execution);
					forgetDedupeKey(next);
					continue;
				}
				try {
					if ('outcome' in raced) {
						const outcome = raced.outcome;
						executionStreak.reset();
						deps.diagnostics({
							type: 'coverage.require.outcome',
							level: 'info',
							collection: next.requirement.collection,
							fields: {
								requirementId: next.requirement.id,
								kind: next.requirement.kind,
								lane,
								action: outcome.action,
								documents: outcome.documents ?? 0,
								requests: outcome.requests ?? 0,
								durationMs: Date.now() - startedAt,
							},
						});
						if (outcome.action !== 'released') {
							deps.diagnostics({
								type: outcome.action === 'serve-local' ? 'coverage.gate.hit' : 'coverage.gate.miss',
								level: 'debug',
								collection: next.requirement.collection,
								fields: { requirementId: next.requirement.id, kind: next.requirement.kind },
							});
						}
						for (const subscriber of next.subscribers) {
							if (!subscriber.released) subscriber.resolve(outcome);
						}
					} else {
						const error = raced.error;
						// Ask whether WE aborted it, not what the platform named the
						// rejection. `error.name === 'AbortError'` is the WHATWG contract
						// and holds on web and Electron, but expo's winter fetch — what
						// `globalThis.fetch` is on native — rejects with a plain Error
						// (name "Error") wrapping FetchRequestCanceledException. So on
						// native this branch never matched, and every superseded search
						// was reported as a failed load: `coverage.require.error` at
						// error level, which the dev client then draws as a red box OVER
						// the app (monorepo#1672).
						//
						// Same shape as packages/sync-core/src/recordPushAdapter.ts:216,
						// which already ORs in the signal.
						// Match the CANCELLATION, not merely an aborted signal. An
						// earlier attempt OR-ed in `signal.aborted`, which is true for
						// any error raised while a released requirement's signal happens
						// to be aborted — including genuine failures. That branch does
						// not reject its subscribers, so a real failure stopped settling
						// its waiters and the pro `product-category-filter` web spec hung
						// (PR #1674, shard 2, failed on the attempt and both retries).
						//
						// expo's winter fetch wraps FetchRequestCanceledException in a
						// plain Error, so the name check alone misses it on native; the
						// message is the only distinguishing evidence it carries.
						const isPlatformCancel =
							error instanceof Error &&
							/FetchRequestCanceledException|Fetch request has been canceled|The operation was aborted/i.test(
								error.message
							);
						const abortedByRelease =
							next.released &&
							error instanceof Error &&
							(error.name === 'AbortError' || isPlatformCancel);
						if (abortedByRelease) {
							// release() aborted the in-flight fetch; the rejection is the
							// supersede completing, not a failure. Report the same released
							// outcome the success path produces — never an error, which the
							// logs screen surfaces to the cashier as a failed load.
							deps.diagnostics({
								type: 'coverage.require.outcome',
								level: 'info',
								collection: next.requirement.collection,
								fields: {
									requirementId: next.requirement.id,
									kind: next.requirement.kind,
									lane,
									action: 'released',
									documents: 0,
									requests: 0,
									durationMs: Date.now() - startedAt,
								},
							});
						} else {
							const requestStatus = requestStatusOf(error);
							const message =
								error instanceof Error && error.message.startsWith('require: ')
									? error.message
									: error instanceof Error
										? error.name
										: 'UnknownError';
							deps.diagnostics({
								type: 'coverage.require.error',
								level: 'error',
								collection: next.requirement.collection,
								message,
								fields: {
									requirementId: next.requirement.id,
									kind: next.requirement.kind,
									lane,
									durationMs: Date.now() - startedAt,
									// `message` above is an ALLOW-LIST: it keeps our own
									// `require: …` text and collapses everything else to
									// `error.name`, which for a plain Error is the string
									// "Error". That is the right call for the enumerable
									// title (it drives the cashier-facing log row), but it
									// meant the diagnostic threw away the detail for exactly
									// the errors nobody has identified yet — a search
									// requirement failing on both platforms logged
									// `ERROR : Error` and nothing else, which is why
									// monorepo#1614 stayed open. Detail goes in `fields`,
									// where this codebase already carries technical context
									// (the HTTP client logs a full stack there).
									errorName: error instanceof Error ? error.name : typeof error,
									errorDetail: error instanceof Error ? error.message : String(error),
									// A failed request already has its own transport or deadline
									// row; the status lets the log keep this one quiet.
									...(requestStatus !== undefined ? { status: requestStatus } : {}),
								},
							});
							for (const subscriber of next.subscribers) {
								if (!subscriber.released) subscriber.reject(error);
							}
						}
					}
				} finally {
					forgetDedupeKey(next);
				}
			}
		} finally {
			running[lane] = false;
		}
	}

	return {
		hasPendingWork: () => Object.values(running).some(Boolean) || queue.length > 0,
		lastProductBrowseQueryKey: productBrowseWindowKeys.read,
		lastCustomerBrowseQueryKey: customerBrowseWindowKeys.read,
		liveOrderBrowseQueryKeys: () => {
			const scopeId = activeScope();
			const pending = liveOrderKeys.get(null);
			if (scopeId !== null && pending) {
				const keys = liveOrderKeys.get(scopeId) ?? new Map<string, LiveOrderKey>();
				for (const [key, entry] of pending) {
					const existing = keys.get(key);
					keys.set(key, {
						count: (existing?.count ?? 0) + entry.count,
						requirement: entry.requirement,
					});
				}
				liveOrderKeys.set(scopeId, keys);
				liveOrderKeys.delete(null);
				beforeReadyOrders.scopeId = scopeId;
				beforeReadyOrders = { scopeId: null };
			}
			return [...(liveOrderKeys.get(scopeId)?.keys() ?? [])];
		},
		async refreshLiveOrderBrowseWindows() {
			// A full manual sync before any scope is active must not wait on admission.
			if (activeScope() === null) return;
			for (const key of this.liveOrderBrowseQueryKeys()) {
				const decision = parseOrderBrowserSchedulerDescriptor(key);
				// Orders have no change feed, so a manual sync re-reads every live window, complete or not.
				if (!decision || 'skipReason' in decision) continue;
				const entry = liveOrderKeys.get(activeScope())?.get(key);
				if (!entry) continue;
				try {
					const handle = this.require({
						...entry.requirement,
						id: `${entry.requirement.id}:manual-sync`,
						forceRefresh: true,
					});
					try {
						await handle.ready;
					} finally {
						handle.release();
					}
				} catch {
					// The require path records diagnostics; full sync keeps its existing report.
				}
			}
		},
		require: (requirement) => {
			// The runaway backstop is the ONE ceiling left on a browse window (#948/#957),
			// and it must never behave like the caps it replaced: it is announced, not
			// swallowed, so a window that stops growing is legible in the logs as well as in
			// the grid's footer count (which stops climbing with it).
			if (
				(requirement.kind === 'orders-browse' ||
					requirement.kind === 'refunds-browse' ||
					requirement.kind === 'product-browse') &&
				typeof requirement.limit === 'number' &&
				requirement.limit > BROWSE_WINDOW_ABSOLUTE_MAX_LIMIT
			) {
				deps.diagnostics({
					type: 'browse-window.backstop-reached',
					level: 'warn',
					collection: requirement.collection,
					message: `Browse window clamped to the ${BROWSE_WINDOW_ABSOLUTE_MAX_LIMIT}-row runaway backstop (asked for ${requirement.limit})`,
					fields: { requirementId: requirement.id, requested: requirement.limit },
				});
			}
			let orderScope: typeof beforeReadyOrders | undefined;
			const queryKey = (() => {
				if (requirement.kind === 'refunds-by-parent')
					return refundParentQueryKey(requirement.parentRemoteId);
				if (requirement.kind === 'search') return searchLaneQueryKey(requirement);
				if (requirement.kind === 'orders-browse') {
					const key = orderBrowserQueryKey(requirement);
					const scopeId = activeScope();
					orderScope = scopeId === null ? beforeReadyOrders : { scopeId };
					const keys = liveOrderKeys.get(scopeId) ?? new Map<string, LiveOrderKey>();
					const entry = keys.get(key) ?? { count: 0, requirement };
					entry.count += 1;
					keys.set(key, entry);
					liveOrderKeys.set(scopeId, keys);
					return key;
				}
				if (requirement.kind === 'refunds-browse') return refundBrowserQueryKey(requirement);
				if (requirement.kind === 'product-browse') {
					// Recorded on DECLARATION, not on completion: the idle backfill must follow the
					// window the grid is showing even when that window was served entirely from
					// local rows (which writes no coverage and completes no task).
					const key = productBrowseWindowQueryKeyFromDimensions(requirement);
					productBrowseWindowKeys.record(key);
					return key;
				}
				if (requirement.kind === 'customer-browse') {
					// Same contract as products above — declaration, not completion.
					const key = customerBrowseWindowQueryKeyFromDimensions(requirement);
					customerBrowseWindowKeys.record(key);
					return key;
				}
				// The handle's key is a COVERAGE target (core subscribes footer totals to
				// it), and reference coverage keys on the canonical lane whatever sort the
				// walk used — sort is lane identity, not coverage identity. Spelling the
				// sorted key here would point subscribers at a lane no coverage row names.
				if (requirement.kind === 'refresh') return laneKeyFor(requirement.collection);
				return null;
			})();
			deps.onActivityChange?.(requirement.collection, 1);
			let activitySettled = false;
			const settleActivity = (): void => {
				if (activitySettled) return;
				activitySettled = true;
				deps.onActivityChange?.(requirement.collection, -1);
			};
			// Browse requirements synchronously derive their lane identity, then delegate to
			// the parser-based internal queued path used by the durable scheduler.
			const queuedRequirement: InternalRequirement =
				requirement.kind === 'orders-browse' ||
				requirement.kind === 'refunds-browse' ||
				requirement.kind === 'product-browse' ||
				requirement.kind === 'customer-browse'
					? {
							id: requirement.id,
							collection: requirement.collection,
							kind: 'query',
							queryKey: queryKey!,
							...(requirement.priority !== undefined ? { priority: requirement.priority } : {}),
							...(requirement.forceRefresh !== undefined
								? { forceRefresh: requirement.forceRefresh }
								: {}),
						}
					: requirement;
			const dedupeKey = dedupeKeyOf(queuedRequirement);
			let entry = dedupeKey ? activeByDedupeKey.get(dedupeKey) : undefined;
			let predecessor: QueuedRequirement | undefined;
			// A started walk only absorbs declarations it already covers; a wider request gets
			// its own successor entry below, queued behind the in-flight one — never aborting it.
			if (entry?.started && searchLimitOf(queuedRequirement) > searchLimitOf(entry.requirement)) {
				predecessor = entry;
				entry = undefined;
			}
			let subscriber: RequirementSubscriber;
			const ready = new Promise<CoverageOutcome>((resolve, reject) => {
				subscriber = {
					resolve: (outcome) => {
						settleActivity();
						resolve(outcome);
					},
					reject: (error) => {
						settleActivity();
						reject(error);
					},
					released: false,
				};
			});
			if (entry) {
				entry.subscribers.add(subscriber!);
				entry.priority = Math.max(entry.priority, requirement.priority ?? 500);
				// A queued (not-started) search coalesces to the widest requested window — its
				// FetchTask is built at execution time, so one walk serves every declarer.
				if (
					!entry.started &&
					entry.requirement.kind === 'search' &&
					searchLimitOf(queuedRequirement) > searchLimitOf(entry.requirement)
				) {
					entry.requirement = { ...entry.requirement, limit: searchLimitOf(queuedRequirement) };
				}
			} else {
				entry = {
					requirement: queuedRequirement,
					priority: requirement.priority ?? 500,
					seq: (seq += 1),
					subscribers: new Set([subscriber!]),
					dedupeKey,
					...(predecessor ? { predecessor } : {}),
					released: false,
					started: false,
					abortController: new AbortController(),
				};
				if (dedupeKey) activeByDedupeKey.set(dedupeKey, entry);
				queue.push(entry);
				void pump(laneOf(entry));
			}
			return {
				ready,
				queryKey,
				release: () => {
					if (subscriber.released) return;
					subscriber.released = true;
					if (orderScope) {
						const keys = liveOrderKeys.get(orderScope.scopeId)!;
						const entry = keys.get(queryKey!)!;
						entry.count -= 1;
						if (entry.count === 0) keys.delete(queryKey!);
					}
					entry.subscribers.delete(subscriber);
					// Resolve NOW — a released (unmounting) caller must not wait for
					// whatever is in flight ahead of it. The pump drops the entry later.
					subscriber.resolve({
						action: 'released',
						missingRecordIds: [],
						reason: entry.started ? 'released during drain' : 'released before execution',
					});
					if (entry.subscribers.size === 0) {
						if (entry.dedupeKey !== null) {
							// Defer one microtask (#1221): React releases the old handles and
							// redeclares in the same synchronous effect pass, so an identical
							// redeclare must find this entry still alive and rejoin it instead
							// of watching it abort and refetching the same wire request.
							queueMicrotask(() => abandonIfUnclaimed(entry));
						} else {
							abandon(entry);
						}
					}
				},
			};
		},
	};
}
