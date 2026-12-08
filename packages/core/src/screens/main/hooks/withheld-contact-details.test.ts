import { dropWithheldBlanks } from './withheld-contact-details';

const BLANK_BILLING = {
	first_name: 'Ada',
	last_name: 'Lovelace',
	company: '',
	address_1: '',
	address_2: '',
	city: 'London',
	state: '',
	postcode: 'N1',
	country: 'GB',
	email: '',
	phone: '',
};
const BLANK_SHIPPING = {
	first_name: 'Ada',
	last_name: '',
	company: '',
	address_1: '',
	address_2: '',
	city: '',
	state: '',
	postcode: '',
	country: '',
	phone: '',
};

describe('dropWithheldBlanks', () => {
	it('drops a blank withheld key at the top level, in billing and in shipping', () => {
		expect(
			dropWithheldBlanks({ email: '', billing: BLANK_BILLING, shipping: BLANK_SHIPPING })
		).toEqual({
			billing: {
				first_name: 'Ada',
				last_name: 'Lovelace',
				city: 'London',
				state: '',
				postcode: 'N1',
				country: 'GB',
			},
			shipping: {
				first_name: 'Ada',
				last_name: '',
				city: '',
				state: '',
				postcode: '',
				country: '',
			},
		});
	});

	it('drops null, undefined and whitespace-only withheld values', () => {
		const result = dropWithheldBlanks({
			email: null,
			billing: { email: undefined, phone: '   ', company: null, address_1: '\t', city: 'Leeds' },
			shipping: { phone: null, company: undefined, address_2: ' ' },
		});
		expect(result).toEqual({ billing: { city: 'Leeds' }, shipping: {} });
		expect('email' in result).toBe(false);
		expect('email' in (result.billing as object)).toBe(false);
	});

	it('keeps a typed withheld value', () => {
		const payload = {
			email: 'ada@example.com',
			billing: {
				email: 'bill@example.com',
				phone: '0123',
				company: 'Analytical',
				address_1: '1 St',
			},
			shipping: { phone: '0456', company: 'Engines', address_1: '2 Rd', address_2: 'Flat 3' },
		};
		expect(dropWithheldBlanks(payload)).toEqual(payload);
	});

	it('keeps blank kept keys: names, city, state, postcode, country', () => {
		const kept = { first_name: '', last_name: '', city: '', state: '', postcode: '', country: '' };
		expect(
			dropWithheldBlanks({ first_name: '', last_name: '', billing: kept, shipping: kept })
		).toEqual({ first_name: '', last_name: '', billing: kept, shipping: kept });
	});

	it('adds no billing or shipping the payload did not carry, and leaves a null one alone', () => {
		expect(dropWithheldBlanks({ email: '', status: 'pending' })).toEqual({ status: 'pending' });
		expect('billing' in dropWithheldBlanks({ email: '' })).toBe(false);
		expect('shipping' in dropWithheldBlanks({ email: '' })).toBe(false);
		expect(dropWithheldBlanks({ billing: null, shipping: undefined })).toEqual({
			billing: null,
			shipping: undefined,
		});
		const withUndefined = dropWithheldBlanks({ billing: null, shipping: undefined });
		expect('shipping' in withUndefined).toBe(true);
	});

	it('does not mutate its input', () => {
		const payload = {
			email: '',
			billing: { ...BLANK_BILLING },
			shipping: { ...BLANK_SHIPPING },
		};
		const snapshot = JSON.parse(JSON.stringify(payload));
		const result = dropWithheldBlanks(payload);
		expect(payload).toEqual(snapshot);
		expect(result).not.toBe(payload);
		expect(result.billing).not.toBe(payload.billing);
		expect(result.shipping).not.toBe(payload.shipping);
	});
});
