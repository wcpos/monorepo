import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { addRxPlugin, createRxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateZSchemaStorage } from 'rxdb/plugins/validate-z-schema';

import type { StoreDatabase, UserDatabase } from '@wcpos/database';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';
import { registerSessionsLiteral } from '@wcpos/database/collections/schemas/register-sessions';
import { cashMovementsLiteral } from '@wcpos/database/collections/schemas/cash-movements';

import { closeSession, openSession, writeClosure } from '../../src/register-session/session-store';
import { remintRegister } from '../../src/register-session/register-document';
import { drainRegisterSessionQueue } from '../../src/register-session/queue';

/**
 * The store's session row carries columns the local schema does not declare, and a blind
 * cashier's row omits `counted`. Dev builds validate every write (`wrappedValidateZSchemaStorage`,
 * the validator `__DEV__` wraps the storage in), so an acknowledgement that writes the raw row
 * fails, the session stays `pending` and its closure never leaves the outbox.
 */
addRxPlugin(RxDBLocalDocumentsPlugin);
let db: StoreDatabase;
let userDB: UserDatabase;
const http = { post: jest.fn(), get: jest.fn() };
beforeEach(async () => {
	db = await createRxDatabase({
		name: `ackvalidation${Math.random().toString(36).slice(2)}`,
		storage: wrappedValidateZSchemaStorage({ storage: getRxStorageMemory() }),
		multiInstance: false,
	});
	userDB = await createRxDatabase({
		name: `ackvalidationuser${Math.random().toString(36).slice(2)}`,
		storage: getRxStorageMemory(),
		localDocuments: true,
		multiInstance: false,
	});
	await remintRegister(userDB);
	await db.addCollections({
		closures: { schema: closuresLiteral, autoMigrate: false },
		register_sessions: { schema: registerSessionsLiteral, autoMigrate: false },
		cash_movements: { schema: cashMovementsLiteral, autoMigrate: false },
	});
});
afterEach(async () => {
	await db.remove();
	await userDB.remove();
});
const drain = () =>
	drainRegisterSessionQueue({
		storeDB: db,
		userDB,
		siteUuid: 'site',
		engine: { active: () => null },
		scopeId: null,
		http,
	});
/** The store's row as `Register_Session_Store` serves it: every column, no `counted`. */
const storeRow = (id: string, fields: Record<string, unknown>) => ({
	id,
	register_id: 'register',
	store_id: 3,
	business_day: '2026-12-11',
	opened_at_gmt: '2026-12-11 09:00:00',
	opened_by: 7,
	expected_float: '100.0000',
	counted_float: '95.0000',
	opening_variance: '-5.0000',
	counting_started_at_gmt: null,
	counting_by: null,
	float_source: null,
	carried_from_closure_id: null,
	closed_at_gmt: null,
	closed_by: null,
	approval_required: false,
	approved_by: null,
	approved_counted: null,
	approved_expected: { cash: '100.0000' },
	closure_id: null,
	created_at_gmt: '2026-12-11 09:00:01',
	...fields,
});

it('acknowledges an open and a close whose store rows carry undeclared keys and no count', async () => {
	const row = await openSession(db, {
		registerId: 'register',
		expectedFloat: '100',
		countedFloat: '95',
		openedBy: 7,
		businessDay: { year: 2026, month: 12, day: 11 },
	});
	http.post.mockResolvedValueOnce({ data: storeRow(row.id, { status: 'open' }) });
	await drain();
	const opened = row.getLatest().toJSON(true) as Record<string, unknown>;
	expect(opened).toMatchObject({
		sync_status: 'synced',
		server_status: 'open',
		status: 'open',
		store_id: 3,
		opening_variance: '-5.0000',
		opened_at_gmt: '2026-12-11T09:00:00.000Z',
	});
	expect(opened).not.toHaveProperty('created_at_gmt');
	expect(opened).not.toHaveProperty('approved_expected');

	await closeSession(db, row.id, { counted: { cash: '100' } });
	const session = row.getLatest().toJSON(true);
	await writeClosure({
		storeDB: db,
		userDB,
		siteUuid: 'site',
		session,
		counted: '100',
		otherTenders: {},
		movements: [],
		orders: [],
	});
	const counting = storeRow(row.id, {
		status: 'counting',
		counting_started_at_gmt: '2026-12-11 17:00:00',
		counting_by: 7,
	});
	http.post.mockResolvedValueOnce({ data: counting }).mockResolvedValueOnce({
		data: {
			...counting,
			status: 'closed',
			closed_at_gmt: '2026-12-11 17:01:00',
			closed_by: 7,
			closure_id: row.id,
		},
	});
	await drain();
	expect(http.post).toHaveBeenCalledWith(`sessions/${row.id}/status`, expect.anything());
	const closed = row.getLatest().toJSON(true) as Record<string, unknown>;
	expect(closed).toMatchObject({
		sync_status: 'synced',
		server_status: 'closed',
		status: 'closed',
		pending_status: null,
		closed_by: 7,
		closed_at_gmt: '2026-12-11 17:01:00',
		// The store's row had no count; the cashier's stands.
		counted: { cash: '100' },
	});
	expect(closed).not.toHaveProperty('created_at_gmt');
	expect(closed).not.toHaveProperty('approved_expected');
});
