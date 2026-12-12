/** @jest-environment jsdom */
import * as React from 'react';

import { act, render } from '@testing-library/react';
import { BehaviorSubject } from 'rxjs';

import { PIN_SETTINGS_OFF, type PinSettings } from './pin-settings';
import { TillLockBridge } from './till-lock-bridge';
import { getTillLock, lockTill, resetTillLockForTests } from './till-lock-store';

const PINS_ON: PinSettings = { cashierPins: true, lockAfter: 'never' };
let mockSettings: PinSettings = PINS_ON;
const mockPlatform = { isWeb: true };
const mockStorePinVerifier = jest.fn(async (..._args: unknown[]) => undefined);
let mockRealSettings = false;
jest.mock('./pin-settings', () => {
	const actual = jest.requireActual('./pin-settings');
	return {
		...actual,
		usePinSettings: () => (mockRealSettings ? actual.usePinSettings() : mockSettings),
	};
});
jest.mock('./verify-pin-offline', () => ({
	...jest.requireActual('./verify-pin-offline'),
	storePinVerifier: (...args: unknown[]) => mockStorePinVerifier(...args),
}));
jest.mock('@wcpos/utils/platform', () => ({
	Platform: {
		get isWeb() {
			return mockPlatform.isWeb;
		},
	},
}));
let mockUuid = 'amy-uuid';
// A store document with PINs on, as slice 630 would read it: plain fields, or `useDocField`'s reads.
const mockStoreFields: Record<string, unknown> = { cashier_pins: true, lock_after: 5 };
const mockStoreDoc = {
	...mockStoreFields,
	get: (field?: string) => (field ? mockStoreFields[field] : mockStoreFields),
	getLatest: () => mockStoreDoc,
	toJSON: () => mockStoreFields,
	$: new BehaviorSubject(mockStoreFields),
};
jest.mock('../../contexts/app-state', () => ({
	useStoreSession: () => ({
		wpCredentials: { uuid: mockUuid },
		...(mockRealSettings ? { store: mockStoreDoc } : {}),
	}),
}));

const verifier = { alg: 'pbkdf2-sha256', iterations: 1000, salt: 'c2FsdA', hash: 'aGFzaA' };
const boot = (pin_verifier: unknown) => ({
	site: { url: 'https://shop.test' },
	wp_credentials: { id: 7, pin_verifier },
});
const globals = globalThis as { initialProps?: unknown };

beforeEach(() => {
	resetTillLockForTests();
	mockStorePinVerifier.mockClear();
	mockSettings = PINS_ON;
	mockRealSettings = false;
	mockPlatform.isWeb = true;
	mockUuid = 'amy-uuid';
	globals.initialProps = undefined;
});
afterAll(() => {
	delete globals.initialProps;
});

it('turning PINs off unlocks a locked till', () => {
	const view = render(<TillLockBridge />);
	act(() => lockTill('amy-uuid'));
	expect(getTillLock().locked).toBe(true);
	mockSettings = PIN_SETTINGS_OFF;
	view.rerender(<TillLockBridge />);
	expect(getTillLock().locked).toBe(false);
});

it('browser till with a PIN starts locked and hands the verifier to storePinVerifier', () => {
	globals.initialProps = boot(verifier);
	const view = render(<TillLockBridge />);
	expect(getTillLock()).toMatchObject({ locked: true, by: 'amy-uuid' });
	expect(mockStorePinVerifier).toHaveBeenCalledWith(7, verifier);
	// A page load never lifts the offline lock: no options argument.
	expect(mockStorePinVerifier.mock.calls[0]).toHaveLength(2);
	// Decided once per page load: an unlock is not undone by a later render.
	act(() => resetTillLockForTests());
	act(() => lockTill('amy-uuid'));
	view.rerender(<TillLockBridge />);
	expect(mockStorePinVerifier).toHaveBeenCalledTimes(1);
});

it('browser till without a PIN, or with PINs off, does not lock', () => {
	globals.initialProps = boot(null);
	render(<TillLockBridge />).unmount();
	expect(getTillLock().locked).toBe(false);

	resetTillLockForTests();
	mockStorePinVerifier.mockClear();
	mockSettings = PIN_SETTINGS_OFF;
	globals.initialProps = boot(verifier);
	render(<TillLockBridge />).unmount();
	expect(getTillLock().locked).toBe(false);
	expect(mockStorePinVerifier).not.toHaveBeenCalled();
});

it('PINs off then on after mount locks the browser till', () => {
	mockSettings = PIN_SETTINGS_OFF;
	globals.initialProps = boot(verifier);
	const view = render(<TillLockBridge />);
	expect(getTillLock().locked).toBe(false);
	mockSettings = PINS_ON;
	view.rerender(<TillLockBridge />);
	expect(getTillLock()).toMatchObject({ locked: true, by: 'amy-uuid' });
});

it('a page already unlocked since load does not start-lock when PINs turn on', () => {
	mockSettings = PIN_SETTINGS_OFF;
	globals.initialProps = boot(verifier);
	const view = render(<TillLockBridge />);
	act(() => lockTill('amy-uuid'));
	// PINs are off: the bridge unlocks it, and that counts as unlocked since load.
	expect(getTillLock().locked).toBe(false);
	mockSettings = PINS_ON;
	view.rerender(<TillLockBridge />);
	expect(getTillLock().locked).toBe(false);
});

it('native boot never starts locked', () => {
	mockPlatform.isWeb = false;
	globals.initialProps = boot(verifier);
	render(<TillLockBridge />);
	expect(getTillLock().locked).toBe(false);
	expect(mockStorePinVerifier).not.toHaveBeenCalled();
});

it('a PIN removed in the store clears the offline verifier and does not lock', () => {
	globals.initialProps = boot(null);
	render(<TillLockBridge />);
	expect(mockStorePinVerifier).toHaveBeenCalledWith(7, null);
	expect(getTillLock().locked).toBe(false);
});

it('a PIN removed in boot props without a site clears nothing', () => {
	globals.initialProps = { wp_credentials: { id: 7, pin_verifier: null } };
	render(<TillLockBridge />);
	expect(mockStorePinVerifier).not.toHaveBeenCalled();
});

it('an older plugin that sends no pin_verifier key clears nothing', () => {
	globals.initialProps = { site: { url: 'https://shop.test' }, wp_credentials: { id: 7 } };
	render(<TillLockBridge />);
	expect(mockStorePinVerifier).not.toHaveBeenCalled();
	expect(getTillLock().locked).toBe(false);
});

it('the boot lock waits for the cashier uuid instead of spending the check (fail closed)', () => {
	mockUuid = '';
	globals.initialProps = boot(verifier);
	const view = render(<TillLockBridge />);
	expect(getTillLock().locked).toBe(false);
	mockUuid = 'amy-uuid';
	view.rerender(<TillLockBridge />);
	expect(getTillLock()).toMatchObject({ locked: true, by: 'amy-uuid' });
});

// Pinned by the front desk (9 Dec 2026): the lock covers only the page scene (#4106). Remove this test only in the PR that fixes #4106 or wires slice 630's settings after it.
it('the real usePinSettings keeps a browser till with a PIN and store PINs on unlocked until #4106', () => {
	mockRealSettings = true;
	globals.initialProps = {
		...boot(verifier),
		store: { cashier_pins: true, lock_after: '5' },
		wp_credentials: { id: 7, uuid: 'u', pin_verifier: verifier },
	};
	render(<TillLockBridge />);
	expect(getTillLock().locked).toBe(false);
	expect(mockStorePinVerifier).not.toHaveBeenCalled();
});
