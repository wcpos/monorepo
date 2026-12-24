/** VERIFIER.md (FINAL, 8 Dec 2026): the only alg this app knows. Any other value = no verifier. */
export const PIN_VERIFIER_ALG = 'pbkdf2-sha256';
/** Desk condition 4 (8 Dec 2026): the floor below which a verifier is refused, never used. */
export const PIN_VERIFIER_MIN_ITERATIONS = 100_000;
export const PIN_VERIFIER_MIN_SALT_BYTES = 16;
export const PIN_VERIFIER_HASH_BYTES = 32; // also the PBKDF2 dkLen

export interface PinVerifier {
	alg: typeof PIN_VERIFIER_ALG;
	iterations: number;
	salt: string; // standard base64 (RFC 4648 §4), padded
	hash: string; // standard base64, padded
}

export type ParsedPinVerifier =
	| { kind: 'none' } // null or undefined: the store says no PIN
	| { kind: 'valid'; verifier: PinVerifier; salt: Uint8Array; hash: Uint8Array }
	| { kind: 'refused'; reason: 'shape' | 'alg' | 'iterations' | 'salt' | 'hash' };

/** Standard base64, padded, whole groups only: base64url, missing padding and whitespace fail. */
const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

export function decodeBase64Strict(value: string): Uint8Array | null {
	if (value.length === 0 || !STRICT_BASE64.test(value)) return null;
	return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

/**
 * Untrusted input in, a verifier this device may use out. The first failing rule wins;
 * any doubt is a refusal, never a fallback.
 */
export function parsePinVerifier(value: unknown): ParsedPinVerifier {
	if (value === null || value === undefined) return { kind: 'none' };
	if (!isPlainObject(value)) return { kind: 'refused', reason: 'shape' };
	if (value.alg !== PIN_VERIFIER_ALG) return { kind: 'refused', reason: 'alg' };

	const { iterations } = value;
	if (
		typeof iterations !== 'number' ||
		!Number.isSafeInteger(iterations) ||
		iterations < PIN_VERIFIER_MIN_ITERATIONS
	) {
		return { kind: 'refused', reason: 'iterations' };
	}

	const salt = typeof value.salt === 'string' ? decodeBase64Strict(value.salt) : null;
	if (!salt || salt.length < PIN_VERIFIER_MIN_SALT_BYTES) {
		return { kind: 'refused', reason: 'salt' };
	}

	const hash = typeof value.hash === 'string' ? decodeBase64Strict(value.hash) : null;
	if (!hash || hash.length !== PIN_VERIFIER_HASH_BYTES) {
		return { kind: 'refused', reason: 'hash' };
	}

	return {
		kind: 'valid',
		// Rebuilt from the four contract fields only: extra keys never reach storage.
		verifier: {
			alg: PIN_VERIFIER_ALG,
			iterations,
			salt: value.salt as string,
			hash: value.hash as string,
		},
		salt,
		hash,
	};
}

/** Every byte is visited whatever the input; only a length mismatch (public) returns early. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) {
		diff |= a[i] ^ b[i];
	}
	return diff === 0;
}
