import { describe, expect, it } from 'vitest';

import { stripNonStringMetaDisplayFields } from './strip-order-meta-display';

describe('stripNonStringMetaDisplayFields', () => {
	it('removes object display fields without changing values or string display fields', () => {
		const value = { price: '45' };
		const input = {
			meta_data: [
				{
					key: '_woocommerce_pos_data',
					value,
					display_key: { label: 'POS data' },
					display_value: { price: '45' },
				},
				{ key: 'Size', value: 'L', display_key: 'Size', display_value: 'L' },
				null,
			],
		};

		const output = stripNonStringMetaDisplayFields(input);

		expect(output.meta_data).toEqual([
			{ key: '_woocommerce_pos_data', value },
			{ key: 'Size', value: 'L', display_key: 'Size', display_value: 'L' },
		]);
		expect(output.meta_data[0]?.value).toBe(value);
		expect(input.meta_data[0]).toHaveProperty('display_key');
		expect(input.meta_data[0]).toHaveProperty('display_value');
		expect(output).not.toBe(input);
		expect(output.meta_data).not.toBe(input.meta_data);
		expect(output.meta_data[1]).toBe(input.meta_data[1]);
	});

	it('strips nested meta_data from every order line collection', () => {
		const poison = () => ({
			meta_data: [{ key: 'Data', value: { kept: true }, display_value: { poison: true } }],
		});
		const input = {
			line_items: [poison()],
			shipping_lines: [poison()],
			fee_lines: [poison()],
			coupon_lines: [poison()],
			tax_lines: [poison()],
		};

		const output = stripNonStringMetaDisplayFields(input);

		for (const field of [
			'line_items',
			'shipping_lines',
			'fee_lines',
			'coupon_lines',
			'tax_lines',
		] as const) {
			expect(output[field][0].meta_data).toEqual([{ key: 'Data', value: { kept: true } }]);
			expect(input[field][0].meta_data[0]).toHaveProperty('display_value');
		}
	});

	it('M5: drops entries that are not objects and keeps the objects as they are (#4434)', () => {
		const first = { key: 'a', value: null };
		const second = { key: 'b', value: 'x' };
		const input = { meta_data: [first, null, 'text', 7, ['x'], second] };

		const output = stripNonStringMetaDisplayFields(input);

		expect(output.meta_data).toHaveLength(2);
		expect(output.meta_data[0]).toBe(first);
		expect(output.meta_data[1]).toBe(second);
		expect(input.meta_data).toEqual([first, null, 'text', 7, ['x'], second]);
	});

	it('M6: returns the input itself when every entry is a clean object', () => {
		const meta_data = [{ key: 'a', value: null }, { key: 'b', value: 'x', display_key: 'B' }, {}];
		const input = { meta_data, line_items: [{ meta_data }] };

		expect(stripNonStringMetaDisplayFields(input)).toBe(input);
	});

	it('leaves unsupported shapes unchanged', () => {
		const input = {
			meta_data: 'not-an-array',
			line_items: [null, { meta_data: 'not-an-array' }],
		};

		expect(stripNonStringMetaDisplayFields(input)).toBe(input);
	});
});
