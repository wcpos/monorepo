import * as React from 'react';

// Module state, not hook state: the first-receipt drawer allowance belongs to the sale, not the
// mount, so a remount or a second receipt view of the same order cannot open the drawer again (#4094).
const printedSales = new Set<string>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

export function markSaleReceiptPrinted(uuid: string): void {
	if (printedSales.has(uuid)) return;
	printedSales.add(uuid);
	notify();
}

export function resetSaleReceiptPrints(): void {
	printedSales.clear();
	notify();
}

export function useSaleReceiptPrinted(uuid: string | undefined): boolean {
	const read = () => (uuid ? printedSales.has(uuid) : false);
	return React.useSyncExternalStore(subscribe, read, read);
}
