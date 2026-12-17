/**
 * @jest-environment jsdom
 */
import * as React from 'react';

import { render, screen } from '@testing-library/react';

import { UISettingsForm } from './ui-settings-form';

type MockProps = { label?: string; description?: string; testID?: string };
function MockLabelled({ label, testID, children }: React.PropsWithChildren<MockProps>) {
	return (
		<>
			{label ? <span data-testid={testID}>{label}</span> : null}
			{children}
		</>
	);
}
function MockPassThrough({ children }: React.PropsWithChildren) {
	return <>{children}</>;
}
function MockSwitch({ label, description, testID }: MockProps) {
	return (
		<>
			{label ? <span data-testid={testID}>{label}</span> : null}
			{description ? <span>{description}</span> : null}
		</>
	);
}
// The stored settings: each field's value, and the doc the form reads.
let mockFormData: Record<string, unknown> = {};
// The session store: its till_locks decide which rows are read-only (roadmap#630).
const mockStore: { till_locks?: Record<string, boolean> } = {};
const mockPatchUI = jest.fn(async (_changes: Record<string, unknown>) => {});
let mockOnChange: (changes: Record<string, unknown>) => void = () => {};
let mockHandlerValues: unknown;
const mockUseForm = jest.fn((_options: { values: unknown }) => ({ control: {} }));

jest.mock('react-native', () => ({ View: MockPassThrough }));
jest.mock('@hookform/resolvers/zod', () => ({ zodResolver: () => undefined }));
jest.mock('react-hook-form', () => ({
	useForm: (options: { values: unknown }) => mockUseForm(options),
}));
jest.mock('@wcpos/components/form', () => ({
	Form: MockPassThrough,
	FormField: ({
		name,
		render: renderField,
	}: {
		name: string;
		render: (input: { field: Record<string, unknown> }) => React.ReactNode;
	}) => renderField({ field: { name, value: mockFormData[name], onChange: () => {} } }),
	FormSegmentedControl: MockLabelled,
	FormSelect: MockLabelled,
	FormSwitch: MockSwitch,
	useFormChangeHandler: ({
		onChange,
		values,
	}: {
		onChange: typeof mockOnChange;
		values?: unknown;
	}) => {
		mockOnChange = onChange;
		mockHandlerValues = values;
		return { flush: async () => true };
	},
}));
jest.mock('@wcpos/components/select', () => ({
	SelectContent: MockPassThrough,
	SelectItem: () => null,
	SelectTrigger: MockPassThrough,
	SelectValue: () => null,
}));
jest.mock('@wcpos/components/text', () => ({ Text: MockPassThrough }));
jest.mock('@wcpos/components/vstack', () => ({ VStack: MockPassThrough }));
jest.mock('@wcpos/query', () => ({
	useDocField: (doc: unknown, select: (value: typeof mockStore) => unknown) =>
		doc === mockStore ? select(mockStore) : mockFormData,
}));
jest.mock('../../../../contexts/app-state', () => ({
	useStoreSession: () => ({ store: mockStore }),
}));
jest.mock('@wcpos/components/property-row', () => ({
	PropertyRow: ({
		label,
		locked,
		testID,
		children,
	}: React.PropsWithChildren<{ label: string; locked: { where: string }; testID: string }>) => (
		<span data-testid={testID}>{`${label}: ${String(children)} (${locked.where})`}</span>
	),
}));
jest.mock('../../../../contexts/translations', () => ({
	useT: () => (key: string) => key,
}));
jest.mock('./quick-discount-keys', () => ({ QuickDiscountKeys: MockLabelled }));
jest.mock('../../components/ui-settings', () => ({
	columnsFormSchema: { shape: {} },
	UISettingsColumnsForm: () => null,
	useDialogContext: () => ({ setButtonPressHandler: () => {} }),
}));
// The real label table: what the form renders is what the table resolves.
jest.mock('../../contexts/ui-settings', () => ({
	useUISettings: (): Record<string, unknown> => {
		const { useUILabel } = jest.requireActual('../../contexts/ui-settings/use-ui-label');
		const { getLabel } = useUILabel();
		return {
			uiSettings: {},
			getUILabel: (key: string) => getLabel('pos-cart', key),
			patchUI: mockPatchUI,
			resetUI: async () => {},
		};
	},
}));

/**
 * The cart's label table once carried "Receipt Output Type" and "Open Cash Drawer on
 * Print" with no control behind them. Every label the form renders resolves, and those two
 * are not among them.
 */
it('renders only cart-setting labels the table resolves', () => {
	const { container } = render(<UISettingsForm />);

	expect(container.textContent).not.toContain('common.label_not_found');
	expect(screen.getByText('common.automatically_print_receipt_after_checkout')).toBeTruthy();
	expect(screen.getByText('common.quick_discounts')).toBeTruthy();
	expect(screen.getByText('common.panel_position')).toBeTruthy();
	expect(container.textContent).not.toMatch(/output_type|open_cash_drawer/);
});

// Print on with show off is the one setting that prints with nothing on screen: it says so.
it.each([
	[true, false, true],
	[false, false, false],
	[true, true, false],
])('print %s, show %s: the print-without-receipt hint shows: %s', (print, show, shown) => {
	mockFormData = { autoPrintReceipt: print, autoShowReceipt: show };
	try {
		render(<UISettingsForm />);
		expect(screen.queryByText('pos_cart.auto_print_without_receipt_hint') !== null).toBe(shown);
	} finally {
		mockFormData = {};
	}
});

describe('store-wide till settings (roadmap#630)', () => {
	afterEach(() => {
		mockFormData = {};
		delete mockStore.till_locks;
		mockPatchUI.mockClear();
	});

	it("a locked setting reads 'Set by your store' and renders no switch", () => {
		mockFormData = { autoPrintReceipt: true, quickDiscounts: [20, 30] };
		mockStore.till_locks = { auto_print_receipt: true, quick_discounts: true };
		render(<UISettingsForm />);
		expect(screen.getByTestId('cart-setting-auto-print-receipt-locked').textContent).toBe(
			'common.automatically_print_receipt_after_checkout: true (settings.set_by_your_store)'
		);
		expect(screen.getByTestId('cart-setting-quick-discount-locked').textContent).toContain(
			'20% · 30%'
		);
		expect(screen.queryByTestId('cart-setting-auto-print-receipt')).toBeNull();
		expect(screen.queryByTestId('cart-setting-quick-discount')).toBeNull();
		expect(screen.getByTestId('cart-setting-auto-show-receipt')).toBeTruthy();
	});

	it('shows locked quick discounts once each in ascending order', () => {
		mockFormData = { quickDiscounts: [20, 10, 10] };
		mockStore.till_locks = { quick_discounts: true };
		render(<UISettingsForm />);
		const text = screen.getByTestId('cart-setting-quick-discount-locked').textContent;
		expect(text).toContain('10% · 20%');
		expect(text).not.toContain('20% · 10%');
	});

	it('an unlocked change writes the top-level key and ownTillSettings', () => {
		render(<UISettingsForm />);
		mockOnChange({ autoShowReceipt: false });
		expect(mockPatchUI).toHaveBeenCalledWith({
			'ownTillSettings.autoShowReceipt': false,
			autoShowReceipt: false,
		});
	});

	it('passes the reactive form values to the change handler', () => {
		mockFormData = { quickDiscounts: [5, 10, 15] };
		render(<UISettingsForm />);
		expect(mockUseForm).toHaveBeenLastCalledWith(expect.objectContaining({ values: mockFormData }));
		expect(mockHandlerValues).toBe(mockUseForm.mock.lastCall![0].values);
	});

	it('unlocked rows keep their testIDs', () => {
		mockStore.till_locks = {
			auto_show_receipt: false,
			auto_print_receipt: false,
			quick_discounts: false,
		};
		render(<UISettingsForm />);
		for (const id of [
			'cart-setting-quick-discount',
			'cart-setting-auto-show-receipt',
			'cart-setting-auto-print-receipt',
		]) {
			expect(screen.getByTestId(id)).toBeTruthy();
			expect(screen.queryByTestId(`${id}-locked`)).toBeNull();
		}
	});
});
