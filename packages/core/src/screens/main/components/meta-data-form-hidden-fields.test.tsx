/** @jest-environment jsdom */
import * as React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';

import { PROTECTED_ORDER_META_KEYS } from '@wcpos/sync-core';

import { META_DATA_DEFAULT_ROW, MetaDataForm } from './meta-data-form';
import { useT } from '../../../contexts/translations';
import { useTaxIdMeta } from '../hooks/use-tax-id-meta';

jest.mock('../../../contexts/app-state', () => ({
	useAppState: () => ({ site: { uuid: 'site-1' } }),
}));
jest.mock('@wcpos/query/user-db', () => ({ taxIdMetaKeys: () => ['_billing_vat_number'] }));

function mockInput({
	value,
	onChange,
	testID,
}: {
	value?: string;
	onChange?: (value: string) => void;
	testID?: string;
}) {
	return (
		<input data-testid={testID} value={value ?? ''} onChange={(e) => onChange?.(e.target.value)} />
	);
}
function mockWrap({ children }: React.PropsWithChildren) {
	return <>{children}</>;
}
// The Saved mark renders, in the verb's place, on the row naming the saved field: `name` is observable.
let mockSaved = '';
jest.mock('@wcpos/components/form', () => ({
	SavedMark: ({ name }: { name: string }) => <span data-testid={`saved-${name}`} />,
	useSavedName: () => mockSaved,
	FormField: jest.requireActual('react-hook-form').Controller,
	FormInput: mockInput,
	FormItem: mockWrap,
}));
jest.mock('@wcpos/components/hstack', () => ({ HStack: mockWrap }));
jest.mock('@wcpos/components/section-heading', () => ({
	SectionHeading: ({ title, testID }: { title: string; testID?: string }) => (
		<h2 data-testid={testID}>{title}</h2>
	),
}));
jest.mock('@wcpos/components/vstack', () => ({ VStack: mockWrap }));
jest.mock('@wcpos/components/text', () => ({ Text: mockWrap }));
jest.mock('../../../contexts/translations', () => ({
	useT: () => jest.requireActual('../../../../jest/translate').createTestT(),
}));

type Meta = { id?: number; key: string; value: unknown; attr_id?: number; display_key?: string };
// The callers' add button appends the way this one does: the whole array, through setValue.
function Harness({
	meta,
	hiddenKeys,
	kind,
}: {
	meta: Meta[];
	hiddenKeys?: readonly string[];
	kind?: 'customer' | 'order' | 'cart';
}) {
	const t = useT();
	const { isTaxIdKey } = useTaxIdMeta(kind === 'customer' ? 'customer' : 'order');
	const where =
		kind === 'cart' ? t('pos_cart.change_under_customer_tax_id') : t('common.change_under_tax_id');
	const form = useForm({ defaultValues: { meta_data: meta } });
	const add = () =>
		form.setValue('meta_data', [...form.getValues('meta_data'), { ...META_DATA_DEFAULT_ROW }]);
	return (
		<FormProvider {...form}>
			<MetaDataForm
				testID="m"
				hiddenKeys={hiddenKeys}
				locked={kind ? { is: isTaxIdKey, where } : undefined}
			/>
			{form.formState.errors.meta_data?.[0]?.key?.message}
			<button data-testid="add" onClick={add} />
		</FormProvider>
	);
}

beforeEach(() => {
	mockSaved = '';
});

const has = (id: string) => screen.queryByTestId(id) !== null;
const toggle = () => screen.getByTestId('m-hidden-fields-toggle');
const saleCounter = { id: 1, key: '_wcpos_sale_counter', value: '6' };
const gift = { id: 2, key: 'gift', value: 'yes' };
const vat = { id: 9, key: '_billing_vat_number', value: 'stale' };
const note = { key: 'note', value: 'editable' };

it('points to Tax ID on a customer and puts Saved on the first editable row', () => {
	mockSaved = 'meta_data';
	render(<Harness kind="customer" meta={[{ ...vat, key: 'billing_vat_number' }, note]} />);
	const row = screen.getByTestId('m-row-meta-0');
	expect(row.textContent).toBe('billing_vat_numberChange under Tax ID');
	expect(row.querySelector('input')).toBeNull();
	expect(has('m-remove-meta-0')).toBe(false);
	const editable = screen.getByTestId('m-row-meta-1');
	expect(editable.contains(screen.getByTestId('saved-meta_data'))).toBe(true);
	expect(editable.querySelectorAll('input')).toHaveLength(2);
	expect(has('m-remove-meta-1')).toBe(true);
});

it.each([
	['order', 'Change under Tax ID'],
	['cart', "Change under Tax ID in the customer's address"],
] as const)('counts and locks private tax keys under Hidden fields on %s', (kind, where) => {
	render(<Harness kind={kind} meta={[vat, note]} hiddenKeys={PROTECTED_ORDER_META_KEYS} />);
	expect(has('m-row-meta-0')).toBe(false);
	expect(screen.getByTestId('m-hidden-fields').textContent).toContain('1 field');
	fireEvent.click(toggle());
	const row = screen.getByTestId('m-row-meta-0');
	expect(row.getAttribute('data-indent')).toBe('true');
	expect(row.textContent).toBe(vat.key + where);
	expect(row.querySelector('input')).toBeNull();
	expect(has('m-remove-meta-0')).toBe(false);
	expect(screen.getByDisplayValue('editable')).toBeTruthy();
	expect(has('m-remove-meta-1')).toBe(true);
});

it('refuses a typed tax key with the same pointer', () => {
	render(<Harness kind="customer" meta={[]} />);
	fireEvent.click(screen.getByTestId('add'));
	const input = screen.getByTestId('m-row-meta-0').querySelector('input')!;
	fireEvent.change(input, { target: { value: 'billing_vat_number' } });
	expect(screen.getByText('Change under Tax ID')).toBeTruthy();
	expect(screen.getByTestId('m-row-meta-0').querySelector('input')!.value).toBe('');
});

it('keeps the same key editable without a lock', () => {
	render(<Harness meta={[vat]} />);
	fireEvent.click(toggle());
	expect(screen.getByDisplayValue(vat.key)).toBeTruthy();
	expect(screen.getByDisplayValue(vat.value)).toBeTruthy();
	expect(has('m-remove-meta-0')).toBe(true);
});

it('folds a private field behind one Hidden fields row; public rows stay under a heading', () => {
	render(<Harness meta={[saleCounter, gift]} />);
	expect(screen.getByTestId('m-custom-fields-heading').textContent).toBe('Custom fields');
	expect(has('m-row-meta-1')).toBe(true);
	expect(has('m-remove-meta-1')).toBe(true);
	expect(has('m-row-meta-0')).toBe(false);
	expect(screen.getByTestId('m-hidden-fields').textContent).toContain('Hidden fields');
	expect(screen.getByTestId('m-hidden-fields').textContent).toContain('1 field');
	expect(toggle().textContent).toBe('Show');
});

it('Show opens the private rows indented and editable; Hide puts them away', () => {
	render(<Harness meta={[saleCounter, gift]} />);
	fireEvent.click(toggle());
	const row = screen.getByTestId('m-row-meta-0');
	expect(row.getAttribute('data-indent')).toBe('true');
	expect(screen.getByDisplayValue('_wcpos_sale_counter')).toBeTruthy();
	expect(screen.getByDisplayValue('6')).toBeTruthy();
	expect(has('m-remove-meta-0')).toBe(true);
	expect(toggle().textContent).toBe('Hide');
	fireEvent.click(toggle());
	expect(has('m-row-meta-0')).toBe(false);
	expect(toggle().textContent).toBe('Show');
});

it('draws no Hidden fields row when nothing is private', () => {
	mockSaved = 'meta_data';
	render(<Harness meta={[gift]} />);
	expect(has('m-hidden-fields')).toBe(false);
	expect(screen.getByTestId('m-row-meta-0').contains(screen.getByTestId('saved-meta_data'))).toBe(
		true
	);
});

it('the Saved mark sits on Hidden fields while closed with no public row, then on the first private row', () => {
	const meta = [saleCounter, { id: 3, key: '_other', value: 'x' }];
	const { rerender } = render(<Harness meta={meta} />);
	// No public row, no heading: the private rows have the Hidden fields row.
	expect(has('m-custom-fields-heading')).toBe(false);
	mockSaved = 'meta_data';
	rerender(<Harness meta={meta} />);
	expect(screen.getByTestId('m-hidden-fields').textContent).toContain('2 fields');
	const mark = () => screen.getByTestId('saved-meta_data');
	expect(screen.getByTestId('m-hidden-fields').contains(mark())).toBe(true);
	mockSaved = '';
	rerender(<Harness meta={meta} />);
	fireEvent.click(toggle());
	mockSaved = 'meta_data';
	rerender(<Harness meta={meta} />);
	expect(screen.getByTestId('m-row-meta-0').contains(mark())).toBe(true);
	expect(screen.getByTestId('m-hidden-fields').contains(mark())).toBe(false);
	expect(screen.getAllByTestId('saved-meta_data')).toHaveLength(1);
});

it('a hiddenKeys row is neither drawn nor counted', () => {
	render(
		<Harness
			meta={[saleCounter, { id: 3, key: '_pos_user', value: '7' }]}
			hiddenKeys={['_pos_user']}
		/>
	);
	expect(screen.getByTestId('m-hidden-fields').textContent).toContain('1 field');
	fireEvent.click(toggle());
	expect(has('m-row-meta-0')).toBe(true);
	expect(has('m-row-meta-1')).toBe(false);
});

it('an attribute row stays locked in the list and is not counted, even keyed with _', () => {
	const attr = { id: 4, key: '_pa_size', value: 'l', attr_id: 2, display_key: 'Size' };
	render(<Harness meta={[attr, saleCounter]} />);
	expect(screen.getByTestId('m-row-meta-0').textContent).toContain('Size');
	expect(has('m-remove-meta-0')).toBe(false);
	expect(screen.getByTestId('m-hidden-fields').textContent).toContain('1 field');
});

it('a new row stays in the list while a private key is typed into it', () => {
	render(<Harness meta={[gift]} />);
	fireEvent.click(screen.getByTestId('add'));
	const key = screen.getByTestId('m-row-meta-1').querySelector('input')!;
	fireEvent.change(key, { target: { value: '_new' } });
	expect(screen.getByDisplayValue('_new')).toBeTruthy();
	expect(has('m-row-meta-1')).toBe(true);
	expect(has('m-hidden-fields')).toBe(false);
});
