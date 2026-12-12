import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { PERMISSION_REFUSALS, permissionRefusalOf } from './permission-refusals';

const CORE_EN = resolve(
	dirname(fileURLToPath(import.meta.url)),
	'../../../core/src/contexts/translations/locales/en/core.json'
);

describe('PERMISSION_REFUSALS (roadmap#627)', () => {
	it('every code ends in _not_permitted', () => {
		for (const code of Object.keys(PERMISSION_REFUSALS)) {
			expect(code).toMatch(/^wcpos_[a-z_]+_not_permitted$/);
		}
	});

	it('every message key exists in core.json and none ends in _one or _other', () => {
		const catalog = JSON.parse(readFileSync(CORE_EN, 'utf8')) as Record<string, string>;
		for (const { messageKey } of Object.values(PERMISSION_REFUSALS)) {
			expect(messageKey).toMatch(/^permissions\.refused_/);
			expect(messageKey).not.toMatch(/_(one|other)$/);
			expect(typeof catalog[messageKey]).toBe('string');
		}
	});

	it('names the restorable and the outright codes', () => {
		const byKind = (kind: string) =>
			Object.entries(PERMISSION_REFUSALS)
				.filter(([, row]) => row.kind === kind)
				.map(([code]) => code)
				.sort();
		expect(byKind('restorable')).toEqual([
			'wcpos_coupon_not_permitted',
			'wcpos_custom_line_not_permitted',
			'wcpos_discount_not_permitted',
			'wcpos_price_not_permitted',
			'wcpos_reassign_not_permitted',
			'wcpos_tax_not_permitted',
		]);
		expect(byKind('outright')).toEqual([
			'wcpos_order_status_not_permitted',
			'wcpos_refund_not_permitted',
			'wcpos_reopen_not_permitted',
			'wcpos_void_not_permitted',
		]);
	});

	it('permissionRefusalOf returns the row for a table code', () => {
		expect(permissionRefusalOf('wcpos_void_not_permitted')).toEqual({
			permission: 'void_woocommerce_pos_sales',
			messageKey: 'permissions.refused_void',
			kind: 'outright',
		});
	});

	it('permissionRefusalOf returns null for an unrelated reason, undefined and a non-string', () => {
		expect(permissionRefusalOf('woocommerce_rest_cannot_delete')).toBeNull();
		expect(permissionRefusalOf('toString')).toBeNull();
		expect(permissionRefusalOf(undefined)).toBeNull();
		expect(permissionRefusalOf(403)).toBeNull();
		expect(permissionRefusalOf({ code: 'wcpos_void_not_permitted' })).toBeNull();
	});
});
