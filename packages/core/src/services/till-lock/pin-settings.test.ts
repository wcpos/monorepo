import { parsePinSettings, PIN_SETTINGS_OFF, usePinSettings } from './pin-settings';

import type { PinVerifier } from './verify-pin-offline';

it('defaults to PINs off when the store has neither field', () => {
	expect(parsePinSettings({})).toEqual(PIN_SETTINGS_OFF);
	expect(PIN_SETTINGS_OFF).toEqual({ cashierPins: false, lockAfter: 'never' });
});

it('parses every lock_after value and falls back to never', () => {
	const on = (lock_after: unknown) => parsePinSettings({ cashier_pins: true, lock_after });
	expect(on('never').lockAfter).toBe('never');
	expect(on('after_sale').lockAfter).toBe('after_sale');
	for (const minutes of [1, 5, 15, 30]) {
		expect(on(String(minutes)).lockAfter).toBe(minutes);
		expect(on(minutes).lockAfter).toBe(minutes);
	}
	for (const junk of [undefined, null, '', '2', 2, '60', 'always', {}, true]) {
		expect(on(junk)).toEqual({ cashierPins: true, lockAfter: 'never' });
	}
	// Only a real boolean true turns PINs on.
	expect(parsePinSettings({ cashier_pins: 'true', lock_after: '5' })).toEqual(PIN_SETTINGS_OFF);
	expect(parsePinSettings({ cashier_pins: 1, lock_after: '5' })).toEqual(PIN_SETTINGS_OFF);
});

it('lockAfter is ignored when cashier_pins is false', () => {
	for (const lock_after of ['after_sale', '5', 30]) {
		expect(parsePinSettings({ cashier_pins: false, lock_after })).toEqual(PIN_SETTINGS_OFF);
	}
});

// Pinned by the front desk (9 Dec 2026): the lock covers only the page scene (#4106). Remove this test only in the PR that fixes #4106 or wires slice 630's settings after it.
it('usePinSettings stays off until #4106 (whole-app lock) is fixed', () => {
	const verifier: PinVerifier = {
		alg: 'pbkdf2-sha256',
		iterations: 1000,
		salt: 'c2FsdA==',
		hash: 'aGFzaA==',
	};
	const globals = globalThis as { initialProps?: unknown };
	const before = globals.initialProps;
	globals.initialProps = {
		site: { url: 'https://shop.test' },
		store: { cashier_pins: true, lock_after: '5' },
		wp_credentials: { id: 7, uuid: 'u', pin_verifier: verifier },
	};
	try {
		expect(usePinSettings()).toEqual(PIN_SETTINGS_OFF);
	} finally {
		globals.initialProps = before;
	}
});
