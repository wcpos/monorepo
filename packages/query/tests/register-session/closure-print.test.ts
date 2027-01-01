import { createRxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';

import type { StoreDatabase } from '@wcpos/database';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';

import { recordClosurePrint } from '../../src/register-session/session-store';

let db: StoreDatabase;
beforeEach(async () => {
	db = await createRxDatabase({
		name: `print${Math.random().toString(36).slice(2)}`,
		storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }),
		multiInstance: false,
	});
	await db.addCollections({ closures: { schema: closuresLiteral, autoMigrate: false } });
});
afterEach(async () => {
	await db.remove();
});
const base = {
	id: 'c',
	session_id: 's',
	register_id: 'r',
	opened_at: '2026-09-16T09:00:00.000Z',
	closed_at: '2026-09-16T17:00:00.000Z',
	till_expected: {},
	expected: {},
	counted: {},
	variance: {},
	period_sales_total: '0',
	period_refunds_total: '0',
	perpetual_sales_total: '0',
	perpetual_refunds_total: '0',
	unsynced_count: 0,
	unsynced_total: '0',
	software_version: '2.0.0',
	breakdowns: {},
	order_ids: [],
	movement_ids: [],
	sync_status: 'pending' as const,
	sync_attempts: 0,
	print_count: 0,
};

// Reverts, by row: leave `paperNumber` out of the modify; drop the comparison with the row's
// number; drop the `printed_number == null` guard; drop the `paperNumber != null` guard;
// compare with `number` alone instead of `server_number ?? number`; drop `row.printed_number == null ||`;
// drop the `superseded` guard; drop both that guard and the one on a note already there;
// let only rows that are not `synced` take a number.
const superseded = { number: 9, sync_status: 'superseded' as const, server_closure_id: 'other' };
it.each([
	['a renumbered row takes the paper’s number', { number: 9 }, 5, 5],
	['a row that still has the paper’s number takes none', { number: 5 }, 5, null],
	['a note already there stays', { number: 9, printed_number: 4, printed_at: 'then' }, 5, 4],
	['no paper number given changes nothing', { number: 9 }, undefined, null],
	['a filed row printed with the store’s number', { number: 5, server_number: 9 }, 9, null],
	[
		'a printed row without a note takes the paper’s number',
		{ number: 9, printed_at: 'then' },
		5,
		5,
	],
	['a superseded row takes no number', superseded, 3, null],
	[
		'a superseded row keeps its note',
		{ ...superseded, printed_number: 5, printed_at: 'then' },
		3,
		5,
	],
	[
		'a synced row that has no note takes the number it was printed with',
		{ number: 9, sync_status: 'synced' as const },
		5,
		5,
	],
])('#4482 S8: %s', async (_, row, paper, note) => {
	const closure = await db.collections.closures.insert({ ...base, ...row });
	await recordClosurePrint(closure as never, 1, () => 'now', false, paper);
	expect(closure.getLatest().toJSON()).toMatchObject({
		printed_at: 'now',
		...row,
		printed_number: note,
		print_count: 1,
	});
});

// Reverts, by row: let any note stay (drop `|| !row.printed_at`); let the paper win on a row that was
// printed (drop the guard); clear an unprinted row's note instead of deciding it from the paper.
it.each([
	['the store’s note gives way to the paper', { printed_at: null }, 5, 5],
	['a note on a printed row stays', { printed_at: 'then' }, 5, 9],
	['the store’s note was right', { printed_at: null }, 9, 9],
])('#4482 O3: %s', async (_, printed, paper, note) => {
	const row = { ...base, ...printed, number: 9, server_number: 10, printed_number: 9 };
	const closure = await db.collections.closures.insert(row);
	await recordClosurePrint(closure as never, 1, () => 'now', false, paper);
	expect(closure.getLatest().toJSON()).toMatchObject({
		number: 9,
		server_number: 10,
		printed_number: note,
		printed_at: printed.printed_at ?? 'now',
	});
});
