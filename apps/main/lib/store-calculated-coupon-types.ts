// AppStack's extra-data provider owns the catalogue; the cached engine reads it at each order ack.
let types: ReadonlySet<string> | null = null;

export function setStoreCalculatedCouponTypes(next: ReadonlySet<string> | null): void {
	types = next;
}

export function getStoreCalculatedCouponTypes(): ReadonlySet<string> | null {
	return types;
}
