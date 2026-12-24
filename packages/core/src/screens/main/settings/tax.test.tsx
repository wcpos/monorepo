/** @jest-environment jsdom */
import * as React from 'react';

import { act, render, within } from '@testing-library/react';

import { TaxSettings } from './tax';
import { SettingsDangerZone } from './components/settings-danger-zone';

const mockLocalPatch = jest.fn().mockResolvedValue(undefined);
const mockUseForm = jest.fn((_options: unknown) => ({ control: {} }));
const mockUseFormChangeHandler = jest.fn();
const extraData: { taxClasses: { slug: string; name: string }[] } = {
	taxClasses: [
		{ slug: 'standard', name: 'Standard rate' },
		{ slug: 'reduced-rate', name: 'Reduced rate' },
	],
};
const site: { url?: string } = { url: 'https://example.test/' };

const store: Record<string, unknown> = {
	id: 1,
	calc_taxes: 'yes',
	prices_include_tax: 'no',
	tax_based_on: 'base',
	shipping_tax_class: '',
	tax_round_at_subtotal: 'no',
	tax_display_shop: 'excl',
	tax_display_cart: 'excl',
	price_display_suffix: '',
	tax_total_display: 'itemized',
};

jest.mock('react-native', () => ({ View: ({ children }: React.PropsWithChildren) => children }));
jest.mock('react-native-reanimated', () => ({ useReducedMotion: () => true }));
jest.mock('@wcpos/components/lib/motion', () => ({ BEAT: 220 }));
jest.mock('@wcpos/components/icon', () => ({ Icon: () => null }));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('react-hook-form', () => ({ useForm: (options: unknown) => mockUseForm(options) }));
jest.mock('@hookform/resolvers/zod', () => ({ zodResolver: jest.fn() }));
jest.mock('@wcpos/components/button', () => ({ Button: () => null, ButtonText: () => null }));
jest.mock('@wcpos/components/switch', () => ({
	Switch: ({
		checked,
		disabled,
		testID,
		accessibilityLabel,
	}: {
		checked: boolean;
		disabled?: boolean;
		testID: string;
		accessibilityLabel: string;
	}) => (
		<input
			type="checkbox"
			readOnly
			checked={checked}
			disabled={disabled}
			data-testid={testID}
			aria-label={accessibilityLabel}
		/>
	),
}));
jest.mock('@wcpos/components/select', () => {
	const mockReact = jest.requireActual('react');
	const MockValue = mockReact.createContext(undefined);
	return {
		Select: ({ value, children }: React.PropsWithChildren<{ value?: { label: string } }>) => (
			<MockValue.Provider value={value}>{children}</MockValue.Provider>
		),
		SelectTrigger: ({
			disabled,
			testID,
			children,
		}: React.PropsWithChildren<{ disabled?: boolean; testID: string }>) => (
			<button disabled={disabled} data-testid={testID}>
				{children}
			</button>
		),
		SelectValue: ({ placeholder }: { placeholder: string }) =>
			mockReact.useContext(MockValue)?.label || placeholder,
	};
});
jest.mock('@wcpos/components/text', () => ({
	Text: ({ children }: React.PropsWithChildren) => <span>{children}</span>,
}));
jest.mock('@wcpos/components/docs-link', () => ({
	DocsLink: ({ href, children }: React.PropsWithChildren<{ href: string }>) => (
		<a href={href}>{children}</a>
	),
}));
jest.mock('@wcpos/components/form', () => ({
	Form: ({ children }: React.PropsWithChildren) => children,
	// The tax-display rows and tax_based_on render from the stored value; an editor is a marker.
	FormField: ({
		name,
		render: renderField,
	}: {
		name: string;
		render: (props: { field: Record<string, unknown> }) => React.ReactNode;
	}) =>
		/^(tax_display_|tax_total_display|price_display_suffix|tax_based_on)/.test(name) ? (
			<div data-testid={`field-${name}`}>
				{renderField({ field: { name, value: store[name], onChange: jest.fn() } })}
			</div>
		) : null,
	FormInput: () => <i data-testid="editor" />,
	FormSegmentedControl: () => <i data-testid="editor" />,
	FormSelect: () => <i data-testid="editor" />,
	FormSwitch: () => null,
	SavedFieldProvider: ({ children }: React.PropsWithChildren) => children,
	SavedMark: () => null,
	savedKeys: (_before: unknown, changes: object) => Object.keys(changes),
	useMarkSaved: () => jest.fn(),
	useMarkFailed: () => jest.fn(),
	useFormChangeHandler: (options: unknown) => mockUseFormChangeHandler(options),
	// The dimmed shipping select names itself by its row's label id.
	useFormField: () => ({ formItemNativeID: 'shipping-tax-class-label' }),
}));
jest.mock('@wcpos/components/vstack', () => ({
	VStack: ({ children }: React.PropsWithChildren) => children,
}));
jest.mock('@wcpos/query', () => ({
	useDocField: <T,>(document: T, selector: (value: T) => unknown) => selector(document),
}));
jest.mock('@wcpos/utils/logger', () => ({
	getErrorMessage: jest.fn(),
	getLogger: () => ({ error: jest.fn() }),
}));
jest.mock('../../../contexts/app-state', () => ({
	useStoreSession: () => ({ store, site }),
}));
jest.mock('../contexts/extra-data', () => ({ useExtraData: () => ({ extraData }) }));
jest.mock('../../../contexts/translations', () => ({ useT: () => (key: string) => key }));
jest.mock('../components/form-errors', () => ({ FormErrors: () => null }));
jest.mock('@wcpos/query/user-db', () => ({
	...jest.requireActual('@wcpos/query/user-db'),
	patchStoreSettings: (document: unknown, data: unknown) => mockLocalPatch({ document, data }),
}));
jest.mock('../hooks/use-rest-http-client', () => ({
	useRestHttpClient: () => ({ get: jest.fn() }),
}));
jest.mock('./components/settings-danger-zone', () => ({ SettingsDangerZone: jest.fn(() => null) }));
jest.mock('./components/settings-section', () => ({
	SettingsSection: ({ children }: React.PropsWithChildren) => children,
}));

describe('TaxSettings tax class persistence', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		store.shipping_tax_class = '';
	});

	it('shows the standard class label without persisting its UI value', async () => {
		const { getByTestId } = render(<TaxSettings />);

		expect(getByTestId('settings-tax-locked-shipping_tax_class').textContent).toContain(
			'Standard rate'
		);

		const onChange = mockUseFormChangeHandler.mock.calls[0][0].onChange;
		await act(() => onChange({ shipping_tax_class: 'standard' }));

		expect(mockLocalPatch).toHaveBeenCalledWith({
			document: store,
			data: {},
		});
	});

	it('keeps only the five editable settings in form values', () => {
		render(<TaxSettings />);

		expect(mockUseForm).toHaveBeenCalledWith(
			expect.objectContaining({
				values: {
					tax_based_on: 'base',
					tax_display_shop: 'excl',
					tax_display_cart: 'excl',
					price_display_suffix: '',
					tax_total_display: 'itemized',
				},
			})
		);
	});

	it('excludes locked keys from a form change while preserving editable changes', async () => {
		render(<TaxSettings />);
		const onChange = mockUseFormChangeHandler.mock.calls[0][0].onChange;
		await act(() =>
			onChange({
				calc_taxes: 'no',
				prices_include_tax: 'yes',
				shipping_tax_class: 'reduced-rate',
				tax_round_at_subtotal: 'yes',
				tax_based_on: 'shipping',
			})
		);

		expect(mockLocalPatch).toHaveBeenCalledWith({
			document: store,
			data: { tax_based_on: 'shipping' },
		});
		expect(mockLocalPatch.mock.calls[0][0].data).not.toHaveProperty('calc_taxes');
	});

	it('renders the four locked store values', () => {
		const { getByTestId } = render(<TaxSettings />);
		const calcTaxes = getByTestId('settings-tax-locked-calc_taxes-switch') as HTMLInputElement;
		const pricesIncludeTax = getByTestId(
			'settings-tax-locked-prices_include_tax-switch'
		) as HTMLInputElement;
		const roundAtSubtotal = getByTestId(
			'settings-tax-locked-tax_round_at_subtotal-switch'
		) as HTMLInputElement;
		expect([calcTaxes.checked, pricesIncludeTax.checked, roundAtSubtotal.checked]).toEqual([
			true,
			false,
			false,
		]);
		expect([calcTaxes.disabled, pricesIncludeTax.disabled, roundAtSubtotal.disabled]).toEqual([
			true,
			true,
			true,
		]);
		expect(getByTestId('settings-tax-locked-shipping_tax_class').textContent).toContain(
			'Standard rate'
		);
	});

	it.each([
		['inherit', 'common.tax_class_based_on_cart_items'],
		['standard', 'Standard rate'],
		['reduced-rate', 'Reduced rate'],
	])('renders the shipping tax class %s live from the store', (value, label) => {
		const { getByTestId, rerender } = render(<TaxSettings />);
		store.shipping_tax_class = value;
		rerender(<TaxSettings />);
		expect(getByTestId('settings-tax-locked-shipping_tax_class').textContent).toContain(label);
	});

	it('every locked row says it is set in WooCommerce and opens its tax settings (rule 6)', () => {
		const { getAllByRole, getByTestId } = render(<TaxSettings />);
		const links = getAllByRole('link');
		expect(links).toHaveLength(4);
		for (const link of links) {
			expect(link.getAttribute('href')).toBe(
				'https://example.test/wp-admin/admin.php?page=wc-settings&tab=tax'
			);
		}
		expect(getByTestId('settings-tax-locked-calc_taxes').textContent).toContain(
			'settings.set_in_woocommerce'
		);
	});

	it('does not render Restore server settings', () => {
		render(<TaxSettings />);
		expect(SettingsDangerZone).not.toHaveBeenCalled();
	});

	it('renders no link, and no crash, for a site document without a url', () => {
		const url = site.url;
		delete site.url;
		try {
			const { queryByRole, getByTestId } = render(<TaxSettings />);
			expect(queryByRole('link')).toBeNull();
			expect(
				(getByTestId('settings-tax-locked-calc_taxes-switch') as HTMLInputElement).checked
			).toBe(true);
		} finally {
			site.url = url;
		}
	});

	it('falls back to the stored slug while the tax classes are unavailable', () => {
		const classes = extraData.taxClasses;
		extraData.taxClasses = [];
		store.shipping_tax_class = 'reduced-rate';
		try {
			const { getByTestId } = render(<TaxSettings />);
			expect(getByTestId('settings-tax-locked-shipping_tax_class').textContent).toContain(
				'reduced-rate'
			);
		} finally {
			extraData.taxClasses = classes;
			store.shipping_tax_class = '';
		}
	});

	it('a locked tax display shows the translated choices read-only; tax_based_on stays editable', () => {
		store.till_locks = { tax_display: true };
		store.price_display_suffix = 'incl. VAT';
		try {
			const { getByTestId } = render(<TaxSettings />);
			const row = (field: string) => getByTestId(`settings-tax-locked-${field}`).textContent;
			expect(row('tax_total_display')).toBe(
				'settings.display_tax_totalscommon.itemizedsettings.set_by_your_store'
			);
			expect(row('tax_display_shop')).toBe(
				'settings.display_prices_in_the_shopcommon.excluding_taxsettings.set_by_your_store'
			);
			expect(row('tax_display_cart')).toContain('common.excluding_tax');
			expect(row('price_display_suffix')).toContain('incl. VAT');
			for (const field of [
				'tax_total_display',
				'tax_display_shop',
				'tax_display_cart',
				'price_display_suffix',
			]) {
				expect(within(getByTestId(`field-${field}`)).queryByTestId('editor')).toBeNull();
			}
			expect(within(getByTestId('field-tax_based_on')).getByTestId('editor')).toBeTruthy();
		} finally {
			delete store.till_locks;
			store.price_display_suffix = '';
		}
	});
});
