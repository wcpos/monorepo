import * as React from 'react';

import { Platform } from '@wcpos/utils/platform';

import { useStoreSession } from '../../contexts/app-state';
import { type PinSettings, usePinSettings } from './pin-settings';
import { claimBootLockCheck, lockTill, unlockTill, useTillLock } from './till-lock-store';
import { type PinVerifier, storePinVerifier } from './verify-pin-offline';

type BootProps = { site?: unknown; wp_credentials?: { id?: unknown; pin_verifier?: unknown } };

function bootVerifier(initialProps: unknown): PinVerifier | null {
	const verifier = (initialProps as BootProps | null | undefined)?.wp_credentials?.pin_verifier;
	return verifier && typeof verifier === 'object' ? (verifier as PinVerifier) : null;
}

/**
 * A till opened from WordPress starts locked when PINs are on and the signed-in user has a PIN.
 * A user with no PIN is not locked: the WordPress login is the boundary (contract §11).
 */
export function browserTillStartsLocked(initialProps: unknown, settings: PinSettings): boolean {
	const props = initialProps as BootProps | null | undefined;
	return settings.cashierPins && !!props?.site && bootVerifier(initialProps) !== null;
}

/** Mounted once in the app layout: keeps the lock in step with the store's PIN setting. */
export function TillLockBridge(): null {
	const settings = usePinSettings();
	const { locked } = useTillLock();
	const { wpCredentials } = useStoreSession();
	// The setting is an external value: PINs turned off means no lock, so "off" changes nothing.
	React.useEffect(() => {
		if (!settings.cashierPins && locked) unlockTill();
	}, [settings.cashierPins, locked]);
	// Once per page load, on web, the first time PINs read as on: an unresolved or off setting
	// never spends the check, so a setting that loads late still locks (fail closed).
	React.useEffect(() => {
		// Not before the cashier is known: a check spent without a uuid could not lock (fail open).
		if (!Platform.isWeb || !settings.cashierPins || !wpCredentials.uuid) return;
		if (!claimBootLockCheck()) return;
		const initialProps = (globalThis as { initialProps?: unknown }).initialProps;
		const props = initialProps as BootProps | null | undefined;
		const creds = props?.wp_credentials;
		// A PIN removed in the store (key sent as null) clears this device's offline verifier.
		// An absent key (undefined) is an older plugin that does not send it: nothing changes.
		if (props?.site && creds && typeof creds === 'object' && creds.pin_verifier === null) {
			const userId = Number(creds.id);
			if (Number.isInteger(userId) && userId > 0) void storePinVerifier(userId, null);
		}
		if (!browserTillStartsLocked(initialProps, settings)) return;
		const id = Number((initialProps as BootProps).wp_credentials?.id);
		void storePinVerifier(id, bootVerifier(initialProps));
		if (wpCredentials.uuid) lockTill(wpCredentials.uuid);
	}, [settings, wpCredentials.uuid]);
	return null;
}
