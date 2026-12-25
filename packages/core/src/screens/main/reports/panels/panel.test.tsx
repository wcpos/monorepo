/** @jest-environment jsdom */

import * as React from 'react';

import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';

import { PENDING_USER_DB_READ } from '@wcpos/query/user-db';

import {
	mockCategories,
	mockCredentials,
	mockCustomers,
	mockProducts,
	mockState,
	mockStores,
	setOrders,
} from '../cards/test-utils';
import {
	emitSales,
	mockPrintDocument,
	mockRefundsHandle,
	mockSalesHandle,
	preparePanel,
	room,
} from './test-utils';
import { Reports } from '../reports';
import { saveOrShareCsv } from '../closures/save-or-share-csv';
import { useReceiptDocument } from '../../receipt/use-receipt-document';

import type { buildReportDocument } from './document';
import type * as Context from '../context';

const mockPopover = jest.requireMock<typeof import('@wcpos/components/popover')>(
	'@wcpos/components/popover'
);

beforeEach(() => {
	preparePanel();
	mockState.storeFilter = '9';
	mockStores.next([]);
	// Expose menus at the existing native-popover boundary; MenuChip and rows stay real.
	jest
		.spyOn(mockPopover, 'PopoverContent')
		.mockImplementation(({ children, testID }) => <div data-testid={testID}>{children}</div>);
	mockCategories.next([]);
	mockSalesHandle.set({ ready: true, laneProgress: null });
	mockRefundsHandle.set({ ready: true, laneProgress: null });
	mockPrintDocument.templates = [{ id: 7, title: 'Sales', offline_capable: true }];
	mockPrintDocument.templatesReady = true;
	mockPrintDocument.allPrinters = [];
	mockPrintDocument.documentError = null;
	mockPrintDocument.print.mockReset().mockResolvedValue(true);
	mockCredentials.next([]);
	mockCustomers.next([]);
	mockProducts.next([]);
	mockState.screenSize = 'lg';
	mockState.register = 'r';
	mockState.names = { r: 'Front' };
	mockState.from = mockState.to = '2026-07-15';
	setOrders([
		{ uuid: 'a', number: '42', total: '10', payment_method: 'cash', status: 'completed' },
	] as Context.ReportOrder[]);
	jest.mocked(saveOrShareCsv).mockReset().mockResolvedValue();
});
afterEach(() => {
	jest.restoreAllMocks();
	jest.useRealTimers();
});
// Losing shell scope/count, wrong export inputs, or leaving the hero mounted on phone breaks these.
it('opens the payments panel with its title, scope line and footer count', async () => {
	room();
	fireEvent.click(screen.getByTestId('card-payments-open'));
	expect(screen.getByTestId('dialog-shell').dataset).toMatchObject({
		side: 'right',
		host: 'scene:reports',
	});
	expect(screen.getByTestId('detail-panel').textContent).toContain('Sales by payment method');
	expect(screen.getByTestId('detail-panel-scope').textContent).toBe('Today · Wed 15 Jul · Front');
	expect(screen.getByTestId('detail-panel-footer').textContent).toContain('1 orders · £10.00');
	expect(screen.getByTestId('receipt-preview-frame')).toBeTruthy();
	fireEvent.click(screen.getByTestId('detail-panel-export'));
	await waitFor(() =>
		expect(saveOrShareCsv).toHaveBeenCalledWith(
			'"Method","Orders","Amount","Share"\r\n"Cash","1","£10.00","100.0%"\r\n"Total","1","£10.00",""',
			'sales-payments-2026-07-15-2026-07-15.csv'
		)
	);
	fireEvent.click(screen.getByTestId('detail-panel-close'));
	expect(screen.queryByTestId('detail-panel')).toBeNull();
});
// A figure report is already the sheet; Print must not open a second dialog.
it.each(['lg', 'sm'])('opens the paper directly and prints from its footer on %s', async (size) => {
	mockState.screenSize = size;
	mockPrintDocument.templates.push({ id: 8, title: 'Thermal sales', offline_capable: true });
	mockPrintDocument.allPrinters = [{ id: 'front', name: 'Front printer' }];
	room();
	fireEvent.click(screen.getByTestId('card-payments-open'));
	expect(screen.getByTestId('receipt-preview-frame')).toBeTruthy();
	expect(!!screen.queryByTestId('receipt-flow-preview')).toBe(size === 'sm');
	expect(screen.queryByTestId('detail-panel-print-sheet')).toBeNull();
	expect(screen.queryByTestId('detail-panel-body')).toBeNull();
	const footer = within(screen.getByTestId('detail-panel-footer'));
	expect(footer.getByTestId('detail-panel-export').dataset.variant).toBe('outline');
	expect(footer.getByTestId('detail-panel-print').dataset.variant).toBe('default');
	expect(screen.getByTestId('detail-panel-footer').textContent).toContain('1 orders · £10.00');
	expect(
		within(screen.getByTestId('print-sheet-template')).getByTestId('receipt-template-select')
	).toBeTruthy();
	expect(
		within(screen.getByTestId('print-sheet-printer')).getByTestId('receipt-printer-select')
	).toBeTruthy();
	expect(mockPrintDocument.print).not.toHaveBeenCalled();
	fireEvent.click(footer.getByTestId('detail-panel-print'));
	await waitFor(() => expect(mockPrintDocument.print).toHaveBeenCalledTimes(1));
	expect(screen.queryByTestId('detail-panel-print-sheet')).toBeNull();
});
it.each(['lg', 'sm'])('Orders keeps its list and opens the sheet on Print on %s', (size) => {
	mockState.screenSize = size;
	room();
	fireEvent.click(screen.getByTestId('card-orders-open'));
	expect(screen.getByTestId('orders-list')).toBeTruthy();
	expect(screen.queryByTestId('receipt-preview-frame')).toBeNull();
	fireEvent.click(screen.getByTestId('detail-panel-print'));
	expect(mockPrintDocument.print).not.toHaveBeenCalled();
	expect(
		within(screen.getByTestId('detail-panel-print-sheet')).getByTestId('receipt-preview-frame')
	).toBeTruthy();
	fireEvent.click(screen.getByTestId('detail-panel-print-sheet-close'));
	expect(screen.queryByTestId('detail-panel-print-sheet')).toBeNull();
	expect(screen.getByTestId('orders-list')).toBeTruthy();
});
it('the phone page shows the crumb and returns on back', () => {
	mockState.screenSize = 'sm';
	room();
	fireEvent.click(screen.getByTestId('card-payments-open'));
	const hero = screen.getByTestId('hero-total');
	expect(hero.closest('[aria-hidden="true"]')).not.toBeNull();
	expect(screen.getByTestId('detail-panel-crumb').textContent).toContain('Sales');
	expect(screen.queryByTestId('detail-panel-close')).toBeNull();
	fireEvent.click(screen.getByTestId('detail-panel-back'));
	expect(screen.getByTestId('hero-total')).toBe(hero);
	expect(hero.closest('[aria-hidden="true"]')).toBeNull();
	expect(screen.queryByTestId('detail-panel-body')).toBeNull();
});
it('an export failure shows the message', async () => {
	jest.mocked(saveOrShareCsv).mockRejectedValue(new Error('disk full'));
	room();
	fireEvent.click(screen.getByTestId('card-payments-open'));
	fireEvent.click(screen.getByTestId('detail-panel-export'));
	await waitFor(() =>
		expect(screen.getByTestId('detail-panel-export-error').textContent).toBe(
			'Export failed. Try again.'
		)
	);
});
// The panel's readiness is its own input to useReportPrint; the gates themselves are use-report-print.test.tsx's.
it.each(['categories', 'cashiers', 'orders'])(
	"Print waits for the panel's data: %s",
	async (panel) => {
		room();
		const open = screen.getByTestId(`card-${panel}-open`);
		act(() => {
			mockProducts.next(undefined);
			mockCredentials.next(undefined);
			fireEvent.click(open);
		});
		if (panel === 'orders') fireEvent.click(screen.getByTestId('detail-panel-print'));
		const printID = panel === 'orders' ? 'print-sheet-print' : 'detail-panel-print';
		expect((screen.getByTestId(printID) as HTMLButtonElement).disabled).toBe(true);
		expect(screen.getByTestId('print-sheet-waiting').textContent).toBe('Loading the report');
		await act(async () => {
			mockProducts.next([]);
			mockCredentials.next([]);
		});
		await waitFor(() =>
			expect((screen.getByTestId(printID) as HTMLButtonElement).disabled).toBe(false)
		);
	}
);
function salesByCashiers(...keys: string[]) {
	setOrders(
		keys.map((key) => ({
			uuid: key,
			status: 'completed',
			total: '10',
			meta_data: [{ key: '_pos_user', value: key }],
		})) as Context.ReportOrder[]
	);
}
it('opens the Cashiers panel with Export ready on the names the card already shows', () => {
	salesByCashiers('12');
	mockCustomers.next([{ id: 12, first_name: 'Ana', last_name: 'Reis' }]);
	const exportVisible: boolean[] = [];
	const record = () => {
		if (screen.queryByTestId('detail-panel'))
			exportVisible.push(!!screen.queryByTestId('detail-panel-export'));
	};
	room(
		<React.Profiler id="room" onRender={record}>
			<Reports date="Sales" />
		</React.Profiler>
	);
	expect(screen.getByTestId('card-cashiers-donut-row-12').textContent).toContain('Ana Reis');
	// An existing subscriber keeps its answer; a fresh subscriber would have to wait.
	act(() => mockCustomers.next(undefined));
	fireEvent.click(screen.getByTestId('card-cashiers-open'));
	expect(exportVisible[0]).toBe(true);
	expect(screen.getByTestId('detail-panel-print').hasAttribute('disabled')).toBe(false);
});
it('keeps the Cashiers card visible while a new cashier is being looked up', () => {
	salesByCashiers('12');
	mockCustomers.next([{ id: 12, first_name: 'Ana', last_name: 'Reis' }]);
	room();
	expect(screen.getByTestId('card-cashiers-donut-row-12').textContent).toContain('Ana Reis');
	act(() => {
		mockCustomers.next(undefined);
		salesByCashiers('12', '13');
		emitSales();
	});
	expect(screen.queryByTestId('card-cashiers-loading')).toBeNull();
	expect(screen.getByTestId('card-cashiers-donut-row-12').textContent).toContain('Ana Reis');
	expect(screen.getByTestId('card-cashiers-donut-row-13').textContent).toContain('Cashier #13');
	fireEvent.click(screen.getByTestId('card-cashiers-open'));
	expect(screen.queryByTestId('detail-panel-export')).toBeNull();
});
it('names a cashier from the local customer even without a credentials row', () => {
	salesByCashiers('12');
	mockCustomers.next([{ id: 12, first_name: 'Ana', last_name: 'Reis' }]);
	room();
	fireEvent.click(screen.getByTestId('card-cashiers-open'));
	expect(reportDocument().rows.map((row) => row.label)).toEqual(['Ana Reis']);
	fireEvent.click(screen.getByTestId('detail-panel-close'));
	expect(screen.getByTestId('card-cashiers-donut-row-12').textContent).toContain('Ana Reis');
	act(() => mockCredentials.next([{ id: 12, display_name: 'Staff login' }]));
	expect(screen.getByTestId('card-cashiers-donut-row-12').textContent).toContain('Ana Reis');
});
it('keeps unknown numeric cashiers distinguishable on the exported report', () => {
	salesByCashiers('12', '13', '14');
	mockCredentials.next([{ id: 14, display_name: '' }]);
	room();
	fireEvent.click(screen.getByTestId('card-cashiers-open'));
	expect(
		reportDocument()
			.rows.map((row) => row.label)
			.sort()
	).toEqual(['Cashier #12', 'Cashier #13', 'Cashier #14']);
	fireEvent.click(screen.getByTestId('detail-panel-export'));
	expect(saveOrShareCsv).toHaveBeenCalledWith(
		expect.stringContaining('"Cashier #13"'),
		expect.any(String)
	);
});
it('waits for the local customers before printing or exporting cashier labels', async () => {
	salesByCashiers('12');
	mockCustomers.next(undefined);
	room();
	fireEvent.click(screen.getByTestId('card-orders-open'));
	expect(screen.queryByTestId('detail-panel-export')).toBeNull();
	fireEvent.click(screen.getByTestId('detail-panel-print'));
	expect(screen.getByTestId('print-sheet-print').hasAttribute('disabled')).toBe(true);
	await act(async () => mockCustomers.next([{ id: 12, first_name: 'Ana', last_name: 'Reis' }]));
	expect(screen.getByTestId('print-sheet-print').hasAttribute('disabled')).toBe(false);
	expect(screen.getByTestId('detail-panel-export')).toBeTruthy();
	expect(screen.getByTestId('orders-panel-row-12').textContent).toContain('Ana Reis');
});
it('the footer names the items missing a cost', () => {
	setOrders([
		{
			uuid: 'a',
			status: 'completed',
			total: '150',
			cost_of_goods_sold: {},
			line_items: [
				{ product_id: 1, total: '100', quantity: 2, cost_of_goods_sold: { value: 25 } },
				{ product_id: 2, total: '50', quantity: 1.5 },
			],
		},
	] as Context.ReportOrder[]);
	room();
	fireEvent.click(screen.getByTestId('card-products-open'));
	expect(screen.getByTestId('detail-panel-cost-missing').textContent).toBe(
		'1 orders · £150.00 · cost missing on 1.5 of 3.5 items'
	);
});
// A first local refund emission is not evidence that all refund pages have arrived.
it.each(['refunds', 'products', 'categories', 'brands'])(
	'waits for refund download progress before printing panels: %s',
	async (panel) => {
		mockRefundsHandle.set({ laneProgress: { downloaded: 40, total: 100 } });
		setOrders([
			{ uuid: 'a', status: 'completed', total: '10', cost_of_goods_sold: {} },
		] as Context.ReportOrder[]);
		room();
		fireEvent.click(screen.getByTestId(`card-${panel}-open`));
		expect(screen.getByTestId('detail-panel-print').hasAttribute('disabled')).toBe(true);
		expect(screen.getByTestId('print-sheet-waiting').textContent).toBe(
			'Still loading refunds for this range'
		);
		fireEvent.click(screen.getByTestId('detail-panel-print'));
		expect(mockPrintDocument.print).not.toHaveBeenCalled();
		await act(async () => mockRefundsHandle.set({ laneProgress: null }));
		expect(screen.getByTestId('detail-panel-print').hasAttribute('disabled')).toBe(false);
		fireEvent.click(screen.getByTestId('detail-panel-print'));
		await waitFor(() => expect(mockPrintDocument.print).toHaveBeenCalledTimes(1));
	}
);
// The refunds read has not answered (or failed): the room shows the report without
// `periodRefunds` (and no refunds card to open). The grouped panels net refunds and would
// print gross figures, so they wait.
it.each(['products', 'categories', 'brands'])(
	'Print waits for the refunds read on a panel that nets refunds: %s',
	(panel) => {
		mockRefundsHandle.set({ ready: false, laneProgress: { downloaded: 40, total: 100 } });
		setOrders([
			{ uuid: 'a', status: 'completed', total: '10', cost_of_goods_sold: {} },
		] as Context.ReportOrder[]);
		mockState.data.periodRefunds = undefined;
		room();
		// A card that nets refunds waits with them, so the panel is opened directly.
		fireEvent.click(
			screen.queryByTestId(`card-${panel}-open`) ?? screen.getByTestId(`open-${panel}`)
		);
		expect(screen.getByTestId('detail-panel-print').hasAttribute('disabled')).toBe(true);
		expect(screen.getByTestId('print-sheet-waiting').textContent).toBe('Loading the report');
	}
);
it('a panel that does not net refunds prints without the refunds read', () => {
	mockRefundsHandle.set({ ready: false, laneProgress: { downloaded: 40, total: 100 } });
	mockState.data.periodRefunds = undefined;
	room();
	fireEvent.click(screen.getByTestId('card-payments-open'));
	expect(screen.queryByTestId('print-sheet-waiting')).toBeNull();
	expect(screen.getByTestId('detail-panel-print').hasAttribute('disabled')).toBe(false);
});
it('does not wait for refund downloads when printing payments', () => {
	mockRefundsHandle.set({ laneProgress: { downloaded: 40, total: null } });
	room();
	fireEvent.click(screen.getByTestId('card-payments-open'));
	expect(screen.getByTestId('detail-panel-print').hasAttribute('disabled')).toBe(false);
});
it('the Registers panel waits for the register names before Export and Print', () => {
	mockState.register = undefined;
	mockState.namesReady = false;
	mockState.names = {};
	setOrders([
		{
			uuid: 'a',
			total: '10',
			status: 'completed',
			created_via: 'woocommerce-pos',
			meta_data: [{ key: '_wcpos_register', value: 'r' }],
		},
		{
			uuid: 'b',
			total: '5',
			status: 'completed',
			created_via: 'woocommerce-pos',
			meta_data: [{ key: '_wcpos_register', value: 's' }],
		},
	] as Context.ReportOrder[]);
	room();
	fireEvent.click(screen.getByTestId('card-where-sold-view-segment-registers'));
	fireEvent.click(screen.getByTestId('card-where-sold-open'));
	expect(screen.getByTestId('detail-panel-print').hasAttribute('disabled')).toBe(true);
	expect(screen.getByTestId('print-sheet-waiting').textContent).toBe('Loading the report');
	expect(screen.queryByTestId('detail-panel-export')).toBeNull();
	mockState.namesReady = true;
});

// Concurrent failures belong to separate actions; neither may mask the other.
it('shows an export failure followed by a print failure as independent lines', async () => {
	let failPrint!: (error: Error) => void;
	mockPrintDocument.print.mockImplementationOnce(
		() =>
			new Promise<boolean>((_resolve, reject) => {
				failPrint = reject;
			})
	);
	jest.mocked(saveOrShareCsv).mockRejectedValueOnce(new Error('disk full'));
	room();
	fireEvent.click(screen.getByTestId('card-payments-open'));
	fireEvent.click(screen.getByTestId('detail-panel-print'));
	fireEvent.click(screen.getByTestId('detail-panel-export'));
	await waitFor(() =>
		expect(screen.getByTestId('detail-panel-export-error').textContent).toBe(
			'Export failed. Try again.'
		)
	);
	expect(screen.queryByTestId('print-sheet-error')).toBeNull();
	await act(async () => failPrint(new Error('printer unavailable')));
	expect(screen.getByTestId('detail-panel-export-error').textContent).toBe(
		'Export failed. Try again.'
	);
	expect(screen.getByTestId('print-sheet-error').textContent).toBe('Could not print. Try again.');
	expect(screen.getByTestId('detail-panel-export-error').parentElement).toBe(
		screen.getByTestId('print-sheet-error').parentElement
	);
});

it('clears an old export error when a new print attempt starts', async () => {
	jest.mocked(saveOrShareCsv).mockRejectedValueOnce(new Error('disk full'));
	mockPrintDocument.print.mockResolvedValueOnce(false);
	room();
	fireEvent.click(screen.getByTestId('card-payments-open'));
	fireEvent.click(screen.getByTestId('detail-panel-export'));
	await waitFor(() => expect(screen.getByTestId('detail-panel-export-error')).toBeTruthy());
	fireEvent.click(screen.getByTestId('detail-panel-print'));
	expect(screen.queryByTestId('detail-panel-export-error')).toBeNull();
	await waitFor(() =>
		expect(screen.getByTestId('print-sheet-error').textContent).toBe('Could not print. Try again.')
	);
});

it("a single-store install's sentinel scope is not All stores", () => {
	mockState.storeFilter = 'woocommerce-pos';
	mockStores.next([{ id: 9, name: 'Shop' }]);
	room();
	fireEvent.click(screen.getByTestId('card-payments-open'));
	expect(screen.getByTestId('detail-panel-scope').textContent).toBe('Today · Wed 15 Jul · Front');
});
it('the Stores panel reads the names the card already has, with Export and Print ready', () => {
	mockState.storeFilter = 'woocommerce-pos';
	mockState.register = undefined;
	mockStores.next([
		{ id: 7, name: 'Front shop' },
		{ id: 9, name: 'Back shop' },
	]);
	room();
	fireEvent.click(screen.getByTestId('card-where-sold-view-segment-stores'));
	// One directory read for the room: a pending re-read never reaches a panel opened after it answered.
	act(() => mockStores.next(PENDING_USER_DB_READ));
	fireEvent.click(screen.getByTestId('card-where-sold-open'));
	expect(screen.getByTestId('detail-panel-export')).toBeTruthy();
	expect(screen.getByTestId('detail-panel-print').hasAttribute('disabled')).toBe(false);
	expect(screen.getByTestId('detail-panel-scope').textContent).toContain('All stores');
});
function productsFixture(withBrands = true) {
	mockProducts.next([
		{ id: 1, categories: [{ id: 11 }], brands: withBrands ? [{ id: 7, name: 'Acme' }] : [] },
		{ id: 2, categories: [{ id: 12 }] },
	]);
	mockCategories.next([
		{ id: 10, name: 'Clothes', parent: 0 },
		{ id: 11, name: 'Shirts', parent: 10 },
		{ id: 12, name: 'Hats', parent: 10 },
	]);
	setOrders([
		{
			uuid: 'a',
			status: 'completed',
			total: '36',
			line_items: [
				{ product_id: 1, name: 'Shirt', total: '10', total_tax: '2', quantity: 1 },
				{ product_id: 2, name: 'Hat', total: '20', total_tax: '4', quantity: 2 },
			],
		},
	] as Context.ReportOrder[]);
}
function reportDocument() {
	return jest.mocked(useReceiptDocument).mock.calls.at(-1)![0].localReport!.report as ReturnType<
		typeof buildReportDocument
	>['report'];
}
it.each(['products', 'categories', 'payments'])(
	'only Products has the panel filter row: %s',
	(panel) => {
		productsFixture();
		room();
		fireEvent.click(screen.getByTestId(`card-${panel}-open`));
		expect(!!screen.queryByTestId('detail-panel-filters')).toBe(panel === 'products');
		if (panel === 'products') expect(screen.getByTestId('detail-panel-brand')).toBeTruthy();
	}
);
it('omits the Brand chip when no joined product has a brand', () => {
	productsFixture(false);
	room();
	fireEvent.click(screen.getByTestId('card-products-open'));
	expect(screen.getByTestId('detail-panel-category')).toBeTruthy();
	expect(screen.queryByTestId('detail-panel-brand')).toBeNull();
});
it('filters product rows, scope, footer and CSV through the category menu, then clears', async () => {
	productsFixture();
	room();
	fireEvent.click(screen.getByTestId('card-products-open'));
	expect(reportDocument().rows.map((row) => row.label)).toEqual(['Hat', 'Shirt']);
	fireEvent.click(screen.getByTestId('detail-panel-category'));
	fireEvent.click(screen.getByTestId('detail-panel-category-11'));
	expect(reportDocument().rows.map((row) => row.label)).toEqual(['Shirt']);
	expect(screen.getByTestId('detail-panel-footer').textContent).toContain('1 products · £12.00');
	expect(screen.getByTestId('detail-panel-scope').textContent).toBe(
		'Today · Wed 15 Jul · Front · Clothes › Shirts'
	);
	expect(reportDocument().scope.label).toBe('Today · Wed 15 Jul · Front · Clothes › Shirts');
	fireEvent.click(screen.getByTestId('detail-panel-export'));
	await waitFor(() =>
		expect(saveOrShareCsv).toHaveBeenCalledWith(
			'"Product","Qty","Amount"\r\n"Shirt","1","£12.00"\r\n"All products","1","£12.00"',
			'sales-products-2026-07-15-2026-07-15.csv'
		)
	);
	fireEvent.click(screen.getByTestId('detail-panel-category-clear'));
	expect(reportDocument().rows.map((row) => row.label)).toEqual(['Hat', 'Shirt']);
	expect(screen.getByTestId('detail-panel-footer').textContent).toContain('1 orders · £36.00');
	expect(screen.getByTestId('detail-panel-scope').textContent).toBe('Today · Wed 15 Jul · Front');
});
it('intersects Brand with Category, nets refunds and counts only filtered missing costs', () => {
	productsFixture();
	mockState.data.allOrders[0].cost_of_goods_sold = {};
	mockState.data.periodRefunds = [
		{
			id: 9,
			parent_id: 1,
			date_created_gmt: '2026-07-15T12:00:00',
			line_items: [
				{ product_id: 1, name: 'Shirt', total: '-5', total_tax: '-1', quantity: -0.5 },
				{ product_id: 2, name: 'Hat', total: '-10', total_tax: '-2', quantity: -1 },
			],
		},
	];
	room();
	fireEvent.click(screen.getByTestId('card-products-open'));
	fireEvent.click(screen.getByTestId('detail-panel-category-10'));
	fireEvent.click(screen.getByTestId('detail-panel-brand-7'));
	expect(reportDocument().rows.map((row) => row.label)).toEqual(['Shirt']);
	expect(screen.getByTestId('detail-panel-cost-missing').textContent).toBe(
		'1 products · £6.00 · cost missing on 1.5 of 1.5 items'
	);
	expect(reportDocument().scope.label).toBe('Today · Wed 15 Jul · Front · Clothes · Acme');
	fireEvent.click(screen.getByTestId('detail-panel-close'));
	fireEvent.click(screen.getByTestId('card-payments-open'));
	expect(screen.getByTestId('detail-panel-footer').textContent).toContain('1 orders · £36.00');
	fireEvent.click(screen.getByTestId('detail-panel-close'));
	fireEvent.click(screen.getByTestId('card-products-open'));
	expect(reportDocument().rows).toHaveLength(2);
	expect(screen.queryByTestId('detail-panel-category-clear')).toBeNull();
	expect(screen.queryByTestId('detail-panel-brand-clear')).toBeNull();
});
it('waits for the category tree before exporting or printing Products', async () => {
	productsFixture();
	mockCategories.next(undefined);
	room();
	fireEvent.click(screen.getByTestId('card-products-open'));
	expect(screen.queryByTestId('detail-panel-export')).toBeNull();
	expect(screen.getByTestId('detail-panel-print').hasAttribute('disabled')).toBe(true);
	await act(async () => mockCategories.next([{ id: 11, name: 'Shirts', parent: 0 }]));
	expect(screen.getByTestId('detail-panel-export')).toBeTruthy();
	expect(screen.getByTestId('detail-panel-print').hasAttribute('disabled')).toBe(false);
});

it('marks only earlier store days, not different UTC days, without changing export or print cells', async () => {
	const context = jest.requireMock<typeof Context>('../context');
	const period = context.useReportsPeriod();
	jest
		.spyOn(context, 'useReportsPeriod')
		.mockReturnValue({ ...period, timezone: 'America/New_York' });
	const correction = (at: string) => [
		{ key: '_wcpos_sale_day', value: JSON.stringify({ at_gmt: at, reason: 'Late entry' }) },
	];
	setOrders([
		{
			uuid: 'late',
			number: '42',
			total: '10',
			payment_method: 'cash',
			status: 'completed',
			date_paid_gmt: '2026-07-15T05:30:00',
			meta_data: correction('2026-07-15T03:30:00Z'),
		},
		{
			uuid: 'same',
			number: '43',
			total: '20',
			payment_method: 'cash',
			status: 'completed',
			date_paid_gmt: '2026-07-15T01:30:00',
			meta_data: correction('2026-07-14T23:30:00Z'),
		},
		{
			uuid: 'later',
			number: '44',
			total: '30',
			payment_method: 'cash',
			status: 'completed',
			date_paid_gmt: '2026-07-15T03:30:00',
			meta_data: correction('2026-07-15T05:30:00Z'),
		},
	] as Context.ReportOrder[]);
	room();
	fireEvent.click(screen.getByTestId('card-orders-open'));
	expect(screen.getByTestId('orders-panel-row-late').textContent).toContain('Rung up later');
	expect(screen.getByTestId('orders-panel-row-same').textContent).not.toContain('Rung up later');
	expect(screen.getByTestId('orders-panel-row-later').textContent).not.toContain('Rung up later');
	fireEvent.click(screen.getByTestId('detail-panel-export'));
	await waitFor(() => expect(saveOrShareCsv).toHaveBeenCalled());
	const csv = jest.mocked(saveOrShareCsv).mock.calls[0][0];
	expect(csv).toContain('"#42","23:30","Unknown","Cash","£10.00","Yes"');
	expect(csv).not.toContain('Rung up later');
	fireEvent.click(screen.getByTestId('detail-panel-print'));
	const printed = reportDocument().rows.find((row) => row.label === '#42')!;
	expect(printed.cells.map((cell) => cell.formatted)).toEqual([
		'#42',
		'23:30',
		'Unknown',
		'Cash',
		'£10.00',
		'Yes',
	]);
	expect(JSON.stringify(printed)).not.toContain('Rung up later');
});

it('keeps a long order number on one shrinking line beside a non-shrinking badge on a phone', () => {
	mockState.screenSize = 'sm';
	const text = jest.requireMock<typeof import('@wcpos/components/text')>('@wcpos/components/text');
	const OriginalText = text.Text;
	const renderText = jest.fn((props: React.ComponentProps<typeof OriginalText>) => (
		<OriginalText {...props} />
	));
	jest.replaceProperty(text, 'Text', renderText);
	const badge = jest.spyOn(
		jest.requireActual<typeof import('@wcpos/components/badge')>('@wcpos/components/badge'),
		'Badge'
	);
	setOrders([
		{
			uuid: 'long',
			number: 'WCPOS-2026-000123',
			total: '10',
			status: 'completed',
			date_paid_gmt: '2026-07-15T10:00:00',
			meta_data: [
				{ key: '_wcpos_sale_day', value: { at_gmt: '2026-07-14T10:00:00Z', reason: 'Late' } },
			],
		},
	] as Context.ReportOrder[]);
	room();
	fireEvent.click(screen.getByTestId('card-orders-open'));
	expect(
		renderText.mock.calls.find(([props]) => props.children === '#WCPOS-2026-000123')?.[0]
	).toMatchObject({ numberOfLines: 1, className: expect.stringContaining('shrink') });
	const row = screen.getByTestId('orders-panel-row-long');
	const number = within(row).getByText('#WCPOS-2026-000123');
	expect(number.nextElementSibling?.textContent).toBe('Rung up later');
	expect(badge.mock.calls.find(([props]) => props.children === 'Rung up later')?.[0]).toMatchObject(
		{ className: 'shrink-0' }
	);
});
