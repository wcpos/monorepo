/** The store's verifier for one cashier's PIN (VERIFIER.md). Never log it. */
export type PinVerifier = { alg: 'pbkdf2-sha256'; iterations: number; salt: string; hash: string };
export type OfflinePinResult = 'ok' | 'wrong' | 'locked' | 'unavailable';

/** Slice 635B fills this. 635A: always 'unavailable'. Never log `pin`. */
export async function verifyPinOffline(
	_cashierId: number,
	_pin: string
): Promise<OfflinePinResult> {
	return 'unavailable';
}

/** Slice 635B stores it device-locally. 635A: no-op. Never log `verifier`.
 * `lift` is passed only after an online PIN ok, and resets the offline try count. */
export async function storePinVerifier(
	_cashierId: number,
	_verifier: PinVerifier | null,
	_options?: { lift?: boolean }
): Promise<void> {}

/** Slice 635B answers from the stored verifier. 635A: always 'unknown'. */
export function pinStatusOnDevice(_cashierId: number): 'set' | 'not-set' | 'unknown' {
	return 'unknown';
}
