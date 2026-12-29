import { TAX_ID_PLACEHOLDERS } from './labels';
import { isValidTaxIdFormat } from './validators';

import type { TaxIdType } from './types';

jest.mock('../../contexts/translations', () => ({ useT: () => (key: string) => `t:${key}` }));

const EXAMPLES = (Object.entries(TAX_ID_PLACEHOLDERS) as [TaxIdType, string][]).filter(
	([, example]) => example !== ''
);

describe('isValidTaxIdFormat', () => {
	it('has an example for every type but "other"', () => {
		expect(EXAMPLES).toHaveLength(13);
	});

	it.each(EXAMPLES)('accepts the form’s own %s example, %s', (type, example) => {
		expect(isValidTaxIdFormat(type, example)).toBe(true);
	});

	it.each([
		['22AAAAA0000A1Z5', true, 'a digit as the entity character'],
		['27ABCDE1234FAZ9', true, 'a letter as the entity character'],
		['22 aaaaa 0000 a1z5', true, 'spaces and lower case'],
		['22AAAAA0000A11Z5', false, '16 characters'],
		['22AAAAA0000AZ5', false, '14 characters'],
		['22AAAAA0000A1X5', false, 'no Z'],
	])('in_gst %s is %s: %s', (value, expected) => {
		expect(isValidTaxIdFormat('in_gst', value)).toBe(expected);
	});
});
