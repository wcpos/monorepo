import * as React from 'react';

import { useDocField } from '@wcpos/query';

import { ExtraDataContext } from '../contexts/extra-data/context';

export interface StoredValueExtension {
	id: string;
	order_shape: 'reduces_total' | 'coupon_line';
	/** Present only for coupon_line. */
	tax: 'after' | 'before' | null;
	types: string[];
}
export interface StoredValueContract {
	rev: string;
	/** In the contract's own order (sorted by id). Never empty. */
	extensions: StoredValueExtension[];
}

/** The stored-value gate (#4035 row a). null means today's till, unchanged. */
export function storedValueContract(value: unknown): StoredValueContract | null {
	if (!value || typeof value !== 'object') return null;
	const { versions, host_capabilities, rev, extensions } = value as Record<string, unknown>;
	if (!Array.isArray(versions) || !versions.includes('2026-12')) return null;
	if (!Array.isArray(host_capabilities) || !host_capabilities.includes('stored_value')) return null;
	if (typeof rev !== 'string' || !rev || !Array.isArray(extensions)) return null;

	const usable: StoredValueExtension[] = [];
	for (const entry of extensions) {
		if (!entry || typeof entry !== 'object') continue;
		const { id, applies_as, order_shape, identifier_types, offline, tax, types } = entry;
		if (typeof id !== 'string' || !id || applies_as !== 'tender' || offline !== 'none') continue;
		if (order_shape !== 'reduces_total' && order_shape !== 'coupon_line') continue;
		if (!Array.isArray(identifier_types) || !identifier_types.includes('code')) continue;
		usable.push({
			id,
			order_shape,
			tax: tax === 'after' || tax === 'before' ? tax : null,
			types: Array.isArray(types) ? types.filter((type) => typeof type === 'string') : [],
		});
	}
	return usable.length ? { rev, extensions: usable } : null;
}

export function useStoredValueContract(): StoredValueContract | null {
	const context = React.useContext(ExtraDataContext);
	const value = useDocField(context?.extraData ?? null, (document) => document.posContract);
	return React.useMemo(() => storedValueContract(value), [value]);
}
