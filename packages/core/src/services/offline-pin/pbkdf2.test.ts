import { pbkdf2Sync } from 'node:crypto';

// ESLint's resolver picks `.web.ts` for './pbkdf2'; jest (no platform split) loads pbkdf2.ts.
// eslint-disable-next-line import/no-duplicates
import * as noble from './pbkdf2';
// eslint-disable-next-line import/no-duplicates
import * as web from './pbkdf2.web';

const ascii = (value: string) => Uint8Array.from(value, (char) => char.charCodeAt(0));
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

// RFC 7914 §11, the PBKDF2-HMAC-SHA256 vectors.
const VECTOR_1 = {
	password: 'passwd',
	salt: 'salt',
	c: 1,
	dk: '55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc',
};
const VECTOR_2 = {
	password: 'Password',
	salt: 'NaCl',
	c: 80000,
	dk: '4ddcd8f60b98be21830cee5ef22701f9641a4418d04c0414aeff08876b34ab56',
};
const PIN_SALT = Uint8Array.from({ length: 16 }, (_, i) => i);

describe.each([
	['noble', noble],
	['WebCrypto', web],
])('pbkdf2Sha256 (%s)', (_name, impl) => {
	it('RFC 7914 §11 vector 1', async () => {
		const dk = await impl.pbkdf2Sha256(
			ascii(VECTOR_1.password),
			ascii(VECTOR_1.salt),
			VECTOR_1.c,
			32
		);
		expect(hex(dk)).toBe(VECTOR_1.dk);
	});

	it('RFC 7914 §11 vector 2', async () => {
		const dk = await impl.pbkdf2Sha256(
			ascii(VECTOR_2.password),
			ascii(VECTOR_2.salt),
			VECTOR_2.c,
			32
		);
		expect(hex(dk)).toBe(VECTOR_2.dk);
	});

	it("a PIN at a small count matches node's reference", async () => {
		const dk = await impl.pbkdf2Sha256(ascii('0427'), PIN_SALT, 1000, 32);
		expect(hex(dk)).toBe(pbkdf2Sync('0427', PIN_SALT, 1000, 32, 'sha256').toString('hex'));
	});
});

it('the vectors themselves are right', () => {
	for (const vector of [VECTOR_1, VECTOR_2]) {
		expect(pbkdf2Sync(vector.password, vector.salt, vector.c, 32, 'sha256').toString('hex')).toBe(
			vector.dk
		);
	}
});

it('web reports unavailable without crypto.subtle', () => {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle');
	Object.defineProperty(globalThis.crypto, 'subtle', { value: undefined, configurable: true });
	try {
		expect(web.pbkdf2Available()).toBe(false);
		expect(noble.pbkdf2Available()).toBe(true);
	} finally {
		if (descriptor) Object.defineProperty(globalThis.crypto, 'subtle', descriptor);
		else delete (globalThis.crypto as { subtle?: unknown }).subtle;
	}
	expect(web.pbkdf2Available()).toBe(true);
});
