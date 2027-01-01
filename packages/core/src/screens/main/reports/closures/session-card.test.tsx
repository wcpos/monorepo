/** @jest-environment jsdom */
import * as React from 'react';

import { act, fireEvent, render as renderTree, screen, waitFor } from '@testing-library/react';
import { BehaviorSubject, of } from 'rxjs';

import { RemoteSessionCard, SessionCard, type SessionCardData } from './session-card';
import { Closures } from './index';
import { ReportsDirectoriesProvider } from '../scope';

/** Every reader names cashiers and stores from the room's one directory read. */
const render = (ui: React.ReactElement) => renderTree(ui, { wrapper: ReportsDirectoriesProvider });
jest.mock('@wcpos/query/user-db', () => ({
	...jest.requireActual('@wcpos/query/user-db'),
	observeCredentialStores: (credentials: { populate$: (key: string) => unknown }) =>
		credentials.populate$('stores'),
	observeSiteCredentials: (site: { populate$: (key: string) => never }) =>
		jest.requireActual('rxjs').defer(() => site.populate$('wp_credentials')),
}));
jest.mock('@wcpos/components/text', () => ({ Text: require('react-native').Text }));
// The bar's icon-only buttons are IconButtons (expo-haptics is ESM, so never loaded here).
jest.mock('@wcpos/components/icon-button', () => ({
	IconButton: ({ onPress, testID }: { onPress?: () => void; testID?: string }) => (
		<button data-testid={testID} onClick={onPress} />
	),
}));
jest.mock('@wcpos/components/button', () => ({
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
jest.mock('../../../../contexts/translations', () => ({
	useT: () => jest.requireActual('../../../../../jest/translate').createTestT(),
}));
const credentials = of([{ id: 7, display_name: 'Pat' }]);
const viewedStores = of([
	{
		id: 2,
		timezone: 'Asia/Tokyo',
		currency: 'JPY',
		currency_pos: 'left',
		price_num_decimals: 0,
		price_decimal_sep: '.',
		price_thousand_sep: ',',
	},
]);
const appState = () => ({
	store: {
		id: 1,
		timezone: 'UTC',
		currency: 'GBP',
		currency_pos: 'left',
		price_num_decimals: 2,
		price_decimal_sep: '.',
		price_thousand_sep: ',',
	},
	wpCredentials: {
		...(unknownCapabilities
			? {}
			: { capabilities: registryCapabilities ?? (blind ? [] : ['view_woocommerce_pos_reports']) }),
		populate$: () => viewedStores,
	},
	site: {
		populate$: () => credentials,
		...(registryCapabilities ? { wcpos_version: '2.1.0' } : {}),
	},
});
jest.mock('../../../../contexts/app-state', () => ({
	useAppState: () => appState(),
	useStoreSession: () => appState(),
}));
let session: { opened_at_gmt: string; opened_by: number; status: string } | null;
let blind = false;
// Set: the site runs a registry plugin (2.1.0) and the cashier holds exactly these capabilities.
let registryCapabilities: string[] | undefined;
let unknownCapabilities = false;
let lastClosure: { id: string } | null = { id: 'c' };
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
const print = jest.fn(async () => true);
const localReportHook = jest.fn();
const reprint = jest.fn(async () => true);
jest.mock('../../../../services/register-session/use-register-session', () => ({
	useRegisterSession: () => ({
		session,
		blind,
		expected: { cash: '155' },
		salesCount: 3,
		binding: { registerId: 'front', registerName: 'Front' },
		lastClosure,
	}),
}));
jest.mock('../../../../services/register-session/use-session-report', () => ({
	useSessionReport: (closure?: unknown, isReprint?: boolean, known?: unknown) => {
		localReportHook(closure, isReprint);
		return { doc: mockDoc, print: closure || known ? reprint : print };
	},
}));
beforeEach(() => {
	jest.clearAllMocks();
	blind = false;
	unknownCapabilities = false;
	registryCapabilities = undefined;
	lastClosure = { id: 'c' };
	session = { opened_at_gmt: '2026-09-17T09:00:00Z', opened_by: 7, status: 'open' };
});
// Revert: render expected cash without the reports capability, or omit the card's session metadata.
it('keeps expected hidden for blind cashiers but retains the opener and sales count', () => {
	blind = true;
	render(<SessionCard />);
	expect(screen.queryByTestId('session-expected')).toBeNull();
	expect(screen.getByTestId('reports-session-card').textContent).toContain('Pat');
	expect(screen.getByTestId('reports-session-card').textContent).toContain('3');
	expect(screen.getByTestId('reports-session-card').textContent).not.toContain('155');
});
// Revert: draw every open session whatever cashier the scope names.
it('draws the open session only for the cashier who opened it when the scope names one', () => {
	const { unmount } = render(<SessionCard cashier={9} />);
	expect(screen.queryByTestId('reports-session-card')).toBeNull();
	unmount();
	render(<SessionCard cashier={7} />);
	expect(screen.getByTestId('reports-session-card').textContent).toContain('Pat');
});
// Revert: omit the closed branch or dispatch X rather than the last closure.
it('offers the local last closure Reprint offline when the register is closed', async () => {
	session = null;
	online = false;
	render(<SessionCard />);
	expect(screen.queryByTestId('reports-session-card')).toBeNull();
	expect(localReportHook).toHaveBeenLastCalledWith(lastClosure, true);
	expect(screen.queryByTestId('session-unavailable')).toBeNull();
	expect(screen.queryByTestId('reports-session-print')).toBeNull();
	expect(print).not.toHaveBeenCalled();
	expect(get).not.toHaveBeenCalled();
});
// Revert: omit the X-report action, its expected drawer, or print failure feedback.
// Revert: stringify the known failure key, or replace unexpected errors with generic copy.
it.each([
	['reports.reprint_failed', 'Printing failed. Try again.'],
	['paper', 'Error: paper'],
])('prints the live X-report and displays the %s failure', async (message, expected) => {
	print.mockRejectedValueOnce(new Error(message));
	render(<SessionCard />);
	expect(screen.getByTestId('session-expected').textContent).toContain('£155.00');
	expect(screen.getByTestId('reports-session-print').textContent).toBe('Print X-report');
	fireEvent.click(screen.getByTestId('reports-session-print'));
	expect(screen.getByTestId('reports-session-print-sheet')).toBeTruthy();
	expect(print).not.toHaveBeenCalled();
	expect(screen.getByTestId('print-sheet-print').textContent).toBe('Print X-report');
	fireEvent.click(screen.getByTestId('print-sheet-print'));
	expect(print).toHaveBeenCalledTimes(1);
	await waitFor(() => expect(screen.getByTestId('print-sheet-error').textContent).toBe(expected));
});

const get = jest.fn();
const http = { get };
let online = true;
const documentHook = jest.fn((_args: unknown) => ({ ...mockDoc, print }));
jest.mock('../../hooks/use-rest-http-client', () => ({ useRestHttpClient: () => http }));
jest.mock('@wcpos/hooks/use-online-status', () => ({
	useOnlineStatus: () => ({ status: online ? 'online-website-available' : 'offline' }),
}));
jest.mock('@wcpos/query', () => ({
	useDocField: (doc: unknown, pick: (doc: unknown) => unknown) => (doc ? pick(doc) : undefined),
}));
jest.mock('../../receipt/use-receipt-document', () => ({
	useReceiptDocument: (args: unknown) => documentHook(args as never),
}));
beforeEach(() => {
	online = true;
	get.mockReset().mockImplementation(async (url, config) => ({
		data:
			url === 'sessions'
				? config.params.status === 'counting'
					? [{ id: 'remote' }]
					: []
				: url === 'sessions/remote'
					? {
							id: 'remote',
							register_id: 'back',
							status: 'counting',
							opened_at_gmt: '2026-09-17 09:00:00',
							opened_by: 7,
							sales_count: 12,
							expected: { cash: '200' },
						}
					: null,
	}));
});
// Revert: omit storeId in SessionCardContent day/currency hooks or fail to pass the remote store id.
it('loads a remote counting session and prints its X document, retaining it offline', async () => {
	const view = render(<RemoteSessionCard register={{ id: 'back', name: 'Back' }} storeId={2} />);
	await waitFor(() => expect(screen.getByTestId('session-expected').textContent).toContain('¥200'));
	expect(screen.getByTestId('reports-session-card').textContent).toContain('12');
	expect(screen.getByTestId('reports-session-card').textContent).toContain('Back');
	// Revert: parse the server SQL UTC opening time as device-local time.
	expect(screen.getByTestId('reports-session-card').textContent).toContain('18:00');
	expect(get).toHaveBeenCalledWith(
		'sessions',
		expect.objectContaining({
			params: expect.objectContaining({ register_id: 'back', status: 'open', store_id: 2 }),
		})
	);
	expect(documentHook).toHaveBeenLastCalledWith(
		expect.objectContaining({ document: 'xreport:remote', storeId: 2, templateType: 'closure' })
	);
	online = false;
	view.rerender(<RemoteSessionCard register={{ id: 'back', name: 'Back' }} storeId={2} />);
	expect(screen.getByTestId('session-expected').textContent).toContain('¥200');
	expect(screen.getByTestId('session-unavailable')).toBeTruthy();
	expect((screen.getByTestId('reports-session-print') as HTMLButtonElement).disabled).toBe(true);
});
it('a card says nothing of its own failed read while the list has failed (#3623)', () => {
	const register = { id: 'back', name: 'Back' };
	const summary: SessionCardData = { session: null, closure: null, status: 'error' };
	const view = render(<RemoteSessionCard register={register} summary={summary} listFailed />);
	expect(screen.queryByTestId('session-error')).toBeNull();
	expect(screen.queryByTestId('session-retry-back')).toBeNull();
	view.rerender(<RemoteSessionCard register={register} summary={summary} />);
	expect(screen.getByTestId('session-error')).toBeTruthy();
	expect(screen.getByTestId('session-retry-back')).toBeTruthy();
});
// Revert: expose remote expected figures without the reports capability.
it('does not expose remote expected figures to a blind cashier', async () => {
	blind = true;
	render(<RemoteSessionCard register={{ id: 'back', name: 'Back' }} storeId={2} />);
	await waitFor(() =>
		expect(screen.getByTestId('reports-session-card').textContent).toContain('12')
	);
	expect(screen.queryByTestId('session-expected')).toBeNull();
});
it('the remote card is blind without view_woocommerce_pos_expected_cash', async () => {
	registryCapabilities = ['view_woocommerce_pos_reports'];
	render(<RemoteSessionCard register={{ id: 'back', name: 'Back' }} storeId={2} />);
	await waitFor(() =>
		expect(screen.getByTestId('reports-session-card').textContent).toContain('12')
	);
	expect(screen.queryByTestId('session-expected')).toBeNull();
});
it('the remote card shows expected with view_woocommerce_pos_expected_cash', async () => {
	registryCapabilities = ['view_woocommerce_pos_expected_cash'];
	render(<RemoteSessionCard register={{ id: 'back', name: 'Back' }} storeId={2} />);
	await waitFor(() => expect(screen.getByTestId('session-expected')).toBeTruthy());
});
it('keeps remote session figures blind when capabilities are unknown', async () => {
	unknownCapabilities = true;
	render(<RemoteSessionCard register={{ id: 'back', name: 'Back' }} storeId={2} />);
	await waitFor(() =>
		expect(screen.getByTestId('reports-session-card').textContent).toContain('12')
	);
	expect(screen.queryByTestId('session-expected')).toBeNull();
});

it('P4: the remote session card passes the last closure’s notice to the document', async () => {
	const breakdowns = { incomplete: { reason: 'no_answer', final: true } };
	get.mockImplementation(async (url) => ({
		data: url === 'sessions' ? [] : { id: 'remote', number: 5, breakdowns },
	}));
	render(<RemoteSessionCard register={{ id: 'back', name: 'Back' }} storeId={2} />);
	await waitFor(() =>
		expect(documentHook).toHaveBeenLastCalledWith(
			expect.objectContaining({
				document: 'closure:remote',
				documentLine: 'The store did not confirm these figures.',
			})
		)
	);
});

// Revert: leave out `formatReport` or the number line on the remote card, or pass it for an X report.
it('#4482 D12: the remote card prints a closure printed 5 and filed 6 with 5, and names both', async () => {
	get.mockImplementation(async (url) => ({
		data: url === 'sessions' ? [] : { id: 'remote', number: 6, printed_number: 5 },
	}));
	render(<RemoteSessionCard register={{ id: 'back', name: 'Back' }} storeId={2} />);
	await waitFor(() =>
		expect(documentHook).toHaveBeenLastCalledWith(
			expect.objectContaining({
				document: 'closure:remote',
				documentLine: 'Closure #6 was printed as #5',
			})
		)
	);
	const { formatReport } = documentHook.mock.lastCall![0] as {
		formatReport: (data: object) => object;
	};
	expect(formatReport({ closure: { number: 6 }, fiscal: { receipt_number: '6' } })).toEqual({
		closure: { number: 5 },
		fiscal: { receipt_number: '5' },
	});
});

/** This till's own row, as `observeClosure` emits it. */
const mockLocal = new BehaviorSubject<object | null>(null);
jest.mock('@wcpos/query/register-session', () => ({
	...jest.requireActual('@wcpos/query/register-session'),
	observeClosure: () => mockLocal,
}));
afterEach(() => mockLocal.next(null));
// Revert: return the store's answer, or the batch `summary`, from `useLastClosure` as it came.
it.each([
	['with', true],
	['without', false],
])('#4482 S6: this till’s card %s a summary keeps the number on its paper', async (_, batched) => {
	mockLocal.next({ id: 'own', number: 9, printed_number: 5 });
	const closure = { id: 'own', number: 9 };
	get.mockImplementation(async (url) => ({ data: url === 'sessions' ? [] : closure }));
	const summary = { session: null, closure, status: 'ready' } as unknown as SessionCardData;
	render(
		<RemoteSessionCard
			register={{ id: 'front', name: 'Front' }}
			storeId={1}
			summary={batched ? summary : undefined}
		/>
	);
	await waitFor(() =>
		expect(documentHook).toHaveBeenLastCalledWith(
			expect.objectContaining({
				document: 'closure:own',
				documentLine: 'Closure #9 was printed as #5',
			})
		)
	);
	const { formatReport } = documentHook.mock.lastCall![0] as {
		formatReport: (data: object) => object;
	};
	expect(formatReport({ closure: { number: 9 } })).toMatchObject({ closure: { number: 5 } });
});
// Revert: take the local row's number in `useLastClosure` whatever its `sync_status`.
it('#4482 T3: a superseded row’s number stays off the store’s closure', async () => {
	const local = { id: 'L', server_closure_id: 'own', number: 9, printed_number: 5 };
	mockLocal.next({ ...local, sync_status: 'superseded' });
	const closure = { id: 'own', number: 3 };
	get.mockImplementation(async (url) => ({ data: url === 'sessions' ? [] : closure }));
	render(<RemoteSessionCard register={{ id: 'front', name: 'Front' }} storeId={1} />);
	await waitFor(() =>
		expect(documentHook).toHaveBeenLastCalledWith(
			expect.objectContaining({ document: 'closure:own' })
		)
	);
	await act(async () => {});
	const { documentLine, formatReport } = documentHook.mock.lastCall![0] as {
		documentLine?: string;
		formatReport: (data: object) => object;
	};
	expect(documentLine).toBeUndefined();
	expect(formatReport({ closure: { number: 3 } })).toEqual({ closure: { number: 3 } });
});
// Revert: match the local row to the store's closure on the id alone.
it('#4482: another device’s closure under the same id does not get this till’s number', async () => {
	const local = { id: 'own', number: 9, printed_number: 5, counted: { cash: '100' } };
	mockLocal.next({ ...local, sync_status: 'failed' });
	const closure = { id: 'own', number: 10, counted: { cash: '80.0000' } };
	get.mockImplementation(async (url) => ({ data: url === 'sessions' ? [] : closure }));
	render(<RemoteSessionCard register={{ id: 'front', name: 'Front' }} storeId={1} />);
	await waitFor(() =>
		expect(documentHook).toHaveBeenLastCalledWith(
			expect.objectContaining({ document: 'closure:own' })
		)
	);
	await act(async () => {});
	const { documentLine, formatReport } = documentHook.mock.lastCall![0] as {
		documentLine?: string;
		formatReport: (data: object) => object;
	};
	expect(documentLine).toBeUndefined();
	expect(formatReport({ closure: { number: 10 } })).toEqual({ closure: { number: 10 } });
});

// Revert: read the local last closure for a remote closed register.
it.each([0, 2])(
	'uses the remote last closure for a closed register in store %s',
	async (storeId) => {
		get.mockImplementation(async (url) => ({
			data: url === 'sessions' ? [] : { id: 'last-remote', number: 5 },
		}));
		render(<RemoteSessionCard register={{ id: 'back', name: 'Back' }} storeId={storeId} />);
		await waitFor(() =>
			expect(documentHook).toHaveBeenLastCalledWith(
				expect.objectContaining({ document: 'closure:last-remote' })
			)
		);
		expect(screen.queryByTestId('reports-session-card')).toBeNull();
		expect(get).toHaveBeenCalledWith(
			'closures/last',
			expect.objectContaining({ params: { register_id: 'back', store_id: storeId || null } })
		);
		expect(documentHook).toHaveBeenLastCalledWith(
			expect.objectContaining({ document: 'closure:last-remote', isReprint: true })
		);
	}
);

// Revert: choose a scope-filtered historical row or omit the bound register's last-closure read.
it('fetches the actual last closure when the bound closed register has no local closure', async () => {
	session = null;
	lastClosure = null;
	get.mockImplementation(async (url) => ({
		data: url === 'sessions' ? [] : { id: 'latest', number: 9 },
	}));
	render(<SessionCard />);
	await waitFor(() =>
		expect(documentHook).toHaveBeenLastCalledWith(
			expect.objectContaining({ document: 'closure:latest' })
		)
	);
	expect(screen.queryByTestId('reports-session-card')).toBeNull();
	expect(get).toHaveBeenCalledWith('closures/last', {
		params: { register_id: 'front', store_id: 1 },
	});
	expect(documentHook).toHaveBeenLastCalledWith(
		expect.objectContaining({ document: 'closure:latest', isReprint: true })
	);
	expect(screen.queryByTestId('reports-session-card')).toBeNull();
	expect(reprint).not.toHaveBeenCalled();
});

// Revert: show an actionable local card while closures/last is pending, or ignore its server row.
it('replaces local A with authoritative B for the bound register card and Reprint', async () => {
	session = null;
	lastClosure = { id: 'A' };
	let resolve!: (value: { data: { id: string; number: number } }) => void;
	const pending = new Promise((done) => {
		resolve = done;
	});
	get.mockImplementation(async (url) => (url === 'sessions' ? { data: [] } : pending));
	const view = render(<SessionCard />);
	expect(screen.queryByTestId('reports-session-card')).toBeNull();
	expect(localReportHook).toHaveBeenLastCalledWith(lastClosure, true);
	expect(screen.queryByTestId('reports-session-card')).toBeNull();
	expect(screen.getByTestId('session-loading').textContent).toContain('Loading');
	expect(reprint).not.toHaveBeenCalled();
	await waitFor(() =>
		expect(get).toHaveBeenCalledWith('closures/last', {
			params: { register_id: 'front', store_id: 1 },
		})
	);
	await act(async () => {
		resolve({ data: { id: 'B', number: 10 } });
	});
	expect(documentHook).toHaveBeenLastCalledWith(
		expect.objectContaining({ document: 'closure:B', isReprint: true })
	);
	expect(screen.queryByTestId('reports-session-card')).toBeNull();
	expect(reprint).not.toHaveBeenCalled();
	expect(screen.queryByTestId('session-unavailable')).toBeNull();
	online = false;
	view.rerender(<SessionCard />);
	expect(screen.queryByTestId('reports-session-print')).toBeNull();
});

// Revert: hide the lookup error behind the local card or allow its stale closure to print.
it('disables the local Reprint after a failed lookup and retries to the server closure', async () => {
	session = null;
	lastClosure = { id: 'A' };
	get.mockImplementation(async (url) => {
		if (url === 'sessions') return { data: [] };
		throw new Error('lookup failed');
	});
	render(<SessionCard />);
	await waitFor(() => expect(screen.getByTestId('session-retry-front')).toBeTruthy());
	expect(screen.queryByTestId('reports-session-card')).toBeNull();
	expect(screen.getByTestId('session-error').textContent).toBe('Could not load closures');
	expect(reprint).not.toHaveBeenCalled();
	get.mockImplementation(async (url) => ({
		data: url === 'sessions' ? [] : { id: 'B', number: 10 },
	}));
	fireEvent.click(screen.getByTestId('session-retry-front'));
	await waitFor(() =>
		expect(documentHook).toHaveBeenLastCalledWith(
			expect.objectContaining({ document: 'closure:B', isReprint: true })
		)
	);
	expect(screen.queryByTestId('session-retry-front')).toBeNull();
	expect(screen.queryByTestId('reports-session-card')).toBeNull();
	expect(documentHook).toHaveBeenLastCalledWith(
		expect.objectContaining({ document: 'closure:B', isReprint: true })
	);
	expect(screen.queryByTestId('reports-session-card')).toBeNull();
	expect(reprint).not.toHaveBeenCalled();
});

// Revert: load only idle cards, retaining the old authoritative closure after reconnect.
it('reloads a ready remote card on reconnect and replaces its Reprint document', async () => {
	get.mockImplementation(async (url) => ({ data: url === 'sessions' ? [] : { id: 'A' } }));
	const view = render(<RemoteSessionCard register={{ id: 'back', name: 'Back' }} storeId={2} />);
	await waitFor(() =>
		expect(documentHook).toHaveBeenLastCalledWith(
			expect.objectContaining({ document: 'closure:A' })
		)
	);
	online = false;
	view.rerender(<RemoteSessionCard register={{ id: 'back', name: 'Back' }} storeId={2} />);
	expect(screen.queryByTestId('reports-session-card')).toBeNull();
	get
		.mockClear()
		.mockImplementation(async (url) => ({ data: url === 'sessions' ? [] : { id: 'B' } }));
	online = true;
	view.rerender(<RemoteSessionCard register={{ id: 'back', name: 'Back' }} storeId={2} />);
	await waitFor(() =>
		expect(documentHook).toHaveBeenLastCalledWith(
			expect.objectContaining({ document: 'closure:B' })
		)
	);
	expect(get).toHaveBeenCalledTimes(3);
	expect(screen.queryByTestId('reports-session-card')).toBeNull();
});

const allRegisters = Array.from({ length: 20 }, (_, index) => ({
	id: `r${index}`,
	name: `Register ${index}`,
	status: 'active',
}));
jest.mock('../../../../services/register/use-register-binding', () => ({
	useRegisterBinding: () => ({ registerId: 'front' }),
	useRegisterDirectory: () => ({ registers: allRegisters }),
}));
jest.mock('../../../../services/register/use-register-names', () => ({
	useRegisterNames: () => ({}),
}));
jest.mock('@wcpos/components/lib/device', () => ({
	...jest.requireActual('@wcpos/components/lib/device'),
	useIsPhone: () => false,
}));
jest.mock('./closure-panel', () => ({ ClosurePanel: () => null }));
jest.mock('./closure-list', () => ({
	ClosureList: ({
		sessionRows,
		sessions,
	}: {
		sessionRows: React.ReactNode;
		sessions: unknown[];
	}) => (
		<>
			{sessionRows}
			<span data-testid="resolved-session-count">{sessions.length}</span>
		</>
	),
}));
jest.mock('./save-or-share-csv', () => ({ saveOrShareCsv: jest.fn() }));
jest.mock('./use-closure-rows', () => ({
	useClosureRows: (scope: unknown) => ({
		scope,
		rows: [],
		localRows: [],
		status: 'ready',
		unavailableIds: new Set(),
	}),
}));
jest.mock('@wcpos/components/icon', () => ({ Icon: () => null }));
jest.mock('@wcpos/components/portal', () => ({ PortalHost: () => null }));
jest.mock('@wcpos/components/dropdown-menu', () => {
	const Pass = ({ children }: React.PropsWithChildren) => children;
	return {
		DropdownMenu: Pass,
		DropdownMenuContent: Pass,
		DropdownMenuItem: Pass,
		DropdownMenuTrigger: Pass,
	};
});

// Revert: mount independently loading cards, issuing two session reads and a detail per register.
// Revert: dispatch every closed-register detail at once instead of sharing three workers.
it('batches all-register sessions and limits closed-register reads to three concurrent requests', async () => {
	const summaries = allRegisters.slice(0, 16).map((register, index) => ({
		id: `s${index}`,
		register_id: register.id,
		status: index % 2 ? 'counting' : 'open',
		opened_at_gmt: '2026-09-17 09:00:00',
		opened_by: 7,
	}));
	let active = 0;
	let peak = 0;
	const complete: (() => void)[] = [];
	get.mockImplementation(async (url, config) => {
		if (url === 'sessions') return { data: summaries };
		if (url !== 'closures/last') throw new Error(`Unexpected detail: ${url}`);
		active++;
		peak = Math.max(peak, active);
		return new Promise((resolve) =>
			complete.push(() => {
				active--;
				resolve({ data: { id: `last-${config.params.register_id}` } });
			})
		);
	});
	render(<Closures scope={{ from: '2026-09-17', to: '2026-09-17', storeId: 2, registerId: '' }} />);
	await waitFor(() => expect(get).toHaveBeenCalled());
	expect(get.mock.calls.filter(([url]) => url === 'sessions')).toHaveLength(1);
	await waitFor(() => expect(complete).toHaveLength(3));
	expect(get).toHaveBeenCalledWith('sessions', {
		params: { store_id: 2, status: 'all', per_page: 100, page: 1 },
	});
	expect(screen.getAllByTestId('reports-session-card')).toHaveLength(16);
	await waitFor(() => expect(screen.getByTestId('resolved-session-count').textContent).toBe('16'));
	// Missing summary figures are unknown, not zero sales or a zero drawer.
	expect(screen.queryByTestId('session-expected')).toBeNull();
	expect(screen.getAllByTestId('reports-session-card')[0].textContent).not.toContain('0 sales');
	await act(async () => {
		complete[0]();
	});
	await waitFor(() => expect(complete).toHaveLength(4));
	expect(peak).toBe(3);
	await act(async () => {
		complete.slice(1).forEach((done) => done());
	});
	await waitFor(() =>
		expect(get.mock.calls.filter(([url]) => url === 'closures/last')).toHaveLength(4)
	);
	expect(screen.getAllByTestId('reports-session-card')).toHaveLength(16);
	await waitFor(() => expect(screen.getByTestId('resolved-session-count').textContent).toBe('16'));
	expect(get).toHaveBeenCalledTimes(5);
	for (const index of [16, 17, 18, 19]) {
		expect(get).toHaveBeenCalledWith('closures/last', {
			params: { store_id: 2, register_id: `r${index}` },
		});
	}
});

// Revert: stop at the first full sessions page; Retry repeats that same incomplete read.
it.each([false, true])('resolves a register on page 2 (retry: %s)', async (retry) => {
	let fail = retry;
	get.mockImplementation(async (url, config) => {
		if (url !== 'sessions') return { data: { id: 'old-closure' } };
		if ((config.params.page ?? 1) === 1)
			return {
				data: Array.from({ length: 100 }, (_, index) => ({
					id: `old${index}`,
					register_id: 'r0',
					status: 'closed',
				})),
			};
		if (fail) {
			fail = false;
			throw new Error('temporarily unavailable');
		}
		return {
			data: [
				{
					id: 'active-r19',
					register_id: 'r19',
					status: 'open',
					opened_at_gmt: '2026-09-17 09:00:00',
					opened_by: 7,
				},
			],
		};
	});
	render(<Closures scope={{ from: '2026-09-17', to: '2026-09-17', storeId: 2, registerId: '' }} />);
	if (retry) {
		await waitFor(() => expect(screen.getByTestId('session-retry-r19')).toBeTruthy());
		fireEvent.click(screen.getByTestId('session-retry-r19'));
	}
	await waitFor(() =>
		expect(screen.getByTestId('remote-session-r19').textContent).toContain('X-report')
	);
	expect(
		get.mock.calls.filter(([url]) => url === 'sessions').map(([, config]) => config.params.page)
	).toEqual(retry ? [1, 2, 1, 2] : [1, 2]);
	expect(documentHook).toHaveBeenCalledWith(
		expect.objectContaining({ document: 'xreport:active-r19' })
	);
	expect(get).not.toHaveBeenCalledWith('closures/last', {
		params: { store_id: 2, register_id: 'r19' },
	});
	await waitFor(() =>
		expect(get.mock.calls.filter(([url]) => url === 'closures/last')).toHaveLength(19)
	);
	expect(screen.getAllByTestId('reports-session-card')).toHaveLength(1);
	await waitFor(() => expect(screen.getByTestId('resolved-session-count').textContent).toBe('1'));
});

// Revert: omit the resolved local/remote summaries, or count a closed register as open.
it('reports resolved local and remote open sessions upward without extra reads', async () => {
	const onSessions = jest.fn();
	const local = render(<SessionCard onSessions={onSessions} />);
	expect(onSessions).toHaveBeenLastCalledWith([session]);
	expect(get).not.toHaveBeenCalled();
	local.unmount();
	render(
		<RemoteSessionCard
			register={{ id: 'back', name: 'Back' }}
			storeId={2}
			onSessions={onSessions}
		/>
	);
	await waitFor(() =>
		expect(onSessions).toHaveBeenLastCalledWith([
			expect.objectContaining({ id: 'remote', status: 'counting' }),
		])
	);
	expect(get).toHaveBeenCalledTimes(3);
});

jest.mock('../../receipt/receipt-body', () => ({
	ReceiptBody: () => <div data-testid="sheet-preview" />,
}));

// Reverting either preview gate or the sheet dispatch bypasses the remote document.
it('opens a summary-mode remote card preview only with the sheet and dispatches its print', async () => {
	const summary = {
		closure: null,
		status: 'ready',
		session: {
			id: 'remote',
			register_id: 'back',
			sync_status: 'synced',
			sync_attempts: 0,
			status: 'open',
			opened_at_gmt: '2026-09-17T09:00:00Z',
			opened_by: 7,
		},
	} satisfies SessionCardData;
	render(
		<RemoteSessionCard register={{ id: 'back', name: 'Back' }} storeId={2} summary={summary} />
	);
	expect(documentHook).toHaveBeenLastCalledWith(expect.objectContaining({ previewEnabled: false }));
	expect(screen.queryByTestId('reports-session-print-sheet')).toBeNull();
	fireEvent.click(screen.getByTestId('reports-session-print'));
	expect(screen.getByTestId('reports-session-print-sheet').textContent).toContain('Back');
	expect(documentHook).toHaveBeenLastCalledWith(
		expect.objectContaining({ document: 'xreport:remote', previewEnabled: true })
	);
	expect(print).not.toHaveBeenCalled();
	expect(screen.getByTestId('print-sheet-print').textContent).toBe('Print X-report');
	await act(async () => fireEvent.click(screen.getByTestId('print-sheet-print')));
	expect(print).toHaveBeenCalledTimes(1);
});
