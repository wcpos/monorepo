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
// compare with `number` alone instead of `server_number ?? number`.
it.each([
	['a renumbered row takes the paper’s number', { number: 9 }, 5, 5],
	['a row that still has the paper’s number takes none', { number: 5 }, 5, null],
	['a note already there stays', { number: 9, printed_number: 4 }, 5, 4],
	['no paper number given changes nothing', { number: 9 }, undefined, null],
	['a filed row printed with the store’s number', { number: 5, server_number: 9 }, 9, null],
])('#4482 S8: %s', async (_, row, paper, note) => {
	const closure = await db.collections.closures.insert({ ...base, ...row });
	await recordClosurePrint(closure as never, 1, () => 'now', false, paper);
	expect(closure.getLatest().toJSON()).toMatchObject({
		...row,
		printed_number: note,
		print_count: 1,
		printed_at: 'now',
	});
});
