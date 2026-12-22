import { blankLeftOut, dropWithheldBlanks } from './withheld-contact-details';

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
	it('keeps blanks only for contact keys the customer carries in each address', () => {
		const customer = { billing: { phone: '123' }, shipping: { company: '' } };
		const payload = {
			billing: { phone: '', company: '' },
			shipping: { phone: '', company: '' },
		};
		expect(dropWithheldBlanks(payload, customer)).toStrictEqual({
			billing: { phone: '' },
			shipping: { company: '' },
		});
	});

	it('drops shipping blanks when shipping is missing and keeps a typed value', () => {
		const payload = { shipping: { phone: '', address_1: '12 High Street' } };
		expect(dropWithheldBlanks(payload, { billing: { phone: '123' } })).toStrictEqual({
			shipping: { address_1: '12 High Street' },
		});
	});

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

describe('blankLeftOut', () => {
	it('leaves a missing shipping phone out on a stored order and clears the other shipping keys, without changing its inputs', () => {
		const address = { billing: { phone: '123' }, shipping: {} };
		const order = { id: 99, customer_id: 42, shipping: { phone: '456' } };
		const customer = { id: 7, shipping: {} };
		const snapshot = JSON.parse(JSON.stringify({ address, order, customer }));
		const result = blankLeftOut(address, order, customer);
		expect(result.shipping).not.toHaveProperty('phone');
		expect(result.shipping).toStrictEqual({ company: '', address_1: '', address_2: '' });
		expect(result.billing).toHaveProperty('phone', '123');
		expect({ address, order, customer }).toStrictEqual(snapshot);
	});

	it('leaves a key out when the customer carries it', () => {
		const customer = { id: 7, shipping: { company: 'Engines' } };
		const result = blankLeftOut({ billing: {}, shipping: {} }, { id: 99 }, customer);
		expect(result.shipping).not.toHaveProperty('company');
		expect(result.shipping).toHaveProperty('address_1', '');
	});

	it('writes blanks for empty strings and whitespace on an unsent order', () => {
		const order = { billing: { phone: '  ' }, shipping: { company: '', phone: '' } };
		const result = blankLeftOut({ billing: {}, shipping: {} }, order, { id: 7 });
		expect(result).toStrictEqual({ billing: { phone: '' }, shipping: { company: '' } });
	});

	it('adds no blank for a missing key on an unsent order', () => {
		const order = { billing: {}, shipping: {} };
		const result = blankLeftOut({ billing: {}, shipping: {} }, order, { id: 7 });
		expect(result).toStrictEqual({ billing: {}, shipping: {} });
	});

	it('writes a blank when the stored order belongs to the same customer', () => {
		const order = { id: 99, customer_id: 7, billing: { phone: '123' } };
		const result = blankLeftOut({ billing: {}, shipping: {} }, order, { id: 7 });
		expect(result.billing).toHaveProperty('phone', '');
	});
});
