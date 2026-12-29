import { describe, expect, it } from 'vitest';

import { isTaxIdMeta, withoutTaxIdMeta } from './taxIdMeta';

import type { RecordMutation } from '../recordMutation';

const OWN_KEYS = ['_wcpos_tax_ids', '_wcpos_tax_ids_owned_keys', '_wcpos_tax_ids_verified'];
const LISTED = ['_billing_vat_number'];
const VAT = { id: 9, key: '_billing_vat_number', value: 'DE222222222' };
const NOTE = { id: 3, key: 'note', value: 'x' };

function mutation(
	payload: Record<string, unknown>,
	operation: RecordMutation['operation'] = 'update'
): RecordMutation {
	return {
		mutationId: 'm-1',
		collectionName: 'orders',
		operation,
		recordId: 'r-1',
		origin: 'existing',
		payload,
		baseRevision: 'sha256:r1',
		queuedAt: '2026-07-10T00:00:00.000Z',
	};
}

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === 'object') {
		Object.values(value).forEach(deepFreeze);
		Object.freeze(value);
	}
	return value;
}

describe('isTaxIdMeta', () => {
	it('U1: matches an order key exactly', () => {
		const matches = isTaxIdMeta('orders', LISTED);
		expect(matches('_billing_vat_number')).toBe(true);
		expect(matches('billing_vat_number')).toBe(false);
	});

	it.each(['billing_vat_number', '_billing_vat_number'])(
		'U2: ignores leading underscores on a customer key (listed as %s)',
		(listed) => {
			const matches = isTaxIdMeta('customers', [listed]);
			expect(matches('billing_vat_number')).toBe(true);
			expect(matches('_billing_vat_number')).toBe(true);
			expect(matches('__billing_vat_number')).toBe(true);
			expect(matches('billingvat_number')).toBe(false);
			expect(matches('wcpos_tax_ids')).toBe(true);
		}
	);

	it.each(['orders', 'customers'])('U3: matches our own %s keys only with a site list', (name) => {
		expect(OWN_KEYS.map(isTaxIdMeta(name, LISTED))).toEqual([true, true, true]);
		expect(OWN_KEYS.map(isTaxIdMeta(name, []))).toEqual([false, false, false]);
		expect(OWN_KEYS.map(isTaxIdMeta(name))).toEqual([false, false, false]);
	});

	it('U4: matches nothing in another collection', () => {
		expect([...LISTED, ...OWN_KEYS].some(isTaxIdMeta('products', LISTED))).toBe(false);
	});

	it.each([undefined, null, 9])('U5: never matches the non-string key %s', (key) => {
		expect(isTaxIdMeta('orders', LISTED)(key)).toBe(false);
		expect(isTaxIdMeta('customers', LISTED)(key)).toBe(false);
	});
});

describe('withoutTaxIdMeta', () => {
	it.each([
		['a create', mutation({ meta_data: [VAT] }, 'create')],
		['a delete', mutation({ meta_data: [VAT] }, 'delete')],
		['an update without meta_data', mutation({ tax_ids: [] })],
		['an update whose meta_data is not an array', mutation({ meta_data: 'broken' })],
	])('U6: hands back %s itself', (_name, row) => {
		expect(withoutTaxIdMeta(row, LISTED)).toBe(row);
	});

	it('U7: leaves a record with no tax ID the same, byte for byte', () => {
		const row = mutation({ status: 'pending', meta_data: [NOTE], customer_note: 'kept' });
		const result = withoutTaxIdMeta(row, LISTED);
		expect(result).toEqual(row);
		expect(JSON.stringify(result)).toBe(JSON.stringify(row));
	});

	it('U8: keeps a null entry', () => {
		const row = mutation({ meta_data: [null, VAT, NOTE] });
		expect(withoutTaxIdMeta(row, LISTED).payload.meta_data).toEqual([null, NOTE]);
	});

	it('U9: does not change its input', () => {
		const row = deepFreeze(mutation({ tax_ids: [], meta_data: [VAT, NOTE] }));
		expect(withoutTaxIdMeta(row, LISTED).payload).toEqual({ tax_ids: [], meta_data: [NOTE] });
		expect(row.payload).toEqual({ tax_ids: [], meta_data: [VAT, NOTE] });
	});
});
