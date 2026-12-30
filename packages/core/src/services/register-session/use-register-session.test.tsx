/** @jest-environment jsdom */
import { webcrypto } from 'node:crypto';
import { TextEncoder } from 'node:util';

import { TZDate } from '@date-fns/tz';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
	BehaviorSubject,
	combineLatest,
	concatMap,
	map,
	merge,
	type Observable,
	of,
	startWith,
	Subject,
	switchMap,
} from 'rxjs';
import { Query } from 'mingo';
import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';

import type { UserDatabase } from '@wcpos/database';
import { readLedger } from '@wcpos/order-math';
import { getLogger } from '@wcpos/utils/logger';
import * as actions from '@wcpos/query/register-session';

import { isPastClose, useRegisterSession } from './use-register-session';
import {
	markCountingHere,
	markSeededIn,
	recordLiveSession,
	remintRegister,
} from '../../../../query/src/register-session/register-document';
import * as reads from '../../../../query/src/register-session/reads';

Object.assign(globalThis, { TextEncoder });
Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });

const mockRequestRefresh = jest.fn();
// The drawer read composes these; query's own suites own the reads.
jest.mock('../../../../query/src/register-session/reads', () => ({
	...jest.requireActual('../../../../query/src/register-session/reads'),
	observeRegisterSessions: () => {
		const generation = mockGeneration;
		return mockHasSessions
			? merge(of(null), mockSessionChanges).pipe(
					map(() => ({
						active,
						closed,
						isCurrent: () => mockHasSessions && generation === mockGeneration,
					})),
					startWith(null)
				)
			: of(null);
	},
	observeCashMovements: () => of(entries),
	observeRegisterClosures: () => of(closureRows),
	observeSessionAccounting: jest.fn((_engine, current: Observable<Row | null | undefined>) =>
		current.pipe(
			switchMap((row) =>
				row === null
					? of(null)
					: combineLatest([mockOrders, mockRefunds]).pipe(
							map(([o, r]) => mockAccounting(row, o, r))
						)
			),
			// The read's asynchronous emission boundary.
			concatMap(async (accounting) => accounting)
		)
	),
}));
jest.mock('@wcpos/query/register-session', () => ({
	...jest.requireActual('@wcpos/query/register-session'),
	openSession: jest.fn(),
	setAsideSession: jest.fn(),
	recordLiveSession: jest.fn(),
	beginCount: jest.fn(),
	abandonCount: jest.fn(),
	closeRegister: jest.fn(),
	recordMovement: jest.fn(),
	readMovement: jest.fn(),
	voidMovement: jest.fn(),
	retryMovement: jest.fn(),
	requireOpenSession: jest.fn(),
	sessionRefreshRequests: { next: (...args: unknown[]) => mockRequestRefresh(...args) },
}));
const logger = jest.mocked(getLogger(['wcpos', 'registerSession']));

type Row = Record<string, unknown>;

let active: Row[] = [];
let closed: Row[] = [];
let entries: Row[] = [];
let closureRows: Row[] = [];
const mockSessionChanges = new Subject<void>();
type Hit = {
	record: {
		remoteId?: number | null;
		uuid: string;
		local: { dirty: boolean; pendingMutationIds?: string[] };
		payload: Row;
	};
};
let mockOrders = new BehaviorSubject<Hit[]>([]);
let mockRefunds = new BehaviorSubject<Hit[]>([]);

const mockStamp = (record: Hit['record']) =>
	(record.payload.meta_data as { key: string; value: unknown }[] | undefined)?.find(
		({ key }) => key === '_wcpos_session'
	)?.value;
/**
 * The session's accounting as query's read answers it: its recent orders, the refunds stamped to
 * it or allocated on its sales, and those refunds' parent orders. query's own suite owns the read.
 */
function mockAccounting(row: Row | undefined, orders: Hit[], refunds: Hit[]) {
	if (!row) return { orders: { hits: [] }, refundRecords: [], refundSources: [] };
	const recent = orders.filter(({ record }) =>
		new Query({ date_modified_gmt: { $gte: row.opened_at_gmt } }).test(record.payload)
	);
	const ids = recent.flatMap(({ record }) =>
		readLedger(record.payload.meta_data as never)
			.filter((leg) => leg.session_id === row.id)
			.flatMap((leg) => (leg.refunds ?? []).map(({ id }) => id))
	);
	const own = refunds.filter(
		({ record }) => mockStamp(record) === row.id || ids.includes(record.payload.id as number)
	);
	const parentIds = own
		.filter(({ record }) => mockStamp(record) === row.id)
		.map(({ record }) => record.payload.parent_id);
	const parents = orders.filter(({ record }) => parentIds.includes(record.payload.id));
	return {
		orders: {
			hits: [...new Map([...recent, ...parents].map((hit) => [hit.record.uuid, hit])).values()],
		},
		refundRecords: own.map(({ record }) => record.payload),
		refundSources: own.map(({ record }) => record),
	};
}

let mockHasSessions = true;
// The site runs a registry plugin (2.1.0): the expected figure follows its own capability.
const FIGURES = ['view_woocommerce_pos_reports', 'view_woocommerce_pos_expected_cash'];
let mockCapabilities: string[] | undefined = FIGURES;
let mockGeneration = {};
const mockBinding = {
	status: 'bound' as const,
	failed: false,
	retrying: false as const,
	registerId: 'register',
	registerName: 'Front',
};
const mockRuntime = { engine: {}, locale: 'en' };
let mockCloseTime: string | null | undefined = null;
const mockStoreSession = {
	store: { id: 1 },
	get wpCredentials() {
		return {
			id: 7,
			display_name: 'Pat',
			username: 'pat',
			...(mockCapabilities === undefined ? {} : { capabilities: mockCapabilities }),
		};
	},
	userDB: { getLocal$: () => of(null) } as Pick<UserDatabase, 'getLocal$'>,
	storeDB: {},
	site: {
		uuid: 'site',
		populate$: () =>
			of([
				{ id: 8, display_name: 'Alex' },
				{ id: 9, display_name: 'Sam' },
			]),
	},
};

jest.mock('@wcpos/query/user-db', () => ({
	...jest.requireActual('@wcpos/query/user-db'),
	observeSiteCredentials: (site: { populate$: (key: string) => never }) =>
		jest.requireActual('rxjs').defer(() => site.populate$('wp_credentials')),
}));
jest.mock('../register/use-register-binding', () => ({
	useRegisterBinding: () => mockBinding,
}));
const mockHttp = { get: jest.fn(), post: jest.fn() };
jest.mock('../../screens/main/hooks/use-rest-http-client', () => ({
	useRestHttpClient: () => mockHttp,
}));
jest.mock('../../contexts/app-state', () => ({
	useStoreSession: () => mockStoreSession,
	useAppState: () => ({
		...mockStoreSession,
		store: { timezone: 'America/Los_Angeles' },
		site: { wcpos_version: '2.1.0' },
	}),
}));
jest.mock('@wcpos/query', () => ({
	useQueryRuntime: () => mockRuntime,
	useDocField: (
		doc: Record<string, unknown>,
		select: (value: Record<string, unknown>) => unknown
	) =>
		select({
			register_sessions: true,
			variance_threshold: null,
			expected_close_time: mockCloseTime,
			...doc,
		}),
}));

const session = {
	id: 'session',
	register_id: 'register',
	status: 'open',
	opened_at_gmt: '2026-09-12T08:00:00.000Z',
	counted_float: '100',
	sync_status: 'synced',
	// The server's figure cannot include a movement it never accepted.
	server_expected: { cash: '100' },
	server_sales_count: 0,
	server_expected_at: '2026-09-15T09:00:00.000Z',
	server_movement_ids: [],
};
const movement = {
	id: 'movement',
	session_id: 'session',
	type: 'paid_in',
	amount: '20',
	sync_status: 'pending',
};

async function settled() {
	const { result } = renderHook(() => useRegisterSession());
	await waitFor(() => expect(result.current.session).not.toBeNull());
	return result;
}

beforeEach(() => {
	mockHasSessions = true;
	mockCapabilities = FIGURES;
	jest.clearAllMocks();
	active = [
		{
			...session,
			getLatest: () => active[0],
			incrementalPatch: async (patch: Row) => {
				active = [{ ...active[0], ...patch }];
				mockSessionChanges.next();
				return active[0];
			},
		},
	];
	mockOrders = new BehaviorSubject<Hit[]>([]);
	mockRefunds = new BehaviorSubject<Hit[]>([]);
	closed = [];
	closureRows = [];
	entries = [movement];
	mockCloseTime = null;
});

it('reports not loaded until the combined query first emits, so an open register never reads as closed', async () => {
	const { result } = renderHook(() => useRegisterSession());
	expect(result.current.session).toBeNull();
	expect(result.current.loaded).toBe(false);
	await waitFor(() => expect(result.current.loaded).toBe(true));
	expect(result.current.session?.id).toBe('session');
});

it.each([
	[['manage_woocommerce_pos_cash'], true],
	[['view_woocommerce_pos_reports'], false],
	[undefined, false],
	[[], false],
])('canManageCash follows the cash capability and denies when unknown', (caps, expected) => {
	mockCapabilities = caps;
	const { result } = renderHook(() => useRegisterSession());
	expect(result.current.canManageCash).toBe(expected);
});

it('denies cash management and keeps figures blind when capabilities are unknown', () => {
	mockCapabilities = undefined;
	const { result } = renderHook(() => useRegisterSession());
	expect(result.current.canManageCash).toBe(false);
	expect(result.current.blind).toBe(true);
});

it('reveals figures when the expected-cash capability is granted', () => {
	mockCapabilities = FIGURES;
	const { result } = renderHook(() => useRegisterSession());
	expect(result.current.blind).toBe(false);
});

it('blind follows view_woocommerce_pos_expected_cash, not reports', () => {
	mockCapabilities = ['view_woocommerce_pos_reports'];
	const reportsOnly = renderHook(() => useRegisterSession());
	expect(reportsOnly.result.current.blind).toBe(true);
	reportsOnly.unmount();
	mockCapabilities = ['view_woocommerce_pos_expected_cash'];
	const expectedOnly = renderHook(() => useRegisterSession());
	expect(expectedOnly.result.current.blind).toBe(false);
});

it.each([
	[['view_woocommerce_pos_reports'], false],
	[['view_woocommerce_pos_expected_cash'], true],
	[['view_woocommerce_pos_reports', 'view_woocommerce_pos_expected_cash'], false],
	[undefined, true],
])('reportsDenied follows view_woocommerce_pos_reports only (%j)', (caps, denied) => {
	mockCapabilities = caps;
	const { result } = renderHook(() => useRegisterSession());
	expect(result.current.reportsDenied).toBe(denied);
});

it('reports loaded with no session for a closed register', async () => {
	active = [];
	const { result } = renderHook(() => useRegisterSession());
	await waitFor(() => expect(result.current.loaded).toBe(true));
	expect(result.current.session).toBeNull();
});

it('derives expected locally while a movement is still on its way to the server', async () => {
	const result = await settled();
	expect(result.current.expected.cash).toBe('120.0000');
});

it('keeps deriving expected locally when the server permanently refused the movement', async () => {
	entries = [{ ...movement, sync_status: 'failed', sync_error: 'rest_invalid_param' }];
	const result = await settled();
	// Falling back to server_expected here is the silent revert: the cash is in the drawer, the
	// server's total does not include it, and the cashier wears the variance at the count.
	expect(result.current.expected.cash).toBe('120.0000');
});

it('counts a refused movement as outstanding and keeps it in the list for retry', async () => {
	entries = [{ ...movement, sync_status: 'failed', sync_error: 'rest_invalid_param' }];
	const result = await settled();
	expect(result.current.unsyncedCount).toBe(1);
	expect(result.current.movements.filter((row) => row.sync_status === 'failed')).toHaveLength(1);
	expect(typeof result.current.actions.retryMovement).toBe('function');
});

it.each(['synced', 'pending'])(
	'trusts snapshot movement membership while locally %s',
	async (sync_status) => {
		active = [{ ...active[0], server_movement_ids: [movement.id] }];
		entries = [{ ...movement, sync_status }];
		const result = await settled();
		expect(result.current.expected.cash).toBe('100');
		expect(result.current.unsyncedCount).toBe(sync_status === 'pending' ? 1 : 0);
	}
);

// The pane shows this under the closure's own unsynced line (session-store.ts counts the same):
// a held retry (#3304) is `failed` until its closure is rewritten, still unsynced.
it.each([
	['synced', 0],
	['pending', 1],
	['failed', 1],
])('counts the session itself as unsynced while %s', async (sync_status, count) => {
	active = [{ ...session, status: 'closed', sync_status }];
	entries = [];
	closureRows = [{ id: session.id, session_id: session.id, sync_status: 'pending' }];
	const result = await settled();
	expect(result.current.unsyncedCount).toBe(count);
});

it.each([
	['a next try is set', 1, true],
	['none is set', null, false],
])('closureWaitsForStore follows the drawer when %s', async (_name, sync_next_at, waits) => {
	const closure = { id: session.id, session_id: session.id, number: 1, order_ids: [] };
	closureRows = [{ ...closure, sync_status: 'pending', sync_next_at }];
	const result = await settled();
	expect(result.current.lastClosure?.id).toBe(session.id);
	expect(result.current.closureWaitsForStore).toBe(waits);
});

describe('refusedMovements', () => {
	const refused = { ...movement, sync_status: 'failed', sync_error: 'rest_invalid_param' };
	// A session that has been counted and written: the hook stops treating it as current.
	const settledSession = { ...session, status: 'closed', closure_id: session.id };

	const closureRow = {
		id: session.id,
		session_id: session.id,
		sync_status: 'synced',
		closed_at: '2026-09-12T17:00:00.000Z',
	};

	// `session` is deliberately null in these cases, so it cannot be the signal that the
	// observable has emitted — wait on the closure row instead.
	async function rendered() {
		const { result } = renderHook(() => useRegisterSession());
		await waitFor(() => expect(result.current.lastClosure).not.toBeNull());
		return result;
	}

	it('outlives the session it belonged to', async () => {
		active = [];
		closed = [settledSession];
		closureRows = [closureRow];
		entries = [refused];
		const result = await rendered();
		// The session is gone from the panel's point of view, but the cash still moved and the
		// device holds the only record of it — scoping the banner to the current session hid it.
		expect(result.current.session).toBeNull();
		expect(result.current.refusedMovements).toHaveLength(1);
		expect(result.current.refusedMovements[0].id).toBe('movement');
	});

	it('ignores a refused movement belonging to another register', async () => {
		active = [];
		closed = [settledSession];
		closureRows = [closureRow];
		// The movements collection is not register-scoped, so an unfiltered list would put
		// another till's refused cash on this one's pane.
		entries = [refused, { ...refused, id: 'elsewhere', session_id: 'other-register-session' }];
		const result = await rendered();
		expect(result.current.refusedMovements.map((row) => row.id)).toEqual(['movement']);
	});

	it('is empty once the row is accepted', async () => {
		active = [];
		closed = [settledSession];
		closureRows = [closureRow];
		entries = [{ ...movement, sync_status: 'synced' }];
		const result = await rendered();
		expect(result.current.refusedMovements).toHaveLength(0);
	});
});

// Removing any of the action's log calls must lose its typed, cashier-attributed row.
it('logs openSession with the cashier only after it succeeds', async () => {
	jest.mocked(actions.openSession).mockResolvedValue(session as never);
	const result = await settled();
	await result.current.actions.openSession({ expectedFloat: null, countedFloat: '100' });
	expect(logger.info).toHaveBeenCalledWith(
		'Register session opened',
		expect.objectContaining({
			actor: { id: '7', name: 'Pat' },
			context: expect.objectContaining({
				type: 'register.session-opened',
				sessionId: 'session',
				registerId: 'register',
			}),
		})
	);
});

it('logs a set aside with the cashier only after it succeeds (#3753)', async () => {
	const result = await settled();
	jest.mocked(actions.setAsideSession).mockRejectedValueOnce(new Error('disk'));
	await expect(result.current.actions.setAsideSession()).rejects.toThrow('disk');
	expect(logger.warn.mock.calls.map(([message]) => message)).not.toContain(
		'Register session set aside'
	);
	jest.mocked(actions.setAsideSession).mockResolvedValueOnce({ unsentMovements: 2 });
	await result.current.actions.setAsideSession();
	expect(logger.warn).toHaveBeenCalledWith(
		'Register session set aside',
		expect.objectContaining({
			actor: { id: '7', name: 'Pat' },
			context: expect.objectContaining({
				type: 'register.session-set-aside',
				sessionId: 'session',
				registerId: 'register',
				unsentMovements: 2,
			}),
		})
	);
	expect(actions.setAsideSession).toHaveBeenCalledWith(
		expect.anything(),
		'session',
		expect.objectContaining({ siteUuid: 'site' })
	);
});

it('logs a manual retry with the current cashier and the movement session', async () => {
	jest.mocked(actions.retryMovement).mockResolvedValue({
		...movement,
		session_id: 'earlier-session',
	} as never);
	const result = await settled();
	await expect(result.current.actions.retryMovement('movement')).resolves.toMatchObject({
		id: 'movement',
	});
	expect(actions.retryMovement).toHaveBeenCalledWith(mockStoreSession.storeDB, 'movement');
	expect(logger.info).toHaveBeenCalledWith(
		'Register cash movement retry requested',
		expect.objectContaining({
			actor: { id: '7', name: 'Pat' },
			terminal: { operationId: expect.stringMatching(/^[0-9a-f]{32}$/) },
			context: {
				type: 'register.movement-retrying',
				sessionId: 'earlier-session',
				registerId: 'register',
				movementId: 'movement',
			},
		})
	);
});

it('does not log a manual retry when resetting the movement fails', async () => {
	jest.mocked(actions.retryMovement).mockRejectedValueOnce(new Error('disk'));
	const result = await settled();
	await expect(result.current.actions.retryMovement('movement')).rejects.toThrow('disk');
	expect(logger.info).not.toHaveBeenCalled();
});

// The close is one command in query (its fact, closure and wait are query's suite's).
it('hands the close to closeRegister with the till’s context and returns its closure', async () => {
	jest
		.mocked(actions.closeRegister)
		.mockResolvedValue({ closure: { id: 'closure' }, kept: null } as never);
	const result = await settled();
	const input = {
		counted: { cash: '115' },
		note: 'n',
		denominations: [{ value: '5', pieces: 23 }],
	};
	await expect(result.current.actions.closeSession(input)).resolves.toEqual({
		closure: { id: 'closure' },
		kept: null,
	});
	expect(actions.closeRegister).toHaveBeenCalledWith(
		{
			storeDB: mockStoreSession.storeDB,
			userDB: mockStoreSession.userDB,
			siteUuid: 'site',
			actor: { id: '7', name: 'Pat' },
			engine: mockRuntime.engine,
			http: mockHttp,
			site: mockStoreSession.site,
			credentials: mockStoreSession.wpCredentials,
			timezone: 'America/Los_Angeles',
			registerName: 'Front',
		},
		'session',
		input
	);
});

it.each(['paid_in', 'paid_out'] as const)(
	'records %s under movementType, not the event type',
	async (movementType) => {
		jest.mocked(actions.requireOpenSession).mockResolvedValue('session');
		jest
			.mocked(actions.recordMovement)
			.mockResolvedValue({ ...movement, type: movementType } as never);
		const result = await settled();
		await result.current.actions.recordMovement({
			type: movementType,
			amount: '20',
			reason: 'Private reason',
		});
		expect(logger.info).toHaveBeenCalledWith(
			'Register cash movement recorded',
			expect.objectContaining({
				actor: { id: '7', name: 'Pat' },
				terminal: { operationId: 'movement' },
				context: expect.objectContaining({
					type: 'register.movement-recorded',
					sessionId: 'session',
					registerId: 'register',
					movementId: 'movement',
					movementType,
					amount: '20',
				}),
			})
		);
		expect(JSON.stringify(logger.info.mock.calls)).not.toContain('Private reason');
	}
);

it('logs a void with the reversal id, the current cashier and the amount reversed', async () => {
	// The reversal row carries amount 0 (the server refuses anything else); the audit event
	// must still record the target's amount.
	jest.mocked(actions.readMovement).mockResolvedValue(movement as never);
	jest
		.mocked(actions.voidMovement)
		.mockResolvedValue({ ...movement, id: 'reversal', type: 'void', amount: '0' } as never);
	const result = await settled();
	await result.current.actions.voidMovement('movement');
	expect(logger.info).toHaveBeenCalledWith(
		'Register cash movement voided',
		expect.objectContaining({
			actor: { id: '7', name: 'Pat' },
			context: expect.objectContaining({
				type: 'register.movement-voided',
				movementId: 'reversal',
				sessionId: 'session',
				registerId: 'register',
				movementType: 'void',
				voidedType: 'paid_in',
				amount: '20',
			}),
		})
	);
});

it('does not report an open when its write fails', async () => {
	jest.mocked(actions.openSession).mockRejectedValueOnce(new Error('disk'));
	const result = await settled();
	await expect(
		result.current.actions.openSession({ expectedFloat: null, countedFloat: '100' })
	).rejects.toThrow('disk');
	expect(logger.info).not.toHaveBeenCalled();
});

it('records a no-sale without claiming cash moved', async () => {
	jest.mocked(actions.requireOpenSession).mockResolvedValue('session');
	jest
		.mocked(actions.recordMovement)
		.mockResolvedValue({ ...movement, type: 'no_sale', amount: '0' } as never);
	const result = await settled();
	await expect(
		result.current.actions.recordMovement({ type: 'no_sale', amount: '0', reason: '' })
	).resolves.toMatchObject({ type: 'no_sale' });
	expect(logger.info).not.toHaveBeenCalledWith(
		expect.any(String),
		expect.objectContaining({
			context: expect.objectContaining({ type: 'register.movement-recorded' }),
		})
	);
	// ...but the cashier's action is still on the audit, drawer hardware or not.
	expect(logger.info).toHaveBeenCalledWith(
		'Register no-sale recorded',
		expect.objectContaining({
			actor: expect.objectContaining({ id: expect.any(String) }),
			context: expect.objectContaining({
				type: 'register.no-sale-recorded',
				movementId: movement.id,
			}),
		})
	);
});

function refundHit(amount = '20', stamp = 'session'): Hit {
	return {
		record: {
			uuid: 'refund:20',
			local: { dirty: true },
			payload: {
				id: 20,
				parent_id: 1,
				date_created_gmt: '2026-09-15T10:00:00',
				amount,
				meta_data: [{ key: '_wcpos_session', value: stamp }],
			},
		},
	};
}
function parentHit(
	saleSession = 'old-session',
	allocated = true,
	modified = '2026-09-01',
	payment = {}
): Hit {
	return {
		record: {
			uuid: 'parent',
			local: { dirty: false },
			payload: {
				id: 1,
				status: 'completed',
				date_modified_gmt: modified,
				date_created_gmt: modified,
				meta_data: [
					{
						key: '_wcpos_payments',
						value: {
							schema: 1,
							payments: [
								{
									id: 'card',
									created_at_gmt: modified,
									updated_at_gmt: modified,
									session_id: saleSession,
									kind: 'card',
									method_id: 'stripe',
									status: 'captured',
									amount: '100',
									refunded_amount: allocated ? '20' : '0',
									refunds: allocated ? [{ id: 20, amount: '20', status: 'succeeded' }] : [],
									...payment,
								},
							],
						},
					},
				],
			},
		},
	};
}

// Remove the refund subscription or pending delta: live edits stay hidden behind server_expected.
it('keeps the initial empty snapshot, then recomputes inserts, updates and deletion and permits server re-anchoring', async () => {
	entries = [];
	const result = await settled();
	expect(result.current.expected).toEqual({ cash: '100' });
	await act(async () => {
		mockRefunds.next([refundHit()]);
	});
	await waitFor(() => expect(result.current.expected).toEqual({ cash: '80.0000' }));
	expect(active[0].server_expected).toEqual({ cash: '100' });
	await act(async () => {
		mockRefunds.next([refundHit('30')]);
	});
	await waitFor(() => expect(result.current.expected).toEqual({ cash: '70.0000' }));
	await act(async () => {
		mockRefunds.next([]);
	});
	await waitFor(() => expect(result.current.expected).toEqual({ cash: '100' }));
	await act(async () => {
		active = [{ ...active[0], server_expected: { cash: '99' } }];
		mockSessionChanges.next();
	});
	await waitFor(() => expect(result.current.expected).toEqual({ cash: '99' }));
});

// Remove parent lookup/merge: an old-session card refund becomes cash and later allocations never arrive.
it('observes old held parents and later allocations without importing their sales count', async () => {
	entries = [];
	mockRefunds.next([refundHit()]);
	const result = await settled();
	await waitFor(() => expect(result.current.expected).toEqual({ cash: '80.0000' }));
	await act(async () => {
		mockOrders.next([parentHit()]);
	});
	await waitFor(() => expect(result.current.expected).toEqual({ cash: '100', stripe: '-20.0000' }));
	expect(result.current.salesCount).toBe(0);
});

// Remove referenced-refund query: A retains its aggregate refund despite the record being stamped to B.
it('loads another session stamp referenced by this session payment allocations', async () => {
	entries = [];
	active = [{ ...active[0], server_expected: null, server_sales_count: null }];
	mockOrders.next([parentHit('session', true, '2026-09-15')]);
	mockRefunds.next([refundHit('20', 'B')]);
	const result = await settled();
	await waitFor(() =>
		expect(result.current.expected).toEqual({ cash: '100.0000', stripe: '100.0000' })
	);
	expect(result.current.salesCount).toBe(1);
});

// Drop uuid deduplication: a parent returned by both reads doubles the captured sale and allocation.
it('deduplicates parents also returned by the recent sales query', async () => {
	entries = [];
	active = [{ ...active[0], server_expected: null, server_sales_count: null }];
	mockOrders.next([parentHit('session', true, '2026-09-15')]);
	mockRefunds.next([refundHit()]);
	const result = await settled();
	await waitFor(() =>
		expect(result.current.expected).toEqual({ cash: '100.0000', stripe: '80.0000' })
	);
	expect(result.current.salesCount).toBe(1);
});

// Refund observation must not write or discard the shared server baseline.
it('keeps the baseline without attempting anchor patches', async () => {
	entries = [];
	const patch = jest.fn().mockRejectedValue(new Error('anchor patch failed'));
	active = [
		{ ...active[0], incrementalPatch: patch, server_expected_at: '2026-09-17T00:00:00.000Z' },
	];
	mockOrders.next([parentHit('session', false, '2026-09-15')]);
	await settled();
	await act(async () => mockOrders.next([parentHit('session', true, '2026-09-15')]));
	expect(patch).not.toHaveBeenCalled();
	await act(async () => mockOrders.next([parentHit('session', true, '2026-09-16')]));
	expect(patch).not.toHaveBeenCalled();
});

// Revert: stop passing useStoreDay().today() to the create action.
it('passes the store opening day across the session writer boundary', async () => {
	jest.useFakeTimers().setSystemTime(new Date('2026-09-17T01:00:00Z'));
	try {
		jest
			.mocked(actions.openSession)
			.mockResolvedValueOnce({ id: 'session', register_id: 'register' } as never);
		const { result } = renderHook(() => useRegisterSession());
		await result.current.actions.openSession({ expectedFloat: null, countedFloat: '100' });
		expect(actions.openSession).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ businessDay: { year: 2026, month: 9, day: 16 } })
		);
	} finally {
		jest.useRealTimers();
	}
});

describe('overdue', () => {
	// Noon on the store's clock (the mocked store is in Los Angeles), so the close times below
	// sit either side of it whatever the runner's zone; the session opened at 09:00 that day.
	const noon = new TZDate(2026, 9, 13, 12, 0, 'America/Los_Angeles');

	function rendered() {
		const counter = { renders: 0, overdueWithSession: [] as boolean[] };
		const view = renderHook(() => {
			counter.renders += 1;
			const value = useRegisterSession();
			if (value.session) counter.overdueWithSession.push(value.overdue);
			return value;
		});
		return { ...view, counter };
	}

	async function settle(result: { current: ReturnType<typeof useRegisterSession> }) {
		await waitFor(() => expect(result.current.loaded).toBe(true));
		await act(async () => {
			await jest.advanceTimersByTimeAsync(0);
		});
	}

	// One act per minute: a single act over many minutes batches every tick into one render.
	async function advanceMinutes(minutes: number) {
		for (let minute = 0; minute < minutes; minute += 1) {
			await act(async () => {
				await jest.advanceTimersByTimeAsync(60_000);
			});
		}
	}

	beforeEach(() => {
		jest.useFakeTimers();
		jest.setSystemTime(noon);
		active = [{ ...active[0], opened_at_gmt: '2026-10-13T16:00:00.000Z' }];
	});
	afterEach(() => {
		jest.useRealTimers();
	});

	it.each(['17:30', undefined])('exposes the store close time %s', async (closeTime) => {
		const previous = mockCloseTime;
		try {
			mockCloseTime = closeTime;
			const { result } = rendered();
			await settle(result);
			expect(result.current.closeTime).toBe(closeTime);
		} finally {
			mockCloseTime = previous;
		}
	});

	it('never re-renders from the clock when the store has no close time', async () => {
		const { result, counter } = rendered();
		await settle(result);
		const settledRenders = counter.renders;
		await advanceMinutes(10);
		// Put `timer(0, 60_000)` back in the data stream and this counts ten more.
		expect(counter.renders).toBe(settledRenders);
		// Catches a store with no close time reading as overdue.
		expect(result.current.overdue).toBe(false);
	});

	it('is overdue on the first settled render of an open session past close', async () => {
		mockCloseTime = '11:00';
		const { result, counter } = rendered();
		await settle(result);
		// Catches a verdict that waits for the clock's first tick: every render with the session is overdue.
		expect(counter.overdueWithSession.length).toBeGreaterThan(0);
		expect(counter.overdueWithSession.every(Boolean)).toBe(true);
	});

	it('is not overdue past close while counting', async () => {
		mockCloseTime = '11:00';
		active = [{ ...active[0], status: 'counting' }];
		const { result } = rendered();
		await settle(result);
		expect(result.current.session?.status).toBe('counting');
		// Catches dropping `session.status === 'open'` from the verdict.
		expect(result.current.overdue).toBe(false);
	});

	it('is not overdue past close with no session', async () => {
		mockCloseTime = '11:00';
		active = [];
		const { result } = rendered();
		await settle(result);
		expect(result.current.session).toBeNull();
		// Catches dropping `!!session` from the verdict.
		expect(result.current.overdue).toBe(false);
	});

	it('flips to overdue once, with one render, when the clock passes close', async () => {
		mockCloseTime = '12:05';
		const { result, counter } = rendered();
		await settle(result);
		// Catches a close time ahead of now reading as past.
		expect(result.current.overdue).toBe(false);
		const settledRenders = counter.renders;
		await advanceMinutes(30);
		// Catches the flip never re-rendering (no clock at all) ...
		expect(result.current.overdue).toBe(true);
		// ... and a per-minute render (a clock without distinctUntilChanged): one flip, one render.
		expect(counter.renders).toBe(settledRenders + 1);
	});

	it('follows a close time changed mid-session, on the render that carries it', async () => {
		mockCloseTime = '13:00';
		const { result, counter, rerender } = rendered();
		await settle(result);
		// Catches a close time an hour ahead reading as past.
		expect(result.current.overdue).toBe(false);
		mockCloseTime = '11:00';
		rerender();
		// Read the verdict from the stream's state instead of fresh in render and this frame shows the old close time's verdict.
		expect(result.current.overdue).toBe(true);
		mockCloseTime = '12:10';
		rerender();
		// Catches the same stale-state frame in the other direction: a close time moved ahead still reads overdue.
		expect(result.current.overdue).toBe(false);
		await act(async () => {
			await jest.advanceTimersByTimeAsync(0);
		});
		const settledRenders = counter.renders;
		await advanceMinutes(30);
		// Key `pastClose$` on [] instead of [closeTime] and the 13:00 stream never flips inside this window.
		expect(result.current.overdue).toBe(true);
		// Catches the replacement stream re-rendering per minute rather than once at its flip.
		expect(counter.renders).toBe(settledRenders + 1);
	});
});

describe('isPastClose', () => {
	const la = 'America/Los_Angeles';
	const at = (zone: string, ...parts: [number, number, number, number, number]) =>
		new TZDate(...parts, zone);
	// A TZDate prints its own offset; the session row carries GMT without the `Z`.
	const gmt = (date: Date) => new Date(date.getTime()).toISOString().replace('.000Z', '');
	afterEach(() => {
		jest.useRealTimers();
	});
	const pastAt = (now: Date, close: string | null, opened: Date, zone: string) => {
		jest.useFakeTimers().setSystemTime(now);
		return isPastClose(close, gmt(opened), zone);
	};

	it('is not past for a session opened after tonight’s close: it is due at tomorrow’s', () => {
		// Catches measuring against today's close: 22:00 is behind 23:30 on the same day.
		expect(pastAt(at(la, 2026, 9, 13, 23, 30), '22:00', at(la, 2026, 9, 13, 23, 0), la)).toBe(
			false
		);
		expect(pastAt(at(la, 2026, 9, 14, 22, 1), '22:00', at(la, 2026, 9, 13, 23, 0), la)).toBe(true);
	});

	it('stays overdue past midnight for a session left open from yesterday', () => {
		// Catches measuring against today's close: 17:00 today is still ahead of 08:00.
		expect(pastAt(at(la, 2026, 9, 13, 8, 0), '17:00', at(la, 2026, 9, 12, 9, 0), la)).toBe(true);
	});

	it('reads the close on the store’s clock, not the device’s', () => {
		const tokyo = 'Asia/Tokyo';
		const opened = at(tokyo, 2026, 9, 13, 9, 0);
		// 17:00 in Tokyo is 08:00 GMT, whatever zone the runner is in.
		expect(pastAt(new Date('2026-10-13T07:59:00Z'), '17:00', opened, tokyo)).toBe(false);
		expect(pastAt(new Date('2026-10-13T08:01:00Z'), '17:00', opened, tokyo)).toBe(true);
	});

	it('finds the next day’s close across a DST change', () => {
		// Opened 18:00 PDT on 31 October; the clocks go back overnight, so the next 17:00 is PST,
		// 01:00 GMT on 2 November. A close taken as 24 hours after the 31st's would fall at 00:00.
		const opened = at(la, 2026, 9, 31, 18, 0);
		expect(pastAt(new Date('2026-11-02T00:30:00Z'), '17:00', opened, la)).toBe(false);
		expect(pastAt(new Date('2026-11-02T01:01:00Z'), '17:00', opened, la)).toBe(true);
	});

	it('is never past with no or an unreadable close or open time', () => {
		const opened = at(la, 2026, 9, 12, 9, 0);
		const now = at(la, 2026, 9, 13, 12, 0);
		expect(pastAt(now, null, opened, la)).toBe(false);
		expect(pastAt(now, 'late', opened, la)).toBe(false);
		jest.useFakeTimers().setSystemTime(now);
		expect(isPastClose('11:00', null, la)).toBe(false);
	});
});

it.each([true, false])('adds only pending sales with server baseline %s', async (baseline) => {
	entries = [];
	active = [
		{
			...active[0],
			counted_float: '0',
			server_expected: baseline ? { cash: '100' } : null,
			server_sales_count: baseline ? 5 : null,
		},
	];
	mockOrders.next(
		[
			['local', '10', true],
			['synced', '50', false],
		].map(([id, amount, pending]) => {
			const hit = parentHit('session', false, pending ? '2026-09-15T10:00:00' : '2026-09-15', {
				id,
				amount,
				kind: 'cash',
				method_id: 'cash',
			});
			hit.record.uuid = String(id);
			hit.record.local.pendingMutationIds = pending ? ['write'] : [];
			return hit;
		})
	);
	const result = await settled();
	expect(result.current.expected.cash).toBe(baseline ? '110.0000' : '60.0000');
	expect(result.current.salesCount).toBe(baseline ? 6 : 2);
});

it('keeps acknowledged sales, refunds and movements until baseline refresh', async () => {
	active = [{ ...active[0], server_expected_at: '2026-09-15T10:00:00.000Z' }];
	mockOrders.next([parentHit('session', false, '2026-09-15T10:00:01')]);
	const refund = refundHit();
	refund.record.local.dirty = false;
	refund.record.payload.date_created_gmt = '2026-09-15T10:00:01';
	mockRefunds.next([refund]);
	entries = [
		{
			...movement,
			amount: '30',
			sync_status: 'synced',
		},
	];
	const result = await settled();
	const expected = { cash: '110.0000', stripe: '100.0000' };
	expect(result.current.expected).toEqual(expected);
	expect(result.current.salesCount).toBe(1);
	await act(async () => {
		Object.assign(active[0], {
			server_expected: expected,
			server_sales_count: 1,
			server_expected_at: '2026-09-15T10:00:02.000Z',
			server_movement_ids: [movement.id],
		});
		mockSessionChanges.next();
	});
	expect(result.current.expected).toEqual(expected);
	expect(result.current.salesCount).toBe(1);
});

it('derives locally when figures have no snapshot boundary', async () => {
	active = [
		{
			...active[0],
			server_expected: { cash: '999' },
			server_sales_count: 99,
			server_expected_at: null,
		},
	];
	const result = await settled();
	expect(result.current.expected.cash).toBe('120.0000');
	expect(result.current.salesCount).toBe(0);
});

it.each([
	['captured', false],
	['voided', false],
	['captured', true],
	['voided', true],
])('preserves baseline ledger rows on a dirty order (%s, ids %s)', async (status, withIds) => {
	if (withIds) active = [{ ...active[0], server_ledger_row_ids: ['card'] }];
	entries = [];
	const hit = parentHit('session', false, '2026-09-15T10:00:00', {
		kind: 'cash',
		method_id: 'cash',
		amount: '60',
		status,
		created_at_gmt: '2026-09-15T08:00:00',
		updated_at_gmt: '2026-09-15T10:00:00',
	});
	hit.record.local.dirty = true;
	hit.record.payload.date_created_gmt = '2026-09-15T08:00:00';
	const meta = hit.record.payload.meta_data as { value: { payments: Row[] } }[];
	meta[0].value.payments.push({
		...meta[0].value.payments[0],
		id: 'new',
		amount: '10',
		status: 'captured',
		created_at_gmt: '2026-09-15T10:00:00',
	});
	mockOrders.next([hit]);
	const result = await settled();
	expect(mockRequestRefresh).toHaveBeenCalledWith({
		storeDB: mockStoreSession.storeDB,
		registerId: 'register',
	});
	expect(result.current.expected.cash).toBe('110.0000');
	expect(result.current.salesCount).toBe(0);
	await act(async () => {
		Object.assign(active[0], {
			server_expected: { cash: '70' },
			server_expected_at: '2026-09-15T11:00:00.000Z',
			server_ledger_row_ids: withIds ? ['card', 'new'] : null,
		});
		mockSessionChanges.next();
	});
	expect(result.current.expected.cash).toBe('70');
	expect(mockRequestRefresh).toHaveBeenCalledTimes(1);
});

it.each([null, 1])(
	'counts only orders absent from the snapshot (remoteId %s)',
	async (remoteId) => {
		const hit = parentHit('session', false, '2026-09-15T10:00:00');
		hit.record.remoteId = remoteId;
		hit.record.local.dirty = true;
		hit.record.payload.date_created_gmt = '2026-09-15T08:00:00';
		mockOrders.next([hit]);
		const result = await settled();
		expect(result.current.salesCount).toBe(remoteId === null ? 1 : 0);
	}
);

it.each([
	[[1], '2026-09-15T10:00:00', 5],
	[[], '2026-09-15T09:00:00', 6],
	[[], '2026-09-15T08:00:00', 6],
	[undefined, '2026-09-15T10:00:00', 6],
	[null, '2026-09-15T08:00:00', 5],
] as const)(
	'counts sales by snapshot order ids %j at %s',
	async (ids, createdAt, expectedCount) => {
		entries = [];
		active = [{ ...active[0], server_order_ids: ids, server_sales_count: 5 }];
		const hit = parentHit('session', false, createdAt);
		hit.record.remoteId = 1;
		mockOrders.next([hit]);
		const result = await settled();
		expect(result.current.salesCount).toBe(expectedCount);
	}
);

it.each([
	[['card'], '2026-09-15T10:00:00', '100'],
	[[], '2026-09-15T09:00:00', '110.0000'],
	[[], '2026-09-15T08:00:00', '110.0000'],
	[undefined, '2026-09-15T10:00:00', '110.0000'],
	[null, '2026-09-15T08:00:00', '100'],
] as const)('uses snapshot ledger ids %j at %s for display', async (ids, createdAt, cash) => {
	entries = [];
	active = [{ ...active[0], server_ledger_row_ids: ids }];
	mockOrders.next([
		parentHit('session', false, createdAt, {
			kind: 'cash',
			method_id: 'cash',
			amount: '10',
		}),
	]);
	const result = await settled();
	expect(result.current.expected.cash).toBe(cash);
});

it.each([
	[[], '2026-09-15T09:00:00', '80.0000'],
	[[20], '2026-09-15T10:00:00', '100'],
	[null, '2026-09-15T10:00:00', '80.0000'],
	[null, '2026-09-15T08:00:00', '100'],
] as const)('uses snapshot refund ids %j at %s for display', async (ids, createdAt, cash) => {
	entries = [];
	active = [{ ...active[0], server_refund_ids: ids }];
	const refund = refundHit();
	refund.record.payload.date_created_gmt = createdAt;
	mockOrders.next([parentHit('old-session', false)]);
	mockRefunds.next([refund]);
	const result = await settled();
	expect(result.current.expected.cash).toBe(cash);
});

it.each([
	[[], undefined, '-20.0000'],
	[[20], undefined, undefined],
	[null, undefined, '-20.0000'],
	[null, '2026-09-15T10:00:00', '-20.0000'],
	[null, '2026-09-15T08:00:00', undefined],
] as const)('accounts for allocation-only refund ids %j at %s', async (ids, at, stripe) => {
	entries = [];
	active = [{ ...active[0], server_refund_ids: ids, server_ledger_row_ids: ['card'] }];
	mockOrders.next([
		parentHit('session', true, '2026-09-15', {
			refunds: [{ id: 20, amount: '20', status: 'succeeded', created_at_gmt: at }],
		}),
	]);
	const result = await settled();
	expect(result.current.expected.stripe).toBe(stripe);
});

it.each([
	['ledger', '2026-09-15T08:00:01', 1],
	['refund', '2026-09-15T08:00:01', 1],
	['ledger', '2026-09-15T10:00:00', 0],
	['refund', '2026-09-15T10:00:00', 0],
] as const)(
	'refreshes edited %s version %s, not snapshot time',
	async (kind, updated, requests) => {
		entries = [];
		const version = requests ? '2026-09-15T08:00:00' : updated;
		active = [
			{
				...active[0],
				server_ledger_row_ids: ['card'],
				server_refund_ids: [20],
				server_ledger_rows: [{ id: 'card', updated_at_gmt: version, status: 'captured' }],
				server_refunds: [{ id: 20, updated_at_gmt: version }],
			},
		];
		mockOrders.next([parentHit('session', false, kind === 'ledger' ? updated : version)]);
		const refund = refundHit('30');
		refund.record.payload.date_created_gmt = '2026-09-15T08:00:00';
		refund.record.payload.date_modified_gmt = kind === 'refund' ? updated : version;
		mockRefunds.next([refund]);
		const result = await settled();
		expect(result.current.expected.cash).toBe('100');
		expect(mockRequestRefresh).toHaveBeenCalledTimes(requests);
	}
);

it.each([
	['before-tip', 1],
	['after-tip', 0],
	[undefined, 0],
] as const)(
	'compares opaque ledger version %s at the same timestamp',
	async (version, requests) => {
		entries = [];
		const updated = '2026-09-15T08:00:00';
		active = [
			{
				...active[0],
				server_ledger_row_ids: ['card'],
				server_ledger_rows: [{ id: 'card', status: 'captured', updated_at_gmt: updated, version }],
			},
		];
		mockOrders.next([
			parentHit('session', false, updated, { amount: '110', version: 'after-tip' }),
		]);
		const result = await settled();
		expect(result.current.expected).toEqual({ cash: '100' });
		expect(mockRequestRefresh).toHaveBeenCalledTimes(requests);
	}
);

// ADR 0040 D6: only a captured leg ever counted, so failing or voiding a captured leg debits it
// exactly once, and failing or voiding an authorized leg changes nothing.
it.each([
	['cash', 'captured', 'voided', '50.0000', '50'],
	['cash', 'authorized', 'failed', '100', '100'],
	['cheque', 'authorized', 'voided', '100', '100'],
	['cheque', 'captured', 'failed', '50.0000', '50'],
])(
	'a snapshotted %s %s leg changed offline to %s leaves the till expecting %s',
	async (method, before, status, tillExpected, serverExpected) => {
		entries = [];
		const snapshot = { id: 'card', updated_at_gmt: '2026-09-15T08:00:00', status: before };
		active = [
			{
				...active[0],
				server_expected: { [method]: '100' },
				server_ledger_row_ids: ['card'],
				server_ledger_rows: [snapshot],
			},
		];
		const hit = parentHit('session', false, '2026-09-15T10:00:00', {
			kind: method === 'cash' ? 'cash' : 'manual',
			method_id: method,
			amount: '50',
			status,
			created_at_gmt: snapshot.updated_at_gmt,
		});
		hit.record.local.dirty = true;
		mockOrders.next([hit]);
		const result = await settled();
		expect(result.current.expected).toEqual({ [method]: tillExpected });
		expect(mockRequestRefresh).toHaveBeenCalledTimes(1);
		await act(async () => {
			Object.assign(active[0], {
				server_expected: { [method]: serverExpected },
				server_expected_at: '2026-09-15T11:00:00',
				server_ledger_rows: [{ ...snapshot, status, updated_at_gmt: '2026-09-15T10:00:00' }],
			});
			mockSessionChanges.next();
		});
		expect(result.current.expected).toEqual({ [method]: serverExpected });
		expect(mockRequestRefresh).toHaveBeenCalledTimes(1);
	}
);

it.each(['startCounting', 'backToSelling', 'closeSession'] as const)(
	'%s rejects with the domain error when the session is missing',
	async (action) => {
		active = [{ ...session, sync_status: 'failed' }];
		const { result } = renderHook(() => useRegisterSession());
		await act(async () => {});
		await expect(
			result.current.actions[action]({ counted: { cash: '100' } })
		).rejects.toBeInstanceOf(actions.RegisterSessionRequiredError);
		mockHasSessions = false;
		const missing = renderHook(() => useRegisterSession());
		await expect(
			missing.result.current.actions[action]({ counted: { cash: '100' } })
		).rejects.toBeInstanceOf(actions.RegisterSessionRequiredError);
		expect(actions.beginCount).not.toHaveBeenCalled();
		expect(actions.abandonCount).not.toHaveBeenCalled();
		expect(actions.closeRegister).not.toHaveBeenCalled();
	}
);

// Removing any one of the three guard keys exposes the outgoing drawer during this render.
it.each(['store', 'register', 'generation'] as const)(
	'hides stale session data during a %s switch',
	async (scope) => {
		const previousStore = mockStoreSession.storeDB;
		const previousRegister = mockBinding.registerId;
		const renders: ReturnType<typeof useRegisterSession>[] = [];
		const view = renderHook(() => {
			const value = useRegisterSession();
			renders.push(value);
			return value;
		});
		await waitFor(() => expect(view.result.current.session?.id).toBe('session'));
		renders.length = 0;
		try {
			if (scope === 'store') mockStoreSession.storeDB = {};
			if (scope === 'register') mockBinding.registerId = 'other';
			if (scope === 'generation') mockGeneration = {};
			view.rerender();
			expect(renders[0].session).toBeNull();
			expect(renders[0].loaded).toBe(false);
			await expect(renders[0].actions.startCounting()).rejects.toBeInstanceOf(
				actions.RegisterSessionRequiredError
			);
		} finally {
			view.unmount();
			mockStoreSession.storeDB = previousStore;
			mockBinding.registerId = previousRegister;
		}
	}
);

// The count's own moves (status, live copy, mark, fact) are query's: count.test.ts.
it('records the live session on the device as the session opens and closes; the count moves through the commands', async () => {
	const row = { ...session, opened_by: 7, expected_float: '90', business_day: '2026-10-28' };
	jest.mocked(actions.openSession).mockResolvedValue(row as never);
	jest.mocked(actions.beginCount).mockResolvedValue({ ...row, status: 'counting' } as never);
	jest.mocked(actions.abandonCount).mockResolvedValue(row as never);
	jest
		.mocked(actions.closeRegister)
		.mockResolvedValue({ closure: { id: 'closure' }, kept: null } as never);
	const result = await settled();
	await act(() => result.current.actions.openSession({ expectedFloat: '90', countedFloat: '100' }));
	expect(actions.recordLiveSession).toHaveBeenLastCalledWith(
		mockStoreSession.userDB,
		'site',
		'register',
		{
			session_id: 'session',
			status: 'open',
			opened_at_gmt: session.opened_at_gmt,
			opened_by: { id: 7, name: 'Pat' },
			acknowledged: false,
			expected_float: '90',
			counted_float: '100',
			business_day: '2026-10-28',
		}
	);
	const ctx = {
		storeDB: mockStoreSession.storeDB,
		userDB: mockStoreSession.userDB,
		siteUuid: 'site',
		actor: { id: '7', name: 'Pat' },
	};
	await act(() => result.current.actions.startCounting());
	expect(actions.beginCount).toHaveBeenCalledWith(ctx, 'session');
	await act(() => result.current.actions.backToSelling());
	expect(actions.abandonCount).toHaveBeenCalledWith(ctx, 'session');
	await act(() => result.current.actions.closeSession({ counted: { cash: '100' } }));
	expect(actions.closeRegister).toHaveBeenCalledWith(expect.objectContaining(ctx), 'session', {
		counted: { cash: '100' },
	});
});

it.each(['synced', 'pending'])(
	"refuses to start counting while a seeded session's figures are pending (%s)",
	async (sync_status) => {
		addRxPlugin(RxDBLocalDocumentsPlugin);
		const userDB: UserDatabase = await createRxDatabase({
			name: `figures${Math.random().toString(36).slice(2)}`,
			storage: getRxStorageMemory(),
			localDocuments: true,
			multiInstance: false,
		});
		const previousUserDB = mockStoreSession.userDB;
		const previousStoreDB = mockStoreSession.storeDB;
		const storeDB = { name: 'seeded-store' };
		mockStoreSession.userDB = userDB;
		mockStoreSession.storeDB = storeDB;
		try {
			await remintRegister(userDB);
			await recordLiveSession(userDB, 'site', 'register', {
				session_id: 'session',
				status: 'open',
				opened_at_gmt: session.opened_at_gmt,
				opened_by: { id: 7, name: 'Cached Pat' },
				acknowledged: sync_status === 'synced',
				expected_float: '100',
				counted_float: '100',
				business_day: '2026-10-28',
			});
			active = [{ ...active[0], server_expected_at: null, sync_status }];
			const result = await settled();
			expect(result.current).toHaveProperty('figuresPending', false);
			await act(() => markSeededIn(userDB, 'site', 'register', 'another-store'));
			expect(result.current).toHaveProperty('figuresPending', false);
			await act(() => markSeededIn(userDB, 'site', 'register', storeDB.name));
			await waitFor(() => expect(result.current).toHaveProperty('figuresPending', true));
			await expect(result.current.actions.startCounting()).rejects.toThrow(
				'register_figures_pending'
			);
			expect(actions.beginCount).not.toHaveBeenCalled();
			await expect(
				result.current.actions.closeSession({ counted: { cash: '100' } })
			).rejects.toThrow('register_figures_pending');
			expect(actions.closeRegister).not.toHaveBeenCalled();
			await act(async () => {
				active = [{ ...active[0], server_expected_at: session.server_expected_at }];
				mockSessionChanges.next();
			});
			await waitFor(() => expect(result.current).toHaveProperty('figuresPending', false));
			jest
				.mocked(actions.beginCount)
				.mockResolvedValue({ ...session, status: 'counting' } as never);
			await act(() => result.current.actions.startCounting());
			expect(actions.beginCount).toHaveBeenCalledWith(
				expect.objectContaining({ storeDB, userDB }),
				'session'
			);
			await act(async () => {
				active = [{ ...active[0], server_expected_at: null }];
				mockSessionChanges.next();
			});
			await waitFor(() => expect(result.current).toHaveProperty('figuresPending', true));
			await act(() => recordLiveSession(userDB, 'site', 'register', null));
			await waitFor(() => expect(result.current).toHaveProperty('figuresPending', false));
		} finally {
			mockStoreSession.userDB = previousUserDB;
			mockStoreSession.storeDB = previousStoreDB;
			await userDB.remove();
		}
	}
);

it('reports counting on this device from the cached mark', async () => {
	active = [{ ...active[0], status: 'counting' }];
	addRxPlugin(RxDBLocalDocumentsPlugin);
	const userDB: UserDatabase = await createRxDatabase({
		name: `counting${Math.random().toString(36).slice(2)}`,
		storage: getRxStorageMemory(),
		localDocuments: true,
		multiInstance: false,
	});
	const previous = mockStoreSession.userDB;
	mockStoreSession.userDB = userDB;
	try {
		await remintRegister(userDB);
		await recordLiveSession(userDB, 'site', 'register', {
			session_id: 'session',
			status: 'counting',
			opened_at_gmt: session.opened_at_gmt,
			opened_by: { id: 7, name: 'Pat' },
			acknowledged: true,
			expected_float: '100',
			counted_float: '100',
			business_day: null,
		});
		await markCountingHere(userDB, 'site', 'register', true);
		const result = await settled();
		expect(result.current.countingHere).toBe(true);
		expect(result.current.state.kind).toBe('own-count');
		await act(() => markCountingHere(userDB, 'site', 'register', false));
		await waitFor(() => expect(result.current.countingHere).toBe(false));
		expect(result.current.state.kind).toBe('counting-elsewhere');
	} finally {
		mockStoreSession.userDB = previous;
		await userDB.remove();
	}
});

// Dropping either the device mark or the server identity mislabels another till's count.
it.each([
	[undefined, null],
	[null, null],
	[8, { id: 8, name: 'Alex', at: '2026-10-29T17:00:00Z' }],
	[99, { id: 99, name: null, at: '2026-10-29T17:00:00Z' }],
])('names the counter only when the plugin supplied %s', async (counting_by, want) => {
	const previous = active;
	try {
		active = [
			{
				...active[0],
				status: 'counting',
				counting_by,
				counting_started_at_gmt: '2026-10-29T17:00:00Z',
			},
		];
		const result = await settled();
		await waitFor(() => expect(result.current.countingBy).toEqual(want));
	} finally {
		active = previous;
	}
});

it('does not name a counter while selling', async () => {
	const result = await settled();
	expect(result.current.countingBy).toBeNull();
	expect(result.current.state.kind).toBe('open');
});

it.each(['elsewhere', 'here', 'no-marker', 'no-closure', 'different-session', 'own-recreated'])(
	'identifies a close %s from the closed-elsewhere marker',
	async (kind) => {
		addRxPlugin(RxDBLocalDocumentsPlugin);
		const userDB: UserDatabase = await createRxDatabase({
			name: `closedwhere${Math.random().toString(36).slice(2)}`,
			storage: getRxStorageMemory(),
			localDocuments: true,
			multiInstance: false,
		});
		const previous = mockStoreSession.userDB,
			previousActive = active,
			previousClosures = closureRows;
		mockStoreSession.userDB = userDB;
		try {
			await remintRegister(userDB);
			await recordLiveSession(userDB, 'site', 'register', {
				session_id: kind === 'different-session' ? 'other' : 'session',
				status: 'counting',
				opened_at_gmt: session.opened_at_gmt,
				opened_by: null,
				acknowledged: true,
				expected_float: null,
				counted_float: null,
				business_day: null,
			});
			if (kind === 'here' || kind === 'own-recreated')
				await markCountingHere(userDB, 'site', 'register', true);
			// A remote refresh clears live; our own close clears it with counting_here still set.
			if (kind !== 'no-marker') await recordLiveSession(userDB, 'site', 'register', null);
			if (kind === 'own-recreated') {
				// F46: this device closed it; the server's stale "open" listing re-creates live unmarked.
				await recordLiveSession(userDB, 'site', 'register', {
					session_id: 'session',
					status: 'open',
					opened_at_gmt: session.opened_at_gmt,
					opened_by: null,
					acknowledged: true,
					expected_float: null,
					counted_float: null,
					business_day: null,
				});
				await recordLiveSession(userDB, 'site', 'register', null);
				closed = [{ ...session, status: 'closed', closure_id: 'session' }];
			}
			active = [];
			closureRows =
				kind === 'no-closure'
					? []
					: [
							{
								id: 'session',
								session_id: 'session',
								closed_by: 8,
								closed_at: '2026-10-29T17:00:00Z',
							},
						];
			const { result, unmount } = renderHook(() => useRegisterSession());
			try {
				await waitFor(() => expect(result.current.loaded).toBe(true));
				expect(result.current.closedElsewhere).toEqual(
					kind === 'elsewhere' ? { by: 8, at: '2026-10-29T17:00:00Z' } : null
				);
			} finally {
				unmount();
			}
		} finally {
			mockStoreSession.userDB = previous;
			active = previousActive;
			closureRows = previousClosures;
			await userDB.remove();
		}
	}
);

// F46: a close is a local write; the bridge sends it at once instead of at its next minute tick.
it.each(['startCounting', 'closeSession'] as const)(
	'%s asks the bridge to send it now, and only once it succeeds',
	async (action) => {
		jest.mocked(actions.beginCount).mockResolvedValue({ ...session, status: 'counting' } as never);
		jest
			.mocked(actions.closeRegister)
			.mockResolvedValue({ closure: { id: 'closure' }, kept: null } as never);
		const result = await settled();
		const run = (): Promise<unknown> =>
			action === 'startCounting'
				? result.current.actions.startCounting()
				: result.current.actions.closeSession({ counted: { cash: '100' } });
		await act(async () => {
			await run();
		});
		expect(mockRequestRefresh).toHaveBeenCalledTimes(1);
		expect(mockRequestRefresh).toHaveBeenCalledWith({
			storeDB: mockStoreSession.storeDB,
			registerId: 'register',
		});
		mockRequestRefresh.mockClear();
		jest
			.mocked(action === 'startCounting' ? actions.beginCount : actions.closeRegister)
			.mockRejectedValueOnce(new Error('disk'));
		await expect(run()).rejects.toThrow('disk');
		expect(mockRequestRefresh).not.toHaveBeenCalled();
	}
);

describe('#2016: a refused close', () => {
	const refused = (patch: Row = {}) => {
		const row: Row = {
			...session,
			status: 'closed',
			closure_id: session.id,
			sync_status: 'failed',
			server_status: 'counting',
			counted: { cash: '105' },
			...patch,
		};
		row.getLatest = () => row;
		return row;
	};
	const reopened = (patch: Row = {}) => {
		const row: Row = {
			...session,
			status: 'counting',
			server_status: 'counting',
			closure_id: null,
			counted: { cash: '105' },
			...patch,
		};
		row.getLatest = () => row;
		return row;
	};
	const closure = (sync_status: string) => ({
		id: session.id,
		session_id: session.id,
		sync_status,
	});
	async function current() {
		const { result } = renderHook(() => useRegisterSession());
		await waitFor(() => expect(result.current.loaded).toBe(true));
		return result;
	}

	it('keeps a refused close with an unaccepted closure current, and says so', async () => {
		active = [];
		closed = [refused()];
		closureRows = [closure('pending')];
		const result = await current();
		expect(result.current.session?.id).toBe(session.id);
		expect(result.current.refusedClose).toBe(true);
	});
	it.each([
		['a pending close', { sync_status: 'pending' }, 'pending'],
		['a close whose closure the store accepted', {}, 'synced'],
		['a close whose closure is already on file', {}, 'superseded'],
	])('is history for %s', async (_, patch, closureStatus) => {
		active = [];
		closed = [refused(patch)];
		closureRows = [closure(closureStatus)];
		const result = await current();
		expect(result.current.session).toBeNull();
		expect(result.current.refusedClose).toBe(false);
	});
	it('reads a session the store reopened at counting as this till’s refused count', async () => {
		active = [reopened()];
		closureRows = [closure('failed')];
		const result = await current();
		expect(result.current.refusedClose).toBe(true);
		expect(result.current.state.kind).toBe('own-count');
	});
	it.each([
		['abandoned', { status: 'open', sync_status: 'pending', pending_status: 'open' }],
		['refused at open', { status: 'open', sync_status: 'failed' }],
	])('reads a session %s with an unaccepted closure as a refused close', async (_, patch) => {
		active = [reopened(patch)];
		closureRows = [closure('pending')];
		const result = await current();
		expect(result.current.session?.id).toBe(session.id);
		expect(result.current.refusedClose).toBe(true);
	});
	it.each([
		['at open with an accepted closure', { status: 'open' }, 'synced'],
		['at open for a refused override', { status: 'open', approval_required: true }, 'pending'],
		['for a refused override', { approval_required: true }, 'pending'],
		['once the store closed it', { server_status: 'closed' }, 'pending'],
		['with an accepted closure', {}, 'synced'],
		['with a closure already on file', {}, 'superseded'],
	])('is not a refused close %s', async (_, patch, closureStatus) => {
		active = [reopened(patch)];
		closureRows = [closure(closureStatus)];
		const result = await current();
		expect(result.current.session?.id).toBe(session.id);
		expect(result.current.refusedClose).toBe(false);
	});
	// Drop the unaccepted test from that clause: a settled session's sales feed the accounting.
	it.each([
		['an unaccepted closure', 'pending', true],
		['a closure the store accepted', 'synced', false],
	])('the accounting follows a failed active session with %s: %s', async (_, cs, followed) => {
		active = [reopened({ status: 'open', sync_status: 'failed' })];
		closureRows = [closure(cs)];
		await current();
		const rows: unknown[] = [];
		jest
			.mocked(reads.observeSessionAccounting)
			.mock.calls.at(-1)![1]
			.subscribe((row) => rows.push(row))
			.unsubscribe();
		expect(rows.at(-1)).toEqual(followed ? expect.objectContaining({ id: session.id }) : undefined);
	});
	it.each(['open', 'counting'])(
		'keeps a refused %s session with an unaccepted closure current until the refresh',
		async (status) => {
			active = [reopened({ status, sync_status: 'failed' })];
			closureRows = [closure('pending')];
			const result = await current();
			expect(result.current.session?.id).toBe(session.id);
		}
	);
	it.each([
		['no closure', []],
		['an accepted closure', [closure('synced')]],
	])('drops a refused active session with %s, as before', async (_, rows) => {
		active = [reopened({ status: 'open', sync_status: 'failed' })];
		closureRows = rows;
		const result = await current();
		expect(result.current.session).toBeNull();
	});
});
