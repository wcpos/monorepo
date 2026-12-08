/**
 * Native (Hermes) PBKDF2-HMAC-SHA256 through @noble/hashes, pure JS.
 *
 * - This is the only file a react-native-quick-crypto swap changes.
 * - That swap adds a native module, so it moves the native fingerprint and needs a new
 *   store build and a new dev-client build.
 * - The iteration cost is never lowered to fit the device (desk, 8 Dec 2026).
 *
 * Web and Electron load `pbkdf2.web.ts` (WebCrypto) instead.
 */
import { pbkdf2Async } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';

/** False where this platform cannot derive (web without crypto.subtle, e.g. a plain-http origin). */
export function pbkdf2Available(): boolean {
	return true;
}

/** Raw PBKDF2-HMAC-SHA256. No floor here: the floor applies to stored verifiers, not this function. */
export function pbkdf2Sha256(
	password: Uint8Array,
	salt: Uint8Array,
	iterations: number,
	dkLen: number
): Promise<Uint8Array> {
	return pbkdf2Async(sha256, password, salt, { c: iterations, dkLen });
}
