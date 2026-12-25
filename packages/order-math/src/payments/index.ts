/**
 * One payments entry point keeps the contract consumable without exposing implementation paths.
 */

export {
	saleProvenanceMeta,
	PAID_UNITS_META_KEY,
	paidUnitsMeta,
	readPaidUnits,
	SPLIT_META_KEY,
	splitPlanMeta,
	hasSaleProvenance,
	hasSaleTime,
	withSaleProvenance,
	withMetaReplaced,
	readCompletions,
} from './provenance';
export {
	availableForRefund,
	hasRefundableBalance,
	hasRefundableMoney,
	netRefundable,
} from './derive';
export {
	allowedOrderStatuses,
	countedLegs,
	countsTowardPaid,
	derive,
	effectiveRows,
	hasUnverifiedMoney,
	isCompletingStatus,
} from './derive';
export { readOfflineManualLeg, readOrderPayments, takenLegs } from './order-payments';
export type { OrderPayments } from './order-payments';
export {
	correctionOf,
	isPlainManualMethod,
	isTenderCorrectable,
	tenderCorrectionTargets,
} from './tender-correction';
export {
	readLedger,
	withLedger,
	upsertPaymentRow,
	samePaymentId,
	mintManualPayment,
	mintServerPayment,
	mintDevicePayment,
	LEDGER_META_KEY,
	LEDGER_SCHEMA,
	PAYMENT_METHOD_INDEX_META_KEY,
	isLivePaymentStatus,
	isSettledPaymentRow,
	isFinalPaymentStatus,
	isFailedPaymentStatus,
	isInMotionPaymentStatus,
	storeCaptureVeto,
	isOfflineDeviceAuthorization,
	OFFLINE_DEVICE_AUTHORIZATION,
	hasLiveSettlementLeg,
	partitionVoidableRows,
} from './ledger';
export type {
	MetaDataEntry,
	MintManualPaymentInput,
	MintManualPaymentResult,
	MintServerPaymentInput,
	MintDevicePaymentInput,
	MintServerPaymentResult,
} from './ledger';
export { captureEntry, serverHardware } from './capture-modes';
export type { ServerHardware } from './capture-modes';
export { toMinor, fromMinor } from './money';
export { roundToIncrement, roundedDue, settlesAtRoundedDue } from './rounding';
export type { PaymentRounding } from './rounding';
export type { PaymentMoney } from './money';
export {
	FIELDS_SCHEMA,
	KNOWN_CAPTURE_MODES,
	KNOWN_KINDS,
	KNOWN_PAYMENT_STATUSES,
	KNOWN_PREFILLS,
} from './types';
export {
	activeAwaitingCustomer,
	readAwaitingCustomer,
	withAwaitingCustomer,
} from './awaiting-customer';
export type { AwaitingCustomerStamp } from './awaiting-customer';
export {
	type GatewayAttempt,
	readGatewayAttempts,
	withGatewayAttempt,
	withAttemptAnswer,
} from './gateway-attempts';
export type {
	PaymentKind,
	CaptureMode,
	CaptureModeEntry,
	OpenEnum,
	PaymentTransport,
	PaymentMethodDescriptor,
	PaymentMethodsEnvelope,
	PaymentStatus,
	PaymentSource,
	PaymentRefundEntry,
	PaymentRow,
	PaymentCaptureVeto,
	PaymentHardware,
	PaymentEvent,
	OrderLedger,
	OrderPaymentSummary,
	PaymentRouteResponse,
	PaymentErrorCode,
	PaymentRefusalBody,
	DeclaredComponent,
	DeclaredFields,
	DeclaredValues,
	FieldInput,
	FieldPrefill,
	FieldsVerbKind,
	GatewaySubmitResponse,
	PosOrderStatus,
	DerivedOrderView,
} from './types';
