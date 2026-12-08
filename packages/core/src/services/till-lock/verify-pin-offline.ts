/** The store's verifier for one cashier's PIN (VERIFIER.md). Never log it. */
export type { PinVerifier, OfflinePinResult } from '../offline-pin';

/** Slice 635B: checks the PIN against the device-local verifier. Never log `pin`. */
export { verifyPinOffline } from '../offline-pin';

/** Slice 635B stores it device-locally. Never log `verifier`.
 * `lift` is passed only after an online PIN ok, and resets the offline try count. */
export { storePinVerifier } from '../offline-pin';

/** Slice 635B answers from the stored verifier. */
export { pinStatusOnDevice } from '../offline-pin';
