/** @jest-environment jsdom */
import { act, renderHook, waitFor } from '@testing-library/react';
import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { of } from 'rxjs';

import { getLogger } from '@wcpos/utils/logger';
import type { UserDatabase } from '@wcpos/database';
import {
	bindRegister,
	readBoundRegister,
	readRegister,
	recordLiveSession,
} from '@wcpos/query/register-session';

import {
	scopedRegisterId,
	useBoundRegisterReader,
	useRegisterBinding,
	useRegisterBindingSession,
	useRegisterDirectory,
} from './use-register-binding';
import { useRegisterNames } from './use-register-names';
import {
	adoptCounters,
	advancePerpetual,
	markReservationDelivered,
	mintClosureNumber,
	readLiveSession,
	remintRegister,
} from '../../../../query/src/register-session/register-document';

let mockStatus = 'online-website-available';
let mockDB: UserDatabase;
let mockSite = '';
let mockStoreId = 2;
let mockClosures: Record<string, unknown>[] = [];
// One object for the whole file: the session keeps its store database between renders.
const mockStoreDB = {
	collections: {
		closures: { find: () => ({ $: of([]), exec: async () => mockClosures }) },
		cash_movements: { find: () => ({ exec: async () => [] }) },
	},
};
const logger = jest.mocked(getLogger(['wcpos', 'register']));
// The real adoption by default; one test makes the local write fail after a good store read.
const mockAdoptCounters = jest.fn();
const mockRecordLiveSession = jest.fn();
const mockBindRegister = jest.fn();
jest.mock('@wcpos/query/register-session', () => {
	const actual = jest.requireActual('@wcpos/query/register-session');
	return {
		...actual,
		adoptCounters: (...args: unknown[]) => mockAdoptCounters(...args),
		bindRegister: (...args: unknown[]) => mockBindRegister(...args),
		recordLiveSession: (...args: unknown[]) => mockRecordLiveSession(...args),
	};
});
const mockHttp = { get: jest.fn() };
jest.mock('../../contexts/app-state', () => ({
	useStoreSession: () => ({
		wpCredentials: { id: 7, display_name: 'Pat', username: 'pat' },
		userDB: mockDB,
		storeDB: mockStoreDB,
		site: { uuid: mockSite },
		store: { id: mockStoreId },
	}),
}));
jest.mock('@wcpos/hooks/use-online-status', () => ({
	useOnlineStatus: () => ({ status: mockStatus }),
}));
jest.mock('../../screens/main/hooks/use-rest-http-client', () => ({
	useRestHttpClient: () => mockHttp,
}));
addRxPlugin(RxDBLocalDocumentsPlugin);
beforeEach(async () => {
	jest.clearAllMocks();
	mockSite = 'site' + Math.random().toString(36).slice(2);
	mockDB = await createRxDatabase({
		name: mockSite,
		storage: getRxStorageMemory(),
		localDocuments: true,
		multiInstance: false,
	});
	await remintRegister(mockDB);
	mockStatus = 'online-website-available';
	mockStoreId = 2;
	mockClosures = [];
	mockHttp.get.mockReset();
	mockRecordLiveSession.mockImplementation(
		jest.requireActual('@wcpos/query/register-session').recordLiveSession
	);
	mockAdoptCounters.mockImplementation(
		jest.requireActual('@wcpos/query/register-session').adoptCounters
	);
	mockBindRegister.mockImplementation(
		jest.requireActual('@wcpos/query/register-session').bindRegister
	);
});
afterEach(async () => {
	await mockDB.remove();
});
// Rows as the plugin sends them on `next`: no status column (woocommerce-pos#2350).
const rows = ['a', 'b', 'c'].map((id) => ({ id, name: id }));
function mount() {
	return renderHook(() => {
		useRegisterBindingSession();
		return useRegisterBinding();
	});
}
// The server lists live registers only (a retired one is gone from the list on the plugin side).
it('silently binds the sole register the store lists and filters by store', async () => {
	const row = {
		...rows[0],
		session: {
			id: 'session-1',
			status: 'open',
			opened_at_gmt: '2026-10-21T08:15:00Z',
			opened_by: { id: 7, name: 'Pat' },
		},
		last_closure: { number: 12, closed_at_gmt: '2026-10-20T16:30:00Z' },
	};
	mockHttp.get.mockResolvedValue({
		data: [row],
	});
	const view = mount();
	await waitFor(() => expect(view.result.current.registerId).toBe('a'));
	expect(await readBoundRegister(mockDB, mockSite, mockStoreId)).toEqual({ id: 'a', name: 'a' });
	expect(mockHttp.get).toHaveBeenCalledWith('registers', { params: { store_id: 2 } });
	expect(view.result.current.registers).toHaveLength(1);
	expect(view.result.current.registers[0]).toEqual(row);
	expect(logger.info).toHaveBeenCalledWith('Register bound automatically', {
		terminal: { operationId: 'a' },
		context: { type: 'register.bound', registerId: 'a', previousRegisterId: null },
	});
	expect(logger.info.mock.calls[0][1]).not.toHaveProperty('actor');
	const names = renderHook(() => useRegisterNames());
	expect(names.result.current).toEqual({ a: 'a' });
	expect(mockHttp.get).toHaveBeenCalledTimes(2);
});
it("records each listed register's live session on the device, and clears a closed one", async () => {
	mockHttp.get.mockResolvedValue({
		data: [
			{
				id: 'a',
				name: 'a',
				session: {
					id: 's1',
					status: 'open',
					opened_at_gmt: '2026-10-28T13:05:00Z',
					opened_by: { id: 7, name: 'Demo Cashier' },
				},
			},
			{ id: 'b', name: 'b', session: null },
		],
	});
	await recordLiveSession(mockDB, mockSite, 'b', {
		session_id: 'old',
		status: 'open',
		opened_at_gmt: '2026-10-27T09:00:00Z',
		opened_by: null,
		acknowledged: true,
		expected_float: null,
		counted_float: null,
		business_day: null,
	});
	const { result } = mount();
	await waitFor(() => expect(result.current.status).toBe('choose'));
	expect(result.current.loaded).toBe(true);
	expect(readLiveSession(mockSite, 'a')).toMatchObject({
		session_id: 's1',
		acknowledged: true,
		opened_by: { name: 'Demo Cashier' },
	});
	expect(readLiveSession(mockSite, 'b')).toBeNull();
});
it('requires a choice among three, then binds the tapped id', async () => {
	mockHttp.get.mockResolvedValue({ data: rows });
	const view = mount();
	await waitFor(() => expect(view.result.current.status).toBe('choose'));
	await act(() => view.result.current.bind('b'));
	expect(view.result.current.status).toBe('bound');
	expect(await readBoundRegister(mockDB, mockSite, mockStoreId)).toEqual({ id: 'b', name: 'b' });
	expect(logger.info).toHaveBeenCalledWith(
		'Register bound',
		expect.objectContaining({
			actor: { id: '7', name: 'Pat' },
			terminal: { operationId: expect.stringMatching(/^[0-9a-f]{32}$/) },
			context: { type: 'register.bound', registerId: 'b', previousRegisterId: null },
		})
	);
	await act(() => view.result.current.bind('c'));
	expect(logger.info).toHaveBeenCalledWith(
		'Register switched',
		expect.objectContaining({
			actor: { id: '7', name: 'Pat' },
			terminal: { operationId: expect.stringMatching(/^[0-9a-f]{32}$/) },
			context: { type: 'register.switched', registerId: 'c', previousRegisterId: 'b' },
		})
	);
	const ids = logger.info.mock.calls.map((call) => call[1]?.terminal?.operationId);
	expect(new Set(ids).size).toBe(ids.length);
});
it('keeps an existing valid pointer unchanged', async () => {
	await bindRegister(mockDB, mockSite, { id: 'b', name: 'Saved' }, mockStoreId);
	mockHttp.get.mockResolvedValue({ data: rows });
	const view = mount();
	await waitFor(() => expect(view.result.current.registers).toHaveLength(3));
	expect(await readBoundRegister(mockDB, mockSite, mockStoreId)).toEqual({
		id: 'b',
		name: 'Saved',
	});
});
it('uses the pointer offline without fetching', async () => {
	await bindRegister(mockDB, mockSite, { id: 'b', name: 'Back' }, mockStoreId);
	mockStatus = 'offline';
	const view = mount();
	await waitFor(() => expect(view.result.current.status).toBe('bound'));
	expect(view.result.current.registerId).toBe('b');
	expect(mockHttp.get).not.toHaveBeenCalled();
});
it('boots a store on its own binding when the last bind was for another store', async () => {
	await bindRegister(mockDB, mockSite, { id: 'a', name: 'Front' }, 1);
	await bindRegister(mockDB, mockSite, { id: 'b', name: 'Back' }, 2);
	mockStoreId = 1;
	mockStatus = 'offline';
	const { result } = mount();
	expect(result.current.registerId).toBe('a');
	expect(result.current.registerName).toBe('Front');
	await act(async () => {});
});
it('a reconnect that reuses the cached list does not erase a session recorded since', async () => {
	mockHttp.get.mockImplementation(async (url) => ({
		data: url === 'registers' ? [{ id: 'a', name: 'a', session: null }] : rows[0],
	}));
	const { result, rerender } = mount();
	await waitFor(() => expect(result.current.registerId).toBe('a'));
	await recordLiveSession(mockDB, mockSite, 'a', {
		session_id: 'local',
		status: 'open',
		opened_at_gmt: '2026-10-28T13:05:00Z',
		opened_by: null,
		acknowledged: false,
		expected_float: '100.0000',
		counted_float: '100.0000',
		business_day: '2026-10-28',
	});
	mockStatus = 'offline';
	await act(async () => rerender());
	mockStatus = 'online-website-available';
	await act(async () => rerender());
	expect(mockHttp.get.mock.calls.filter(([path]) => path === 'registers')).toHaveLength(1);
	expect(readLiveSession(mockSite, 'a')?.session_id).toBe('local');
});
it('leaves status unchanged on request failure', async () => {
	await bindRegister(mockDB, mockSite, { id: 'b', name: 'Back' }, mockStoreId);
	mockHttp.get.mockRejectedValue(new Error('offline'));
	const view = mount();
	await act(async () => {});
	expect(view.result.current.status).toBe('bound');
	expect(view.result.current.registerId).toBe('b');
	expect(logger.warn).toHaveBeenCalledWith('Register directory unavailable', {
		context: { type: 'register.directory-unavailable', registerId: 'b' },
	});
	expect(logger.warn.mock.calls[0][1]).not.toHaveProperty('actor');
});
it('clears a pointer from another store before asking for a choice', async () => {
	await bindRegister(mockDB, mockSite, { id: 'wrong-store', name: 'Other' }, mockStoreId);
	mockHttp.get.mockResolvedValue({ data: rows });
	const view = mount();
	await waitFor(() => expect(view.result.current.status).toBe('choose'));
	expect(await readBoundRegister(mockDB, mockSite, mockStoreId)).toBeNull();
	// The unbind clears the document too, so order writes stamp no register while it asks.
	expect(renderHook(() => useBoundRegisterReader()).result.current()).toBeNull();
	expect(logger.info).toHaveBeenCalledWith('Register unbound automatically', {
		context: { type: 'register.unbound', registerId: 'wrong-store' },
	});
	expect(logger.info.mock.calls[0][1]).not.toHaveProperty('actor');
});
it('shows none for an empty list', async () => {
	mockHttp.get.mockResolvedValue({ data: [] });
	const view = mount();
	await waitFor(() => expect(view.result.current.status).toBe('none'));
});

it('rebinds the site pointer when the store changes', async () => {
	mockHttp.get
		.mockResolvedValueOnce({ data: [rows[0]] })
		.mockResolvedValueOnce({ data: rows[0] })
		.mockResolvedValueOnce({ data: [rows[1]] })
		.mockResolvedValueOnce({ data: rows[1] });
	const view = mount();
	await waitFor(() => expect(view.result.current.registerId).toBe('a'));
	mockStoreId = 3;
	view.rerender();
	await waitFor(() => expect(view.result.current.registerId).toBe('b'));
	expect(await readBoundRegister(mockDB, mockSite, mockStoreId)).toEqual({ id: 'b', name: 'b' });
	expect(mockHttp.get).toHaveBeenCalledWith('registers', { params: { store_id: 3 } });
	expect(mockHttp.get).toHaveBeenLastCalledWith('registers/b');
});

it("drops store A's late directory answer once the session has moved to store B", async () => {
	let answerA: ((value: unknown) => void) | undefined;
	mockHttp.get.mockImplementation((url: string, options?: { params?: { store_id?: number } }) =>
		url === 'registers' && options?.params?.store_id === 2
			? new Promise((resolve) => {
					answerA = resolve;
				})
			: Promise.resolve({ data: url === 'registers' ? [rows[1]] : rows[1] })
	);
	const view = mount();
	await waitFor(() => expect(answerA).toBeDefined());
	mockStoreId = 3;
	view.rerender();
	await waitFor(() => expect(view.result.current.registerId).toBe('b'));
	await act(async () => {
		answerA!({ data: [rows[0]] });
		for (let tick = 0; tick < 20; tick++) await new Promise((resolve) => setTimeout(resolve, 0));
	});
	expect(mockBindRegister).toHaveBeenCalledTimes(1);
	expect(mockBindRegister).toHaveBeenCalledWith(mockDB, mockSite, rows[1], 3);
	// New orders are stamped from the store session's binding: still store B's register.
	expect(scopedRegisterId(mockSite, 3)).toBe('b');
	expect(await readBoundRegister(mockDB, mockSite, 2)).toBeNull();
});

it('clears the inherited store filter for the default store', async () => {
	mockStoreId = 0;
	mockHttp.get.mockResolvedValue({ data: [] });
	const view = mount();
	await waitFor(() => expect(view.result.current.status).toBe('none'));
	expect(mockHttp.get).toHaveBeenCalledWith('registers', { params: { store_id: null } });
});

it('does not expose another store pointer offline, even before hydration', async () => {
	await bindRegister(mockDB, mockSite, { id: 'a', name: 'A' }, 1);
	mockStatus = 'offline';
	const reader = renderHook(() => useRegisterBinding());
	expect(reader.result.current.registerId).toBeNull();
	const session = mount();
	await act(async () => {});
	expect(session.result.current.registerId).toBeNull();
});

it('adopts the bound register detail counters before publishing the binding', async () => {
	mockHttp.get.mockImplementation(async (url) => ({
		data:
			url === 'registers'
				? [rows[0]]
				: {
						...rows[0],
						counters: {
							last_closure_number: 9,
							perpetual_sales_total: '100',
							perpetual_refunds_total: '10',
						},
					},
	}));
	const view = mount();
	await waitFor(() => expect(view.result.current.registerId).toBe('a'));
	expect((await readRegister(mockDB))?.sites[mockSite].registers?.a).toMatchObject({
		last_closure_number: 9,
		perpetual_sales_total: '100.0000',
	});
});

it.each([
	[
		'a normal bind takes the totals',
		false,
		{ perpetual_sales_total: '100.0000', totals_read: true },
	],
	['a closure answered while the read is out leaves them', true, { retake_totals: true }],
])('#4420: %s', async (_, answered, expected) => {
	const site = {
		last_closure_number: 1,
		perpetual_sales_total: '130',
		perpetual_refunds_total: '14',
	};
	if (answered) await adoptCounters(mockDB, mockSite, 'a', site);
	mockHttp.get.mockImplementation(async (url) => {
		if (url === 'registers') return { data: [rows[0]] };
		if (answered) await markReservationDelivered(mockDB, mockSite, 'a', 'c1');
		const counters = { ...site, perpetual_sales_total: '100', perpetual_refunds_total: '10' };
		return { data: { ...rows[0], counters } };
	});
	const view = mount();
	await waitFor(() => expect(view.result.current.registerId).toBe('a'));
	expect(mockAdoptCounters).toHaveBeenCalledTimes(1);
	const register = (await readRegister(mockDB))?.sites[mockSite].registers?.a;
	expect(register).toMatchObject(expected);
	if (answered) expect(register?.perpetual_sales_total).toBe('130.0000');
});

it('keeps every unsent closure on top of the store totals it reads (#4400, T11)', async () => {
	for (const [id, sales, refunds] of [
		['c1', '30', '4'],
		['c2', '10', '0'],
	]) {
		const closure = {
			id,
			register_id: 'a',
			sync_status: 'pending',
			period_sales_total: sales,
			period_refunds_total: refunds,
		} as Parameters<typeof mintClosureNumber>[3] & object;
		await mintClosureNumber(mockDB, mockSite, 'a', closure);
		await advancePerpetual(mockDB, mockSite, 'a', { sales, refunds, closureId: id });
		mockClosures.push(closure);
	}
	mockHttp.get.mockImplementation(async (url) => ({
		data:
			url === 'registers'
				? [rows[0]]
				: {
						...rows[0],
						counters: {
							last_closure_number: 9,
							perpetual_sales_total: '100',
							perpetual_refunds_total: '10',
						},
					},
	}));
	const view = mount();
	await waitFor(() => expect(view.result.current.registerId).toBe('a'));
	expect((await readRegister(mockDB))?.sites[mockSite].registers?.a).toMatchObject({
		perpetual_sales_total: '140.0000',
		perpetual_refunds_total: '14.0000',
	});
});

it('names the local-floor fallback in one uncoded info row when the counter refresh fails', async () => {
	mockHttp.get.mockImplementation(async (url) => {
		if (url === 'registers') return { data: [rows[0]] };
		throw new Error('Network Error');
	});
	const view = mount();
	await waitFor(() => expect(view.result.current.registerId).toBe('a'));
	await waitFor(() =>
		expect(logger.info).toHaveBeenCalledWith(
			"Register counters not refreshed from the store; using this device's counters",
			{ context: { registerId: 'a', step: 'store-read', error: 'Network Error' } }
		)
	);
	expect(logger.warn).not.toHaveBeenCalled();
	expect(logger.error).not.toHaveBeenCalled();
});

it('names a local adoption failure after a good store read, and still binds', async () => {
	mockHttp.get.mockImplementation(async (url) => ({
		data:
			url === 'registers'
				? [rows[0]]
				: {
						...rows[0],
						counters: {
							last_closure_number: 9,
							perpetual_sales_total: '100',
							perpetual_refunds_total: '10',
						},
					},
	}));
	mockAdoptCounters.mockRejectedValue(new Error('Register is not initialized'));
	const view = mount();
	await waitFor(() => expect(view.result.current.registerId).toBe('a'));
	await waitFor(() =>
		expect(logger.info).toHaveBeenCalledWith(
			"Register counters from the store could not be saved on this device; using this device's counters",
			{
				context: {
					registerId: 'a',
					step: 'local-adoption',
					error: 'Register is not initialized',
				},
			}
		)
	);
	expect(logger.info).not.toHaveBeenCalledWith(
		"Register counters not refreshed from the store; using this device's counters",
		expect.anything()
	);
	expect(logger.warn).not.toHaveBeenCalled();
	expect(logger.error).not.toHaveBeenCalled();
});

it('does not log a manual re-bind to the current register', async () => {
	mockHttp.get.mockResolvedValue({ data: rows });
	const view = mount();
	await waitFor(() => expect(view.result.current.status).toBe('choose'));
	await act(() => view.result.current.bind('b'));
	logger.info.mockClear();
	await act(() => view.result.current.bind('b'));
	expect(logger.info).not.toHaveBeenCalled();
	expect(await readBoundRegister(mockDB, mockSite, mockStoreId)).toEqual({ id: 'b', name: 'b' });
});

it('does not log an unchanged sole-register binding on mount or reconnect', async () => {
	await bindRegister(mockDB, mockSite, rows[0], mockStoreId);
	mockHttp.get.mockImplementation(async (url) => ({
		data: url === 'registers' ? [rows[0]] : rows[0],
	}));
	const view = mount();
	await act(async () => {});
	expect(mockHttp.get).toHaveBeenCalledWith('registers/a');
	expect(logger.info).not.toHaveBeenCalled();
	mockStatus = 'offline';
	await act(async () => view.rerender());
	mockStatus = 'online-website-available';
	await act(async () => view.rerender());
	expect(logger.info).not.toHaveBeenCalled();
	expect(await readBoundRegister(mockDB, mockSite, mockStoreId)).toEqual({ id: 'a', name: 'a' });
});

it('logs an automatic switch only when the previous binding differs', async () => {
	await bindRegister(mockDB, mockSite, rows[1], mockStoreId);
	mockHttp.get.mockImplementation(async (url) => ({
		data: url === 'registers' ? [rows[0]] : rows[0],
	}));
	const view = mount();
	await waitFor(() => expect(view.result.current.registerId).toBe('a'));
	expect(logger.info.mock.calls).toEqual([
		[
			'Register switched automatically',
			{
				terminal: { operationId: 'a' },
				context: { type: 'register.switched', registerId: 'a', previousRegisterId: 'b' },
			},
		],
	]);
});

// Revert: inherit the physical till store filter, include other stores in the global directory, or rebind while browsing.
it('reads the default-store directory without rebinding the physical till', async () => {
	await bindRegister(mockDB, mockSite, { id: 'physical', name: 'Physical' }, 2);
	mockHttp.get.mockResolvedValue({
		data: [
			{ id: 'remote', name: 'Remote', store_id: null },
			{ id: 'physical', name: 'Physical', store_id: 2 },
		],
	});
	const { result } = renderHook(() => useRegisterDirectory(0));
	await waitFor(() => expect(result.current.registers).toHaveLength(1));
	expect(mockHttp.get).toHaveBeenCalledWith('registers', { params: { store_id: null } });
	expect(await readBoundRegister(mockDB, mockSite, 2)).toEqual({
		id: 'physical',
		name: 'Physical',
	});
});

it('a fresh reader asks the directory again although it is loaded', async () => {
	mockHttp.get.mockResolvedValue({ data: rows });
	const cached = renderHook(() => useRegisterDirectory(mockStoreId));
	await waitFor(() => expect(cached.result.current.registers).toEqual(rows));
	expect(mockHttp.get).toHaveBeenCalledTimes(1);
	renderHook(() => useRegisterDirectory(mockStoreId));
	expect(mockHttp.get).toHaveBeenCalledTimes(1);
	renderHook(() => useRegisterDirectory(mockStoreId, { fresh: true }));
	await waitFor(() => expect(mockHttp.get).toHaveBeenCalledTimes(2));
});

it('reloads the directory on remount after a rejected request', async () => {
	mockHttp.get.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ data: rows });
	const first = renderHook(() => useRegisterDirectory(mockStoreId));
	await waitFor(() => expect(first.result.current.failed).toBe(true));
	first.unmount();
	const second = renderHook(() => useRegisterDirectory(mockStoreId));
	await waitFor(() => expect(second.result.current.registers).toEqual(rows));
	expect(second.result.current.failed).toBe(false);
	expect(mockHttp.get).toHaveBeenCalledTimes(2);
});

it('retries an empty directory and binds the newly available register', async () => {
	let answer: (value: { data: unknown }) => void = () => {};
	mockHttp.get
		.mockResolvedValueOnce({ data: [] })
		.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
		.mockResolvedValueOnce({ data: rows[0] });
	const view = mount();
	await waitFor(() => expect(view.result.current.status).toBe('none'));
	expect(view.result.current.retrying).toBe(false);
	let retried: Promise<void> = Promise.resolve();
	act(() => {
		retried = view.result.current.retry();
	});
	// While the second request is in flight the gate stays: `retrying` carries the retried state.
	await waitFor(() => expect(view.result.current.retrying).toBe('none'));
	await act(async () => {
		answer({ data: [rows[0]] });
		await retried;
	});
	expect(view.result.current.retrying).toBe(false);
	expect(mockHttp.get.mock.calls.filter(([path]) => path === 'registers')).toEqual([
		['registers', { params: { store_id: 2 } }],
		['registers', { params: { store_id: 2 } }],
	]);
	expect(view.result.current.status).toBe('bound');
	expect(view.result.current.registerId).toBe('a');
	expect(await readBoundRegister(mockDB, mockSite, mockStoreId)).toEqual({ id: 'a', name: 'a' });
});

it('retries a failed directory read and binds once for a double tap', async () => {
	let answer: (value: { data: unknown }) => void = () => {};
	// Both mount-time reads (the directory hook's and the session hook's) fail, so the state settles.
	mockHttp.get
		.mockRejectedValueOnce(new Error('offline'))
		.mockRejectedValueOnce(new Error('offline'))
		.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
		.mockResolvedValueOnce({ data: rows[0] });
	const view = mount();
	await waitFor(() => expect(mockHttp.get).toHaveBeenCalledTimes(2));
	await waitFor(() => expect(view.result.current.failed).toBe(true));
	expect(view.result.current.status).toBe('unknown');
	let first: Promise<void> = Promise.resolve();
	let second: Promise<void> = Promise.resolve();
	act(() => {
		first = view.result.current.retry();
		second = view.result.current.retry();
	});
	expect(second).toBe(first);
	await waitFor(() => expect(view.result.current.retrying).toBe('failed'));
	await act(async () => {
		answer({ data: [rows[0]] });
		await first;
	});
	expect(view.result.current.failed).toBe(false);
	expect(view.result.current.status).toBe('bound');
	expect(mockHttp.get.mock.calls.filter(([path]) => path === 'registers')).toHaveLength(3);
	expect(mockHttp.get.mock.calls.filter(([path]) => path === 'registers/a')).toHaveLength(1);
});

// Refresh only reads the list: even a sole-register answer must not bind or change the gate.
it('refreshes rows while keeping choose and shares an in-flight refresh', async () => {
	let answer: (value: { data: unknown }) => void = () => {};
	mockHttp.get
		.mockResolvedValueOnce({ data: rows })
		.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
	const view = mount();
	await waitFor(() => expect(view.result.current.status).toBe('choose'));
	let first: Promise<void> = Promise.resolve();
	act(() => {
		first = view.result.current.refresh();
		expect(view.result.current.refresh()).toBe(first);
	});
	expect(view.result.current.status).toBe('choose');
	expect(view.result.current.retrying).toBe(false);
	expect(view.result.current.registerId).toBeNull();
	expect(mockHttp.get.mock.calls).toEqual([
		['registers', { params: { store_id: 2 } }],
		['registers', { params: { store_id: 2 } }],
	]);
	const updated = [{ ...rows[0], name: 'Updated' }];
	await act(async () => {
		answer({ data: updated });
		await first;
	});
	expect(view.result.current.registers).toEqual(updated);
	expect(view.result.current.status).toBe('choose');
	expect(view.result.current.retrying).toBe(false);
	expect(view.result.current.registerId).toBeNull();
	expect(await readBoundRegister(mockDB, mockSite, mockStoreId)).toBeNull();
	expect(mockHttp.get).toHaveBeenCalledTimes(2);
});

it('ignores a superseded directory answer that lands after a refresh', async () => {
	let answerFirst: (value: { data: unknown }) => void = () => {};
	let answerSecond: (value: { data: unknown }) => void = () => {};
	mockHttp.get
		.mockImplementationOnce(() => new Promise((resolve) => (answerFirst = resolve)))
		.mockImplementationOnce(() => new Promise((resolve) => (answerSecond = resolve)));
	const view = mount();
	await waitFor(() => expect(mockHttp.get).toHaveBeenCalledTimes(1));
	let refreshed: Promise<void> = Promise.resolve();
	act(() => {
		refreshed = view.result.current.refresh();
	});
	await waitFor(() => expect(mockHttp.get).toHaveBeenCalledTimes(2));
	await act(async () => {
		answerSecond({ data: [rows[1], rows[2]] });
		await refreshed;
	});
	await act(async () => {
		answerFirst({ data: [rows[0]] });
		await Promise.resolve();
	});
	// The older answer arrived last and changed nothing: the refreshed rows stand.
	expect(view.result.current.registers.map(({ id }) => id)).toEqual(['b', 'c']);
	expect(view.result.current.status).toBe('choose');
});

it('stops caching a superseded directory between register writes', async () => {
	let release: () => void = () => {};
	const paused = new Promise<void>((resolve) => (release = resolve));
	const record = jest.requireActual('@wcpos/query/register-session').recordLiveSession;
	mockRecordLiveSession.mockImplementationOnce(async (...args: unknown[]) => {
		await paused;
		await record(...args);
	});
	mockHttp.get.mockResolvedValueOnce({ data: [rows[0], rows[1]] }).mockResolvedValueOnce({
		data: [
			{
				...rows[1],
				session: {
					id: 'new',
					status: 'open',
					opened_at_gmt: '2026-10-28T13:05:00Z',
					opened_by: { id: 7, name: 'Pat' },
				},
			},
		],
	});
	const { result } = mount();
	await waitFor(() => expect(mockRecordLiveSession).toHaveBeenCalledTimes(1));
	await act(async () => {
		await result.current.refresh();
	});
	expect(readLiveSession(mockSite, 'b')?.session_id).toBe('new');
	await act(async () => {
		release();
	});
	expect(readLiveSession(mockSite, 'b')?.session_id).toBe('new');
});
