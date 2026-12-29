// prettier-ignore
export { applyReplicationActions, type RebaselineTargetedResult, type ReplicationActionHandlers, type SyncedDocument } from './applyReplicationActions';
export { assertBulkSuccess } from './assertBulkSuccess';
// prettier-ignore
export {
	barcodeMatchCandidates, buildLocalBarcodeIndex, compressToUpcE, deriveBarcodeFromPayload,
	expandUpcE, mapBarcodeEditToPayload, resolveScan,
	type BarcodeMaterializedCollection, type BarcodeResolveFetcher,
} from './barcodeResolve';
export { planReplicationActions, type ReplicationActions } from './changeSignalReplication';
export { type ConfigFingerprintSnapshot, type ConfigFingerprintSource } from './configChangeSignal';
export { mapCouponExpiryToPayload } from './couponWirePayload';
export { GATEWAY_ID_PATTERN, isGatewayId } from './gatewayId';
// prettier-ignore
export { syncCustomPullBatchIntoRepository, type CustomPullCheckpointStore, type CustomPullRepository, type WirePullDocument } from './customPullAdapter';
export { drainMutationQueue, isNeverPushedChain } from './drainMutationQueue';
// prettier-ignore
export {
	createHybridChangeSignalEngine, REFERENCE_COLLECTIONS, type BarcodeConfigCollection,
	type ChangeSignalSource, type DriftedId, type HashChecksumBucket,
	type HybridChangeSignalEngine, type HybridCollection, type HybridPollOutcome,
	type RangeChecksumBucket, type ReferenceCollection, type SequenceLogRow,
} from './hybridChangeSignal';
export { buildCreateMutation, buildDeleteMutation, buildUpdateMutation } from './recordMutation';
// prettier-ignore
export {
	NON_INTERNAL_MUTATION_STATUSES, isInternalRow, pendingRecordIds, recordMutationQueueMigrationStrategies, recordMutationQueueSchema,
	RecordMutationQueue, RxRecordMutationStorage, type QueuedMutation,
	type RxRecordMutationCollection,
} from './recordMutationQueue';
// prettier-ignore
export {
	isRecordGoneRejection,
	type PermissionRefusedEntry,
	pushEndpointResolver,
	pushRecordMutation,
	reconcileCreateAck,
	WOO_REST_CANNOT_DELETE,
	WOO_RXDB_SYNC_RECORD_NOT_FOUND,
} from './recordPushAdapter';
// prettier-ignore
export { foldSearchText, SCAN_MIN_TERM_LENGTH, SEARCH_TOKEN_BOUNDARY, searchTerms } from './searchText';
export {
	buildScanSearchSelector,
	escapeRegex,
	scanSearchTerms,
	type ScanSearchArm,
	type ScanSearchSelector,
} from './scanSearchSelector';
export {
	canonicalSiteKey,
	containsDrainableScopeDatabaseName,
	containsLegacyScopeDatabaseName,
	containsScopeDatabaseName,
	DRAINABLE_SCOPE_DATABASE_GENERATION,
	isScopeDatabaseName,
	SCOPE_DATABASE_GENERATION,
	scopeDatabaseName,
	scopeKeyFor,
	siteHashFor,
	type StoreScopeIdentity,
} from './storeScopeIdentity';
// prettier-ignore
export { MUTATION_QUEUE_COLLECTION, StoreScopeManager, type Fetcher, type ScopeBound, type ScopeDatabase, type ScopeEvent } from './storeScopeManager';
// prettier-ignore
export {
	checkpointInstantMs, finiteOrNull, normalizeCheckpoint,
	remoteKeyFor,
	promotedOrderColumns, promotedProductColumns,
	withOrderColumns, type OrderDocument, type ProductDocument, type PullResponse,
	type StoredOrderDocument, type StoredProductDocument, type SyncCheckpoint,
	type WooOrderPayload, type WooProductPayload,
} from './protocol';
// prettier-ignore
export {
	catalogDocumentId, customerDocumentId, orderDocumentId, productDocumentId,
	referenceDocumentId, taxRateDocumentId, refundDocumentId, variationDocumentId,
} from './woo/documentKeys';
export {
	isPushableOrderStatus,
	orderChangesAssertIntent,
	PUSHABLE_ORDER_STATUSES,
	type PushableOrderStatus,
	SERVER_AUTHORED_ORDER_MONEY_FIELDS,
	SERVER_OWNED_ORDER_FIELDS,
	SERVER_OWNED_ORDER_META_KEYS,
	toOrderWirePayload,
} from './woo/orderWriteContract';
export { isTaxIdMeta, withoutTaxIdMeta } from './woo/taxIdMeta';
export {
	isCloseAnswer,
	isDefinitiveMoneyRefusal,
	isMoneyAnswer,
	isPaidStatus,
	MONEY_ANSWER_CODES,
	moneyInMotionOf,
	moneyRefusalOf,
	ORDER_CLOSED_REFUSALS,
	type OrderClosedRefusal,
	PAYMENT_ROW_REFUSALS,
	type PaymentRowRefusal,
} from './woo/moneyCommandAnswer';
export {
	isClosedOrderStatus,
	roundingFeeAmount,
	roundingFeeLine,
} from './woo/closed-order-refusal';
export {
	PERMISSION_REFUSALS,
	type PermissionRefusal,
	type PermissionRefusalKind,
	permissionRefusalOf,
} from './woo/permission-refusals';
export {
	identifyRecord,
	isRecordUuid,
	RECORD_UUID_META_KEY,
	webCryptoUuid,
} from './recordIdentity';
export {
	type MetaDataEntry,
	type PosCarrier,
	type PosIdentity,
	NO_STORE,
	identityColumns,
	identityColumnFilter,
	POS_META_KEYS,
	PROTECTED_ORDER_META_KEYS,
	wooMetaCarrier,
} from './pos-carrier/carrier';
export { createFakeCarrier, type FakeCarrierState } from './pos-carrier/fake';
export {
	compareRemoteIds,
	mintRemoteId,
	remoteIdOrNull,
	wooIdOf,
	type RemoteId,
} from './woo/remoteIdCodec';
export {
	GUEST_CUSTOMER_ID,
	isGuestCustomer,
	isMiscProductLine,
	MISC_PRODUCT_ID,
} from './woo/sentinels';
// prettier-ignore
export {
	composeObservers, createMetricsCollector, type MetricsSnapshot, type SyncEvent,
	type SyncEventFields, type SyncEventFieldsBase, type SyncEventFieldsByType,
	type SyncEventType, type SyncObserver,
} from './telemetry';

export { HISTORY_DAYS } from './history-policy';

export { reconcileRefundIds } from './refund-reconciliation';
export { hasPosRefundStamp } from './refund-provenance';

export { readServerSentence, readWpFatalDetail, SERVER_SENTENCE_MAX_CHARS } from './serverSentence';

export { parsePaymentsContract } from './payments-contract';
