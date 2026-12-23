/** @jest-environment jsdom */
import * as React from 'react';

import { act, render, waitFor } from '@testing-library/react';
import { of, Subject } from 'rxjs';

import { Toast } from '@wcpos/components/toast';
import {
	readSessionSales,
	sessionAlreadyOpen,
	sessionRestored,
} from '@wcpos/query/register-session';
import { getLogger } from '@wcpos/utils/logger';

import { RegisterSessionBridge } from './bridge';
import { createTestT } from '../../../jest/translate';
import { sameStore } from '../../../../query/src/register-session/cycle';
import { drainRegisterSessionQueue } from '../../../../query/src/register-session/queue';
import { refreshSessions } from '../../../../query/src/register-session/refresh';

const sessions = {
	find: () => ({ $: of([]) }),
	findOne: () => ({ exec: async () => ({ id: 'session' }) }),
};
let registerDoc: unknown = { sites: {} };
let storeId: number | null = 1;
const closure = jest.fn();
const engine = { active: () => null };
const site = { uuid: 'site', wcpos_version: '2.1.0' };
let mockCapabilities: string[] = [];
const userDB = { getLocal$: () => of(null) };
const storeDB = {
	collections: { register_sessions: sessions, cash_movements: sessions, closures: sessions },
};
jest.mock('@wcpos/query', () => ({
	useQueryRuntime: () => ({ engine }),
	useDocField: jest.requireActual('@wcpos/core-test/mock-use-doc-field').mockUseDocField,
}));
jest.mock('../../contexts/app-state', () => {
	const session = () => ({
		userDB,
		storeDB,
		site,
		store: { id: storeId, register_sessions: true },
		wpCredentials: { capabilities: mockCapabilities },
	});
	return { useStoreSession: session, useAppState: session };
});
const http = {};
jest.mock('@wcpos/components/toast', () => ({ Toast: { show: jest.fn() } }));
const mockT = jest.fn((key: string) => key);
jest.mock('../../contexts/translations', () => ({ useT: () => mockT }));
jest.mock('../../screens/main/hooks/use-currency-format', () => ({
	useCurrencyFormat: () => ({ format: (value: number) => `£${value}` }),
}));

jest.mock('@wcpos/hooks/use-online-status', () => ({
	useOnlineStatus: () => ({ status: 'online-website-available' }),
}));
jest.mock('../../screens/main/hooks/use-rest-http-client', () => ({
	useRestHttpClient: () => http,
}));
jest.mock('../register/use-register-binding', () => ({
	useRegisterBinding: () => ({ registerId: 'register' }),
}));
const mockRefreshRequests = new Subject<unknown>();
jest.mock('@wcpos/query/register-session', () => ({
	...jest.requireActual('@wcpos/query/register-session'),
	readSessionSales: jest.fn(),
	get sessionRefreshRequests() {
		return mockRefreshRequests;
	},
}));

jest.mock('../../../../query/src/register-session/register-document', () => ({
	...jest.requireActual('../../../../query/src/register-session/register-document'),
	readRegister: async () => registerDoc,
}));
jest.mock('../../../../query/src/register-session/session-store', () => ({
	...jest.requireActual('../../../../query/src/register-session/session-store'),
	recoverClosureReservation: (...args: unknown[]) => closure(...args),
}));
jest.mock('../../../../query/src/register-session/queue', () => ({
	...jest.requireActual('../../../../query/src/register-session/queue'),
	drainRegisterSessionQueue: jest.fn(),
}));
jest.mock('../../../../query/src/register-session/refresh', () => ({ refreshSessions: jest.fn() }));

const log = jest.mocked(getLogger(['wcpos', 'registerSession']));
const drain = jest.mocked(drainRegisterSessionQueue);
const refresh = jest.mocked(refreshSessions);

beforeEach(() => {
	jest.useFakeTimers();
	jest.clearAllMocks();
	jest.mocked(readSessionSales).mockResolvedValue({ count: 0, total: '0.0000' });
	drain.mockReset().mockResolvedValue(undefined);
	refresh.mockReset().mockResolvedValue(undefined);
	closure.mockReset().mockResolvedValue(undefined);
	registerDoc = { sites: {} };
	storeId = 1;
	mockCapabilities = [];
});

const reservationFor = (store_id: number | null) => ({
	sites: {
		site: {
			registers: {
				register: {
					closure_reservation: {
						applied: false,
						row: { store_id, session_id: 'session', counted: { cash: '10' } },
					},
				},
			},
		},
	},
});

it.each([
	['NULL, as the server returns it for an unassigned register', null],
	['0, as the local draft wrote it', 0],
])(
	'recovers an interrupted close on the single store whose reservation carries %s',
	async (_, store_id) => {
		storeId = 0;
		registerDoc = reservationFor(store_id);
		render(<RegisterSessionBridge />);

		await waitFor(() => expect(closure).toHaveBeenCalledTimes(1));
		expect(closure.mock.calls[0][1]).toMatchObject({
			session_id: 'session',
			counted: { cash: '10' },
		});
	}
);

it('leaves a reservation that belongs to another store alone', async () => {
	storeId = 2;
	registerDoc = reservationFor(3);
	render(<RegisterSessionBridge />);

	await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
	expect(closure).not.toHaveBeenCalled();
});

it.each([
	[null, 0, true],
	[0, null, true],
	[undefined, 0, true],
	[null, null, true],
	[2, 2, true],
	[null, 2, false],
	[2, 0, false],
	[2, 3, false],
])('sameStore(%p, %p) is %p', (a, b, expected) => {
	expect(sameStore(a, b)).toBe(expected);
});

afterEach(() => {
	jest.useRealTimers();
});

it('refreshes shared register state after every periodic drain', async () => {
	render(<RegisterSessionBridge />);
	await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));

	await act(async () => {
		jest.advanceTimersByTime(60_000);
		await Promise.resolve();
	});

	expect(drain).toHaveBeenCalledTimes(2);
	expect(refresh).toHaveBeenCalledTimes(2);
});

it('names the failing stage and the rejection, and only escalates once it persists', async () => {
	refresh.mockRejectedValue(
		Object.assign(new Error('Request failed'), {
			response: { status: 401, data: { code: 'jwt_auth_invalid_token' } },
		})
	);
	render(<RegisterSessionBridge />);

	// One 60-second cycle is a blip; the rubric keeps a single transient failure forensic.
	await waitFor(() => expect(log.debug).toHaveBeenCalledTimes(1));
	expect(log.warn).not.toHaveBeenCalled();
	expect(log.debug.mock.calls[0][1]).not.toHaveProperty('actor');
	expect(log.debug).toHaveBeenCalledWith(
		'Register session refresh/drain failed',
		expect.objectContaining({
			context: expect.objectContaining({
				type: 'register.session-refresh-failed',
				registerId: 'register',
				stage: 'refresh',
				status: 401,
				serverCode: 'jwt_auth_invalid_token',
				message: 'Request failed',
			}),
		})
	);

	await act(async () => {
		jest.advanceTimersByTime(60_000);
		await Promise.resolve();
	});

	expect(log.warn.mock.calls[0][1]).not.toHaveProperty('actor');
	// Still broken a cycle later: this is the row that fires every minute today with nothing in it.
	expect(log.warn).toHaveBeenCalledWith(
		expect.any(String),
		expect.objectContaining({
			context: expect.objectContaining({
				type: 'register.session-refresh-failed',
				stage: 'refresh',
				status: 401,
				consecutiveFailures: 2,
			}),
		})
	);
});

it('distinguishes a drain failure from a refresh failure', async () => {
	drain.mockRejectedValue(Object.assign(new Error('Storage is full'), {}));
	render(<RegisterSessionBridge />);

	await waitFor(() => expect(log.debug).toHaveBeenCalledTimes(1));
	expect(refresh).not.toHaveBeenCalled();
	expect(log.debug.mock.calls[0][1]?.context).not.toHaveProperty('type');
	expect(log.debug).toHaveBeenCalledWith(
		expect.any(String),
		expect.objectContaining({
			context: expect.objectContaining({ stage: 'drain', message: 'Storage is full' }),
		})
	);
});

it('forgets the failure streak once a cycle succeeds', async () => {
	refresh.mockRejectedValueOnce(new Error('Request failed'));
	render(<RegisterSessionBridge />);
	await waitFor(() => expect(log.debug).toHaveBeenCalledTimes(1));

	await act(async () => {
		jest.advanceTimersByTime(60_000);
		await Promise.resolve();
	});
	refresh.mockRejectedValueOnce(new Error('Request failed'));
	await act(async () => {
		jest.advanceTimersByTime(60_000);
		await Promise.resolve();
	});

	expect(log.warn).not.toHaveBeenCalled();
	expect(log.debug).toHaveBeenCalledTimes(2);
});

it('debounces snapshot refresh requests through the existing bridge cycle', async () => {
	render(<RegisterSessionBridge />);
	await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
	await act(async () => {
		mockRefreshRequests.next({ storeDB, registerId: 'register' });
		mockRefreshRequests.next({ storeDB, registerId: 'register' });
		await jest.advanceTimersByTimeAsync(500);
	});
	expect(refresh).toHaveBeenCalledTimes(2);
});

it('coalesces mid-cycle invalidations without overlapping or overwriting the later snapshot', async () => {
	const finish: (() => void)[] = [];
	let snapshot = 0;
	let active = 0;
	let peak = 0;
	refresh.mockImplementation(() => {
		const version = refresh.mock.calls.length;
		peak = Math.max(peak, ++active);
		return new Promise<void>((resolve) =>
			finish.push(() => {
				snapshot = version;
				active--;
				resolve();
			})
		);
	});
	render(<RegisterSessionBridge />);
	await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
	for (let i = 0; i < 2; i++) {
		await act(async () => {
			mockRefreshRequests.next({ storeDB, registerId: 'register' });
			await jest.advanceTimersByTimeAsync(250);
		});
	}
	expect(refresh).toHaveBeenCalledTimes(1);
	await act(async () => finish[0]());
	expect(refresh).toHaveBeenCalledTimes(2);
	expect(snapshot).toBe(1);
	await act(async () => finish[1]());
	expect(peak).toBe(1);
	expect(snapshot).toBe(2);
	expect(refresh).toHaveBeenCalledTimes(2);
});

// F46: closeSession and startCounting send this request (use-register-session.test.tsx).
it('sends a close within a second of its request, not at the next minute tick', async () => {
	render(<RegisterSessionBridge />);
	await waitFor(() => expect(drain).toHaveBeenCalledTimes(1));
	await act(async () => {
		await jest.advanceTimersByTimeAsync(60_000);
	});
	expect(drain).toHaveBeenCalledTimes(2);
	await act(async () => {
		await jest.advanceTimersByTimeAsync(1_000);
	});
	expect(drain).toHaveBeenCalledTimes(2);
	await act(async () => {
		mockRefreshRequests.next({ storeDB, registerId: 'register' });
		await jest.advanceTimersByTimeAsync(1_000);
	});
	expect(drain).toHaveBeenCalledTimes(3);
});

it('#3753: says once that a set-aside session is active again, for this register only', async () => {
	render(<RegisterSessionBridge />);
	await waitFor(() => expect(drain).toHaveBeenCalledTimes(1));
	act(() => sessionRestored.next({ sessionId: 'other', registerId: 'other-register' }));
	expect(Toast.show).not.toHaveBeenCalled();
	act(() => sessionRestored.next({ sessionId: 'session', registerId: 'register' }));
	expect(Toast.show).toHaveBeenCalledTimes(1);
	expect(Toast.show).toHaveBeenCalledWith({
		title: 'register.session_restored',
	});
});

const event = {
	sessionId: 'winner',
	registerId: 'register',
	countedFloat: '100.0000',
	joined: false,
	refused: { id: 'refused', opened_at_gmt: '2026-12-01T08:00:00' },
};

it('replaces the typed float with the open session’s float for this register only', async () => {
	mockCapabilities = ['view_woocommerce_pos_expected_cash'];
	render(<RegisterSessionBridge />);
	await waitFor(() => expect(drain).toHaveBeenCalledTimes(1));
	await act(async () => sessionAlreadyOpen.next({ ...event, registerId: 'other-register' }));
	expect(readSessionSales).not.toHaveBeenCalled();
	expect(Toast.show).not.toHaveBeenCalled();
	mockT.mockImplementationOnce(createTestT());
	await act(async () => sessionAlreadyOpen.next(event));
	expect(mockT).toHaveBeenCalledWith('register.already_open_toast', { amount: '£100' });
	expect(Toast.show).toHaveBeenCalledTimes(1);
	expect(Toast.show).toHaveBeenCalledWith({
		id: 'register-open',
		type: 'info',
		duration: 10_000,
		title: 'This register was already open on another till · float £100',
	});
});

it.each([
	{ canView: false, countedFloat: '100.0000' },
	{ canView: true, countedFloat: null },
])('omits the float for %p', async ({ canView, countedFloat }) => {
	if (canView) mockCapabilities = ['view_woocommerce_pos_expected_cash'];
	render(<RegisterSessionBridge />);
	await waitFor(() => expect(drain).toHaveBeenCalledTimes(1));
	mockT.mockImplementationOnce(createTestT());
	await act(async () => sessionAlreadyOpen.next({ ...event, joined: true, countedFloat }));
	expect(mockT).toHaveBeenCalledWith('register.already_open_toast_no_amount');
	expect(Toast.show).toHaveBeenCalledTimes(1);
	expect(Toast.show).toHaveBeenCalledWith({
		id: 'register-open',
		type: 'info',
		duration: 10_000,
		title: 'This register was already open on another till',
	});
});

it.each([
	[true, 1, '1.0900', 'Your 1 sale (£1.09) from before that is included in the drawer count.'],
	[false, 1, '1.0900', 'Your 1 sale (£1.09) from before that is not included in the drawer count.'],
	[true, 2, '3.1800', 'Your 2 sales (£3.18) from before that are included in the drawer count.'],
	[
		false,
		2,
		'3.1800',
		'Your 2 sales (£3.18) from before that are not included in the drawer count.',
	],
] as const)(
	'keeps the refused till’s sales visible until dismissed (joined %s, count %i)',
	async (joined, count, total, description) => {
		mockCapabilities = ['view_woocommerce_pos_expected_cash'];
		jest.mocked(readSessionSales).mockResolvedValueOnce({ count, total });
		render(<RegisterSessionBridge />);
		await waitFor(() => expect(drain).toHaveBeenCalledTimes(1));
		mockT.mockImplementationOnce(createTestT()).mockImplementationOnce(createTestT());
		await act(async () => sessionAlreadyOpen.next({ ...event, joined }));

		expect(readSessionSales).toHaveBeenCalledWith(engine, event.refused);
		expect(Toast.show).toHaveBeenCalledTimes(1);
		expect(Toast.show).toHaveBeenCalledWith({
			id: 'register-open',
			type: 'info',
			title: 'This register was already open on another till · float £100',
			description,
			duration: Infinity,
			closeButton: true,
		});
	}
);

it('shows only the timed title when the refused till’s sales cannot be read', async () => {
	jest.mocked(readSessionSales).mockRejectedValueOnce(new Error('read failed'));
	render(<RegisterSessionBridge />);
	await waitFor(() => expect(drain).toHaveBeenCalledTimes(1));
	mockT.mockImplementationOnce(createTestT());
	await act(async () => sessionAlreadyOpen.next(event));
	expect(Toast.show).toHaveBeenCalledTimes(1);
	expect(Toast.show).toHaveBeenCalledWith({
		id: 'register-open',
		type: 'info',
		duration: 10_000,
		title: 'This register was already open on another till',
	});
});

it('does not show a toast when the bridge unmounts during the sales read', async () => {
	const { unmount } = render(<RegisterSessionBridge />);
	await waitFor(() => expect(drain).toHaveBeenCalledTimes(1));
	await act(async () => {
		sessionAlreadyOpen.next(event);
		unmount();
	});
	expect(readSessionSales).toHaveBeenCalledTimes(1);
	expect(Toast.show).not.toHaveBeenCalled();
});
