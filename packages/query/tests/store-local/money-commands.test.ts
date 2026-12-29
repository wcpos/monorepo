import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBDevModePlugin } from 'rxdb/plugins/dev-mode';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateZSchemaStorage } from 'rxdb/plugins/validate-z-schema';
import { firstValueFrom } from 'rxjs';

import type { StoreDatabase } from '@wcpos/database';

import {
	observeGateSending,
	observeOrdersAwaitingAnswer,
	observeTenderGate,
	readAwaitingAnswer,
	readJournaledRecordIds,
} from '../../src/store-local';
import {
	type AwaitedCommand,
	CHAIN_RETENTION_MS,
	CLAIM_LEASE_MS,
	claimHeld,
	claimRoute,
	classifyMoneyRoute,
	type CommandState,
	commandState,
	deferEntry,
	dropUnsent,
	isDeferred,
	markSent,
	type MoneyCommandEntry,
	nextClaimExpiry,
	noteUnansweredOffline,
	observeMoneyJournal,
	observeOrderCommands,
	owedResend,
	readMoneyJournal,
	readOrderCommands,
	readOrdersAwaitingAnswer,
	readUnansweredOfflinePayments,
	refuseEntry,
	releaseClaim,
	retireChain,
	retireRoute,
	settleCommand,
} from '../../src/store-local/money-commands';

import type { RxDatabase } from 'rxdb';

// Dev mode allows a second handle on one database name: two tabs on one store database.
addRxPlugin(RxDBDevModePlugin);
addRxPlugin(RxDBLocalDocumentsPlugin);

let name: string;
let handles: RxDatabase[];
const open = async () => {
	const db = await createRxDatabase({
		name,
		storage: wrappedValidateZSchemaStorage({ storage: getRxStorageMemory() }),
		localDocuments: true,
		multiInstance: true,
		ignoreDuplicate: true,
	});
	handles.push(db);
	return db as unknown as StoreDatabase;
};
beforeEach(() => {
	name = `claims${Math.random().toString(36).slice(2)}`;
	handles = [];
});
afterEach(async () => {
	for (const db of handles.reverse()) await db.close();
});

const route = { orderUuid: 'order', kind: 'close', target: null, rowId: null } as const;
const candidate = (id: string): MoneyCommandEntry => ({
	orderUuid: 'order',
	kind: 'close',
	path: 'orders/5/close',
	target: null,
	id,
	body: {},
	approval: { total: '0.00', currency: 'USD' },
	sentAt: null,
	sentRevision: null,
	scope: 'test-scope',
});

// ADR 0040 §1.3: get-or-create and claim happen in ONE write of the shared journal, which the
// store database serialises across every handle on it, so two tabs never mint two commands.
it('two tabs claiming one route at once through two handles create one command; the other is busy', async () => {
	const [tabA, tabB] = [await open(), await open()];
	const claims = await Promise.all([
		claimRoute(tabA, route, 'tab-a', candidate('command-a')),
		claimRoute(tabB, route, 'tab-b', candidate('command-b')),
	]);
	expect(claims.map(({ status }) => status).sort()).toEqual(['busy', 'created']);
	const { entries } = await readOrderCommands(tabA, 'order');
	expect(entries).toHaveLength(1);
	const busy = claims.find(({ status }) => status === 'busy') as { entry: MoneyCommandEntry };
	expect(busy.entry.id).toBe(entries[0].id);
});

it('a lapsed claim frees the route for another tab, and a released claim keeps the entry', async () => {
	const [tabA, tabB] = [await open(), await open()];
	const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
	try {
		await claimRoute(tabA, route, 'tab-a', candidate('command-a'));
		// Still claimed: the other tab is busy, whatever it proposes.
		expect(await claimRoute(tabB, route, 'tab-b', candidate('command-b'))).toMatchObject({
			status: 'busy',
		});
		// The claim lapses with its lease: a crashed tab's unsent command put nothing on the
		// server, so the other tab's command takes its slot (one command, never two).
		now.mockReturnValue(1_000_000 + CLAIM_LEASE_MS);
		const lapsed = await claimRoute(tabB, route, 'tab-b', candidate('command-b'));
		expect(lapsed).toMatchObject({ status: 'created', entry: { claimedBy: 'tab-b' } });
		await releaseClaim(tabB, 'order', 'command-b', 'tab-b');
		expect((await readOrderCommands(tabA, 'order')).entries).toEqual([
			expect.objectContaining({ id: 'command-b', claimedBy: null }),
		]);
	} finally {
		now.mockRestore();
	}
});

// A claim stamped in the future (the clock stepped back after it was written) is not live: it
// would otherwise hold its command for the whole step, and the lapse timer would wait for it.
it('a claim stamped in the future is expired, and schedules no lapse', async () => {
	const tab = await open();
	const now = jest.spyOn(Date, 'now').mockReturnValue(5_000_000);
	try {
		await claimRoute(tab, route, 'tab-a', candidate('command-a'));
		await markSent(tab, 'order', 'command-a', 'sha256:r1', 'tab-a');
		now.mockReturnValue(1_000_000); // the clock stepped back
		const [entry] = (await readOrderCommands(tab, 'order')).entries;
		expect(claimHeld(entry, null)).toBe(false);
		expect(nextClaimExpiry([entry], 'test-scope')).toBeNull();
		expect(await claimRoute(tab, route, 'tab-b', null)).toMatchObject({ status: 'open' });
	} finally {
		now.mockRestore();
	}
});

it('a send is fenced on its claimant, and renews the claim', async () => {
	const tab = await open();
	const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
	try {
		await claimRoute(tab, route, 'tab-a', candidate('command-a'));
		// Another poster may not send a command it does not hold, nor may an unclaimed sender.
		expect(await markSent(tab, 'order', 'command-a', 'sha256:r1', 'tab-b')).toBe(false);
		expect(await markSent(tab, 'order', 'command-a', 'sha256:r1', null)).toBe(false);
		expect(await markSent(tab, 'order', 'missing', 'sha256:r1', 'tab-a')).toBe(false);
		now.mockReturnValue(1_010_000);
		expect(await markSent(tab, 'order', 'command-a', 'sha256:r1', 'tab-a')).toBe(true);
		const [entry] = (await readOrderCommands(tab, 'order')).entries;
		expect(entry).toMatchObject({ sentRevision: 'sha256:r1', claimedAt: 1_010_000 });
		expect(entry.sentAt).not.toBeNull();
		// A sent command is re-opened, never replaced by a new candidate.
		now.mockReturnValue(1_010_000 + CLAIM_LEASE_MS);
		expect(await claimRoute(tab, route, 'tab-b', candidate('command-b'))).toMatchObject({
			status: 'open',
			entry: { id: 'command-a', claimedBy: 'tab-b' },
		});
	} finally {
		now.mockRestore();
	}
});

it('a settle deletes only a held entry and keeps the answer chain after its entries', async () => {
	const tab = await open();
	await claimRoute(tab, route, 'tab-a', candidate('command-a'));
	const chain = { answerRevision: 'sha256:r2', answeredAt: Date.now() };
	await settleCommand(tab, 'order', 'command-a', chain, 'tab-b');
	expect((await readOrderCommands(tab, 'order')).entries).toHaveLength(1);
	await settleCommand(tab, 'order', 'command-a', chain, 'tab-a');
	expect(await readOrderCommands(tab, 'order')).toEqual({ entries: [], chain });
	// A released entry is settled by an unclaimed (null) settler.
	await claimRoute(tab, route, 'tab-a', candidate('command-c'));
	await releaseClaim(tab, 'order', 'command-c', 'tab-a');
	await settleCommand(tab, 'order', 'command-c', undefined, null);
	expect((await readOrderCommands(tab, 'order')).entries).toEqual([]);
});

it('a chain is retired only by the answer that wrote it, and lapses after its retention', async () => {
	const tab = await open();
	const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
	try {
		await settleCommand(tab, 'order', null, { answerRevision: 'r1', answeredAt: 1_000_000 });
		await retireChain(tab, 'order', 999_999);
		expect((await readOrderCommands(tab, 'order')).chain).toMatchObject({ answerRevision: 'r1' });
		await retireChain(tab, 'order', 1_000_000);
		expect(await readMoneyJournal(tab)).toEqual({});

		await settleCommand(tab, 'order', null, { answerRevision: 'r2', answeredAt: 1_000_000 });
		now.mockReturnValue(1_000_001 + CHAIN_RETENTION_MS);
		// Any journal write prunes a lapsed chain, and the order with it once nothing is open.
		await settleCommand(tab, 'other', null);
		expect(await readMoneyJournal(tab)).toEqual({});
	} finally {
		now.mockRestore();
	}
});

it('an unsent entry is dropped unless a live claim holds it; a sent one stays', async () => {
	const tab = await open();
	await claimRoute(tab, route, 'tab-a', candidate('command-a'));
	await dropUnsent(tab, 'order', 'command-a', 'tab-b');
	expect((await readOrderCommands(tab, 'order')).entries).toHaveLength(1);
	await dropUnsent(tab, 'order', 'command-a', 'tab-a');
	expect((await readOrderCommands(tab, 'order')).entries).toEqual([]);

	await claimRoute(tab, route, 'tab-a', candidate('command-b'));
	await markSent(tab, 'order', 'command-b', 'sha256:r1', 'tab-a');
	await dropUnsent(tab, 'order', 'command-b', 'tab-a');
	expect((await readOrderCommands(tab, 'order')).entries).toHaveLength(1);
});

it('retiring a route deletes its command, sent or not, and nothing else', async () => {
	const tab = await open();
	const voidRoute = { orderUuid: 'order', kind: 'void', target: 'payment-1', rowId: null } as const;
	await claimRoute(tab, route, 'tab-a', candidate('command-a'));
	await claimRoute(tab, voidRoute, 'tab-a', {
		...candidate('command-v'),
		kind: 'void',
		target: 'payment-1',
	});
	await markSent(tab, 'order', 'command-v', 'sha256:r1', 'tab-a');
	await retireRoute(tab, 'order', 'void', 'payment-1');
	expect((await readOrderCommands(tab, 'order')).entries).toEqual([
		expect.objectContaining({ id: 'command-a' }),
	]);
});

it('the live reads follow the journal', async () => {
	const tab = await open();
	await claimRoute(tab, route, 'tab-a', candidate('command-a'));
	expect(await firstValueFrom(observeMoneyJournal(tab))).toEqual([
		expect.objectContaining({ id: 'command-a' }),
	]);
	expect(await firstValueFrom(observeOrderCommands(tab, 'order'))).toHaveLength(1);
	expect(await firstValueFrom(observeOrderCommands(tab, 'elsewhere'))).toEqual([]);
});

// ADR 0040 Decided 1 rule 3: an offline record is journaled, never dispatched.
it('deferEntry marks sent with no revision and releases the claim; nextClaimExpiry/observe treat it as unanswered', async () => {
	const tab = await open();
	await claimRoute(tab, route, 'tab-a', candidate('command-a'));
	expect(await deferEntry(tab, 'order', 'command-a', 'tab-b')).toBeNull();
	const deferred = await deferEntry(tab, 'order', 'command-a', 'tab-a');
	expect(deferred).toMatchObject({ sentRevision: null, claimedBy: null, claimedAt: null });
	expect(deferred?.sentAt).toEqual(expect.any(String));
	// Unclaimed and sent: no lapse to wait for, re-sendable now, never dropped as a crash leftover.
	expect(nextClaimExpiry((await readOrderCommands(tab, 'order')).entries, 'test-scope')).toBeNull();
	await dropUnsent(tab, 'order', 'command-a', null);
	expect(await firstValueFrom(observeOrderCommands(tab, 'order'))).toEqual([
		expect.objectContaining({ id: 'command-a', sentAt: deferred?.sentAt, sentRevision: null }),
	]);
	expect(await claimRoute(tab, route, 'tab-b', null)).toMatchObject({ status: 'open' });
});

// C2: the journal derives each entry's state once, and every read is a meaning over it. Every
// row is built only by the real writers. The mark stays `isDeferred` (ADR 0040 Decided 1): a
// deferred record mid-re-send is in flight, then unanswered, and still marked.
describe('the entry state and the reads over it', () => {
	const T = 1_000_000;
	// This journal fixture round-trips only identity and amount, not a complete payment.
	const row = { id: 'row-1', amount: '1.00' } as import('@wcpos/order-math').PaymentRow;
	const recordRoute = { orderUuid: 'order', kind: 'record', target: null, rowId: 'row-1' } as const;
	const record: MoneyCommandEntry = {
		...candidate('row-1'),
		kind: 'record',
		path: 'orders/5/payments',
		body: { payment: row },
	};
	let now: jest.SpyInstance<number, []>;
	beforeEach(() => {
		now = jest.spyOn(Date, 'now').mockReturnValue(T);
	});
	afterEach(() => now.mockRestore());

	type Db = StoreDatabase;
	const created = (db: Db) => claimRoute(db, recordRoute, 'poster', record);
	const deferred = async (db: Db) => {
		await created(db);
		await deferEntry(db, 'order', 'row-1', 'poster');
	};
	const reclaimed = async (db: Db) => {
		await deferred(db);
		await claimRoute(db, recordRoute, 'resender', null);
	};
	const resent = async (db: Db) => {
		await reclaimed(db);
		await markSent(db, 'order', 'row-1', 'sha256:r1', 'resender');
	};
	const released = async (db: Db) => {
		await resent(db);
		await releaseClaim(db, 'order', 'row-1', 'resender');
	};
	const inFlight = (of: 'unsent' | 'deferred' | 'unanswered'): CommandState => ({
		kind: 'in-flight',
		of,
		lapsesAt: T + CLAIM_LEASE_MS,
	});
	const awaitedRecord: AwaitedCommand[] = [{ kind: 'record', row }];

	it('M1: both order reads count sent and deferred commands until they settle', async () => {
		const db = await open();
		const awaiting = observeOrdersAwaitingAnswer(db);
		const check = async (expected: string | null) => {
			expect(await readOrdersAwaitingAnswer(db)).toEqual(
				expected !== null
					? [
							{
								id: expected,
								entry: (await readOrderCommands(db, 'order')).entries[0],
								orderUuid: 'order',
								sessionId: null,
							},
						]
					: []
			);
			expect(await firstValueFrom(awaiting)).toEqual(
				new Map(expected !== null ? [['order', 'unanswered']] : [])
			);
		};
		await created(db);
		await check(null);
		await markSent(db, 'order', 'row-1', 'r1', 'poster');
		await check(row.id);
		await settleCommand(db, 'order', 'row-1');
		await check(null);
		await deferred(db);
		await check(row.id);
		await settleCommand(db, 'order', 'row-1');
		await check(null);
		await claimRoute(db, { ...route, kind: 'refund', target: 'row-1' }, 'poster', {
			...candidate('refund-1'),
			kind: 'refund',
			target: 'row-1',
			path: 'orders/5/payments/row-1/refund',
		});
		await markSent(db, 'order', 'refund-1', 'r2', 'poster');
		await check('refund-1');
		await settleCommand(db, 'order', 'refund-1');
		await check(null);
	});

	it('a refused payment outranks an unanswered payment on the same order', async () => {
		const db = await open();
		await resent(db);
		await refuseEntry(db, 'order', 'row-1', 'resender');
		await claimRoute(db, { ...recordRoute, rowId: 'row-2' }, 'poster', {
			...record,
			id: 'row-2',
			body: { payment: { ...row, id: 'row-2' } },
		});
		await markSent(db, 'order', 'row-2', 'r2', 'poster');
		expect(await readOrdersAwaitingAnswer(db)).toHaveLength(2);
		expect(await firstValueFrom(observeOrdersAwaitingAnswer(db))).toEqual(
			new Map([['order', 'refused']])
		);
	});

	it.each([
		{
			path: 'orders/5/payments',
			body: { payment: { ...row, session_id: 's1' }, provenance: { session_id: 's0' } },
			sessionId: 's1',
		},
		{
			path: 'orders/5/payments',
			body: { payment: { ...row, session_id: null }, provenance: { session_id: 's0' } },
			sessionId: null,
		},
		{
			path: 'orders/5/payments/row-1/intent',
			body: { payment: { ...row, session_id: 's1' } },
			sessionId: 's1',
		},
		{
			path: 'orders/5/payment-methods/cod/submit',
			body: { provenance: { session_id: 's1' } },
			sessionId: 's1',
		},
		{ path: 'orders/5/payment-methods/cod/submit', body: {}, sessionId: null },
	])('M2: $path awaits an answer for session $sessionId', async ({ path, body, sessionId }) => {
		const db = await open();
		const { kind, target } = classifyMoneyRoute(path)!;
		const rowId = kind === 'record' ? row.id : null;
		await claimRoute(db, { ...route, kind, target, rowId }, 'poster', {
			...candidate(row.id),
			kind,
			target,
			path,
			body,
		});
		await markSent(db, 'order', row.id, 'r1', 'poster');
		expect(await readOrdersAwaitingAnswer(db)).toEqual([
			{
				id: row.id,
				entry: (await readOrderCommands(db, 'order')).entries[0],
				orderUuid: 'order',
				sessionId,
			},
		]);
	});

	it('refuseEntry leaves another claimant’s record untouched', async () => {
		const db = await open();
		await resent(db);
		const before = await readOrderCommands(db, 'order');
		await refuseEntry(db, 'order', 'row-1', 'poster');
		await refuseEntry(db, 'order', 'row-1', null);
		expect(await readOrderCommands(db, 'order')).toEqual(before);
	});

	it.each<{
		name: string;
		build: (db: Db) => Promise<unknown>;
		claimant?: string;
		state: CommandState | null;
		gate: boolean;
		awaiting: AwaitedCommand[];
		ids: string[];
		mark: boolean;
		owed: boolean;
	}>([
		{
			name: '1 created and claimed',
			build: created,
			state: inFlight('unsent'),
			gate: false,
			awaiting: [],
			ids: ['row-1'],
			mark: false,
			owed: false,
		},
		{
			name: '2 its claim lapsed: a crash leftover',
			build: async (db) => {
				await created(db);
				now.mockReturnValue(T + CLAIM_LEASE_MS);
			},
			state: { kind: 'unsent' },
			gate: false,
			awaiting: [],
			ids: ['row-1'],
			mark: false,
			owed: false,
		},
		{
			name: '3 deferred offline',
			build: deferred,
			state: { kind: 'deferred' },
			gate: false,
			awaiting: awaitedRecord,
			ids: ['row-1'],
			mark: true,
			owed: true,
		},
		{
			name: '4 the deferred record re-claimed',
			build: reclaimed,
			state: inFlight('deferred'),
			gate: false,
			awaiting: awaitedRecord,
			ids: ['row-1'],
			mark: true,
			owed: false,
		},
		{
			name: '5 the re-send marked sent',
			build: resent,
			state: inFlight('unanswered'),
			gate: true,
			awaiting: awaitedRecord,
			ids: ['row-1'],
			mark: true,
			owed: false,
		},
		{
			name: '6 its claim released, no answer',
			build: released,
			state: { kind: 'unanswered' },
			gate: true,
			awaiting: awaitedRecord,
			ids: ['row-1'],
			mark: true,
			owed: true,
		},
		{
			name: '7 settled by the answer',
			build: async (db) => {
				await released(db);
				await settleCommand(db, 'order', 'row-1');
			},
			state: null,
			gate: false,
			awaiting: [],
			ids: [],
			mark: false,
			owed: false,
		},
		{
			name: '8 online: created, then sent',
			build: async (db) => {
				await created(db);
				await markSent(db, 'order', 'row-1', 'sha256:r1', 'poster');
			},
			state: inFlight('unanswered'),
			gate: true,
			awaiting: awaitedRecord,
			ids: ['row-1'],
			mark: false,
			owed: false,
		},
		{
			name: '9 a sent close carries no row',
			build: async (db) => {
				await claimRoute(db, route, 'poster', candidate('close-1'));
				await markSent(db, 'order', 'close-1', 'sha256:r1', 'poster');
				await releaseClaim(db, 'order', 'close-1', 'poster');
			},
			state: { kind: 'unanswered' },
			gate: true,
			awaiting: [{ kind: 'close', row: null }],
			ids: [],
			mark: false,
			owed: true,
		},
		{
			name: '10 the sender reading its own claim sees the phase, not in flight',
			build: created,
			claimant: 'poster',
			state: { kind: 'unsent' },
			gate: false,
			awaiting: [],
			ids: ['row-1'],
			mark: false,
			owed: false,
		},
		{
			name: '11 a claim stamped in the future (the clock stepped back) is not in flight',
			build: async (db) => {
				await created(db);
				now.mockReturnValue(T - 1);
			},
			state: { kind: 'unsent' },
			gate: false,
			awaiting: [],
			ids: ['row-1'],
			mark: false,
			owed: false,
		},
		{
			name: "12 another scope's deferred record: not owed here",
			build: async (db) => {
				await claimRoute(db, recordRoute, 'poster', { ...record, scope: 'other-scope' });
				await deferEntry(db, 'order', 'row-1', 'poster');
			},
			state: { kind: 'deferred' },
			gate: false,
			awaiting: awaitedRecord,
			ids: ['row-1'],
			mark: true,
			owed: false,
		},
		{
			name: '13 refused offline record awaiting refresh',
			build: async (db) => {
				await resent(db);
				await refuseEntry(db, 'order', 'row-1', 'resender');
			},
			state: { kind: 'refused' },
			gate: false,
			awaiting: [],
			ids: [],
			mark: false,
			owed: true,
		},
	])('$name', async ({ build, claimant, state, gate, awaiting, ids, mark, owed }) => {
		const db = await open();
		await build(db);
		const [entry] = (await readOrderCommands(db, 'order')).entries;
		expect(entry ? commandState(entry, claimant ?? null) : null).toEqual(state);
		expect(await firstValueFrom(observeTenderGate(db, 'order'))).toBe(gate);
		expect(await readAwaitingAnswer(db, 'order')).toEqual(awaiting);
		expect([...(await readJournaledRecordIds(db, 'order'))]).toEqual(ids);
		expect(!!entry && isDeferred(entry)).toBe(mark);
		// The session owes a re-send for the candidate's scope (`test-scope`), whoever reads it.
		expect(!!entry && owedResend(entry, 'test-scope')).toBe(owed);
	});

	// What the gate says (Paul, 2026-12-28): while every unanswered command is still in flight
	// under a live claim the payment is still sending; Try again only once a claim is released.
	it.each<[string, (db: Db) => Promise<unknown>, boolean, boolean]>([
		['the deferred record re-claimed: no gate', reclaimed, false, false],
		['the re-send marked sent and in flight', resent, true, true],
		['its claim released with no answer', released, true, false],
		[
			'its claim lapsed with no answer',
			async (db) => {
				await resent(db);
				now.mockReturnValue(T + CLAIM_LEASE_MS);
			},
			true,
			false,
		],
		[
			'settled by the answer',
			async (db) => {
				await resent(db);
				await settleCommand(db, 'order', 'row-1');
			},
			false,
			false,
		],
	])('gate sending: %s', async (_name, build, gate, sending) => {
		const db = await open();
		await build(db);
		expect(await firstValueFrom(observeTenderGate(db, 'order'))).toBe(gate);
		expect(await firstValueFrom(observeGateSending(db, 'order'))).toBe(sending);
	});

	// CodeRabbit on #4406: a mounted checkout gets Try again back when the claim's lease lapses,
	// even if nothing writes the journal; one timer for the earliest lapse, no polling.
	it('gate sending turns false when the claim lapses with no journal write', async () => {
		const db = await open();
		// One clock: this describe's spy pins Date.now() to T, so the claim is stamped T and the
		// timer is armed for exactly CLAIM_LEASE_MS. Date stays out of the fake timers so the spy
		// keeps owning it, and `advance` moves it with them.
		await resent(db);
		expect((await readOrderCommands(db, 'order')).entries[0]?.claimedAt).toBe(T);
		jest.useFakeTimers({ doNotFake: ['Date', 'nextTick', 'queueMicrotask', 'setImmediate'] });
		const advance = async (ms: number) => {
			now.mockReturnValue(Date.now() + ms);
			await jest.advanceTimersByTimeAsync(ms);
		};
		const seen: boolean[] = [];
		const subscription = observeGateSending(db, 'order').subscribe((value) => seen.push(value));
		try {
			await advance(0);
			expect(seen).toEqual([true]);
			await advance(CLAIM_LEASE_MS - 1);
			expect(seen).toEqual([true]);
			await advance(1);
			expect(seen).toEqual([true, false]);
			expect(await firstValueFrom(observeTenderGate(db, 'order'))).toBe(true);
		} finally {
			subscription.unsubscribe();
			jest.useRealTimers();
		}
	});
});

it('classifies a tender correction route by its leg (#3647)', () => {
	expect(classifyMoneyRoute('orders/12/payments/9b2c-uuid/correct')).toEqual({
		kind: 'correct',
		orderId: 12,
		target: '9b2c-uuid',
	});
	expect(classifyMoneyRoute('orders/12/payments/9b2c-uuid/correct/x')).toBeNull();
});

// The engine's `unansweredOfflinePayments` reader: the till's ledger keeps a row while its offline
// record is unanswered, and lets it go once the store answers or refuses it.
it('the unanswered offline payments by order: deferred and re-sent count; answered or refused do not', async () => {
	const db = await open();
	const record = (id: string) => ({
		...candidate(id),
		kind: 'record' as const,
		path: 'orders/5/payments',
		body: { payment: { id: id.toUpperCase() } },
	});
	const recordRoute = (id: string) => ({ ...route, kind: 'record' as const, rowId: id });
	const journal = async () => (await readOrderCommands(db, 'order')).entries;
	for (const id of ['taken', 'refused', 'answered']) {
		await claimRoute(db, recordRoute(id), 'poster', record(id));
		await deferEntry(db, 'order', id, 'poster');
	}
	noteUnansweredOffline(await journal());
	expect(readUnansweredOfflinePayments('order')).toEqual(new Set(['taken', 'refused', 'answered']));
	await claimRoute(db, recordRoute('refused'), 'resender', null);
	await refuseEntry(db, 'order', 'refused', 'resender');
	await settleCommand(db, 'order', 'answered');
	noteUnansweredOffline(await journal());
	expect(readUnansweredOfflinePayments('order')).toEqual(new Set(['taken']));
	noteUnansweredOffline(null);
	expect(readUnansweredOfflinePayments('order')).toBeNull();
});
