import ZSchemaModule from 'z-schema';

import { storesLiteral } from './stores';

/**
 * Validates against the real store schema with the same validator RxDB installs in
 * dev builds (`wrappedValidateZSchemaStorage` wraps z-schema). Production builds run
 * unvalidated, so a schema that is too narrow does not fail there — it fails for
 * developers, and it would fail for merchants the moment validation is ever turned
 * on. That asymmetry is why these are pinned here rather than left to be noticed.
 */
// The package is CJS with a `default` key; whether the import already unwraps it
// depends on the interop setting, so accept either shape.
const ZSchema = ((ZSchemaModule as unknown as { default?: unknown }).default ?? ZSchemaModule) as {
	create: () => { validate: (doc: unknown, schema: unknown) => boolean };
};

function validateStore(doc: Record<string, unknown>) {
	// This z-schema build throws on an invalid document rather than returning false.
	return ZSchema.create().validate(doc, storesLiteral as unknown as object);
}

it('the validator itself is wired up — a bad schema path would make every case vacuous', () => {
	expect(typeof ZSchema.create).toBe('function');
	expect(validateStore({ localID: 'a' })).toBe(true);
});

describe('stores schema — shipping_tax_class', () => {
	/**
	 * The regression. Tax classes are user-definable in WooCommerce, and
	 * useTaxClassOptions builds its options from the server's tax-class list, so a
	 * merchant who adds "luxury" can select it for shipping. The schema used to
	 * enum only WooCommerce's four built-in classes and rejected it.
	 */
	it('accepts a merchant-defined tax class', () => {
		expect(() => validateStore({ localID: 'a', shipping_tax_class: 'luxury' })).not.toThrow();
	});

	/**
	 * The two values that are not slugs still have to pass: 'inherit' means "follow
	 * the cart items", and '' is how WooCommerce REST spells the standard class.
	 */
	it.each(['inherit', '', 'reduced-rate', 'zero-rate'])(
		'still accepts the built-in value %p',
		(value) => {
			expect(() => validateStore({ localID: 'a', shipping_tax_class: value })).not.toThrow();
		}
	);

	it('still rejects a non-string', () => {
		expect(() => validateStore({ localID: 'a', shipping_tax_class: 42 })).toThrow();
	});
});

describe('stores schema — tracking_consent', () => {
	it('accepts an allowed consent value', () => {
		expect(() => validateStore({ localID: 'a', tracking_consent: 'allowed' })).not.toThrow();
	});

	it('rejects an unknown consent value', () => {
		expect(() => validateStore({ localID: 'a', tracking_consent: 'maybe' })).toThrow();
	});

	it('accepts a document without tracking consent', () => {
		expect(() => validateStore({ localID: 'a' })).not.toThrow();
	});
});

describe('stores schema — display', () => {
	it('accepts the server advertisement', () => {
		expect(() =>
			validateStore({
				localID: 'a',
				display: { contract: 1, signaling: '/wcpos/v2/display' },
			})
		).not.toThrow();
	});

	it('rejects a malformed advertisement', () => {
		expect(() => validateStore({ localID: 'a', display: { contract: '1' } })).toThrow();
	});

	it('accepts a document without a display advertisement', () => {
		expect(() => validateStore({ localID: 'a' })).not.toThrow();
	});
});

describe('stores schema — till settings and locks (roadmap#630)', () => {
	it('accepts a store with till settings, locks and a stash; rejects a fourth quick discount', () => {
		const store = {
			localID: 'a',
			auto_show_receipt: false,
			auto_print_receipt: true,
			quick_discounts: [5, 10, 20],
			till_locks: {
				auto_show_receipt: true,
				auto_print_receipt: false,
				quick_discounts: false,
				default_customer: false,
				currency_format: true,
				tax_display: false,
			},
			till_setting_stash: { currency: 'EUR', price_num_decimals: 3 },
		};
		expect(() => validateStore(store)).not.toThrow();
		const eight = [5, 10, 15, 20, 25, 30, 40, 50];
		expect(() => validateStore({ ...store, quick_discounts: eight })).not.toThrow();
		expect(() => validateStore({ ...store, quick_discounts: [...eight, 60] })).toThrow();
		expect(() =>
			validateStore({ ...store, till_locks: { ...store.till_locks, unknown_group: true } })
		).toThrow();
	});
});
