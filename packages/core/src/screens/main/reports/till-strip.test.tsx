/** @jest-environment jsdom */
import * as React from 'react';

import { act, fireEvent, render as renderTree, screen, waitFor } from '@testing-library/react';
import { BehaviorSubject, of } from 'rxjs';

import { ReportsDirectoriesProvider } from './scope';
import { TillStrip } from './till-strip';

/** Every reader names cashiers and stores from the room's one directory read. */
const render = (ui: React.ReactElement) => renderTree(ui, { wrapper: ReportsDirectoriesProvider });

jest.mock('react-native', () => ({
	...jest.requireActual('react-native'),
	Text: ({
		children,
		className,
		testID,
	}: React.PropsWithChildren<{ className?: string; testID?: string }>) => (
		<span data-testid={testID} data-classes={className} className={className}>
			{children}
		</span>
	),
}));

jest.mock('@wcpos/components/icon', () => ({ Icon: () => null }));
jest.mock('@wcpos/components/icon-button', () => ({
	IconButton: ({ onPress, testID }: { onPress: () => void; testID: string }) => (
		<button data-testid={testID} onClick={onPress} />
	),
}));
jest.mock('@wcpos/components/button', () => ({
	ButtonText: require('react-native').Text,
	Button: ({
		onPress,
		testID,
		children,
		disabled,
	}: {
		onPress: () => void;
		testID: string;
		children: React.ReactNode;
		disabled?: boolean;
	}) => (
		<button data-testid={testID} onClick={onPress} disabled={disabled}>
			{children}
		</button>
	),
}));
jest.mock('../../../contexts/translations', () => ({
	useT: () => jest.requireActual('../../../../jest/translate').createTestT(),
}));
const credentials = of([{ id: 7, display_name: 'Dylan' }]);
// The room's store directory, one array: a fresh one per read re-renders the provider forever.
const mockNoStores: never[] = [];
jest.mock('@wcpos/query/user-db', () => ({
	...jest.requireActual('@wcpos/query/user-db'),
	observeCredentialStores: () => jest.requireActual('rxjs').of(mockNoStores),
	observeSiteCredentials: (site: { populate$: (key: string) => never }) =>
		jest.requireActual('rxjs').defer(() => site.populate$('wp_credentials')),
}));
const appState = () => ({
	store: {
		id: 1,
		timezone: 'Asia/Tokyo',
		currency: 'GBP',
		currency_pos: 'left',
		price_num_decimals: 2,
		price_decimal_sep: '.',
		price_thousand_sep: ',',
	},
	wpCredentials: { capabilities: ['view_woocommerce_pos_reports'] },
	site: { populate$: () => credentials },
});
jest.mock('../../../contexts/app-state', () => ({
	useAppState: () => appState(),
	useStoreSession: () => appState(),
}));
jest.mock('@wcpos/query', () => ({
	useDocField: (doc: unknown, pick: (doc: unknown) => unknown) => (doc ? pick(doc) : undefined),
}));
let size = 'lg';
jest.mock('@wcpos/components/lib/device', () => ({
	...jest.requireActual('@wcpos/components/lib/device'),
	useIsPhone: () => size === 'sm',
}));
jest.mock('../../../hooks/use-roomy', () => ({ useRoomy: () => size === 'lg' }));
const initialTerms = () => ({
	float: '100',
	cashSales: { amount: '343.70', count: 6 },
	paidIn: [] as { amount: string; note?: string }[],
	paidOut: { amount: '150', count: 1, note: 'to bank' },
	cashRefunds: { amount: '0', count: 0 },
	cashCorrections: '0',
	noSales: 0,
	voids: 0,
	expected: '293.70',
});
const initialData = () => ({
	session: { id: 's', opened_at_gmt: '2026-09-17T04:00:00Z', opened_by: 7, status: 'open' } as {
		id: string;
		opened_at_gmt: string;
		opened_by: number;
		status: string;
	} | null,
	blind: false,
	sessionsOn: true,
	binding: { registerId: 'front' as string | null, registerName: 'Front till' },
	terms: initialTerms(),
	lastClosure: {
		id: 'A',
		opened_at: '2026-09-17T00:00:00Z',
		number: 411,
		server_number: 412,
		closed_at: '2026-09-17T03:30:00Z',
		expected: { cash: '422' },
		counted: { cash: '412' },
		variance: { cash: '-10' },
		breakdowns: { register_name: 'Front till', closed_by_name: 'Pat' },
	},
});
let data = initialData();
jest.mock('../../../services/register-session/use-register-session', () => ({
	useRegisterSession: () => data,
}));
const mockDoc = {
	printedTo: null,
	printHeld: false,
	isPrinting: false,
	isSyncing: false,
	templates: [],
	selectedTemplateId: null,
	setSelectedTemplateId: jest.fn(),
	isOffline: false,
	allPrinters: [],
	printerSelection: { type: 'auto' },
	setPrinterSelection: jest.fn(),
	resolvedPrinter: null,
	mismatch: null,
	previewProps: { renderedHtml: '', previewPaperWidth: 'a4' },
};
const print = jest.fn();
const report = jest.fn((_closure?: unknown, _reprint?: boolean, _known?: unknown) => ({
	print,
	doc: mockDoc,
}));
jest.mock('../../../services/register-session/use-session-report', () => ({
	useSessionReport: (closure?: unknown, reprint?: boolean, known?: unknown) =>
		report(closure, reprint, known),
}));
const get = jest.fn();
const http = { get };
let online = false;
const remotePrint = jest.fn();
jest.mock('../receipt/use-receipt-document', () => ({
	useReceiptDocument: jest.fn(() => ({ ...mockDoc, print: remotePrint })),
}));
jest.mock('../../../hooks/use-local-date', () => ({
	...jest.requireActual('../../../hooks/use-local-date'),
	// The cashier's locale is English here; the strip must format through this path.
	useLocalDate: () => ({ formatDate: jest.requireActual('date-fns').format }),
}));
let focused = true;
jest.mock('expo-router/react-navigation', () => ({ useIsFocused: () => focused }));
jest.mock('../hooks/use-rest-http-client', () => ({ useRestHttpClient: () => http }));
jest.mock('@wcpos/hooks/use-online-status', () => ({
	useOnlineStatus: () => ({ status: online ? 'online-website-available' : 'offline' }),
}));
beforeEach(() => {
	jest.useFakeTimers().setSystemTime(new Date('2026-09-17T06:00:00Z'));
	jest.clearAllMocks();
	data = initialData();
	size = 'lg';
	online = false;
	print.mockReset().mockResolvedValue(true);
	get.mockReset().mockImplementation((path: string) =>
		Promise.resolve({
			data: path === 'sessions' ? [] : { ...data.lastClosure, id: 'B', server_number: 413 },
		})
	);
});
afterEach(() => jest.useRealTimers());

it.each([
	['2026-09-17T14:00:00Z', 'Thu 23:00'],
	['2026-09-17T16:00:00Z', '01:00'],
])(
	'dates the opening only when it precedes the current Tokyo store day (%s)',
	(opened, expected) => {
		jest.setSystemTime(new Date('2026-09-17T17:00:00Z'));
		data.session!.opened_at_gmt = opened;
		render(<TillStrip />);
		expect(screen.getByTestId('till-since').textContent).toBe(`since ${expected} · Dylan`);
	}
);
// Removing terms, date-zone formatting, or the protected equals group breaks the equation.
it('shows four desktop terms with the expected result kept beside equals', () => {
	render(<TillStrip onOpenClosures={jest.fn()} />);
	expect(screen.getByTestId('till-title').textContent).toContain('Front till');
	expect(screen.getByTestId('till-status').textContent).toContain('Open');
	expect(screen.getByTestId('till-since').textContent).toBe('since 13:00 · Dylan');
	for (const [id, amount] of [
		['float', '£100.00'],
		['cash-sales', '£343.70'],
		['paid-out', '£150.00'],
	])
		expect(screen.getByTestId(`till-term-${id}`).textContent).toContain(amount);
	expect(screen.getByTestId('till-expected').textContent).toContain('£293.70');
	expect(screen.getByTestId('till-expected').parentElement?.textContent).toContain('=');
	expect(screen.getByTestId('till-equation').parentElement).toBe(
		screen.getByTestId('till-title').parentElement
	);
});
it('draws a Corrections term only when the drawer has a correction', () => {
	const { unmount } = render(<TillStrip />);
	expect(screen.queryByTestId('till-term-corrections')).toBeNull();
	unmount();
	data.terms = { ...data.terms, cashCorrections: '-10' };
	render(<TillStrip />);
	expect(screen.getByTestId('till-term-corrections').textContent).toContain('£10.00');
	expect(screen.getByTestId('till-term-corrections').parentElement?.textContent).toContain('−');
});
// Losing the busy/tablet branch leaves a wide equation squeezed beside the title.
it.each(['lg', 'md'])('puts a busy equation on its own row on %s', (width) => {
	size = width;
	data.terms.paidIn = [{ amount: '20', note: 'change' }];
	render(<TillStrip onOpenClosures={jest.fn()} />);
	expect(screen.getByTestId('till-equation').parentElement).toBe(
		screen.getByTestId('reports-till')
	);
	expect(screen.getByTestId('till-actions').parentElement).toBe(
		screen.getByTestId('till-title').parentElement
	);
	expect(screen.getByTestId('till-term-paid-in-0').textContent).toContain('£20.00');
});
it('shows closed Expected · Counted = short result and dispatches the local reprint offline', async () => {
	data.session = null;
	render(<TillStrip onOpenClosures={jest.fn()} />);
	expect(screen.getByTestId('till-expected').textContent).toContain('£422.00');
	expect(screen.getByTestId('till-counted').textContent).toContain('£412.00');
	expect(screen.getByTestId('till-result').textContent).toContain('£10.00 short');
	expect(screen.getByTestId('till-result-amount').className).toContain('text-bad');
	expect(screen.getByTestId('till-since').textContent).toBe('Closed 12:30 · Pat');
	expect(screen.getByTestId('till-reprint').textContent).toBe('Print closure');
	fireEvent.click(screen.getByTestId('till-reprint'));
	expect(screen.getByTestId('till-print-sheet')).toBeTruthy();
	expect(print).not.toHaveBeenCalled();
	expect(remotePrint).not.toHaveBeenCalled();
	expect(screen.getByTestId('print-sheet-print').textContent).toBe('Print closure');
	fireEvent.click(screen.getByTestId('print-sheet-print'));
	await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
	expect(report).toHaveBeenLastCalledWith(data.lastClosure, true, undefined);
	expect(get).not.toHaveBeenCalled();
});
// Pins the figure the strip shows for a closure with no corrections: the RECORDED (written)
// variance, as the closures list does; counted less expected would read £2.00 over here.
it('shows the last closure’s RECORDED result, never counted less expected', () => {
	data.session = null;
	data.lastClosure = { ...data.lastClosure, counted: { cash: '424' } };
	render(<TillStrip onOpenClosures={jest.fn()} />);
	expect(screen.getByTestId('till-result').textContent).toContain('£10.00 short');
});
// Paul 2026-11-09: settled everywhere. A recount to £432 reads £10.00 over, from the retained
// document when it holds the corrections, else from the closure's detail read.
const recount = {
	id: 1,
	type: 'recount',
	created_at: '2026-09-17T04:00:00Z',
	actor: { id: 1, name: 'Sam' },
	approver: null,
	reason: 'Miscount',
	figures: { counted: { cash: '432' } },
};
it.each([
	['retained document', JSON.stringify({ closure: { corrections: [recount] } })],
	['detail read', undefined],
])('shows the last closure’s SETTLED result from its %s', async (_, snapshot) => {
	data.session = null;
	online = true;
	data.lastClosure = {
		...data.lastClosure,
		corrections_count: 1,
		receipt_snapshot: snapshot,
		period_sales_total: '0',
		period_refunds_total: '0',
		perpetual_sales_total: '0',
		perpetual_refunds_total: '0',
	} as typeof data.lastClosure;
	get.mockImplementation((path: string) =>
		Promise.resolve({
			data:
				path === 'sessions'
					? []
					: path === 'closures/last'
						? data.lastClosure
						: { ...data.lastClosure, corrections: [recount] },
		})
	);
	render(<TillStrip onOpenClosures={jest.fn()} />);
	await waitFor(() =>
		expect(screen.getByTestId('till-result').textContent).toContain('£10.00 over')
	);
	expect(screen.getByTestId('till-counted').textContent).toContain('£432.00');
	if (snapshot) expect(get).not.toHaveBeenCalledWith('closures/A');
	else expect(get).toHaveBeenCalledWith('closures/A');
});
it.each(['open', 'counting'])(
	'hides the equation for a blind %s cashier while keeping actions',
	(status) => {
		data.blind = true;
		data.session!.status = status;
		render(<TillStrip onOpenClosures={jest.fn()} />);
		expect(screen.queryByTestId('till-equation')).toBeNull();
		expect(screen.queryByTestId('till-expected')).toBeNull();
		expect(screen.getByTestId('till-xreport').textContent).toBe('Print X-report');
		expect(screen.getByTestId('till-closures')).toBeTruthy();
	}
);
it('renders the phone ledger with the result row last and actions below it', () => {
	size = 'sm';
	data.terms.noSales = 2;
	data.terms.voids = 1;
	render(<TillStrip onOpenClosures={jest.fn()} />);
	const ledger = screen.getByTestId('till-ledger');
	expect(ledger.lastElementChild?.contains(screen.getByTestId('till-expected'))).toBe(true);
	expect(screen.getByTestId('reports-till').lastElementChild).toBe(
		screen.getByTestId('till-actions')
	);
	expect(screen.getByTestId('till-note').textContent).toContain('2 no-sales');
	const inked = screen.getByTestId('till-expected').querySelectorAll('[data-classes]');
	expect(inked).toHaveLength(3);
	for (const node of inked)
		expect(node.getAttribute('data-classes')).toContain('text-primary-foreground');
	expect(screen.getByTestId('till-term-cash-sales-amount').className).toContain('text-foreground');
});
it.each(['unbound', 'off'])('keeps only the no-register title and chevron when %s', (state) => {
	if (state === 'off') data.sessionsOn = false;
	else data.binding.registerId = null;
	const open = jest.fn();
	render(<TillStrip onOpenClosures={open} />);
	expect(screen.getByTestId('till-title').textContent).toBe('No register on this device');
	expect(screen.queryByTestId('till-equation')).toBeNull();
	expect(screen.queryByTestId('till-xreport')).toBeNull();
	expect(screen.queryByTestId('till-reprint')).toBeNull();
	fireEvent.click(screen.getByTestId('till-closures'));
	expect(open).toHaveBeenCalledTimes(1);
});
it('keeps X-report busy and reports dispatch errors', async () => {
	let reject!: (error: Error) => void;
	print.mockImplementation(
		() =>
			new Promise((_resolve, fail) => {
				reject = fail;
			})
	);
	render(<TillStrip onOpenClosures={jest.fn()} />);
	fireEvent.click(screen.getByTestId('till-xreport'));
	expect(screen.getByTestId('till-print-sheet')).toBeTruthy();
	expect(print).not.toHaveBeenCalled();
	expect(remotePrint).not.toHaveBeenCalled();
	expect(screen.getByTestId('print-sheet-print').textContent).toBe('Print X-report');
	fireEvent.click(screen.getByTestId('print-sheet-print'));
	expect((screen.getByTestId('till-xreport') as HTMLButtonElement).disabled).toBe(true);
	await act(async () => reject(new Error('reports.reprint_failed')));
	expect(screen.getByTestId('print-sheet-error').textContent).toBe('Printing failed. Try again.');
	expect((screen.getByTestId('till-xreport') as HTMLButtonElement).disabled).toBe(false);
});
// Allowing a stale local closure to print online violates the authoritative lookup rule.
it('disables reprint during the lookup, then uses the authoritative closure', async () => {
	data.session = null;
	online = true;
	let resolve!: (value: { data: typeof data.lastClosure }) => void;
	get.mockImplementation((path: string) =>
		path === 'sessions'
			? Promise.resolve({ data: [] })
			: new Promise((done) => {
					resolve = done;
				})
	);
	render(<TillStrip onOpenClosures={jest.fn()} />);
	expect((screen.getByTestId('till-reprint') as HTMLButtonElement).disabled).toBe(true);
	await waitFor(() => expect(get).toHaveBeenCalledWith('closures/last', expect.anything()));
	await act(async () => resolve({ data: { ...data.lastClosure, id: 'B', server_number: 413 } }));
	expect((screen.getByTestId('till-reprint') as HTMLButtonElement).disabled).toBe(false);
	expect(screen.getByTestId('till-last-closure').textContent).toContain('#413');
	expect(report).toHaveBeenLastCalledWith(undefined, true, expect.objectContaining({ id: 'B' }));
});
it('keeps the local reprint disabled after a failed online lookup', async () => {
	data.session = null;
	online = true;
	get.mockRejectedValueOnce(new Error('failed'));
	render(<TillStrip onOpenClosures={jest.fn()} />);
	await waitFor(() =>
		expect(screen.getByTestId('till-unavailable').textContent).toBe('Could not load closures')
	);
	expect((screen.getByTestId('till-reprint') as HTMLButtonElement).disabled).toBe(true);
});
// A register opened on another device is open here too: the server's session, not the local one, says so.
it('shows a session opened on another device as open with the server expected and prints its X-report', async () => {
	data.session = null;
	online = true;
	get.mockImplementation((path: string) =>
		Promise.resolve(
			path === 'sessions'
				? {
						data: [
							{ id: 'r1', status: 'open', opened_at_gmt: '2026-09-17T04:00:00Z', opened_by: 7 },
						],
					}
				: {
						data: {
							id: 'r1',
							status: 'open',
							opened_at_gmt: '2026-09-17T04:00:00Z',
							opened_by: 7,
							expected: { cash: '150.0000' },
							sales_count: 3,
						},
					}
		)
	);
	remotePrint.mockResolvedValue(true);
	render(<TillStrip onOpenClosures={jest.fn()} />);
	await waitFor(() => expect(screen.getByTestId('till-status').textContent).toContain('Open'));
	expect(screen.getByTestId('till-since').textContent).toBe('since 13:00 · Dylan');
	expect(screen.getByTestId('till-expected').textContent).toContain('£150.00');
	expect(screen.queryByTestId('till-term-float')).toBeNull();
	const { useReceiptDocument } = jest.requireMock('../receipt/use-receipt-document');
	expect(useReceiptDocument).toHaveBeenLastCalledWith(
		expect.objectContaining({ previewEnabled: false })
	);
	fireEvent.click(screen.getByTestId('till-xreport'));
	expect(useReceiptDocument).toHaveBeenLastCalledWith(
		expect.objectContaining({ document: 'xreport:r1', previewEnabled: true })
	);
	expect(screen.getByTestId('till-print-sheet')).toBeTruthy();
	expect(print).not.toHaveBeenCalled();
	expect(remotePrint).not.toHaveBeenCalled();
	expect(screen.getByTestId('print-sheet-print').textContent).toBe('Print X-report');
	fireEvent.click(screen.getByTestId('print-sheet-print'));
	await waitFor(() => expect(remotePrint).toHaveBeenCalledTimes(1));
	expect(print).not.toHaveBeenCalled();
});
// Ledger closures 23/25: the lookup is invalidated while this device's own session is open.
it('forgets the lookup while the till is open here and reads afresh once it closes again', async () => {
	data.session = null;
	online = true;
	const { rerender } = render(<TillStrip onOpenClosures={jest.fn()} />);
	await waitFor(() => expect(get).toHaveBeenCalledWith('closures/last', expect.anything()));
	const reads = get.mock.calls.filter(([path]) => path === 'closures/last').length;
	data.session = { id: 's2', opened_at_gmt: '2026-09-17T06:00:00Z', opened_by: 7, status: 'open' };
	rerender(<TillStrip onOpenClosures={jest.fn()} />);
	expect(screen.getByTestId('till-xreport')).toBeTruthy();
	data.session = null;
	// Closing here wrote a new local closure.
	data.lastClosure = { ...data.lastClosure, id: 'A2', number: 412, server_number: 413 };
	rerender(<TillStrip onOpenClosures={jest.fn()} />);
	await waitFor(() =>
		expect(get.mock.calls.filter(([path]) => path === 'closures/last').length).toBe(reads + 1)
	);
});
it('resolves to the last closure when the listed session closed during the lookup', async () => {
	data.session = null;
	online = true;
	get.mockImplementation((path: string) =>
		Promise.resolve(
			path === 'sessions'
				? {
						data: [
							{ id: 'r9', status: 'open', opened_at_gmt: '2026-09-17T04:00:00Z', opened_by: 7 },
						],
					}
				: path === 'sessions/r9'
					? {
							data: {
								id: 'r9',
								status: 'closed',
								opened_at_gmt: '2026-09-17T04:00:00Z',
								opened_by: 7,
							},
						}
					: { data: { ...data.lastClosure, id: 'B', server_number: 413 } }
		)
	);
	render(<TillStrip onOpenClosures={jest.fn()} />);
	await waitFor(() => expect(get).toHaveBeenCalledWith('closures/last', expect.anything()));
	await waitFor(() =>
		expect(screen.getByTestId('till-last-closure').textContent).toContain('#413')
	);
	expect(screen.getByTestId('till-status').textContent).toContain('Closed');
	expect(screen.queryByTestId('till-xreport')).toBeNull();
});
// Ledger closures 23: the lookup follows the register it is asked about, never a previous one.
it('reads afresh when the bound register changes while closed', async () => {
	data.session = null;
	online = true;
	const { rerender } = render(<TillStrip onOpenClosures={jest.fn()} />);
	await waitFor(() => expect(get).toHaveBeenCalledWith('closures/last', expect.anything()));
	const reads = get.mock.calls.filter(([path]) => path === 'closures/last').length;
	data.binding = { registerId: 'r2', registerName: 'Back till' };
	rerender(<TillStrip onOpenClosures={jest.fn()} />);
	await waitFor(() =>
		expect(get.mock.calls.filter(([path]) => path === 'closures/last').length).toBe(reads + 1)
	);
	expect(get).toHaveBeenLastCalledWith(
		'closures/last',
		expect.objectContaining({ params: expect.objectContaining({ register_id: 'r2' }) })
	);
});
// The till now: a ready lookup is read again every minute while the screen is focused,
// and not while the screen is unfocused.
it('revalidates a ready lookup every minute while focused', async () => {
	data.session = null;
	online = true;
	jest.useFakeTimers();
	try {
		const { rerender } = render(<TillStrip onOpenClosures={jest.fn()} />);
		await waitFor(() =>
			expect(screen.getByTestId('till-last-closure').textContent).toContain('#413')
		);
		const reads = () => get.mock.calls.filter(([path]) => path === 'closures/last').length;
		const before = reads();
		await act(async () => {
			jest.advanceTimersByTime(60_000);
		});
		await waitFor(() => expect(reads()).toBe(before + 1));
		await waitFor(() =>
			expect(screen.getByTestId('till-last-closure').textContent).toContain('#413')
		);
		const settled = reads();
		focused = false;
		rerender(<TillStrip onOpenClosures={jest.fn()} />);
		await act(async () => {
			jest.advanceTimersByTime(120_000);
		});
		expect(reads()).toBe(settled);
	} finally {
		focused = true;
		jest.useRealTimers();
	}
});

// The scheduled read keeps what it shows until the answer arrives, and keeps reading after a failure.
it('keeps the shown closure while a scheduled read is in flight and retries after a failed one', async () => {
	data.session = null;
	online = true;
	jest.useFakeTimers();
	try {
		render(<TillStrip onOpenClosures={jest.fn()} />);
		await waitFor(() =>
			expect(screen.getByTestId('till-last-closure').textContent).toContain('#413')
		);
		const reads = () => get.mock.calls.filter(([path]) => path === 'closures/last').length;
		const before = reads();
		// The next read fails.
		get.mockImplementationOnce(() => Promise.reject(new Error('offline')));
		await act(async () => {
			jest.advanceTimersByTime(60_000);
		});
		await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(0));
		expect(screen.getByTestId('till-last-closure').textContent).toContain('#413');
		expect(screen.queryByText('Loading…')).toBeNull();
		// The tick after that reads again.
		await act(async () => {
			jest.advanceTimersByTime(60_000);
		});
		await waitFor(() => expect(reads()).toBeGreaterThan(before));
		expect(screen.getByTestId('till-last-closure').textContent).toContain('#413');
	} finally {
		jest.useRealTimers();
	}
});

// Access refused during a scheduled read is not transient: the strip shows it, not the stale closure.
it('settles to denied when a scheduled read is refused', async () => {
	data.session = null;
	online = true;
	jest.useFakeTimers();
	try {
		render(<TillStrip onOpenClosures={jest.fn()} />);
		await waitFor(() =>
			expect(screen.getByTestId('till-last-closure').textContent).toContain('#413')
		);
		get.mockImplementation(() => Promise.reject({ response: { status: 403 } }));
		await act(async () => {
			jest.advanceTimersByTime(60_000);
		});
		await waitFor(() =>
			expect((screen.getByTestId('till-reprint') as HTMLButtonElement).disabled).toBe(true)
		);
	} finally {
		jest.useRealTimers();
	}
});

// A slow read overtaken by the next scheduled one must not put its older answer over the newer.
it('ignores an overtaken scheduled read that answers after a newer one', async () => {
	data.session = null;
	online = true;
	jest.useFakeTimers();
	try {
		render(<TillStrip onOpenClosures={jest.fn()} />);
		await waitFor(() =>
			expect(screen.getByTestId('till-last-closure').textContent).toContain('#413')
		);
		// The first scheduled read hangs on its session list.
		let releaseFirst: (value: unknown) => void = () => {};
		const first = new Promise((resolve) => {
			releaseFirst = resolve;
		});
		get.mockImplementationOnce(() => first).mockImplementationOnce(() => first);
		await act(async () => {
			jest.advanceTimersByTime(60_000);
		});
		// The second scheduled read finds a session opened on another device.
		const opened = {
			id: 'r9',
			status: 'open',
			opened_at_gmt: '2026-09-17T04:00:00Z',
			opened_by: 7,
		};
		get.mockImplementation((path: string) =>
			Promise.resolve(
				path === 'sessions'
					? { data: [opened] }
					: { data: { ...opened, expected: { cash: '150.0000' }, sales_count: 3 } }
			)
		);
		await act(async () => {
			jest.advanceTimersByTime(60_000);
		});
		await waitFor(() => expect(screen.getByTestId('till-status').textContent).toContain('Open'));
		// The first read now answers with no session and the old closure: it is ignored.
		get.mockImplementation((path: string) =>
			Promise.resolve({
				data: path === 'sessions' ? [] : { ...data.lastClosure, id: 'B', server_number: 413 },
			})
		);
		await act(async () => {
			releaseFirst({ data: [] });
			await first;
		});
		await act(async () => {
			await Promise.resolve();
		});
		expect(screen.getByTestId('till-status').textContent).toContain('Open');
		expect(screen.queryByTestId('till-reprint')).toBeNull();
	} finally {
		jest.useRealTimers();
	}
});

// A read in flight when the lookup is disabled may not settle, and re-enabling reads afresh.
it('drops a read in flight across a disable and reads afresh when re-enabled', async () => {
	data.session = null;
	online = true;
	// The first read hangs on its session list until released.
	let release: (value: unknown) => void = () => {};
	const hanging = new Promise((resolve) => {
		release = resolve;
	});
	get.mockImplementationOnce(() => hanging).mockImplementationOnce(() => hanging);
	const { rerender } = render(<TillStrip onOpenClosures={jest.fn()} />);
	await waitFor(() => expect(get).toHaveBeenCalledWith('sessions', expect.anything()));
	const sessionReads = () => get.mock.calls.filter(([path]) => path === 'sessions').length;
	const before = sessionReads();
	// Sessions are switched off while the read is pending; it then answers with the old closure.
	data.sessionsOn = false;
	rerender(<TillStrip onOpenClosures={jest.fn()} />);
	await act(async () => {
		release({ data: [] });
		await hanging;
	});
	await act(async () => {
		await Promise.resolve();
	});
	expect(screen.queryByTestId('till-last-closure')).toBeNull();
	// Back on: the strip reads again instead of showing what the dropped read answered.
	get.mockImplementation(() => new Promise(() => {}));
	data.sessionsOn = true;
	rerender(<TillStrip onOpenClosures={jest.fn()} />);
	await waitFor(() => expect(sessionReads()).toBeGreaterThan(before));
	// While that read is pending the strip shows this device's own last closure (#412), never
	// the server's #413 that the dropped read answered, and Reprint waits for the lookup.
	expect(screen.getByTestId('till-last-closure').textContent).toContain('#412');
	expect(screen.getByTestId('till-last-closure').textContent).not.toContain('#413');
	expect((screen.getByTestId('till-reprint') as HTMLButtonElement).disabled).toBe(true);
});

// Removing either door contract would expose the room on Free or make the document unreachable.
it('hides the closures chevron without a room handler', () => {
	render(<TillStrip />);
	expect(screen.queryByTestId('till-closures')).toBeNull();
});
it.each([false, true])('opens the shown closure (authoritative: %s)', async (remote) => {
	data.session = null;
	online = remote;
	const onOpenClosure = jest.fn();
	render(<TillStrip onOpenClosure={onOpenClosure} />);
	await waitFor(() =>
		expect(screen.getByTestId('till-last-closure').textContent).toContain(remote ? '#413' : '#412')
	);
	fireEvent.click(screen.getByTestId('till-last-closure'));
	expect(onOpenClosure).toHaveBeenCalledWith(
		remote ? expect.objectContaining({ id: 'B', server_number: 413 }) : data.lastClosure
	);
});

jest.mock('../receipt/receipt-body', () => ({
	ReceiptBody: () => <div data-testid="sheet-preview" />,
}));

/** This till's own row, as `observeClosure` emits it. */
const mockLocal = new BehaviorSubject<object | null>(null);
const mockObserveClosure = jest.fn((..._args: unknown[]) => mockLocal);
jest.mock('@wcpos/query/register-session', () => ({
	...jest.requireActual('@wcpos/query/register-session'),
	observeClosure: (...args: unknown[]) => mockObserveClosure(...args),
}));
describe('#4482 the strip keeps the number on this till’s paper', () => {
	beforeEach(() => mockLocal.next(null));
	/** The strip online with the till closed, once the store has answered with closure B. */
	const showStore = async (row: {
		number: number;
		printed_number?: number;
		counted?: { cash: string };
		closed_at_gmt?: string;
	}) => {
		data.session = null;
		online = true;
		const closure = { ...data.lastClosure, ...row, id: 'B', server_number: row.number };
		get.mockImplementation((path: string) =>
			Promise.resolve({ data: path === 'sessions' ? [] : closure })
		);
		const onOpenClosure = jest.fn();
		render(<TillStrip onOpenClosure={onOpenClosure} />);
		await waitFor(() =>
			expect(screen.getByTestId('till-last-closure').textContent).toContain(`#${row.number}`)
		);
		await act(async () => {});
		return onOpenClosure;
	};
	const known = () => report.mock.lastCall?.[2];

	// Revert: return the store's answer from `useLastClosure` as it came, or take the whole local row.
	it('#4482 S1: prints and opens the store’s closure with the number on the paper', async () => {
		const own = { id: 'B', number: 9, printed_number: 5, counted: { cash: '412' } };
		mockLocal.next({ ...own, expected: { cash: '1' } });
		const onOpenClosure = await showStore({ number: 9 });
		const expected = { ...own, expected: { cash: '422' } };
		expect(known()).toMatchObject(expected);
		expect(mockObserveClosure).toHaveBeenLastCalledWith(undefined, { serverClosureId: 'B' });
		fireEvent.click(screen.getByTestId('till-last-closure'));
		expect(onOpenClosure).toHaveBeenCalledWith(expect.objectContaining(expected));
	});
	// Revert: prefer the store's `printed_number` to the local one, or match on the local id alone.
	it('#4482 S2: the local note wins over the number the store was told', async () => {
		mockLocal.next({ id: 'L', server_closure_id: 'B', number: 9, printed_number: 5 });
		await showStore({ number: 10, printed_number: 9 });
		expect(known()).toMatchObject({ number: 10, printed_number: 5 });
	});
	// Revert: write the local `printed_number` over the store's when the local row has none.
	it.each([
		['the local row has no note', { id: 'B', number: 9, printed_number: null }],
		['there is no local row', null],
	])('#4482 S3: the store’s note stays when %s', async (_, local) => {
		mockLocal.next(local);
		await showStore({ number: 9, printed_number: 5 });
		expect(known()).toMatchObject({ number: 9, printed_number: 5 });
		// The scheduled read answers anew while the local row is already there.
		const again = { ...data.lastClosure, id: 'B', number: 9, printed_number: 5, server_number: 9 };
		get.mockClear();
		get.mockImplementation((path: string) =>
			Promise.resolve({ data: path === 'sessions' ? [] : { ...again, counted: { cash: '413' } } })
		);
		await act(async () => {
			jest.advanceTimersByTime(60_000);
		});
		await waitFor(() => expect(known()).toMatchObject({ counted: { cash: '413' } }));
		expect(get).toHaveBeenCalledWith('closures/last', expect.anything());
		expect(known()).toMatchObject({ number: 9, printed_number: 5 });
	});
	// Revert: read the local row once with the answer instead of watching it.
	it('#4482 S4: a note that arrives after the answer is taken without a new request', async () => {
		await showStore({ number: 9 });
		expect(known()).not.toHaveProperty('printed_number');
		const reads = get.mock.calls.length;
		act(() => mockLocal.next({ id: 'B', number: 9, printed_number: 5 }));
		expect(known()).toMatchObject({ number: 9, printed_number: 5 });
		expect(get).toHaveBeenCalledTimes(reads);
	});
	// Revert: drop the identity check on the watched row.
	it('#4482 S5: the note of another closure is not taken', async () => {
		mockLocal.next({ id: 'A', number: 8, printed_number: 5 });
		await showStore({ number: 9 });
		expect(known()).toMatchObject({ id: 'B', number: 9 });
		expect(known()).not.toHaveProperty('printed_number');
	});
	// Revert: take the local row's number whatever its `sync_status`.
	it.each([
		['none', { number: 3 }],
		['2', { number: 3, printed_number: 2 }],
	])('#4482 T2: over a superseded row the store’s note stays: %s', async (_, answer) => {
		const local = { id: 'L', server_closure_id: 'B', number: 9, printed_number: 5 };
		mockLocal.next({ ...local, sync_status: 'superseded' });
		await showStore(answer);
		expect(known()).toMatchObject({ id: 'B', ...answer });
		if (!('printed_number' in answer)) expect(known()).not.toHaveProperty('printed_number');
	});
	// Revert: match the local row to the store's closure on the id alone (80.0000), or compare the
	// count or the time as text (100.0000).
	it.each(
		['pending', 'failed', 'synced'].flatMap((sync_status) => [
			{ sync_status, cash: '80.0000', paper: undefined },
			{ sync_status, cash: '100.0000', paper: 5 },
		])
	)('#4482 T14: $sync_status here, $cash in the store', async ({ sync_status, cash, paper }) => {
		const local = { id: 'B', number: 9, printed_number: 5, counted: { cash: '100' } };
		mockLocal.next({ ...local, closed_at: '2026-09-17T03:30:00.123Z', sync_status });
		await showStore({ number: 10, counted: { cash }, closed_at_gmt: '2026-09-17 03:30:00' });
		expect(known()).toMatchObject({ id: 'B', number: 10 });
		if (paper) expect(known()).toMatchObject({ printed_number: paper });
		else expect(known()).not.toHaveProperty('printed_number');
	});
});
