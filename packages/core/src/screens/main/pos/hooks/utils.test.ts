/**
 * @jest-environment node
 */
import type { ProductDocument, TaxId } from '@wcpos/database';

import {
	convertProductToLineItemWithoutTax,
	convertVariationToLineItemWithoutTax,
	detectNewCartLines,
	ensurePosOrderIdentityMeta,
	findByProductVariationID,
	transformCustomerJSONToOrderJSON,
} from './utils';

import type { CartLineRow } from './utils';

// Logger mocks are provided by moduleNameMapper in jest.config.js

describe('Utilities', () => {
	describe('ensurePosOrderIdentityMeta', () => {
		it('appends missing POS identity entries', () => {
			expect(
				ensurePosOrderIdentityMeta([{ key: 'custom', value: 'keep' }], {
					userId: 7,
					storeId: 11,
					taxBasedOn: 'billing',
					registerId: 'register',
					tillId: 'till',
				})
			).toEqual([
				{ key: 'custom', value: 'keep' },
				{ key: '_pos_user', value: '7' },
				{ key: '_pos_store', value: '11' },
				{ key: '_wcpos_register', value: 'register' },
				{ key: '_wcpos_till', value: 'till' },
				{ key: '_woocommerce_pos_tax_based_on', value: 'billing' },
			]);
		});

		it('preserves existing POS identity values', () => {
			const existing = [
				{ key: '_pos_user', value: '3' },
				{ key: '_pos_store', value: '4' },
				{ key: '_wcpos_register', value: 'previous-register' },
				{ key: '_wcpos_till', value: 'previous-till' },
				{ key: '_woocommerce_pos_tax_based_on', value: 'shipping' },
			];
			expect(
				ensurePosOrderIdentityMeta(existing, {
					userId: 7,
					storeId: 11,
					taxBasedOn: 'billing',
					registerId: 'register',
					tillId: 'till',
				})
			).toEqual(existing);
		});

		it('rebinds only the register when an empty cart starts after a switch', () => {
			const existing = [
				{ key: '_wcpos_register', value: 'A' },
				{ key: '_pos_user', value: '3' },
			];
			const meta = ensurePosOrderIdentityMeta(
				existing,
				{ userId: 7, storeId: 11, registerId: 'B' },
				true
			);
			expect(meta).toContainEqual({ key: '_wcpos_register', value: 'B' });
			expect(meta).not.toContainEqual({ key: '_wcpos_register', value: 'A' });
			expect(meta).toContainEqual({ key: '_pos_user', value: '3' });
		});

		it('omits the store entry for the default store', () => {
			expect(
				ensurePosOrderIdentityMeta([], { userId: 7, storeId: 0, taxBasedOn: 'base' })
			).not.toContainEqual(expect.objectContaining({ key: '_pos_store' }));
		});

		it('omits the tax entry when tax basis is undefined', () => {
			expect(
				ensurePosOrderIdentityMeta([], { userId: 7, storeId: 11, taxBasedOn: undefined })
			).not.toContainEqual(expect.objectContaining({ key: '_woocommerce_pos_tax_based_on' }));
		});
	});

	// Test findByProductVariationID
	describe('findByProductVariationID', () => {
		it('should return items with matching product ID and variation ID', () => {
			const lineItems = [
				{ product_id: 1, variation_id: 2 },
				{ product_id: 1, variation_id: 0 },
			];
			expect(findByProductVariationID(lineItems, 1, 2)).toEqual([lineItems[0]]);
		});

		it('should return an empty array if no matches found', () => {
			const lineItems = [{ product_id: 2, variation_id: 1 }];
			expect(findByProductVariationID(lineItems, 1, 0)).toEqual([]);
		});

		it('should return undefined and log error if lineItems is not an array', () => {
			type LineItemArray = { product_id: number; variation_id: number }[];
			// Testing runtime behavior with invalid inputs
			expect(findByProductVariationID(null as unknown as LineItemArray, 1, 0)).toBeUndefined();
			expect(findByProductVariationID(undefined as unknown as LineItemArray, 1, 0)).toBeUndefined();
			expect(findByProductVariationID({} as unknown as LineItemArray, 1, 0)).toBeUndefined();
		});

		it('should match items with undefined variation_id as 0', () => {
			const lineItems = [
				{ product_id: 1, variation_id: undefined as number | undefined },
				{ product_id: 1, variation_id: 2 },
			];
			// When searching for variationId=0, items with undefined variation_id should match
			// because (undefined ?? 0) === 0
			expect(
				findByProductVariationID(lineItems as { product_id: number; variation_id: number }[], 1, 0)
			).toEqual([lineItems[0]]);
		});

		it('should return multiple matching items', () => {
			const lineItems = [
				{ product_id: 1, variation_id: 2 },
				{ product_id: 1, variation_id: 2 },
				{ product_id: 1, variation_id: 3 },
			];
			expect(findByProductVariationID(lineItems, 1, 2)).toHaveLength(2);
		});
	});

	// Test transformCustomerJSONToOrderJSON
	describe('transformCustomerJSONToOrderJSON', () => {
		it('should transform a customer JSON object to order JSON format', () => {
			const customer = {
				id: 1,
				email: 'test@example.com',
				first_name: 'John',
				last_name: 'Doe',
				billing: { country: 'US' },
				shipping: {},
			} as Parameters<typeof transformCustomerJSONToOrderJSON>[0];
			const transformed = transformCustomerJSONToOrderJSON(customer, 'CA');
			expect(transformed).toStrictEqual({
				customer_id: 1,
				billing: {
					first_name: 'John',
					last_name: 'Doe',
					city: '',
					state: '',
					postcode: '',
					country: 'US',
					email: 'test@example.com',
				},
				shipping: {
					first_name: '',
					last_name: '',
					city: '',
					state: '',
					postcode: '',
					country: '',
				},
				tax_ids: [],
			});
		});

		it('transformCustomerJSONToOrderJSON with contactDetails false carries no blank withheld key and keeps names, city and country', () => {
			const customer = {
				id: 1,
				first_name: 'John',
				last_name: 'Doe',
				billing: { country: 'US', city: 'Austin' },
				shipping: {},
			} as Parameters<typeof transformCustomerJSONToOrderJSON>[0];
			expect(transformCustomerJSONToOrderJSON(customer, 'CA', { contactDetails: false })).toEqual({
				customer_id: 1,
				billing: {
					first_name: 'John',
					last_name: 'Doe',
					city: 'Austin',
					state: '',
					postcode: '',
					country: 'US',
				},
				shipping: {
					first_name: '',
					last_name: '',
					city: '',
					state: '',
					postcode: '',
					country: '',
				},
				tax_ids: [],
			});
		});

		it('with contactDetails false a blank contact key is left out even when the record carries it', () => {
			const customer = {
				email: '',
				billing: {
					email: '',
					phone: '',
					company: '',
					address_1: '',
					address_2: '',
					city: 'Austin',
				},
				shipping: { company: '', address_1: '', address_2: '' },
			} as Parameters<typeof transformCustomerJSONToOrderJSON>[0];
			const transformed = transformCustomerJSONToOrderJSON(customer, 'CA', {
				contactDetails: false,
			});
			const keys = ['first_name', 'last_name', 'city', 'state', 'postcode', 'country'].sort();
			expect(Object.keys(transformed.billing).sort()).toEqual(keys);
			expect(Object.keys(transformed.shipping).sort()).toEqual(keys);
		});

		it('transformCustomerJSONToOrderJSON without options returns today’s object', () => {
			const customer = {
				id: 1,
				email: 'test@example.com',
				first_name: 'John',
				billing: { country: 'US', phone: '', company: '', address_1: '', address_2: '' },
				shipping: {},
			} as Parameters<typeof transformCustomerJSONToOrderJSON>[0];
			expect(transformCustomerJSONToOrderJSON(customer, 'CA')).toEqual(
				transformCustomerJSONToOrderJSON(customer, 'CA', { contactDetails: true })
			);
			expect(transformCustomerJSONToOrderJSON(customer, 'CA').billing).toMatchObject({
				email: 'test@example.com',
				phone: '',
				company: '',
				address_1: '',
				address_2: '',
			});
		});

		it('a contact key the record carries as an empty string stays an empty string', () => {
			const shipping = { company: '', address_1: '', address_2: '' };
			const billing = { ...shipping, email: '', phone: '' };
			const customer = { billing, shipping } as Parameters<
				typeof transformCustomerJSONToOrderJSON
			>[0];
			expect(transformCustomerJSONToOrderJSON(customer, 'CA')).toMatchObject({ billing, shipping });
		});

		it('the billing email falls back to the account email and is left out only when neither exists', () => {
			const customer = { billing: {} } as Parameters<typeof transformCustomerJSONToOrderJSON>[0];
			for (const email of ['ada@example.com', '']) {
				expect(transformCustomerJSONToOrderJSON({ ...customer, email }, 'CA').billing.email).toBe(
					email
				);
			}
			expect(Object.keys(transformCustomerJSONToOrderJSON(customer, 'CA').billing)).not.toContain(
				'email'
			);
		});

		it('should snapshot customer tax_ids by value', () => {
			const taxIds: TaxId[] = [
				{
					type: 'us_ein',
					value: '12-3456789',
					country: 'US',
					label: null,
					verified: { status: 'verified', source: 'test' },
				},
			];
			const customer = {
				id: 1,
				email: 'test@example.com',
				first_name: 'John',
				last_name: 'Doe',
				billing: { country: 'US' },
				shipping: {},
				tax_ids: taxIds,
			} as Parameters<typeof transformCustomerJSONToOrderJSON>[0];

			const transformed = transformCustomerJSONToOrderJSON(customer, 'CA');
			expect(transformed.tax_ids).toEqual(taxIds);
			expect(transformed.tax_ids).not.toBe(taxIds);
			expect(transformed.tax_ids?.[0]).not.toBe(taxIds[0]);

			taxIds[0].verified = { status: 'pending', source: 'mutated' };
			expect(transformed.tax_ids?.[0]?.verified).toEqual({ status: 'verified', source: 'test' });
		});
	});

	// Test convertProductToLineItemWithoutTax
	describe('convertProductToLineItemWithoutTax', () => {
		it('should convert a product to a line item format', () => {
			const product = {
				id: 1,
				price: '10',
				regular_price: '12',
				tax_status: 'taxable',
			} as ProductDocument;
			const lineItem = convertProductToLineItemWithoutTax(product);
			expect(lineItem.product_id).toBe(1);
			expect(lineItem.meta_data?.length).toBeGreaterThan(0);
		});

		it('should include all basic product properties', () => {
			const product = {
				id: 42,
				name: 'Test Product',
				sku: 'SKU-123',
				tax_class: 'reduced-rate',
				price: '25.00',
				regular_price: '30.00',
				tax_status: 'taxable',
				images: [{ id: 77, src: 'https://example.com/product.jpg' }],
			} as ProductDocument;
			const lineItem = convertProductToLineItemWithoutTax(product);

			expect(lineItem.product_id).toBe(42);
			expect(lineItem.name).toBe('Test Product');
			expect(lineItem.sku).toBe('SKU-123');
			expect(lineItem.tax_class).toBe('reduced-rate');
			expect(lineItem.quantity).toBe(1);
			expect(lineItem.image).toEqual({ id: 77, src: 'https://example.com/product.jpg' });
		});

		it('should include _woocommerce_pos_data in meta_data', () => {
			const product = {
				id: 1,
				price: '10',
				regular_price: '12',
				tax_status: 'taxable',
			} as ProductDocument;
			const lineItem = convertProductToLineItemWithoutTax(product);

			const posData = lineItem.meta_data?.find((m) => m.key === '_woocommerce_pos_data');
			expect(posData).toBeDefined();
			expect(posData?.value).toEqual({
				price: '10',
				regular_price: '12',
				tax_status: 'taxable',
			});
		});

		it('should sanitize empty or undefined prices to "0"', () => {
			const product = {
				id: 1,
				price: '',
				regular_price: undefined,
			} as ProductDocument;
			const lineItem = convertProductToLineItemWithoutTax(product);

			const posData = lineItem.meta_data?.find((m) => m.key === '_woocommerce_pos_data');
			expect(posData?.value).toMatchObject({ price: '0', regular_price: '0' });
		});

		it('should default tax_status to "taxable" if not provided', () => {
			const product = {
				id: 1,
				price: '10',
			} as ProductDocument;
			const lineItem = convertProductToLineItemWithoutTax(product);

			const posData = lineItem.meta_data?.find((m) => m.key === '_woocommerce_pos_data');
			expect(posData?.value).toMatchObject({ tax_status: 'taxable' });
		});

		it('should filter and transfer meta_data based on metaDataKeys', () => {
			const product = {
				id: 1,
				price: '10',
				meta_data: [
					{ key: 'allowed_key', value: 'allowed_value' },
					{ key: 'not_allowed', value: 'ignored' },
					{ key: 'another_allowed', value: 'another_value' },
				],
			} as ProductDocument;
			const lineItem = convertProductToLineItemWithoutTax(product, [
				'allowed_key',
				'another_allowed',
			]);

			// Should include allowed keys plus _woocommerce_pos_data
			expect(lineItem.meta_data).toHaveLength(3);
			expect(lineItem.meta_data?.some((m) => m.key === 'allowed_key')).toBe(true);
			expect(lineItem.meta_data?.some((m) => m.key === 'another_allowed')).toBe(true);
			expect(lineItem.meta_data?.some((m) => m.key === 'not_allowed')).toBe(false);
		});

		it('should not mutate the original product meta_data', () => {
			const originalMetaData = [{ key: 'test', value: 'value' }];
			const product = {
				id: 1,
				price: '10',
				meta_data: originalMetaData,
			} as ProductDocument;
			convertProductToLineItemWithoutTax(product, ['test']);

			expect(originalMetaData).toHaveLength(1);
			expect(originalMetaData[0].key).toBe('test');
		});
	});

	// Test convertVariationToLineItemWithoutTax
	describe('convertVariationToLineItemWithoutTax', () => {
		const parentProduct = {
			id: 100,
			name: 'Variable Product',
		} as ProductDocument;

		const variation = {
			id: 101,
			price: '15',
			regular_price: '20',
			tax_status: 'taxable',
			tax_class: 'standard',
			sku: 'VAR-SKU',
			image: { id: 201, src: 'https://example.com/variation.jpg' },
			attributes: [
				{ id: 1, name: 'Color', option: 'Red' },
				{ id: 2, name: 'Size', option: 'Large' },
			],
		} as Parameters<typeof convertVariationToLineItemWithoutTax>[0];

		it('should convert a variation to a line item format', () => {
			const lineItem = convertVariationToLineItemWithoutTax(variation, parentProduct);

			expect(lineItem.product_id).toBe(100); // Parent product ID
			expect(lineItem.variation_id).toBe(101);
			expect(lineItem.name).toBe('Variable Product');
			expect(lineItem.sku).toBe('VAR-SKU');
			expect(lineItem.quantity).toBe(1);
			expect(lineItem.image).toEqual({ id: 201, src: 'https://example.com/variation.jpg' });
		});

		it('should fall back to the parent product image when the variation has no image', () => {
			const parentWithImage = {
				...parentProduct,
				images: [{ id: 301, src: 'https://example.com/parent.jpg' }],
			} as ProductDocument;
			const lineItem = convertVariationToLineItemWithoutTax(
				{ ...variation, image: null },
				parentWithImage
			);

			expect(lineItem.image).toEqual({ id: 301, src: 'https://example.com/parent.jpg' });
		});

		it('should include variation attributes in meta_data when not provided', () => {
			const lineItem = convertVariationToLineItemWithoutTax(variation, parentProduct);

			// Should have attributes as meta_data
			const colorAttr = lineItem.meta_data?.find((m) => m.key === 'Color');
			const sizeAttr = lineItem.meta_data?.find((m) => m.key === 'Size');

			expect(colorAttr?.value).toBe('Red');
			expect(sizeAttr?.value).toBe('Large');
		});

		it('should use provided metaData for attributes instead of variation attributes', () => {
			const customMetaData = [
				{ key: 'Color', value: 'Blue', display_key: 'Color', display_value: 'Blue' },
			];
			const lineItem = convertVariationToLineItemWithoutTax(
				variation,
				parentProduct,
				customMetaData
			);

			const colorAttr = lineItem.meta_data?.find((m) => m.key === 'Color');
			expect(colorAttr?.value).toBe('Blue');

			// Should not include the variation's attributes
			const sizeAttr = lineItem.meta_data?.find((m) => m.key === 'Size');
			expect(sizeAttr).toBeUndefined();
		});

		it('should include _woocommerce_pos_data with correct values', () => {
			const lineItem = convertVariationToLineItemWithoutTax(variation, parentProduct);

			const posData = lineItem.meta_data?.find((m) => m.key === '_woocommerce_pos_data');
			expect(posData).toBeDefined();
			expect(posData?.value).toEqual({
				price: '15',
				regular_price: '20',
				tax_status: 'taxable',
			});
		});

		it('should filter variation meta_data based on metaDataKeys', () => {
			const variationWithMeta = {
				...variation,
				meta_data: [
					{ key: 'allowed', value: 'yes' },
					{ key: 'not_allowed', value: 'no' },
				],
			};
			const lineItem = convertVariationToLineItemWithoutTax(
				variationWithMeta,
				parentProduct,
				undefined,
				['allowed']
			);

			expect(lineItem.meta_data?.some((m) => m.key === 'allowed')).toBe(true);
			expect(lineItem.meta_data?.some((m) => m.key === 'not_allowed')).toBe(false);
		});

		it('should handle variation with empty attributes array', () => {
			const variationNoAttrs = {
				...variation,
				attributes: [],
			};
			const lineItem = convertVariationToLineItemWithoutTax(variationNoAttrs, parentProduct);

			// Should still have _woocommerce_pos_data
			const posData = lineItem.meta_data?.find((m) => m.key === '_woocommerce_pos_data');
			expect(posData).toBeDefined();
		});

		it('should handle variation with undefined attributes', () => {
			const variationUndefinedAttrs = {
				...variation,
				attributes: undefined,
			};
			const lineItem = convertVariationToLineItemWithoutTax(variationUndefinedAttrs, parentProduct);

			// Should not throw and should have _woocommerce_pos_data
			expect(lineItem.product_id).toBe(100);
			const posData = lineItem.meta_data?.find((m) => m.key === '_woocommerce_pos_data');
			expect(posData).toBeDefined();
		});
	});

	describe('detectNewCartLines', () => {
		const line = (uuid: string, quantity: number): CartLineRow => ({
			uuid,
			type: 'line_items',
			item: { quantity } as CartLineRow['item'],
		});
		const fee = (uuid: string): CartLineRow => ({
			uuid,
			type: 'fee_lines',
			item: {} as CartLineRow['item'],
		});

		it('detects a row that was not in the previous snapshot', () => {
			expect(detectNewCartLines([line('a', 1)], [line('a', 1), line('b', 1)])).toEqual(['b']);
		});

		it('detects every initial row when the previous snapshot is empty (first add)', () => {
			expect(detectNewCartLines([], [line('a', 1)])).toEqual(['a']);
		});

		it('detects a quantity change on an existing line item', () => {
			expect(detectNewCartLines([line('a', 1)], [line('a', 2)])).toEqual(['a']);
		});

		it('returns nothing when rows and quantities are unchanged', () => {
			expect(detectNewCartLines([line('a', 2), fee('f')], [line('a', 2), fee('f')])).toEqual([]);
		});

		it('ignores non-quantity changes on fee lines', () => {
			expect(detectNewCartLines([fee('f')], [fee('f')])).toEqual([]);
		});
	});
});

describe('lineMetaForWrite', () => {
	const { lineMetaForWrite: withPos } = jest.requireActual('./utils') as typeof import('./utils');
	it("replaces the draft's pos_data row with the line's current one and keeps the other rows", () => {
		const formMeta = [
			{ key: 'custom', value: 'edited' },
			{ key: '_woocommerce_pos_data', value: { price: '1', virtual: false } },
		];
		const line = {
			meta_data: [{ key: '_woocommerce_pos_data', value: { price: '2', virtual: true } }],
		};
		expect(withPos(formMeta, line)).toEqual([
			{ key: 'custom', value: 'edited' },
			{ key: '_woocommerce_pos_data', value: { price: '2', virtual: true } },
		]);
	});
	it('drops a just-added row with no id and no key, keeps a saved row with an empty key', () => {
		expect(
			withPos(
				[
					{ key: '', value: '' },
					{ id: 3, key: '', value: 'kept' },
				],
				{ meta_data: [] }
			)
		).toEqual([{ id: 3, key: '', value: 'kept' }]);
	});
	it('drops the draft row when the line has none', () => {
		expect(
			withPos(
				[
					{ key: '_woocommerce_pos_data', value: {} },
					{ key: 'a', value: 1 },
				],
				{ meta_data: [] }
			)
		).toEqual([{ key: 'a', value: 1 }]);
	});
});
