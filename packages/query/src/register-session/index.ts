export {
	adoptCounters,
	bindRegister,
	readCarriedFrom,
	boundRegisterIdOf,
	closuresDelivered,
	getBoundRegister,
	mintUuid,
	nextSaleCounter,
	observeRegister$,
	readBoundRegister,
	readCounters,
	readLiveSession,
	readRegister,
	recordLiveSession,
	unbindRegister,
} from './register-document';
export type { RegisterCounters, RegisterDocument } from './register-document';
export type { ClosureRow, RegisterSessionRow } from '@wcpos/database';

export { recordRegisterFact, type RegisterFact } from './audit';
export { failureFacts } from './failure-facts';
export { sessionRefreshRequests } from './refresh';
export { joinedSessions } from './joined';
export {
	findOpenSession,
	findUnwrittenCloses,
	findHeldCloses,
	isRegisterCounting,
	readCurrentSession,
	openSession,
	recordMovement,
	recordApproval,
	RegisterSessionRequiredError,
	requireOpenSession,
	retryMovement,
	readMovement,
	setAsideSession,
	voidMovement,
	setClosureReceiptSnapshot,
	refreshClosureRow,
	recordClosurePrint,
} from './session-store';
export { CLOSURE_DOCUMENT_LIMIT } from '@wcpos/database/collections/schemas/closures';

export {
	observeRegisterSessionAvailability,
	observeClosure,
	readClosure,
	readSessionSales,
	observeClosures,
	observeClosureRegisterNames,
	observeOpenSessionPresence,
	type ReadonlyClosureDocument,
} from './reads';
export { runRegisterSessionCycle } from './cycle';
export { sessionAlreadyOpen, sessionRestored } from './queue';
export { observeRegisterDrawer, observeRegisterStatus } from './drawer';
export {
	closureHeld,
	closureIncomplete,
	closureReleased,
	closureTotalsUnread,
	countRecorded,
	isLiveMovement,
	ownClosure,
	SESSION_SET_ASIDE,
} from './drawer-rules';
export { abandonCount, beginCount } from './count';
export {
	type CloseResult,
	closeRegister,
	releaseClosure,
	isCloseInFlight,
	type RegisterCount,
} from './close';

export { readClosureRelease, ClosureReleaseError, type ReleaseItem } from './release';
export { carryDrawer, CarryAdoptionError, type CarryTarget } from './carry';
