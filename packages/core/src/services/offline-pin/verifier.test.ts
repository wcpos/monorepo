import { pbkdf2Sync } from 'node:crypto';

import { constantTimeEqual, parsePinVerifier } from './verifier';

const SALT = Buffer.from([3, 1, 4, 1, 5, 9, 2, 6, 5, 3, 5, 8, 9, 7, 9, 3]);
const HASH = pbkdf2Sync('835291', SALT, 100000, 32, 'sha256');
const VALID = {
	alg: 'pbkdf2-sha256',
	iterations: 100000,
	salt: SALT.toString('base64'),
	hash: HASH.toString('base64'),
};

const b64 = (bytes: number) => Buffer.alloc(bytes, 7).toString('base64');

describe('parsePinVerifier', () => {
	it('accepts a verifier exactly at the floor', () => {
		const parsed = parsePinVerifier(VALID);
		expect(parsed.kind).toBe('valid');
		if (parsed.kind !== 'valid') return;
		expect(Buffer.from(parsed.salt).equals(SALT)).toBe(true);
		expect(Buffer.from(parsed.hash).equals(HASH)).toBe(true);
		expect(parsed.verifier).toEqual(VALID);
	});

	it('accepts more than the floor', () => {
		const parsed = parsePinVerifier({ ...VALID, iterations: 600000, salt: b64(32) });
		expect(parsed.kind).toBe('valid');
		if (parsed.kind !== 'valid') return;
		expect(parsed.verifier.iterations).toBe(600000);
		expect(parsed.salt).toHaveLength(32);
	});

	it('refuses an unknown alg', () => {
		for (const alg of ['pbkdf2-sha1', 'PBKDF2-SHA256', 'argon2id', '']) {
			expect(parsePinVerifier({ ...VALID, alg })).toEqual({ kind: 'refused', reason: 'alg' });
		}
		const { alg: _alg, ...missing } = VALID;
		expect(parsePinVerifier(missing)).toEqual({ kind: 'refused', reason: 'alg' });
	});

	it('refuses iterations below the floor', () => {
		for (const iterations of [99999, 0, -100000, 100000.5, '100000', NaN, Infinity]) {
			expect(parsePinVerifier({ ...VALID, iterations })).toEqual({
				kind: 'refused',
				reason: 'iterations',
			});
		}
		const { iterations: _iterations, ...missing } = VALID;
		expect(parsePinVerifier(missing)).toEqual({ kind: 'refused', reason: 'iterations' });
	});

	it('refuses a salt under 16 bytes', () => {
		for (const salt of [b64(15), '']) {
			expect(parsePinVerifier({ ...VALID, salt })).toEqual({ kind: 'refused', reason: 'salt' });
		}
	});

	it('refuses a hash that is not 32 bytes', () => {
		for (const hash of [b64(31), b64(33)]) {
			expect(parsePinVerifier({ ...VALID, hash })).toEqual({ kind: 'refused', reason: 'hash' });
		}
	});

	it('refuses base64url, unpadded and spaced base64', () => {
		// Bytes chosen so the standard alphabet's + and / appear, and 32/34 bytes need padding.
		const urlSafe = (bytes: Buffer) => bytes.toString('base64url');
		const unpadded = (bytes: Buffer) => bytes.toString('base64').replace(/=+$/, '');
		const spaced = (bytes: Buffer) => bytes.toString('base64').replace(/^(.{4})/, '$1 ');
		const saltBytes = Buffer.alloc(17, 0xfb); // 17 bytes: padded, and '+/' in the alphabet
		const hashBytes = Buffer.alloc(32, 0xff); // 32 bytes: padded, '/' in the alphabet
		expect(saltBytes.toString('base64')).toMatch(/[+/].*=$/);
		expect(hashBytes.toString('base64')).toMatch(/\/.*=$/);
		for (const encode of [urlSafe, unpadded, spaced]) {
			expect(parsePinVerifier({ ...VALID, salt: encode(saltBytes) })).toEqual({
				kind: 'refused',
				reason: 'salt',
			});
			expect(parsePinVerifier({ ...VALID, hash: encode(hashBytes) })).toEqual({
				kind: 'refused',
				reason: 'hash',
			});
		}
	});

	it('null is no verifier, other shapes are refused', () => {
		expect(parsePinVerifier(null)).toEqual({ kind: 'none' });
		expect(parsePinVerifier(undefined)).toEqual({ kind: 'none' });
		for (const value of [[VALID], JSON.stringify(VALID), 100000]) {
			expect(parsePinVerifier(value)).toEqual({ kind: 'refused', reason: 'shape' });
		}
	});

	it('drops extra keys', () => {
		const parsed = parsePinVerifier({ ...VALID, pin: 'x', extra: { nested: true } });
		expect(parsed.kind).toBe('valid');
		if (parsed.kind !== 'valid') return;
		expect(Object.keys(parsed.verifier).sort()).toEqual(['alg', 'hash', 'iterations', 'salt']);
	});
});

describe('constantTimeEqual', () => {
	it('constantTimeEqual compares every byte', () => {
		const a = Uint8Array.from([1, 2, 3, 4]);
		expect(constantTimeEqual(a, Uint8Array.from([1, 2, 3, 4]))).toBe(true);
		expect(constantTimeEqual(a, Uint8Array.from([9, 2, 3, 4]))).toBe(false);
		expect(constantTimeEqual(a, Uint8Array.from([1, 2, 3, 9]))).toBe(false);
		expect(constantTimeEqual(a, Uint8Array.from([1, 2, 3]))).toBe(false);
	});
});
