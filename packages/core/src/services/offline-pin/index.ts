/**
 * The offline PIN check (roadmap#635, slice 635B). 635A-1 hooks up by making
 * `till-lock/verify-pin-offline.ts` re-export `../offline-pin`. Wiring sites (hydration,
 * login, stamp refresh) import `./store` directly, so they never load the derive.
 */
export { verifyPinOffline, type OfflinePinResult } from './verify';
export {
	bindOfflinePinDatabase,
	pinStatusOnDevice,
	storePinVerifier,
	storePinVerifierForSite,
	type StorePinOptions,
} from './store';
export type { PinVerifier } from './verifier';
