import { BehaviorSubject, of, Subject } from 'rxjs';

import {
	observeCashMovements,
	observeClosure,
	observeClosureRegisterNames,
	observeClosures,
	observeOpenSessionPresence,
	observeRegisterClosures,
	observeRegisterSessions,
	readClosure,
} from '../../src/register-session/reads';

import type { Observable } from 'rxjs';

// A replacement must clear the old rows before its delayed first answer, and late old answers
// must not reach the cashier. Dropping switchMap/startWith or the owner guard breaks this test.
it('follows only this store’s session replacements and invalidates the old generation', () => {
	const reset$ = new Subject<never>();
	const active = new BehaviorSubject([{ id: 'old' }]);
	const closed = new BehaviorSubject([]);
	const first = {
		find: jest.fn(({ selector }) => ({ $: selector.status === 'closed' ? closed : active })),
	};
	const db: {
		collections: { register_sessions: { find: (query: unknown) => { $: Observable<unknown> } } };
		reset$: typeof reset$;
	} = { collections: { register_sessions: first }, reset$ };
	const values: unknown[] = [];
	const sub = observeRegisterSessions(db, 'register').subscribe((value) => values.push(value));
	expect(values[0]).toBeNull();
	const old = values.at(-1) as { isCurrent: () => boolean };
	expect(old).toMatchObject({ active: [{ id: 'old' }], closed: [] });
	expect(old.isCurrent()).toBe(true);
	expect(first.find.mock.calls).toEqual([
		[{ selector: { register_id: 'register', status: { $in: ['open', 'counting'] } } }],
		[{ selector: { register_id: 'register', status: 'closed' } }],
	]);
	const incoming = new Subject<never[]>();
	const next = { name: 'register_sessions', database: db, find: jest.fn(() => ({ $: incoming })) };
	reset$.next({ ...next, database: {} } as never);
	expect(values.at(-1)).toBe(old);
	db.collections.register_sessions = next;
	reset$.next(next as never);
	expect(old.isCurrent()).toBe(false);
	expect(values.at(-1)).toBeNull();
	active.next([{ id: 'late' }]);
	expect(values.at(-1)).toBeNull();
	incoming.next([]);
	expect(values.at(-1)).toMatchObject({ active: [], closed: [] });
	sub.unsubscribe();
});

it('keeps movements unscoped, scopes closures, and declares null absence for all three reads', () => {
	for (const read of [observeRegisterSessions, observeCashMovements, observeRegisterClosures]) {
		const values: unknown[] = [];
		(read(null, 'register') as Observable<unknown>).subscribe((value) => values.push(value));
		expect(values).toEqual([null]);
	}
	const rows = new BehaviorSubject([{ id: 'row' }]);
	const find = jest.fn(() => ({ $: rows }));
	const db = { collections: { cash_movements: { find }, closures: { find } } };
	const movements: unknown[] = [],
		closures: unknown[] = [];
	const a = observeCashMovements(db).subscribe((value) => movements.push(value));
	const b = observeRegisterClosures(db, 'register').subscribe((value) => closures.push(value));
	expect(find.mock.calls).toEqual([[], [{ selector: { register_id: 'register' } }]]);
	expect(movements).toEqual([null, [{ id: 'row' }]]);
	expect(closures).toEqual([null, [{ id: 'row' }]]);
	a.unsubscribe();
	b.unsubscribe();
});

it('distinguishes unavailable open-session presence from a closed session', () => {
	const row = new BehaviorSubject<unknown>(null);
	const findOne = jest.fn(() => ({ $: row }));
	const db = { collections: { register_sessions: { findOne } } };
	const values: unknown[] = [];
	const sub = observeOpenSessionPresence(db, { sessionId: 'session' }).subscribe((value) =>
		values.push(value)
	);
	row.next({ id: 'session' });
	expect(values).toEqual([null, false, true]);
	expect(findOne).toHaveBeenCalledWith({
		selector: { status: 'open', sync_status: { $ne: 'failed' }, id: 'session' },
	});
	sub.unsubscribe();
	const selector = { id: 'id', sessionId: 'session' };
	for (const read of [observeClosures, observeOpenSessionPresence]) {
		const absent: unknown[] = [];
		(read(null, selector) as Observable<unknown>).subscribe((value) => absent.push(value));
		expect(absent).toEqual([null]);
	}
});

it('answers a missing print closure even when the store has a live reset stream', async () => {
	await expect(
		readClosure({ collections: {}, reset$: new Subject() }, { id: 'missing' })
	).resolves.toBeNull();
});

// A reset before the first answer must move the lookup to the replacement, not resolve null.
it('readClosure waits for an answered query of the collection that is current', async () => {
	const reset$ = new Subject<never>();
	const pending = new Subject<unknown>();
	const original = { findOne: jest.fn(() => ({ $: pending })) };
	const storeDB = { collections: { closures: original }, reset$ };
	const answer = readClosure(storeDB, { id: 'closure' });
	const replacement = {
		name: 'closures',
		database: storeDB,
		findOne: jest.fn(() => ({ $: of({ id: 'closure', from: 'replacement' }) })),
	};
	storeDB.collections.closures = replacement as unknown as typeof original;
	reset$.next(replacement as never);
	await expect(answer).resolves.toMatchObject({ id: 'closure', from: 'replacement' });
	expect(original.findOne).toHaveBeenCalledWith('closure');
	expect(replacement.findOne).toHaveBeenCalledWith('closure');
});

// Revert: answer `of(null)` for good when the collection is not there at the start.
it('#4482 O5: observeClosure follows a closures collection that comes later', () => {
	const reset$ = new Subject<never>();
	const storeDB = { collections: {} as Record<string, unknown>, reset$ };
	const values: unknown[] = [];
	const sub = observeClosure(storeDB as never, { id: 'closure' }).subscribe((value) =>
		values.push(value)
	);
	expect(values).toEqual([null]);
	const findOne = () => ({ $: of({ id: 'closure' }) });
	const closures = { name: 'closures', database: storeDB, findOne };
	storeDB.collections.closures = closures;
	reset$.next(closures as never);
	expect(values).toEqual([null, { id: 'closure' }]);
	sub.unsubscribe();
});

describe('observeClosureRegisterNames', () => {
	const names = (rows: unknown[]) => {
		const values: unknown[] = [];
		const db = { collections: { closures: { find: () => ({ $: of(rows) }) } } };
		observeClosureRegisterNames(db as never).subscribe((value) => values.push(value));
		return values;
	};

	it('emits an empty map while the collection is absent', () => {
		const values: unknown[] = [];
		observeClosureRegisterNames(null).subscribe((value) => values.push(value));
		observeClosureRegisterNames({ collections: {} } as never).subscribe((value) =>
			values.push(value)
		);
		expect(values).toEqual([{}, {}]);
	});

	it("keeps the name of a register's newest closure, whatever the row order", () => {
		expect(
			names([
				{ register_id: 'r', number: 2, breakdowns: { register_name: 'Renamed till' } },
				{ register_id: 'r', number: 1, breakdowns: { register_name: 'Old till' } },
			])
		).toEqual([{ r: 'Renamed till' }]);
	});

	it('adds nothing for a closure without a recorded name', () => {
		expect(
			names([
				{ register_id: 'a', number: 1, breakdowns: { register_name: 'Front' } },
				{ register_id: 'a', number: 2, breakdowns: { register_name: '' } },
				{ register_id: 'b', number: 3, breakdowns: {} },
				{ register_id: 'c', number: 4 },
			])
		).toEqual([{ a: 'Front' }]);
	});
});
