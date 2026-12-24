/**
 * Web and Electron PBKDF2-HMAC-SHA256 through WebCrypto. There is no fallback to the
 * pure-JS derive: an origin without `crypto.subtle` cannot check a PIN offline.
 */

/** False where this platform cannot derive (web without crypto.subtle, e.g. a plain-http origin). */
export function pbkdf2Available(): boolean {
	return typeof globalThis.crypto?.subtle?.deriveBits === 'function';
}

/** Raw PBKDF2-HMAC-SHA256. No floor here: the floor applies to stored verifiers, not this function. */
export async function pbkdf2Sha256(
	password: Uint8Array,
	salt: Uint8Array,
	iterations: number,
	dkLen: number
): Promise<Uint8Array> {
	const key = await crypto.subtle.importKey('raw', password as BufferSource, 'PBKDF2', false, [
		'deriveBits',
	]);
	const bits = await crypto.subtle.deriveBits(
		{ name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
		key,
		dkLen * 8
	);
	return new Uint8Array(bits);
}
