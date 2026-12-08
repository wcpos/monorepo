import * as React from 'react';

import { requestCashierSheet } from '../../screens/main/components/cashier-entry/cashier-sheet-request';

/** In memory only (635A-1): the browser till locks again on every page load by rule. */
export type TillLock = { locked: false } | { locked: true; by: string; at: number };

const UNLOCKED: TillLock = { locked: false };
let lock: TillLock = UNLOCKED;
let bootChecked = false;
const listeners = new Set<() => void>();

function set(next: TillLock) {
	lock = next;
	listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function getTillLock(): TillLock {
	return lock;
}

export function useTillLock(): TillLock {
	return React.useSyncExternalStore(subscribe, getTillLock, getTillLock);
}

/**
 * Records the lock and asks the focused cashier entry for the sheet. It decides nothing: callers
 * check `usePinSettings().cashierPins` first. `by` is the locking cashier's wp credential uuid.
 */
export function lockTill(by: string, nowMs: number = Date.now()): void {
	if (lock.locked) return;
	set({ locked: true, by, at: nowMs });
	requestCashierSheet();
}

export function unlockTill(): void {
	if (!lock.locked) return;
	// A till unlocked since load has passed its start lock: the check is spent.
	bootChecked = true;
	set(UNLOCKED);
}

/**
 * True the first time only: the browser till's start lock is decided once per page load, and
 * never after the page has been unlocked. The bridge claims it only once PINs read as on.
 */
export function claimBootLockCheck(): boolean {
	if (bootChecked) return false;
	bootChecked = true;
	return true;
}

export function resetTillLockForTests(): void {
	set(UNLOCKED);
	bootChecked = false;
}
