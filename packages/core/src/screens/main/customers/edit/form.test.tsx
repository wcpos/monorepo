/** @jest-environment jsdom */
import * as React from 'react';

import { render, screen } from '@testing-library/react';

import type { ReadonlyEngineRecord } from '@wcpos/query';

import { EditCustomerForm } from './form';

let mockTaxKeys: string[] = [];
jest.mock('@wcpos/query/user-db', () => ({ taxIdMetaKeys: () => mockTaxKeys }));
jest.mock('../../../../contexts/app-state', () => ({
	useAppState: () => ({ site: { uuid: 'site-1' } }),
}));
const mockLocalPatch = jest.fn();
const mockMarkSaved = jest.fn();
const mockFlush = jest.fn(async () => true);
const mockPushDocument = jest.fn();
let capturedChange: (changes: Record<string, unknown>) => boolean | Promise<boolean>;
let mockIsPro = true;
let mockBeforeSync: (() => Promise<boolean>) | undefined;
let mockOnSynced: (() => void) | undefined;
const formValues: Record<string, unknown> = {};
const form = {
	control: {},
	getValues: jest.fn((name?: string) =>
		name
			? name
					.split('.')
					.reduce<unknown>((value, key) => (value as Record<string, unknown>)?.[key], formValues)
			: formValues
	),
	setValue: jest.fn(),
	reset: jest.fn(),
	trigger: jest.fn(async () => true),
	// The address rows subscribe to resets; this fake form never fires one.
	watch: jest.fn(() => ({ unsubscribe: jest.fn() })),
};
const mockUseForm = jest.fn(() => form);
jest.mock('react-hook-form', () => ({
	useForm: () => mockUseForm(),
	// The shared form's rows read the draft (its address facts watch the whole form).
	useFormContext: () => mockUseForm(),
	useWatch: ({ name }: { name?: string }) => (name ? undefined : {}),
}));
jest.mock('@hookform/resolvers/zod', () => ({ zodResolver: () => undefined }));
jest.mock('@wcpos/components/form', () => ({
	Form: ({ children }: React.PropsWithChildren) => <>{children}</>,
	FormField: ({
		name,
		render: renderField,
	}: {
		name: string;
		render: (props: {
			field: { name: string; value: string; onChange: () => void };
		}) => React.ReactNode;
	}) => renderField({ field: { name, value: '', onChange: jest.fn() } }),
	FormItem: ({ children }: React.PropsWithChildren) => <>{children}</>,
	FormLabel: ({ children }: React.PropsWithChildren) => <>{children}</>,
	SavedMark: ({ name }: { name: string }) => <div data-testid={`saved-${name}`} />,
	FormInput: () => null,
	FormMessage: () => null,
	FormSegmentedControl: () => null,
	FormSelect: () => null,
	FormSwitch: () => null,
	SavedFieldProvider: ({ children }: React.PropsWithChildren) => <>{children}</>,
	useMarkSaved: () => mockMarkSaved,
	useMarkFailed: () => jest.fn(),
	useSavedName: () => '',
	useFormChangeHandler: (options: { onChange: typeof capturedChange }) => {
		capturedChange = options.onChange;
		return { flush: mockFlush };
	},
}));
jest.mock('@wcpos/components/button', () => ({
	Button: ({
		children,
		testID,
		variant,
	}: React.PropsWithChildren<{ testID?: string; variant?: string }>) => (
		<button data-testid={testID} data-variant={variant}>
			{children}
		</button>
	),
	ButtonText: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@wcpos/components/lib/overlay', () => ({
	useOverlay: () => ({ presentation: 'right' }),
	useOverlayPresentation: () => 'right',
}));
jest.mock('@wcpos/components/lib/device', () => ({ useIsPhone: () => false }));
jest.mock('@wcpos/components/icon-button', () => ({ IconButton: () => null }));
jest.mock('expo-router', () => ({ router: { back: jest.fn() } }));
jest.mock('@rn-primitives/dialog', () => ({
	Close: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
// The row's link, as the real form reports it (`onShippingLink`).
let mockShippingLinked = false;
jest.mock('../../components/customer/customer-form', () => ({
	CustomerForm: ({ onShippingLink }: { onShippingLink?: (linked: boolean) => void }) => {
		onShippingLink?.(mockShippingLinked);
		return null;
	},
	customerFormSchema: {},
}));
jest.mock('../../../../contexts/translations', () => ({ useT: () => (key: string) => key }));
jest.mock('../../../../hooks/use-app-info', () => ({
	useAppInfo: () => ({ license: { isPro: mockIsPro } }),
}));
jest.mock('../../hooks/mutations/use-mutation', () => ({
	useMutation: () => ({ create: jest.fn() }),
}));
jest.mock('../../hooks/mutations/use-local-mutation', () => ({
	useLocalMutation: () => ({ localPatch: mockLocalPatch }),
}));
jest.mock('../../contexts/use-push-document', () => ({ usePushDocument: () => mockPushDocument }));
jest.mock('../customer-actions', () => ({
	useCustomerActions: (
		_record: unknown,
		callbacks: { beforeSync?: () => Promise<boolean>; onSynced?: () => void }
	) => {
		mockBeforeSync = callbacks.beforeSync;
		mockOnSynced = callbacks.onSynced;
		return { canDelete: false, canSync: true };
	},
	DeleteCustomerDialog: () => null,
}));
jest.mock('../../hooks/use-customer-name-format', () => ({
	useCustomerNameFormat: () => ({ format: jest.fn() }),
}));
const payload = { id: 42, meta_data: [] as { id?: number; key?: string; value?: unknown }[] };
const record = {
	uuid: 'customer-42',
	payload,
	toMutableJSON: () => ({ payload }),
	getLatest: () => record,
} as unknown as ReadonlyEngineRecord<'customers'>;
const renderForm = () => render(<EditCustomerForm customer={record} />);
beforeEach(() => {
	mockTaxKeys = [];
	jest.clearAllMocks();
	for (const key of Object.keys(formValues)) delete formValues[key];
	Object.assign(formValues, {
		first_name: 'Ada',
		billing: { first_name: '', city: 'London' },
		// An own shipping address (the row unlinked): the pins below are about billing.
		shipping: { city: 'Leeds' },
		meta_data: [],
	});
	delete (payload as { first_name?: string }).first_name;
	delete (payload as { billing?: unknown }).billing;
	payload.meta_data = [];
	mockIsPro = true;
	mockShippingLinked = false;
	mockBeforeSync = undefined;
	mockLocalPatch.mockResolvedValue({ document: record, changes: {} });
});

it('a first-name edit fills an empty billing identity in the SAME patch, then levels the draft', async () => {
	renderForm();
	await expect(capturedChange({ first_name: 'Ada' })).resolves.toBe(true);
	expect(mockLocalPatch).toHaveBeenCalledWith({
		document: record,
		data: { first_name: 'Ada', billing: { first_name: 'Ada', city: 'London' } },
	});
	expect(mockMarkSaved).toHaveBeenCalledWith(['first_name']);
	expect(form.setValue).toHaveBeenCalledWith('billing.first_name', 'Ada');
});
it('billing keeps following while it still equals the value the record held: a pause mid-word does not pin "Jo"', async () => {
	(payload as { first_name?: string }).first_name = 'Jo';
	formValues.first_name = 'John';
	formValues.billing = { first_name: 'Jo', city: 'London' };
	renderForm();
	await capturedChange({ first_name: 'John' });
	expect(mockLocalPatch).toHaveBeenCalledWith({
		document: record,
		data: { first_name: 'John', billing: { first_name: 'John', city: 'London' } },
	});
	expect(form.setValue).toHaveBeenCalledWith('billing.first_name', 'John');
});
it('an invalid billing draft does not ride along with the mirror: the stored billing carries it', async () => {
	(payload as { billing?: unknown }).billing = { first_name: '', city: 'Paris', email: 'ok@x.io' };
	formValues.billing = { first_name: '', city: 'Paris', email: 'not-an-email' };
	form.trigger.mockResolvedValueOnce(false);
	renderForm();
	await expect(capturedChange({ first_name: 'Ada' })).resolves.toBe(true);
	expect(form.trigger).toHaveBeenCalledWith('billing');
	expect(mockLocalPatch).toHaveBeenCalledWith({
		document: record,
		data: { first_name: 'Ada', billing: { first_name: 'Ada', city: 'Paris', email: 'ok@x.io' } },
	});
	expect(form.setValue).toHaveBeenCalledWith('billing.first_name', 'Ada');
	delete (payload as { billing?: unknown }).billing;
});
it('a billing identity typed while the write was in flight is not levelled away', async () => {
	mockLocalPatch.mockImplementationOnce(async () => {
		(formValues.billing as Record<string, unknown>).first_name = 'Grace';
		return { document: record, changes: {} };
	});
	renderForm();
	await expect(capturedChange({ first_name: 'Ada' })).resolves.toBe(true);
	expect(form.setValue).not.toHaveBeenCalled();
});
it('a password write overlapping a first-name write does not evict the name mirror', async () => {
	(payload as { first_name?: string }).first_name = 'Jo';
	formValues.first_name = 'John';
	formValues.password = 'secret';
	formValues.billing = { first_name: 'Jo', city: 'London' };
	let release: (value: { document: unknown; changes: object }) => void = () => {};
	mockLocalPatch.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
	renderForm();
	const nameWrite = capturedChange({ first_name: 'John' });
	await Promise.resolve();
	await expect(capturedChange({ password: 'secret' })).resolves.toBe(true);
	release({ document: record, changes: {} });
	await expect(nameWrite).resolves.toBe(true);
	expect(form.setValue).toHaveBeenCalledWith('billing.first_name', 'John');
});
it('two overlapping writes of one root keep their own captures: a failed first does not rob the second', async () => {
	(payload as { first_name?: string }).first_name = 'Jo';
	formValues.first_name = 'John';
	formValues.billing = { first_name: 'Jo', city: 'London' };
	let failFirst: (value: undefined) => void = () => {};
	mockLocalPatch.mockImplementationOnce(() => new Promise((resolve) => (failFirst = resolve)));
	renderForm();
	const first = capturedChange({ first_name: 'John' });
	await Promise.resolve();
	formValues.first_name = 'Johnny';
	const second = capturedChange({ first_name: 'Johnny' });
	await Promise.resolve();
	failFirst(undefined);
	await expect(first).resolves.toBe(false);
	await expect(second).resolves.toBe(true);
	expect(form.setValue).toHaveBeenCalledWith('billing.first_name', 'Johnny');
});
it('does not overwrite a billing identity the cashier set apart', async () => {
	formValues.billing = { first_name: 'Grace' };
	renderForm();
	await capturedChange({ first_name: 'Ada' });
	expect(mockLocalPatch).toHaveBeenCalledWith({ document: record, data: { first_name: 'Ada' } });
	expect(form.setValue).not.toHaveBeenCalled();
});
it('a failed write does not level the draft', async () => {
	mockLocalPatch.mockResolvedValue(undefined);
	renderForm();
	await capturedChange({ first_name: 'Ada' });
	expect(form.setValue).not.toHaveBeenCalled();
});
describe("a shipping that reads Same as billing is stored as billing's copy", () => {
	const levelled = () =>
		form.setValue.mock.calls.some(([name]) => String(name).startsWith('shipping')) ||
		form.reset.mock.calls.length > 0;
	beforeEach(() => {
		mockShippingLinked = true;
		formValues.shipping = {};
	});
	it('a billing edit carries shipping in the SAME patch; the draft is not levelled', async () => {
		renderForm();
		await expect(capturedChange({ 'billing.city': 'London' })).resolves.toBe(true);
		expect(mockLocalPatch).toHaveBeenCalledTimes(1);
		expect(mockLocalPatch).toHaveBeenCalledWith({
			document: record,
			data: {
				billing: { first_name: '', city: 'London' },
				shipping: { first_name: '', city: 'London' },
			},
		});
		expect(levelled()).toBe(false);
	});
	it('every billing edit carries the new shipping though the draft still holds the old one', async () => {
		formValues.shipping = { first_name: 'Ada', city: 'Lo' };
		formValues.billing = { first_name: 'Ada', city: 'Lon', email: 'a@x.io' };
		renderForm();
		await capturedChange({ 'billing.city': 'Lon' });
		formValues.billing = { first_name: 'Ada', city: 'London', email: 'a@x.io' };
		await capturedChange({ 'billing.city': 'London' });
		expect(mockLocalPatch).toHaveBeenLastCalledWith({
			document: record,
			data: { billing: formValues.billing, shipping: { first_name: 'Ada', city: 'London' } },
		});
		expect(levelled()).toBe(false);
	});
	it('an own shipping (the row unlinked) is not touched by a billing edit', async () => {
		mockShippingLinked = false;
		formValues.shipping = { first_name: '', city: 'London' };
		renderForm();
		await capturedChange({ 'billing.city': 'London' });
		expect(mockLocalPatch).toHaveBeenCalledWith({
			document: record,
			data: { billing: { first_name: '', city: 'London' } },
		});
	});
	it("a first-name edit whose billing copy follows carries shipping's first name too", async () => {
		renderForm();
		await capturedChange({ first_name: 'Ada' });
		expect(mockLocalPatch).toHaveBeenCalledWith({
			document: record,
			data: {
				first_name: 'Ada',
				billing: { first_name: 'Ada', city: 'London' },
				shipping: { first_name: 'Ada', city: 'London' },
			},
		});
	});
	it('a billing recipient set apart stays apart in shipping as well', async () => {
		formValues.billing = { first_name: 'Grace', city: 'London' };
		renderForm();
		await capturedChange({ first_name: 'Ada' });
		expect(mockLocalPatch).toHaveBeenLastCalledWith({
			document: record,
			data: { first_name: 'Ada' },
		});
		await capturedChange({ 'billing.city': 'London' });
		expect(mockLocalPatch).toHaveBeenLastCalledWith({
			document: record,
			data: { billing: formValues.billing, shipping: { first_name: 'Grace', city: 'London' } },
		});
	});
	it('a failed write levels nothing', async () => {
		mockLocalPatch.mockResolvedValue(undefined);
		renderForm();
		await expect(capturedChange({ 'billing.city': 'London' })).resolves.toBe(false);
		expect(levelled()).toBe(false);
	});
});
it('a nested billing path validates and writes the whole address root', async () => {
	renderForm();
	await capturedChange({ 'billing.city': 'London' });
	expect(form.trigger).toHaveBeenCalledWith('billing');
	expect(mockLocalPatch).toHaveBeenCalledWith({
		document: record,
		data: { billing: { first_name: '', city: 'London' } },
	});
	expect(mockMarkSaved).toHaveBeenCalledWith(['billing']);
});
it('an address with an invalid field elsewhere in it is not written for a sibling edit', async () => {
	form.trigger.mockResolvedValueOnce(false);
	renderForm();
	await expect(capturedChange({ 'billing.city': 'London' })).resolves.toBe(false);
	expect(mockLocalPatch).not.toHaveBeenCalled();
	expect(mockMarkSaved).not.toHaveBeenCalled();
});
it('drops a tax id row with an empty value', async () => {
	formValues.tax_ids = [
		{ type: 'eu_vat', value: '' },
		{ type: 'eu_vat', value: 'DE123456789' },
	];
	renderForm();
	await capturedChange({ 'tax_ids.1.value': 'DE123456789' });
	expect(mockLocalPatch).toHaveBeenCalledWith({
		document: record,
		data: { tax_ids: [{ type: 'eu_vat', value: 'DE123456789' }] },
	});
});
it('a failed write returns false and marks nothing', async () => {
	mockLocalPatch.mockResolvedValue(undefined);
	renderForm();
	await expect(capturedChange({ first_name: 'changed' })).resolves.toBe(false);
	expect(mockMarkSaved).not.toHaveBeenCalled();
});
it('read-only refuses the write', async () => {
	mockIsPro = false;
	renderForm();
	await expect(capturedChange({ first_name: 'changed' })).resolves.toBe(false);
	expect(mockLocalPatch).not.toHaveBeenCalled();
	expect(mockMarkSaved).not.toHaveBeenCalled();
	expect(form.setValue).not.toHaveBeenCalled();
});
it('gives Sync the autosave flush and resets from the store copy', () => {
	renderForm();
	expect(mockBeforeSync).toBe(mockFlush);
	mockOnSynced!();
	expect(form.reset).toHaveBeenCalledWith(payload);
});
it('queues the local edit without pushing the document again', async () => {
	renderForm();
	await capturedChange({ first_name: 'changed' });
	expect(mockLocalPatch).toHaveBeenCalledTimes(1);
	expect(mockPushDocument).not.toHaveBeenCalled();
});
const vat = { id: 9, key: 'billing_vat_number', value: 'draft' };
const privateVat = { ...vat, id: 10, key: '_billing_vat_number' };
const note = { key: 'note', value: 'edited' };

it.each([
	{ keys: [privateVat.key], rows: [vat], sent: [] },
	{ keys: [vat.key], rows: [vat, privateVat], sent: [] },
	{ keys: [], rows: [vat], sent: [vat] },
])('writes other customer fields with keys $keys and rows $rows', async ({ keys, rows, sent }) => {
	mockTaxKeys = keys;
	formValues.meta_data = [note, ...rows];
	payload.meta_data = rows.map((row) => ({ ...row, value: 'stored' }));
	renderForm();
	await capturedChange({ 'meta_data.0.value': note.value });
	expect(mockLocalPatch).toHaveBeenLastCalledWith({
		document: record,
		data: { meta_data: [note, ...sent] },
	});
});

it('never tombstones a number that arrived from the store after opening', async () => {
	mockTaxKeys = [privateVat.key];
	formValues.meta_data = [note];
	renderForm();
	payload.meta_data = [{ id: 9, key: 'billing_vat_number', value: 'X' }];
	await capturedChange({ 'meta_data.0.value': note.value });
	expect(mockLocalPatch).toHaveBeenLastCalledWith({
		document: record,
		data: { meta_data: [note] },
	});
});

it('sends the original row without a tombstone if the list arrives after opening', async () => {
	formValues.meta_data = [note, vat];
	payload.meta_data = [vat];
	const view = renderForm();
	mockTaxKeys = [privateVat.key];
	view.rerender(<EditCustomerForm customer={record} />);
	await capturedChange({ 'meta_data.0.value': note.value });
	expect(mockLocalPatch).toHaveBeenLastCalledWith({
		document: record,
		data: { meta_data: [note, vat] },
	});
});

it('writes the meta root without blank rows and tombstones a removed earlier write', async () => {
	formValues.meta_data = [
		{ key: 'colour', value: 'red' },
		{ key: '', value: '' },
	];
	renderForm();
	await capturedChange({ 'meta_data.0.value': 'red' });
	expect(mockLocalPatch).toHaveBeenLastCalledWith({
		document: record,
		data: { meta_data: [{ key: 'colour', value: 'red' }] },
	});
	payload.meta_data = [{ id: 9, key: 'colour', value: 'red' }];
	formValues.meta_data = [];
	await capturedChange({ meta_data: [] });
	expect(mockLocalPatch).toHaveBeenLastCalledWith({
		document: record,
		data: { meta_data: [{ id: 9, key: 'colour', value: null }] },
	});
});

// Render the real shared form only in the placement case; existing writer tests stay isolated.
jest.mock('@wcpos/components/hstack', () => ({
	HStack: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@wcpos/components/vstack', () => ({
	VStack: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@wcpos/components/collapsible', () => ({
	Collapsible: ({ children }: React.PropsWithChildren) => <>{children}</>,
	CollapsibleContent: ({ children }: React.PropsWithChildren) => <>{children}</>,
	CollapsibleTrigger: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('../../components/form-errors', () => ({ FormErrors: () => null }));
jest.mock('../../components/meta-data-form', () => ({
	// The custom-field rows carry their own Saved mark.
	MetaDataForm: () => {
		const { SavedMark } = jest.requireMock('@wcpos/components/form');
		return <SavedMark name="meta_data" />;
	},
	metaDataSchema: {},
}));
// The address module's real schemas load its country and state fields; those stay out.
jest.mock('../../components/country-state-select/country-combobox', () => ({
	CountryCombobox: () => null,
}));
jest.mock('../../components/country-state-select/state-forminput', () => ({
	StateFormInput: () => null,
}));
jest.mock('../../components/customer/address', () => ({
	billingAddressSchema: { shape: {} },
	// The real schema: a linked shipping is billing's copy through it (`asShipping`).
	shippingAddressSchema: jest.requireActual('../../components/customer/address')
		.shippingAddressSchema,
}));
jest.mock('../../components/customer/tax-ids-form', () => ({
	useNewTaxIdRow: () => () => ({ type: 'eu_vat', value: '', country: '' }),
	TaxIdsForm: () => null,
	taxIdsFormSchema: {},
}));
// The form's address rows read the store country; its app-state chain loads ESM uuid.
jest.mock('../../hooks/use-base-tax-location', () => ({ useBaseTaxLocation: () => ({}) }));
// The withheld-details hook reads the cashier's capabilities through the same chain: pre-registry grants every gate.
jest.mock('../../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () =>
		jest
			.requireActual('../../hooks/user-capabilities')
			.deriveUserCapabilities(undefined, { registry: false }),
}));
it('renders the meta_data Saved root after its matching write, but none for read-only role', async () => {
	const { CustomerForm } = jest.requireActual('../../components/customer/customer-form');
	renderForm();
	render(<CustomerForm form={form} footer={{}} />);
	formValues.meta_data = [{ key: 'colour', value: 'red' }];
	await capturedChange({ 'meta_data.0.value': 'red' });
	expect(mockLocalPatch).toHaveBeenLastCalledWith({
		document: record,
		data: { meta_data: [{ key: 'colour', value: 'red' }] },
	});
	expect(mockMarkSaved).toHaveBeenLastCalledWith(['meta_data']);
	expect(screen.getByTestId('saved-meta_data')).toBeTruthy();
	expect(screen.queryByTestId('saved-role')).toBeNull();
});

// A shared form must hand roles to the real footer, not render the descriptor as a child.
it('renders add intent with Cancel, and edit Delete/Sync apart from Close', () => {
	const { CustomerForm } = jest.requireActual('../../components/customer/customer-form');
	const view = render(
		<CustomerForm
			form={form}
			footer={{
				intent: { label: 'Add customer', testID: 'customer-form-add' },
				close: { testID: 'customer-form-close' },
			}}
		/>
	);
	expect(screen.getByTestId('customer-form-close').textContent).toBe('Cancel');
	expect(screen.getByTestId('customer-form-add').dataset.variant).toBe('default');
	view.rerender(
		<CustomerForm
			form={form}
			footer={{
				destructive: { label: 'Delete', testID: 'customer-modal-delete' },
				record: { label: 'Sync', testID: 'customer-modal-sync' },
				close: { testID: 'customer-form-close' },
			}}
		/>
	);
	expect(screen.getByTestId('customer-form-close').textContent).toBe('Close');
	const remove = screen.getByTestId('customer-modal-delete');
	const sync = screen.getByTestId('customer-modal-sync');
	expect(remove.dataset.variant).toBe('outline-destructive');
	expect(sync.dataset.variant).toBe('outline');
	expect(remove.parentElement).toBe(sync.parentElement);
	expect(sync.parentElement).not.toBe(screen.getByTestId('customer-form-close').parentElement);
	expect(Array.from(sync.parentElement!.children).map((el) => el.textContent)).toEqual([
		'Delete',
		'Sync',
	]);
});
