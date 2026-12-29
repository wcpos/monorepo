/**
 * @jest-environment jsdom
 */
import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { firstValueFrom } from 'rxjs';

import { derive, readLedger, withLedger } from '@wcpos/order-math';
import type { PaymentRow } from '@wcpos/order-math';
import type { StoreDatabase } from '@wcpos/database';

import * as moneyAnswer from '../src/mutations/money-answer';
import {
	answerAdopted,
	answeredBefore,
	MoneyCommandError,
	moneyCommandPoster,
	recoverMoneyCommands,
	refusedCommand,
	remirrorTakenOffline,
	resendOpenCommands,
	residentHoldsAnswer,
	sendMoneyCommand,
	settleMoneyCommand,
} from '../src/commands/money-command';
import { moneyCommandRecovery } from '../src/commands/money-command-recovery';
import { forgetVetoAnswers, readVetoAnswer } from '../src/commands/veto-answers';
import { pushRecord } from '../src/mutations/push-record';
import * as residents from '../src/mutations/resident';
import * as journal from '../src/store-local/money-commands';
import {
	CLAIM_LEASE_MS,
	claimRoute,
	markSent,
	type MoneyCommandEntry,
	type MoneyCommandKind,
	owedResend,
	readOrderCommands,
	settleCommand,
} from '../src/store-local/money-commands';
import { createEngineDatabase, createFakeEngine, engineOrder } from '../src/testing';

import type { QueryRuntime } from '../src/provider';
import type { RxDatabase } from 'rxdb';

jest.mock('../src/mutations/push-record', () => ({ pushRecord: jest.fn() }));
addRxPlugin(RxDBLocalDocumentsPlugin);

function httpError(status: number, code: string, data?: Record<string, unknown>) {
	return Object.assign(new Error(code), { response: { status, data: { code, data } } });
}

/** The money routes, as the store serves them (free `API/V2/Payments_Controller.php`). */
function routeOf(url: string): { kind: MoneyCommandKind; target: string | null } {
	const match =
		/^orders\/\d+\/(?:payments(?:\/([^/]+)\/(intent|capture|void|refund|correct))?|payment-methods\/([^/]+)\/(submit|cancel)|(close))$/.exec(
			url
		)!;
	const kind = (match[2] ?? match[4] ?? match[5] ?? 'record') as MoneyCommandKind;
	return { kind, target: match[1] ?? match[3] ?? null };
}

/** `lose`: stored, answer lost. `drop`: lost before the store saw it. `503`: refused unstored. */
type Mode =
	| 'lose'
	| 'drop'
	| '503'
	| 'stale'
	| 'provider'
	| 'conflict'
	| 'malformed'
	| 'unstamped'
	| 'otherRow';
/** The store's side of the contract: replay by id before the revision check, stale otherwise. */
class FakeStore {
	n = 1;
	total = '100.00';
	currency = 'USD';
	status = 'pos-open';
	rows = new Map<string, PaymentRow>();
	commands = new Map<string, { fingerprint: string; answer: Record<string, unknown> }>();
	completions = 0;
	legs = 0;
	modes: Mode[] = [];
	get revision() {
		return `sha256:r${this.n}`;
	}
	document() {
		return { id: 5, total: this.total, currency: this.currency, status: this.status };
	}
	summary() {
		return {
			status: this.status,
			total: this.total,
			balance: '0',
			payment_method: '',
			payment_method_title: '',
		};
	}
	post = jest.fn(async (url: string, sent: unknown) => {
		const body = sent as Record<string, unknown>;
		const mode = this.modes.shift();
		if (mode === '503') throw httpError(503, 'http_service_unavailable');
		if (mode === 'provider') throw httpError(502, 'wcpos_provider_error');
		// A re-send of an attempt the store closed after the gateway refused it.
		if (mode === 'conflict') throw httpError(409, 'wcpos_payment_conflict');
		// A plugin filter or proxy answering 2xx with nothing the store said.
		if (mode === 'malformed') return { data: {} };
		// A well-formed answer about another payment (a proxy, a filter, a wrong handler).
		if (mode === 'otherRow')
			return {
				data: { payment: cash('other-row'), order: this.summary(), revision: this.revision },
			};
		// A close whose stamp could not persist: the order's summary, no completion (SPEC §4.3).
		if (mode === 'unstamped')
			return { data: { order: this.summary(), completion: null, revision: this.revision } };
		if (mode === 'drop') throw new Error('Network Error');
		const { revision, command_id, ...rest } = body;
		const route = routeOf(url);
		const key = (command_id as string | undefined) ?? (rest.payment as PaymentRow).id;
		const fingerprint = JSON.stringify([url, rest]);
		const stored = this.commands.get(key);
		if (stored) {
			if (stored.fingerprint !== fingerprint) throw httpError(422, 'wcpos_command_conflict');
			return { data: stored.answer };
		}
		if (mode === 'stale' || revision !== this.revision)
			throw httpError(409, 'wcpos_revision_stale', {
				current: this.document(),
				currentRevision: this.revision,
				order: this.summary(),
			});
		let payment: PaymentRow | undefined;
		if (route.kind === 'record') {
			payment = { ...(rest.payment as PaymentRow), status: 'captured' };
			this.rows.set(payment.id, payment);
		}
		// The leg routes answer their row too (`payment_response`); a submit its outcome.
		if (['intent', 'capture', 'void'].includes(route.kind))
			payment = {
				...cash(route.target!, '10.00'),
				status:
					route.kind === 'void' ? 'voided' : route.kind === 'capture' ? 'captured' : 'pending',
			} as PaymentRow;
		if (route.kind === 'intent' || route.kind === 'submit') this.legs += 1;
		if (route.kind === 'close') {
			this.completions += 1;
			this.status = 'completed';
		}
		this.n += 1;
		const answer = {
			...(payment ? { payment } : {}),
			...(route.kind === 'submit' ? { outcome: 'sent' } : {}),
			order: this.summary(),
			...(route.kind === 'close'
				? { completion: { n: this.completions, id: `c${this.completions}` } }
				: {}),
			revision: this.revision,
		};
		this.commands.set(key, { fingerprint, answer });
		if (mode === 'lose') throw new Error('Network Error');
		return { data: answer };
	});
}

let clock = 1_000_000;
let database: RxDatabase;
let storeDB: StoreDatabase;
let runtime: QueryRuntime;
let store: FakeStore;
let refreshWorks: boolean;
let adoptionProtected: boolean;
let requires: { readopt?: boolean }[];
let ids: number;

async function resident() {
	return (await database.orders.findOne('order').exec())!;
}
async function residentJSON() {
	return (await resident()).toJSON() as unknown as {
		payload: Record<string, unknown> & { meta_data: { key: string; value: unknown }[] };
		sync: {
			revision: string;
			adopted?: { revision: string; at: number };
			stamped?: { at: number };
		};
	};
}
async function writeResident(modify: (doc: Record<string, any>) => Record<string, any>) {
	await (await resident()).incrementalModify(modify as never);
}
/**
 * A whole-document adoption of the store's current copy, as the pull adopt path makes it; true
 * when it wrote (the engine reports the order in the refresh's `appliedRecordIds`).
 */
async function adoptStore(readopt: boolean) {
	const { sync } = await residentJSON();
	if (!readopt && sync.revision === store.revision) return false; // the equal-stamp skip
	await writeResident((doc) => ({
		...doc,
		payload: {
			...doc.payload,
			...store.document(),
			meta_data: withLedger(doc.payload.meta_data, [...store.rows.values()]),
		},
		sync: {
			...doc.sync,
			revision: store.revision,
			adopted: { revision: store.revision, at: Date.now() },
		},
	}));
	return true;
}
/** A naked writer: replaces sync.revision while spreading ...sync (428 refresh, rebase, ack). */
async function nakedRevision(revision: string) {
	await writeResident((doc) => ({ ...doc, sync: { ...doc.sync, revision } }));
}
const dirty = () =>
	writeResident((doc) => ({ ...doc, local: { dirty: true, pendingMutationIds: ['m'] } }));
const clean = async () => {
	await writeResident((doc) => ({ ...doc, local: { dirty: false, pendingMutationIds: [] } }));
	return (await resident()) as never;
};

beforeEach(async () => {
	jest.spyOn(Date, 'now').mockImplementation(() => (clock += 1));
	store = new FakeStore();
	refreshWorks = true;
	adoptionProtected = false;
	requires = [];
	ids = 0;
	database = await createEngineDatabase(['orders']);
	storeDB = (await createRxDatabase({
		name: `money${Math.random().toString(36).slice(2)}`,
		storage: getRxStorageMemory(),
		localDocuments: true,
		multiInstance: false,
	})) as unknown as StoreDatabase;
	const engine = createFakeEngine(database);
	Object.assign(engine, {
		require: (requirement: { readopt?: boolean }) => {
			requires.push(requirement);
			const ready = refreshWorks
				? adoptStore(requirement.readopt === true).then((wrote) => ({
						action: 'fetched',
						appliedRecordIds: wrote ? ['5'] : [],
					}))
				: Promise.reject(new Error('offline'));
			return { ready, release: () => undefined, queryKey: '' };
		},
		adoptOrderSnapshot: jest.fn(async (payload: Record<string, unknown>) => {
			if (adoptionProtected) return 'protected';
			const { _rxdb_revision: revision, ...current } = payload;
			await writeResident((doc) => ({
				...doc,
				payload: { ...doc.payload, ...current },
				sync: { ...doc.sync, revision, adopted: { revision, at: Date.now() } },
			}));
			return 'applied';
		}),
	});
	runtime = { engine } as unknown as QueryRuntime;
	await database.orders.insert({
		...engineOrder({
			uuid: 'order',
			id: 5,
			status: 'pos-open',
			total: '100.00',
			currency: 'USD',
			meta_data: [],
		}),
		sync: {
			revision: store.revision,
			partial: false,
			source: 'woo-rest',
			adopted: { revision: store.revision, at: Date.now() },
		},
	});
	jest.mocked(pushRecord).mockReset();
});
afterEach(async () => {
	jest.restoreAllMocks();
	await database.close();
	await (storeDB as unknown as RxDatabase).remove();
});

const approval = { total: '100.00', currency: 'USD' };
const cash = (id = 'row-1', amount = '40.00') =>
	({
		id,
		amount,
		status: 'captured',
		updated_at_gmt: '2026-10-20T10:00:00',
		refunds: [],
		refunded_amount: '0.00',
		provider_refs: {},
	}) as unknown as PaymentRow;

type Over = { approval?: typeof approval; claimant?: string };
/**
 * Get or create the route's command and claim it (the journal's `claimRoute`), as a poster does
 * before it sends: a sent command is re-claimed for a re-send with its own id and frozen body.
 */
async function claim(
	url: string,
	body: Record<string, unknown>,
	over: Over = {}
): Promise<MoneyCommandEntry> {
	const { kind, target } = routeOf(url);
	const rowId = kind === 'record' ? (body.payment as PaymentRow).id : null;
	const candidate: MoneyCommandEntry = {
		orderUuid: 'order',
		kind,
		path: url,
		target,
		id: rowId ?? `command-${(ids += 1)}`,
		body,
		approval: over.approval ?? approval,
		sentAt: null,
		sentRevision: null,
		scope: 'test-scope',
	};
	const route = { orderUuid: 'order', kind, target, rowId };
	const claimed = await claimRoute(storeDB, route, over.claimant ?? 'poster', candidate);
	if (claimed.status === 'none') throw new Error('unclaimed');
	return claimed.entry;
}
const send = async (url: string, body: Record<string, unknown> = {}, over: Over = {}) =>
	sendMoneyCommand(runtime, storeDB, await claim(url, body, over), { post: store.post });
/** What a poster does with an answer: delete the entry, record the chain, run the refresh. */
async function sendAndSettle(url: string, body: Record<string, unknown> = {}) {
	const entry = await claim(url, body);
	const { data } = await sendMoneyCommand(runtime, storeDB, entry, { post: store.post });
	await settleCommand(storeDB, 'order', entry.id, {
		answerRevision: data.revision!,
		answeredAt: Date.now(),
	});
	await settleMoneyCommand(runtime, storeDB, 'order');
}
const sentBodies = () => store.post.mock.calls.map(([, body]) => body as Record<string, unknown>);
const entries = async () => (await readOrderCommands(storeDB, 'order')).entries;
const ledgerIds = async () =>
	readLedger((await residentJSON()).payload.meta_data as never).map((row) => row.id);

describe('sendMoneyCommand: the envelope', () => {
	it('a capture re-sent after a lost answer carries the same command_id and frozen body under a fresh revision', async () => {
		store.modes = ['lose'];
		await expect(send('orders/5/payments/leg-1/capture', { amount: '10.00' })).rejects.toThrow(
			'Network Error'
		);
		store.n += 1; // another till moved the order; the store checks the replay before the revision
		await adoptStore(false);
		const { data } = await send('orders/5/payments/leg-1/capture', { amount: '99.00' });
		const [first, second] = sentBodies();
		expect(second.command_id).toBe(first.command_id);
		expect({ ...second, revision: null }).toEqual({ ...first, revision: null });
		expect(second.revision).not.toBe(first.revision);
		expect(data.payment).toMatchObject({ id: 'leg-1', status: 'captured' });
	});

	it('a record sends no command_id, and its re-send is byte-identical and makes no second row', async () => {
		store.modes = ['lose'];
		await expect(send('orders/5/payments', { payment: cash() })).rejects.toThrow();
		await send('orders/5/payments', { payment: cash() });
		const [first, second] = sentBodies();
		expect(first).not.toHaveProperty('command_id');
		expect(JSON.stringify(second)).toBe(JSON.stringify(first));
		expect(store.rows.size).toBe(1);
	});

	// ADR 0040 Decided 1 rule 3: the offline record's edits (its provenance stamp) go first.
	it('a deferred record is re-sent after the pending push, same id and body, one row', async () => {
		const deferred = await poster({
			provenance: async () => ({ register_id: 'reg', sale_counter: '3' }),
		}).defer('orders/5/payments', { payment: cash() });
		await dirty();
		jest.mocked(pushRecord).mockImplementation(clean);
		const revision = store.revision;
		expect(await recover()).toEqual([
			{ orderUuid: 'order', answers: [expect.objectContaining({ kind: 'record' })] },
		]);
		expect(jest.mocked(pushRecord).mock.invocationCallOrder[0]).toBeLessThan(
			store.post.mock.invocationCallOrder[0]
		);
		const [body] = sentBodies();
		expect(JSON.stringify(body)).toBe(JSON.stringify({ ...deferred.body, revision }));
		expect((body.payment as PaymentRow).id).toBe(deferred.id);
		expect(body).not.toHaveProperty('command_id');
		expect(store.rows.size).toBe(1);
		expect(await entries()).toEqual([]);
	});

	it.each([
		[404, 'rest_no_route', 0],
		[422, 'wcpos_a_code_nobody_listed', 0],
		[409, 'wcpos_currency_locked', 0],
		[403, 'rest_forbidden', 1],
		[408, 'request_timeout', 1],
		[429, 'too_many_requests', 1],
		[426, 'wcpos_update_required', 1],
	])(
		'a %i %s settles the command only when it is the server’s decision',
		async (status, code, left) => {
			store.post.mockRejectedValueOnce(httpError(status, code));
			await expect(send('orders/5/payments/leg-1/capture')).rejects.toThrow(code);
			expect(await entries()).toHaveLength(left);
		}
	);

	it('a definitive refusal that stored a failed row mirrors that row and settles the command', async () => {
		store.post.mockRejectedValueOnce(
			httpError(409, 'wcpos_amount_exceeds_balance', { payment: { ...cash(), status: 'failed' } })
		);
		await expect(send('orders/5/payments', { payment: cash() })).rejects.toThrow(
			'wcpos_amount_exceeds_balance'
		);
		expect(await ledgerIds()).toEqual(['row-1']);
		expect(await entries()).toEqual([]);
	});
});

describe('sendMoneyCommand: store vetoes', () => {
	const message = 'There is not enough store credit.';
	const currentRevision = 'sha256:credit';
	const detail = { store_credit: { code: 'SC50', applied_before: '50', applied_now: '0' } };
	const order = { status: 'pos-open', total: '80.00', paid: '0.00', balance: '80.00' };
	function refuse(
		vetoed = true,
		sentence = message,
		code = 'wcpos_store_credit_insufficient',
		status = 409,
		vetoDetail?: unknown
	) {
		const refusal = httpError(status, code, {
			...(vetoed && { vetoed: true }),
			...(vetoDetail !== undefined && { detail: vetoDetail }),
			current: { ...store.document(), total: '80.00' },
			currentRevision,
			order,
		});
		Object.assign(refusal.response.data, { message: sentence });
		store.post.mockRejectedValueOnce(refusal);
		return refusal;
	}

	beforeEach(forgetVetoAnswers);

	afterEach(async () => {
		expect(store.post).toHaveBeenCalledTimes(1);
		expect(await entries()).toEqual([]);
	});

	it("a vetoed record adopts the store's order, settles, and rethrows the refusal", async () => {
		const refusal = refuse();
		await expect(send('orders/5/payments', { payment: cash() })).rejects.toBe(refusal);
		expect(await residentJSON()).toMatchObject({
			payload: { total: '80.00' },
			sync: { revision: currentRevision },
		});
	});

	it.each([
		['intent', 'orders/5/payments/leg-1/intent'],
		['submit', 'orders/5/payment-methods/cod/submit'],
		['close', 'orders/5/close'],
	])(
		"a vetoed %s adopts the store's order and ends as order_changed with the store's message",
		async (_, url) => {
			const cause = refuse();
			await expect(send(url)).rejects.toMatchObject({
				reason: 'order_changed',
				veto: { message },
				order,
				cause,
			});
			expect(await residentJSON()).toMatchObject({
				payload: { total: '80.00' },
				sync: { revision: currentRevision },
			});
		}
	);

	it('a vetoed close with an empty store message carries a null veto message', async () => {
		refuse(true, '');
		await expect(send('orders/5/close')).rejects.toMatchObject({
			reason: 'order_changed',
			veto: { message: null },
		});
		expect((await residentJSON()).payload.total).toBe('80.00');
	});

	it('a vetoed stale close adopts the current order and returns the veto message', async () => {
		const cause = refuse(true, message, 'wcpos_revision_stale');
		await expect(send('orders/5/close')).rejects.toMatchObject({
			reason: 'order_changed',
			veto: { message },
			cause,
		});
		expect(await residentJSON()).toMatchObject({
			payload: { total: '80.00' },
			sync: { revision: currentRevision },
		});
	});

	it('a vetoed payment lock on record rethrows the refusal', async () => {
		const refusal = refuse(true, message, 'wcpos_payment_locked');
		await expect(send('orders/5/payments', { payment: cash() })).rejects.toBe(refusal);
	});

	it('a vetoed provider error on submit adopts the current order without resending', async () => {
		const cause = refuse(true, message, 'wcpos_provider_error', 502);
		await expect(send('orders/5/payment-methods/cod/submit')).rejects.toMatchObject({
			reason: 'order_changed',
			veto: { message },
			cause,
		});
		expect(await residentJSON()).toMatchObject({
			payload: { total: '80.00' },
			sync: { revision: currentRevision },
		});
	});

	it("a vetoed capture adopts the store's order and rethrows the refusal", async () => {
		const refusal = refuse();
		await expect(send('orders/5/payments/leg-1/capture')).rejects.toBe(refusal);
		expect(await residentJSON()).toMatchObject({
			payload: { total: '80.00' },
			sync: { revision: currentRevision },
		});
	});

	it('a definitive refusal that is not a veto adopts nothing', async () => {
		const refusal = refuse(false);
		await expect(send('orders/5/close')).rejects.toBe(refusal);
		expect(runtime.engine.adoptOrderSnapshot).not.toHaveBeenCalled();
		expect((await residentJSON()).payload.total).toBe('100.00');
	});

	it('VZ9 an applied veto records its revision and detail for the order', async () => {
		const refusal = refuse(true, message, 'wcpos_store_credit_insufficient', 409, detail);
		await expect(send('orders/5/payments', { payment: cash() })).rejects.toBe(refusal);
		expect(readVetoAnswer('order')).toEqual({ revision: currentRevision, detail });
	});

	it('VZ10 a definitive non-veto refusal records nothing', async () => {
		const refusal = refuse(false, message, 'wcpos_store_credit_insufficient', 409, detail);
		await expect(send('orders/5/payments', { payment: cash() })).rejects.toBe(refusal);
		expect(readVetoAnswer('order')).toBeUndefined();
	});

	it('VZ11 a protected adoption records nothing', async () => {
		adoptionProtected = true;
		const refusal = refuse(true, message, 'wcpos_store_credit_insufficient', 409, detail);
		await expect(send('orders/5/payments', { payment: cash() })).rejects.toBe(refusal);
		expect(runtime.engine.adoptOrderSnapshot).toHaveBeenCalledTimes(1);
		expect(readVetoAnswer('order')).toBeUndefined();
	});
});

describe('sendMoneyCommand: the pre-flight', () => {
	it('a path that is not a money route is a programming error: preflight_failed, nothing sent', async () => {
		const entry: MoneyCommandEntry = {
			orderUuid: 'order',
			kind: 'capture',
			path: 'orders/5/notes',
			target: 'leg',
			id: 'command-x',
			body: {},
			approval,
			sentAt: null,
			sentRevision: null,
			scope: 'test-scope',
		};
		const error = await sendMoneyCommand(runtime, storeDB, entry, { post: store.post }).catch(
			(e: unknown) => e
		);
		expect(error).toMatchObject({
			reason: 'preflight_failed',
			cause: expect.objectContaining({ message: expect.stringContaining('"orders/5/notes"') }),
		});
		expect(store.post).not.toHaveBeenCalled();
	});

	it('a refused pre-flight push ends as preflight_failed: nothing is sent and no entry remains', async () => {
		await dirty();
		const refused = httpError(401, 'rest_not_logged_in');
		jest.mocked(pushRecord).mockRejectedValue(refused);
		const error = await send('orders/5/payments', { payment: cash() }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(MoneyCommandError);
		expect(error).toMatchObject({ reason: 'preflight_failed', cause: refused });
		expect(store.post).not.toHaveBeenCalled();
		expect(await entries()).toEqual([]);
	});

	it('a pre-flight push that moves the total stops a submit with order_changed before posting, and a re-approved one proceeds', async () => {
		await dirty();
		jest.mocked(pushRecord).mockImplementation(async () => {
			store.total = '120.00';
			store.n += 1;
			await clean();
			await adoptStore(false);
			return (await resident()) as never;
		});
		const submit = { attempt_id: 'a' };
		await expect(send('orders/5/payment-methods/cod/submit', submit)).rejects.toMatchObject({
			reason: 'order_changed',
		});
		expect(store.post).not.toHaveBeenCalled();
		expect(await entries()).toEqual([]);
		await send('orders/5/payment-methods/cod/submit', submit, {
			approval: { total: '120.00', currency: 'USD' },
		});
		expect(store.legs).toBe(1);
	});

	// A pending edit is refused (`wcpos_money_in_motion`) while a payment is in motion, so the
	// commands that end that payment never push it first: they would wait on the edit they unblock.
	it.each([
		['void', 'orders/5/payments/leg/void'],
		['capture', 'orders/5/payments/leg/capture'],
		['cancel', 'orders/5/payment-methods/g/cancel'],
	])('a %s never waits on a pending edit the payment in motion blocks', async (_, url) => {
		await dirty();
		jest.mocked(pushRecord).mockRejectedValue(httpError(422, 'wcpos_money_in_motion'));
		await send(url, { attempt_id: 'a-1' });
		expect(pushRecord).not.toHaveBeenCalled();
		expect(store.post).toHaveBeenCalledTimes(1);
	});
});

describe('sendMoneyCommand: stale answers and approval', () => {
	it.each([
		['the total', { total: '120.00' }],
		['the currency at the same total', { currency: 'EUR' }],
	])(
		'a stale submit whose order moved %s ends as order_changed and is settled',
		async (_, change) => {
			Object.assign(store, change);
			store.n += 1;
			await expect(send('orders/5/payment-methods/cod/submit')).rejects.toMatchObject({
				reason: 'order_changed',
			});
			expect(store.post).toHaveBeenCalledTimes(1);
			expect(await entries()).toEqual([]);
		}
	);

	it.each([
		['intent', 'orders/5/payments/leg-1/intent'],
		['submit', 'orders/5/payment-methods/cod/submit'],
		['close', 'orders/5/close'],
	])('a stale answer whose adoption is protected never re-sends a %s', async (_, url) => {
		store.modes = ['stale'];
		adoptionProtected = true;
		await expect(send(url)).rejects.toMatchObject({ reason: 'order_changed' });
		expect(store.post).toHaveBeenCalledTimes(1);
	});

	it('a stale capture is re-sent once under the current revision; a second stale leaves the entry, and 422 command_conflict settles it', async () => {
		store.modes = ['stale', 'stale'];
		await expect(send('orders/5/payments/leg-1/capture')).rejects.toThrow('wcpos_revision_stale');
		expect(store.post).toHaveBeenCalledTimes(2);
		expect(await entries()).toHaveLength(1);
		store.commands.set('row-9', { fingerprint: 'another body', answer: {} });
		await expect(send('orders/5/payments', { payment: cash('row-9') })).rejects.toThrow(
			'wcpos_command_conflict'
		);
		expect((await entries()).map(({ id }) => id)).not.toContain('row-9');
	});

	it('a lost close re-sent after a remote reopen replays under its first revision: no new completion', async () => {
		store.modes = ['lose'];
		await expect(send('orders/5/close')).rejects.toThrow();
		store.status = 'pos-open'; // another till reopened the sale
		store.total = '90.00';
		store.n += 1;
		await adoptStore(false);
		await send('orders/5/close');
		expect(store.completions).toBe(1);
		const [first, second] = sentBodies();
		expect(second).toEqual(first);
	});

	it('a close the store never saw, re-sent after a remote reopen, is refused as stale and needs re-approval', async () => {
		store.modes = ['drop'];
		await expect(send('orders/5/close')).rejects.toThrow('Network Error');
		store.total = '90.00';
		store.n += 1;
		await adoptStore(false);
		await expect(send('orders/5/close')).rejects.toMatchObject({ reason: 'order_changed' });
		const [first, second] = sentBodies();
		expect(second).toEqual(first);
		expect(store.completions).toBe(0);
		expect(await entries()).toEqual([]);
	});

	it('an approved re-send pushes pending local work first, so an edit made after a lost close is re-approved', async () => {
		store.modes = ['drop'];
		await expect(send('orders/5/close')).rejects.toThrow('Network Error');
		await dirty();
		jest.mocked(pushRecord).mockImplementation(async () => {
			store.total = '120.00';
			store.n += 1;
			return clean();
		});
		await expect(send('orders/5/close')).rejects.toMatchObject({ reason: 'order_changed' });
		expect(pushRecord).toHaveBeenCalledTimes(1);
		expect(store.completions).toBe(0);
	});

	/**
	 * The shape every naked writer leaves: the stamp replaced, `sync.adopted` behind (pinned through
	 * the engine in sync-engine's `create-rxdb-sync-engine.naked-revision.test.ts`).
	 */
	it.each([
		['close', 'orders/5/close'],
		['submit', 'orders/5/payment-methods/cod/submit'],
	])(
		'a revision written without its document cannot authorize a %s against a stale total or currency',
		async (_, url) => {
			store.total = '120.00';
			store.currency = 'EUR';
			store.n += 1;
			await nakedRevision(store.revision);
			// The corrective refresh re-adopts under the EQUAL revision and the approval sees 120 EUR.
			await expect(send(url)).rejects.toMatchObject({ reason: 'order_changed' });
			expect(requires.at(-1)?.readopt).toBe(true);
			expect((await residentJSON()).payload).toMatchObject({ total: '120.00', currency: 'EUR' });
			expect(store.post).not.toHaveBeenCalled();
		}
	);
});

describe('sendMoneyCommand: the answer', () => {
	it.each([
		['record', 'orders/5/payments', { payment: cash() }],
		['capture', 'orders/5/payments/leg/capture', {}],
		['void', 'orders/5/payments/leg/void', {}],
	])('a %s answered with another payment’s row is never answered', async (_, url, body) => {
		store.modes = ['otherRow'];
		await expect(send(url, body)).rejects.toThrow('money_command_malformed_answer');
		expect(await entries()).toHaveLength(1);
	});

	it('a correct is answered by the R+ that corrects its leg, never by another row (#3647)', async () => {
		const answer = (corrects: string) => ({
			data: {
				payment: { ...cash('r-plus'), corrects },
				order: store.summary(),
				revision: store.revision,
			},
		});
		store.post.mockResolvedValueOnce(answer('other-leg'));
		await expect(send('orders/5/payments/leg/correct', { method_id: 'pos_card' })).rejects.toThrow(
			'money_command_malformed_answer'
		);
		store.post.mockResolvedValueOnce(answer('LEG'));
		await expect(
			send('orders/5/payments/leg/correct', { method_id: 'pos_card' })
		).resolves.toMatchObject({
			data: { payment: { id: 'r-plus', corrects: 'LEG' } },
		});
	});

	it('a recorded submit answered with another attempt’s row is never answered', async () => {
		store.post.mockResolvedValueOnce({
			data: { outcome: 'recorded', payment: cash('other-attempt'), order: store.summary() },
		});
		await expect(send('orders/5/payment-methods/g/submit', { attempt_id: 'a-1' })).rejects.toThrow(
			'money_command_malformed_answer'
		);
		expect(await entries()).toHaveLength(1);
	});

	it('a 2xx {} from a proxy or a filter proves nothing: the entry stays for a re-send', async () => {
		store.modes = ['malformed'];
		await expect(send('orders/5/payments/leg/capture')).rejects.toThrow(
			'money_command_malformed_answer'
		);
		expect(await entries()).toEqual([expect.objectContaining({ sentRevision: 'sha256:r1' })]);
	});

	// Server SPEC §4.3: a close whose stamp could not persist answers `completion: null`. With a
	// paid summary it is the answer; with an open one it proves nothing.
	it.each([
		['a paid', 'completed', true],
		['an open', 'pos-open', false],
	])('a close answered with no completion and %s summary', async (_, status, answered) => {
		store.status = status;
		store.modes = ['unstamped'];
		const sent = send('orders/5/close');
		if (answered) await expect(sent).resolves.toMatchObject({ data: { completion: null } });
		else await expect(sent).rejects.toThrow('close_malformed_response');
		expect(await entries()).toHaveLength(1);
	});

	it('a 502 wcpos_provider_error is re-sent once; the store’s conflict on the re-send settles the submit as refused', async () => {
		store.modes = ['provider', 'conflict'];
		await expect(send('orders/5/payment-methods/g/submit', { attempt_id: 'a-1' })).rejects.toThrow(
			'wcpos_provider_error'
		);
		expect(store.post).toHaveBeenCalledTimes(2);
		expect(await entries()).toEqual([]);
	});

	// #2900: the re-send names an attempt still in flight, the truer answer than the 502.
	it('a 502 re-sent and answered 409 wcpos_payment_in_flight throws the 409', async () => {
		store.post.mockImplementationOnce(async () => {
			throw httpError(502, 'wcpos_provider_error');
		});
		store.post.mockImplementationOnce(async () => {
			throw httpError(409, 'wcpos_payment_in_flight', { status: 409, attempt_id: 'a-0' });
		});
		const sent = send('orders/5/payment-methods/g/submit', { attempt_id: 'a-1' });
		await expect(sent).rejects.toMatchObject({
			response: { status: 409, data: { code: 'wcpos_payment_in_flight' } },
		});
		expect(store.post).toHaveBeenCalledTimes(2);
		expect(await entries()).toEqual([]);
	});

	// #2900 D1: the store could not verify the write in storage; it may have run.
	it('a 409 woo_rxdb_sync_record_locked leaves the entry journaled', async () => {
		store.post.mockRejectedValueOnce(httpError(409, 'woo_rxdb_sync_record_locked'));
		await expect(send('orders/5/payment-methods/g/submit', { attempt_id: 'a-1' })).rejects.toThrow(
			'woo_rxdb_sync_record_locked'
		);
		expect(await entries()).toHaveLength(1);
	});

	// The store answers a gateway that threw after dispatch with the same 502, its attempt `sent`
	// (adversarial finding 3 on #2798).
	it('an ambiguous 502 is re-sent under the same command, and a stored sent is its answer', async () => {
		const real = store.post.getMockImplementation()!;
		store.post.mockImplementationOnce(async (url, body) => {
			await real(url, body);
			throw httpError(502, 'wcpos_provider_error');
		});
		const { data } = await send('orders/5/payment-methods/g/submit', { attempt_id: 'a-1' });
		expect(data.outcome).toBe('sent');
		expect(store.post).toHaveBeenCalledTimes(2);
		expect(new Set(sentBodies().map(({ command_id }) => command_id)).size).toBe(1);
		expect(store.legs).toBe(1);
	});
});

describe('sendMoneyCommand: the stale-claimant fence', () => {
	// A pre-flight can outlast the claim lease. Another poster then replaces the still-unsent
	// command; the displaced sender never posts its own id (adversarial finding 1 on #2798).
	it('a sender displaced while its pre-flight outlasts the lease never posts', async () => {
		await dirty();
		let entered!: () => void;
		const inPush = new Promise<void>((resolve) => (entered = resolve));
		let releasePush!: () => void;
		const pushHeld = new Promise<void>((resolve) => (releasePush = resolve));
		jest
			.mocked(pushRecord)
			.mockImplementationOnce(async () => {
				entered();
				await pushHeld;
				return clean();
			})
			.mockImplementation(clean);
		const slow = send('orders/5/close', {}, { claimant: 'slow' });
		await inPush;
		clock += CLAIM_LEASE_MS;
		await send('orders/5/close', {}, { claimant: 'replacement' });
		const [replacement] = await entries();
		releasePush();
		await expect(slow).rejects.toMatchObject({ reason: 'in_flight' });
		expect(sentBodies().map(({ command_id }) => command_id)).toEqual([replacement.id]);
	});

	// An answer arriving after the lease lapsed, once another poster claimed and executed the
	// command, is never adopted and never deletes the entry: it is the other poster's now.
	it('a displaced sender never settles the command another claimant executed', async () => {
		let entered!: () => void;
		const sent = new Promise<void>((resolve) => (entered = resolve));
		let answerLate!: (error: unknown) => void;
		store.post.mockImplementationOnce(
			() =>
				new Promise((_, reject) => {
					answerLate = reject;
					entered();
				})
		);
		const slow = send('orders/5/close', {}, { claimant: 'slow' });
		await sent;
		clock += CLAIM_LEASE_MS;
		store.modes = ['lose'];
		await expect(send('orders/5/close', {}, { claimant: 'other' })).rejects.toThrow(
			'Network Error'
		);
		expect(store.completions).toBe(1);
		answerLate(
			httpError(409, 'wcpos_revision_stale', {
				current: { ...store.document(), total: '120.00' },
				currentRevision: 'sha256:r9',
			})
		);
		await expect(slow).rejects.toMatchObject({ reason: 'in_flight' });
		expect(await entries()).toEqual([expect.objectContaining({ kind: 'close' })]);
		expect((await residentJSON()).payload.total).toBe('100.00');
	});
});

describe('the answer chain and the post-answer refresh', () => {
	it('an answer’s revision is sent by the next command unless the resident adopted a server revision after the answer', async () => {
		refreshWorks = false;
		const stamped = (await residentJSON()).sync.revision;
		await sendAndSettle('orders/5/payments', { payment: cash('row-1', '10.00') });
		const answered = store.revision;
		// The answer's revision lives in the chain, never on the resident: a stamp without its
		// document would make the next pull skip the server's payload (the equal-stamp skip).
		expect((await residentJSON()).sync.revision).toBe(stamped);
		await sendAndSettle('orders/5/payments', { payment: cash('row-2', '10.00') });
		expect(sentBodies()[1].revision).toBe(answered);
		refreshWorks = true;
		store.n += 1; // someone else moved it; a pull adopts that document after the answer
		await adoptStore(false);
		const adopted = store.revision;
		await send('orders/5/payments', { payment: cash('row-3', '10.00') });
		expect(sentBodies()[2].revision).toBe(adopted);
	});

	it('a document read before the answer and adopted after it costs one stale round trip and no second row', async () => {
		const before = store.revision;
		await sendAndSettle('orders/5/payments', { payment: cash('row-1', '10.00') });
		await writeResident((doc) => ({
			...doc,
			sync: { ...doc.sync, revision: before, adopted: { revision: before, at: Date.now() } },
		}));
		await send('orders/5/payments', { payment: cash('row-2', '10.00') });
		expect(store.post).toHaveBeenCalledTimes(3);
		expect(sentBodies()[2].payment).toEqual(sentBodies()[1].payment);
		expect(store.rows.size).toBe(2);
	});

	it('a fresh close whose last adoption predates the chain’s answer refreshes first, and refuses with revision_unavailable when the refresh cannot adopt', async () => {
		refreshWorks = false;
		await sendAndSettle('orders/5/payments', { payment: cash() });
		await expect(send('orders/5/close')).rejects.toMatchObject({
			reason: 'revision_unavailable',
		});
		expect(store.post).toHaveBeenCalledTimes(1);
		expect(await entries()).toEqual([]);
		refreshWorks = true;
		await send('orders/5/close');
		expect(store.completions).toBe(1);
	});

	it('a clock stepped back after an answer cannot wedge the approval of the next close', async () => {
		refreshWorks = false;
		await sendAndSettle('orders/5/payments', { payment: cash() }); // its refresh fails
		clock -= 1_000_000; // the wall clock steps back behind the chain's answer
		refreshWorks = true;
		// The close's refresh adopts at a stamp older than the answer it follows.
		await send('orders/5/close');
		expect(store.completions).toBe(1);
	});

	// The receipt's barrier: only an adoption the post-answer refresh itself made counts, never an
	// older read landing while that refresh fails (adversarial finding 8 on #2798).
	it('the post-answer refresh records the barrier only when it adopted the document itself', async () => {
		const { data } = await send('orders/5/payments', { payment: cash() });
		await settleCommand(storeDB, 'order', 'row-1', {
			answerRevision: data.revision!,
			answeredAt: Date.now(),
		});
		const engine = runtime.engine as unknown as { require: unknown };
		const refresh = engine.require;
		engine.require = () => ({
			ready: (async () => {
				await writeResident((doc) => ({
					...doc,
					sync: { ...doc.sync, adopted: { revision: doc.sync.revision, at: Date.now() } },
				}));
				throw new Error('offline');
			})(),
			release: () => undefined,
			queryKey: '',
		});
		await settleMoneyCommand(runtime, storeDB, 'order');
		expect((await readOrderCommands(storeDB, 'order')).chain).not.toHaveProperty('adoptedRevision');
		engine.require = refresh;
		await settleMoneyCommand(runtime, storeDB, 'order');
		expect((await readOrderCommands(storeDB, 'order')).chain).toMatchObject({
			adoptedRevision: store.revision,
		});
	});

	// CodeRabbit on #3989 (round 2): another sender's newer answer recorded between the refresh's
	// read of the chain and its write stands; the refresh never writes the older snapshot over it.
	it('the post-answer refresh never overwrites a chain another sender recorded since its read', async () => {
		const { data } = await send('orders/5/payments', { payment: cash() });
		await settleCommand(storeDB, 'order', 'row-1', {
			answerRevision: data.revision!,
			answeredAt: Date.now(),
		});
		const newer = { answerRevision: 'sha256:newer', answeredAt: Date.now() + 10 };
		const read = journal.readOrderCommands;
		// The refresh reads the chain before and after it adopts; the answer lands after the second.
		jest
			.spyOn(journal, 'readOrderCommands')
			.mockImplementationOnce(read)
			.mockImplementationOnce(async (...args) => {
				const commands = await read(...args);
				await settleCommand(storeDB, 'order', null, newer);
				return commands;
			});
		await settleMoneyCommand(runtime, storeDB, 'order');
		expect((await readOrderCommands(storeDB, 'order')).chain).toEqual(newer);
	});

	// CodeRabbit on #3989 (round 3): only an answer recorded before the refresh began can be dated
	// behind its adoption (the clock-step correction). One another sender records while the refresh
	// runs came after the adopted document: it is never read as clock skew, so the resident does
	// not claim to hold it.
	it('an answer recorded during the refresh is never dated behind the adoption', async () => {
		const engine = runtime.engine as unknown as {
			require: (requirement: { readopt?: boolean }) => { ready: Promise<unknown> };
		};
		const refresh = engine.require;
		let later: { answerRevision: string; answeredAt: number } | undefined;
		engine.require = (requirement) => {
			const run = refresh(requirement);
			return {
				...run,
				ready: run.ready.then(async (result) => {
					later = { answerRevision: 'sha256:later', answeredAt: Date.now() };
					await settleCommand(storeDB, 'order', null, later);
					return result;
				}),
			};
		};
		await settleMoneyCommand(runtime, storeDB, 'order');
		engine.require = refresh;
		expect((await readOrderCommands(storeDB, 'order')).chain).toEqual(later);
		expect(await residentHoldsAnswer(runtime, storeDB, 'order')).toBe(false);
	});

	/** Another sender's work that lands inside each engine refresh, after its adoption: `call` is 1, 2, … */
	function duringRefresh(during: (call: number) => Promise<unknown>) {
		const engine = runtime.engine as unknown as {
			require: (requirement: { readopt?: boolean }) => { ready: Promise<unknown> };
		};
		const refresh = engine.require;
		let calls = 0;
		engine.require = (requirement) => {
			const run = refresh(requirement);
			const call = (calls += 1);
			return { ...run, ready: run.ready.then(async (result) => (await during(call), result)) };
		};
	}
	const readopts = () => requires.filter((requirement) => requirement.readopt === true);

	// The reviewer's liveness history on #4002 (pullrequestreview-6205414599): the store already
	// held another sender's answer when the close's refresh fetched, but the till journaled it while
	// that refresh ran. Nothing re-presses a close for the cashier, so its pre-flight looks again.
	it('a close whose pre-flight refresh another answer overtook refreshes once more and goes out', async () => {
		refreshWorks = false;
		await sendAndSettle('orders/5/payments', { payment: cash() }); // its refresh fails
		refreshWorks = true;
		duringRefresh(async (call) => {
			if (call === 1)
				await settleCommand(storeDB, 'order', null, {
					answerRevision: store.revision,
					answeredAt: Date.now(),
				});
		});
		requires = [];
		await send('orders/5/close');
		expect(store.completions).toBe(1);
		expect(readopts()).toHaveLength(2);
	});

	it('the pre-flight refreshes at most twice: a close overtaken by an answer in both refreshes refuses revision_unavailable', async () => {
		refreshWorks = false;
		await sendAndSettle('orders/5/payments', { payment: cash() });
		refreshWorks = true;
		duringRefresh((call) =>
			settleCommand(storeDB, 'order', null, {
				answerRevision: `sha256:later-${call}`,
				answeredAt: Date.now(),
			})
		);
		requires = [];
		await expect(send('orders/5/close')).rejects.toMatchObject({
			reason: 'revision_unavailable',
		});
		expect(readopts()).toHaveLength(2);
		expect(store.post).toHaveBeenCalledTimes(1);
		expect(await entries()).toEqual([]);
	});

	it('a pre-flight refresh that could not adopt is not repeated, even when an answer landed during it', async () => {
		refreshWorks = false;
		await sendAndSettle('orders/5/payments', { payment: cash() });
		refreshWorks = true;
		duringRefresh(async () => {
			await settleCommand(storeDB, 'order', null, {
				answerRevision: 'sha256:later',
				answeredAt: Date.now(),
			});
			throw new Error('offline');
		});
		requires = [];
		await expect(send('orders/5/close')).rejects.toMatchObject({
			reason: 'revision_unavailable',
		});
		expect(readopts()).toHaveLength(1);
	});

	// An answer whose response came back before the refresh wrote its adoption is dated behind it,
	// so the timestamps alone cannot say whether the adopted document holds it: the refresh that
	// did not know of it records no barrier for it. That answer's own refresh does.
	it('the post-answer refresh records no barrier for an answer journaled while it ran, even when its adoption is later', async () => {
		const { data } = await send('orders/5/payments', { payment: cash() });
		await settleCommand(storeDB, 'order', 'row-1', {
			answerRevision: data.revision!,
			answeredAt: Date.now(),
		});
		let b = { answerRevision: 'sha256:b', answeredAt: 0 };
		duringRefresh(async () => {
			b = { ...b, answeredAt: (await residentJSON()).sync.adopted!.at - 5 };
			await settleCommand(storeDB, 'order', null, b);
		});
		await settleMoneyCommand(runtime, storeDB, 'order');
		expect((await readOrderCommands(storeDB, 'order')).chain).toEqual(b);
	});

	// CodeRabbit on #4002 (round 1): rule 1 is the proof, not the timestamps. An answer recorded
	// during either refresh is not known to that refresh, whichever side of its adoption it is dated.
	it('a close whose second refresh is overtaken by an answer dated before its adoption refuses revision_unavailable', async () => {
		refreshWorks = false;
		await sendAndSettle('orders/5/payments', { payment: cash() });
		refreshWorks = true;
		duringRefresh(async (call) => {
			const adoptedAt = (await residentJSON()).sync.adopted!.at;
			await settleCommand(storeDB, 'order', null, {
				answerRevision: `sha256:later-${call}`,
				answeredAt: call === 1 ? Date.now() : adoptedAt - 1,
			});
		});
		requires = [];
		await expect(send('orders/5/close')).rejects.toMatchObject({
			reason: 'revision_unavailable',
		});
		expect(readopts()).toHaveLength(2);
		expect(store.completions).toBe(0);
	});

	it('a close whose refresh is overtaken by an answer dated before its adoption refreshes once more', async () => {
		refreshWorks = false;
		await sendAndSettle('orders/5/payments', { payment: cash() });
		refreshWorks = true;
		duringRefresh(async (call) => {
			if (call === 1)
				await settleCommand(storeDB, 'order', null, {
					answerRevision: store.revision,
					answeredAt: (await residentJSON()).sync.adopted!.at - 1,
				});
		});
		requires = [];
		await send('orders/5/close');
		expect(readopts()).toHaveLength(2);
		expect(store.completions).toBe(1);
	});

	// CodeRabbit on #4002 (round 1): a re-date another answer beat returns the chain that stands.
	it('a command after a lost re-date goes out under the answer that beat it', async () => {
		refreshWorks = false;
		await sendAndSettle('orders/5/payments', { payment: cash() }); // its refresh fails
		clock -= 1_000; // the clock steps back behind the answer: the re-date is owed
		refreshWorks = true;
		let refreshed = false;
		duringRefresh(async () => (refreshed = true));
		const read = journal.readOrderCommands;
		let beat: string | undefined;
		// The refresh's re-read of the chain is the first read after its adoption: another sender's
		// answer lands between it and the re-date's write.
		jest.spyOn(journal, 'readOrderCommands').mockImplementation(async (...args) => {
			const commands = await read(...args);
			if (refreshed && !beat) {
				store.n += 1; // another sender's command moved the order
				beat = store.revision;
				await settleCommand(storeDB, 'order', null, {
					answerRevision: beat,
					answeredAt: Date.now(),
				});
			}
			return commands;
		});
		await send('orders/5/payments', { payment: cash('row-2', '10.00') });
		expect(sentBodies()[1].revision).toBe(beat);
	});

	// A server-mode poll that settles the row moves the order on the store (routes §4.3).
	/** The poll settled the row on the store, which moved the order to the revision it answers. */
	async function pollSettles() {
		store.n += 1;
		const payment = { ...cash('leg-1', '10.00'), status: 'authorized' } as PaymentRow;
		await poster().mirror({ payment, order: store.summary() as never, revision: store.revision });
		return store.revision;
	}

	it('a status poll’s revision is stamped on the resident, without the post-answer refresh or a journal write, and the next void is sent once under it with no re-read', async () => {
		const polled = await pollSettles();
		expect(requires).toEqual([]);
		expect(await chain()).toBeNull();
		// Stamped for the next order push (the drain reads sync.revision); the adoption stays, so
		// the stamp claims no authority (ADR 0040 §1.3).
		const { sync } = await residentJSON();
		expect(sync.revision).toBe(polled);
		expect(sync.stamped).toEqual({ at: expect.any(Number) });
		expect(sync.adopted?.revision).toBe('sha256:r1');
		await poster()('orders/5/payments/leg-1/void', { reason: 'cancelled' });
		expect(requires).toEqual([]);
		expect(store.post).toHaveBeenCalledTimes(1);
		expect(sentBodies()[0].revision).toBe(polled);
	});

	it('an approved kind after a polled chain still re-adopts before it is sent', async () => {
		const polled = await pollSettles();
		await poster()('orders/5/close', {});
		expect(requires).toEqual([expect.objectContaining({ readopt: true })]);
		expect(store.post).toHaveBeenCalledTimes(1);
		expect(sentBodies()[0].revision).toBe(polled);
		expect(store.completions).toBe(1);
	});

	it('a poll leaves the journal’s chain as the command answer wrote it', async () => {
		await sendAndSettle('orders/5/payments', { payment: cash() });
		const { chain: before } = await readOrderCommands(storeDB, 'order');
		const polled = await pollSettles();
		expect(await chain()).toEqual(before);
		expect((await residentJSON()).sync).toMatchObject({
			revision: polled,
			stamped: { at: expect.any(Number) },
		});
	});

	it('a mirror without a revision leaves the chain and the stamp as they were', async () => {
		await sendAndSettle('orders/5/payments', { payment: cash() });
		const { chain: before } = await readOrderCommands(storeDB, 'order');
		const { sync } = await residentJSON();
		await poster().mirror({ payment: cash(), order: store.summary() as never });
		expect((await readOrderCommands(storeDB, 'order')).chain).toEqual(before);
		expect((await residentJSON()).sync).toEqual(sync);
	});

	it('a poll answered before a later adoption never replaces the stamp', async () => {
		store.n += 1;
		await adoptStore(false);
		const adopted = store.revision;
		clock -= 1_000_000; // the poll's answer dates before the adoption
		await pollSettles();
		expect((await residentJSON()).sync.revision).toBe(adopted);
		expect((await residentJSON()).sync.stamped).toBeUndefined();
		expect(await chain()).toBeNull();
	});

	it('an adoption that lands while the poll is being mirrored keeps its revision', async () => {
		store.n += 1;
		const payment = { ...cash('leg-1', '10.00'), status: 'authorized' } as PaymentRow;
		const polledRevision = store.revision;
		// The answer has arrived; a pull adopts a newer document during the mirror's own awaits.
		const original = moneyAnswer.mirrorMoneyAnswer;
		let adopted = '';
		jest.spyOn(moneyAnswer, 'mirrorMoneyAnswer').mockImplementationOnce(async (...args) => {
			const out = await original(...args);
			store.n += 1;
			await adoptStore(false);
			adopted = store.revision;
			return out;
		});
		await poster().mirror({ payment, order: store.summary() as never, revision: polledRevision });
		expect(adopted).not.toBe(polledRevision);
		expect((await residentJSON()).sync.revision).toBe(adopted);
		expect((await residentJSON()).sync.stamped).toBeUndefined();
		expect(await chain()).toBeNull();
	});

	it('a command answer’s post-answer refresh re-adopts over a poll’s stamp', async () => {
		await pollSettles();
		await sendAndSettle('orders/5/payments/leg-1/void', { reason: 'cancelled' });
		const { sync } = await residentJSON();
		expect(sync.revision).toBe(store.revision);
		expect(sync.adopted?.revision).toBe(sync.revision);
	});

	// Every terminal 2xx is mirrored with its revision (server-leg.ts), a command's as a poll's.
	it('a command answer mirrored with its revision stamps it: with the readopt failing, the next void goes out under it with no re-read', async () => {
		refreshWorks = false;
		const post = poster();
		const { data } = (await post('orders/5/payments/leg-1/intent', {})) as {
			data: { payment: PaymentRow; revision: string };
		};
		await post.mirror({ payment: data.payment, revision: data.revision });
		expect((await residentJSON()).sync).toMatchObject({
			revision: data.revision,
			stamped: { at: expect.any(Number) },
		});
		requires = [];
		await poster()('orders/5/payments/leg-1/void', { reason: 'cancelled' });
		expect(requires).toEqual([]);
		expect(sentBodies().at(-1)?.revision).toBe(data.revision);
	});

	it('a second poll’s summary lands under the stamp the first poll made', async () => {
		refreshWorks = false; // the intent's refresh fails: the resident keeps the sent revision
		const post = poster();
		await post('orders/5/payments/leg-1/intent', {});
		await post.settle();
		const payment = { ...cash('leg-1', '10.00'), status: 'authorized' } as PaymentRow;
		for (const status of ['pos-partial', 'processing']) {
			store.n += 1;
			store.status = status;
			await post.mirror({ payment, order: store.summary() as never, revision: store.revision });
		}
		expect((await residentJSON()).payload.status).toBe('processing');
		expect((await residentJSON()).sync.revision).toBe(store.revision);
	});
});

function poster(over: Partial<Parameters<typeof moneyCommandPoster>[0]> = {}) {
	return moneyCommandPoster({
		runtime,
		storeDB,
		orderUuid: 'order',
		post: store.post,
		approval,
		...over,
	});
}
const restart = () => resendOpenCommands(runtime, storeDB, 'order', { post: store.post });
const recover = () => recoverMoneyCommands(runtime, storeDB, { post: store.post });
const chain = async () => (await readOrderCommands(storeDB, 'order')).chain;

// A crash between an offline record's journal and its local mirror: at store-session start the
// till's ledger gets the row again, once.
it('a record journaled offline but never mirrored is mirrored again, once', async () => {
	await poster().defer('orders/5/payments', { payment: cash() });
	journal.noteUnansweredOffline(await entries());
	expect(await ledgerIds()).toEqual([]);
	await remirrorTakenOffline(runtime, storeDB);
	await remirrorTakenOffline(runtime, storeDB);
	expect(await ledgerIds()).toEqual(['row-1']);
	journal.noteUnansweredOffline(null);
});

// CodeRabbit on #4414: one order's failure never stops the re-mirror of the others, and is logged.
it('one order failing to re-mirror is logged, and the next order is still mirrored', async () => {
	const route = { orderUuid: 'order-a', kind: 'record' as const, target: null, rowId: 'row-a' };
	await claimRoute(storeDB, route, 'p', {
		...{ orderUuid: 'order-a', kind: 'record', path: 'orders/9/payments', target: null },
		...{ id: 'row-a', body: { payment: cash('row-a') }, approval, scope: 'test-scope' },
		...{ sentAt: null, sentRevision: null },
	});
	await journal.deferEntry(storeDB, 'order-a', 'row-a', 'p');
	await poster().defer('orders/5/payments', { payment: cash() });
	const all = Object.values(await journal.readMoneyJournal(storeDB)).flatMap((o) => o.entries);
	journal.noteUnansweredOffline(all);
	jest
		.spyOn(residents, 'findEngineResident')
		.mockRejectedValueOnce(new Error('storage unavailable'));
	// The mapped logger mock the source imports (`tests/__mocks__/logger.ts`).
	const log = jest.requireActual('@wcpos/utils/logger').getLogger();
	log.warn.mockClear();
	await remirrorTakenOffline(runtime, storeDB);
	expect(await ledgerIds()).toEqual(['row-1']);
	expect(log.warn).toHaveBeenCalledTimes(1);
	expect(log.warn).toHaveBeenCalledWith('Could not mirror a payment taken offline again', {
		context: { orderUuid: 'order-a', error: 'storage unavailable' },
	});
	journal.noteUnansweredOffline(null);
});

// Codex on #4414: the recovery can refuse the record after the re-mirror read the journal and
// before its write; the write re-checks the snapshot, so the refused payment is not reinserted.
it('a record the store refused after the re-mirror read the journal is not reinserted', async () => {
	await poster().defer('orders/5/payments', { payment: cash() });
	const read = await entries();
	journal.noteUnansweredOffline(read);
	const resident = jest.spyOn(residents, 'findEngineResident');
	resident.mockImplementationOnce(async (...args) => {
		// The refusal lands between the re-mirror's journal read and its write.
		await journal.refuseEntry(storeDB, 'order', 'row-1', null);
		journal.noteUnansweredOffline(await entries());
		return jest.requireActual('../src/mutations/resident').findEngineResident(...args);
	});
	await remirrorTakenOffline(runtime, storeDB);
	expect(await ledgerIds()).toEqual([]);
	journal.noteUnansweredOffline(null);
});

describe('moneyCommandPoster', () => {
	it('a capture retried through a fresh poster re-sends the journaled command, never a new one', async () => {
		store.modes = ['503'];
		await expect(poster()('orders/5/payments/leg-1/capture', { context: {} })).rejects.toThrow();
		const post = poster();
		await post('orders/5/payments/leg-1/capture', { context: {} });
		await post.settle();
		const [first, second] = sentBodies();
		expect(second.command_id).toBe(first.command_id);
		expect({ ...second, revision: null }).toEqual({ ...first, revision: null });
		expect(await entries()).toEqual([]);
	});

	// Get-or-create and claim happen in one serialised journal write (`claimRoute`).
	it('two posters racing one route send one command id; the other is told it is in flight', async () => {
		const results = await Promise.allSettled([
			poster()('orders/5/close', {}),
			poster()('orders/5/close', {}),
		]);
		expect(new Set(sentBodies().map(({ command_id }) => command_id)).size).toBe(1);
		expect(store.completions).toBe(1);
		expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
		expect(results.find(({ status }) => status === 'rejected')).toMatchObject({
			reason: { reason: 'in_flight' },
		});
	});

	it('with no approval a command freezes an open entry’s approval, else the resident’s total and currency', async () => {
		await writeResident((doc) => ({ ...doc, payload: { ...doc.payload, total: '77.00' } }));
		store.modes = ['drop'];
		await expect(
			poster({ approval: undefined })('orders/5/payments/leg-2/void', {})
		).rejects.toThrow();
		expect((await entries())[0].approval).toEqual({ total: '77.00', currency: 'USD' });
		// A resumed leg (no press) captures a leg whose intent is still journaled: its approval.
		store.modes = ['drop'];
		await expect(
			poster({ approval: { total: '77.00', currency: 'USD' } })(
				'orders/5/payments/leg-1/intent',
				{}
			)
		).rejects.toThrow();
		await writeResident((doc) => ({ ...doc, payload: { ...doc.payload, total: '55.00' } }));
		store.modes = ['drop'];
		await expect(
			poster({ approval: undefined })('orders/5/payments/leg-1/capture', {})
		).rejects.toThrow();
		const capture = (await entries()).find(({ kind }) => kind === 'capture')!;
		expect(capture.approval).toEqual({ total: '77.00', currency: 'USD' });
	});

	it('a path that is not a money route is refused: nothing sent, no journal entry', async () => {
		const post = jest.fn(async () => ({ data: { ok: true } }));
		await expect(poster({ post })('payment-methods/stripe/bootstrap', { a: 1 })).rejects.toThrow(
			'money_command_unknown_route'
		);
		await expect(poster({ post })('orders/5/payments/leg-1/status', {})).rejects.toThrow(
			'money_command_unknown_route'
		);
		expect(post).not.toHaveBeenCalled();
		expect(await entries()).toEqual([]);
	});

	// `wcpos_balance_outstanding`: another till recorded money the resident has not seen.
	it('a definitive refusal earns the next settle the corrective refresh, and records no answer chain', async () => {
		store.post.mockRejectedValueOnce(
			httpError(409, 'wcpos_balance_outstanding', { order: store.summary() })
		);
		const post = poster();
		await expect(post('orders/5/close', {})).rejects.toThrow('wcpos_balance_outstanding');
		expect(await entries()).toEqual([]);
		requires = [];
		await post.mirror({ order: store.summary() as never });
		expect(requires).toEqual([expect.objectContaining({ readopt: true })]);
		expect(await chain()).toBeNull();
	});

	// Sentry POS-31A: the tender's unknown-answer loop re-calls the same poster after the recovery
	// re-sent its record, got the 200 and settled it. A fresh freeze would mint new provenance under
	// the same row id, which the store answers 422 wcpos_command_conflict.
	const recordProvenance = () => {
		let n = 0;
		return jest.fn(async () => ({ register_id: 'reg', sale_time: `t${++n}` }));
	};
	const sentFor = (id: string) =>
		sentBodies().filter((b) => (b.payment as { id?: string } | undefined)?.id === id).length;

	it('a record retry after the recovery settled it neither freezes nor sends a second command (POS-31A)', async () => {
		const provenance = recordProvenance();
		const tender = poster({ provenance });
		const body = { payment: cash('row-1', '10.00') };
		store.modes = ['lose'];
		await expect(tender('orders/5/payments', body)).rejects.toThrow();
		await recover();
		expect(store.rows.has('row-1')).toBe(true);

		const sent = sentFor('row-1');
		const retry = tender('orders/5/payments', body);
		await expect(retry).rejects.toBeInstanceOf(MoneyCommandError);
		await expect(retry).rejects.toMatchObject({ reason: 'settled_elsewhere' });
		await expect(retry).rejects.not.toMatchObject({ phase: 'unsent' });
		expect(provenance).toHaveBeenCalledTimes(1);
		expect(sentFor('row-1')).toBe(sent);
		expect(await entries()).toHaveLength(0);
	});

	it('a fresh poster for a record another sender settled still freezes and sends it (POS-31A)', async () => {
		const provenance = recordProvenance();
		const body = { payment: cash('row-1', '10.00') };
		store.modes = ['lose'];
		await expect(poster({ provenance })('orders/5/payments', body)).rejects.toThrow();
		await recover();

		const sent = sentFor('row-1');
		await poster({ provenance })('orders/5/payments', body).catch(() => undefined);
		expect(provenance).toHaveBeenCalledTimes(2);
		expect(sentFor('row-1')).toBe(sent + 1);
	});

	// Only a record this poster dispatched can be settled elsewhere: a row id the store already holds
	// under another body is a foreign command, and its 422 is the store's definitive refusal.
	it('a first record whose id conflicts at the store surfaces the 422 refusal, never settled_elsewhere (POS-31A)', async () => {
		store.commands.set('row-1', { fingerprint: 'another body', answer: {} });
		const provenance = recordProvenance();
		const body = { payment: cash('row-1', '10.00') };

		const first = poster({ provenance })('orders/5/payments', body);
		await expect(first).rejects.toThrow('wcpos_command_conflict');
		await expect(first).rejects.not.toBeInstanceOf(MoneyCommandError);
		await expect(first).rejects.not.toMatchObject({ reason: 'settled_elsewhere' });
		await expect(first).rejects.toMatchObject({
			response: { status: 422, data: { code: 'wcpos_command_conflict' } },
		});
		expect(provenance).toHaveBeenCalledTimes(1);
		expect(sentFor('row-1')).toBe(1);
		// A definitive refusal settles the command: nothing is left for a re-send.
		expect(await entries()).toEqual([]);
	});
});

describe('defer: a record journaled offline (ADR 0040 Decided 1)', () => {
	it('defer journals a record as sent-undispatched, no POST', async () => {
		const deferred = await poster().defer('orders/5/payments', { payment: cash() });
		expect(store.post).not.toHaveBeenCalled();
		expect(deferred).toMatchObject({ id: 'row-1', kind: 'record', sentRevision: null });
		expect(await entries()).toEqual([
			expect.objectContaining({
				id: 'row-1',
				sentAt: expect.any(String),
				sentRevision: null,
				claimedBy: null,
			}),
		]);
		await expect(poster().defer('orders/5/close', {})).rejects.toThrow(
			'money_command_not_deferrable'
		);
	});

	it('defer on an already-journaled row id returns it', async () => {
		const first = await poster().defer('orders/5/payments', { payment: cash() });
		const again = await poster().defer('orders/5/payments', { payment: cash('row-1', '99.00') });
		expect(again).toMatchObject({ id: 'row-1', body: first.body, sentAt: first.sentAt });
		expect(await entries()).toEqual([expect.objectContaining({ id: 'row-1', claimedBy: null })]);
		expect(store.post).not.toHaveBeenCalled();
	});

	it('a failed re-send pre-flight keeps a deferred entry, owed its re-send', async () => {
		await poster().defer('orders/5/payments', { payment: cash() });
		await dirty();
		jest.mocked(pushRecord).mockRejectedValue(httpError(422, 'rest_invalid_param'));
		expect(await recover()).toEqual([]);
		expect(store.post).not.toHaveBeenCalled();
		expect(await entries()).toEqual([
			expect.objectContaining({ id: 'row-1', sentRevision: null, claimedBy: null }),
		]);
		expect(owedResend((await entries())[0], 'test-scope')).toBe(true);
	});

	it('a refused deferred record mirrors the failed row, settles, and is returned as refused', async () => {
		await poster().defer('orders/5/payments', { payment: cash() });
		const failed = { ...cash(), status: 'failed' } as PaymentRow;
		store.rows.set('row-1', failed); // the store stored the refused row as failed
		store.post.mockRejectedValueOnce(
			httpError(409, 'wcpos_order_already_paid', { payment: failed, order: store.summary() })
		);
		expect(await recover()).toEqual([
			{
				orderUuid: 'order',
				answers: [],
				refused: {
					code: 'wcpos_order_already_paid',
					row: expect.objectContaining({ id: 'row-1', status: 'failed' }),
					summary: expect.objectContaining({ status: 'pos-open' }),
				},
			},
		]);
		expect(await entries()).toEqual([]);
		expect(readLedger((await residentJSON()).payload.meta_data as never)).toEqual([
			expect.objectContaining({ id: 'row-1', status: 'failed' }),
		]);
		expect(await recover()).toEqual([]);
	});

	// POS-338: the store had already closed the order and stored nothing, so its answer carries no
	// row; the till's own journaled record is the money taken, and the refusal reports it.
	it('a deferred record refused because the order was closed is returned as refused with the journaled row', async () => {
		const deferred = await poster().defer('orders/5/payments', { payment: cash() });
		store.post.mockRejectedValueOnce(httpError(409, 'wcpos_invalid_transition', { status: 409 }));
		expect(await recover()).toEqual([
			{
				orderUuid: 'order',
				answers: [],
				refused: { code: 'wcpos_invalid_transition', row: deferred.body.payment, summary: null },
			},
		]);
		expect(deferred.body.payment).toEqual(cash());
		expect(await entries()).toEqual([]);
		expect(await recover()).toEqual([]);
	});

	it('refreshes a refused offline record once and never posts or reports it again', async () => {
		await poster().defer('orders/5/payments', { payment: cash() });
		store.post.mockRejectedValueOnce(httpError(409, 'wcpos_invalid_transition', { status: 409 }));
		expect(await recover()).toMatchObject([{ refused: { code: 'wcpos_invalid_transition' } }]);
		expect(await entries()).toEqual([]);
		expect(await recover()).toEqual([]);
		expect(store.post).toHaveBeenCalledTimes(1);
		expect(requires).toHaveLength(1);
	});

	it.each([false, true])(
		'a refusal holds the closure until refresh, with no second post or report (row returned: %s)',
		async (withRow) => {
			await poster().defer('orders/5/payments', { payment: cash() });
			refreshWorks = false;
			const payment = withRow ? { ...cash(), status: 'failed' } : undefined;
			store.post.mockRejectedValueOnce(httpError(409, 'wcpos_invalid_transition', { payment }));
			expect(await recover()).toMatchObject([
				{ refused: { code: 'wcpos_invalid_transition', row: payment ?? cash() } },
			]);
			expect((await entries()).map(journal.phaseOf)).toEqual(['refused']);
			expect(await journal.readAwaitingAnswer(storeDB, 'order')).toEqual([]);
			expect(await journal.readOrdersAwaitingAnswer(storeDB)).toEqual([
				{ id: cash().id, entry: (await entries())[0], orderUuid: 'order', sessionId: null },
			]);
			expect(await answerAdopted(runtime, storeDB, 'order')).toBe(true);
			expect(await recover()).toEqual([]);
			expect((await entries()).map(journal.phaseOf)).toEqual(['refused']);
			expect(requires).toHaveLength(2);
			refreshWorks = true;
			expect(await recover()).toEqual([]);
			expect(await entries()).toEqual([]);
			expect(store.post).toHaveBeenCalledTimes(1);
		}
	);

	it('drops a refused record when the order has left the till', async () => {
		await poster().defer('orders/5/payments', { payment: cash() });
		refreshWorks = false;
		store.post.mockRejectedValueOnce(httpError(409, 'wcpos_invalid_transition', { status: 409 }));
		await recover();
		expect((await entries()).map(journal.phaseOf)).toEqual(['refused']);
		await (await resident()).remove();
		expect(await recover()).toEqual([]);
		expect(await entries()).toEqual([]);
		expect(store.post).toHaveBeenCalledTimes(1);
	});

	it('re-sends another unanswered command even when the refused record cannot refresh', async () => {
		await poster().defer('orders/5/payments', { payment: cash() });
		refreshWorks = false;
		store.post.mockRejectedValueOnce(httpError(409, 'wcpos_invalid_transition', { status: 409 }));
		await recover();
		store.modes = ['drop'];
		await expect(poster()('orders/5/payments', { payment: cash('row-2') })).rejects.toThrow(
			'Network Error'
		);
		jest.spyOn(residents, 'findEngineResident').mockRejectedValueOnce(new Error('read failed'));
		expect(await restart()).toMatchObject([{ data: { payment: { id: 'row-2' } } }]);
		expect(sentBodies().map(({ payment }) => (payment as PaymentRow).id)).toEqual([
			'row-1',
			'row-2',
			'row-2',
		]);
		expect((await entries()).map(journal.phaseOf)).toEqual(['refused']);
	});

	it('a new record with the refused row id replaces it and posts the new body', async () => {
		await poster({ approval: { ...approval, total: '90.00' } }).defer('orders/5/payments', {
			payment: cash(),
		});
		store.modes = ['drop'];
		expect(await recover()).toEqual([]);
		expect((await entries()).map(journal.phaseOf)).toEqual(['unanswered']);
		refreshWorks = false;
		store.post.mockRejectedValueOnce(httpError(409, 'wcpos_invalid_transition', { status: 409 }));
		await recover();
		expect((await entries()).map(journal.phaseOf)).toEqual(['refused']);
		const payment = cash('row-1', '12.00');
		await poster({ approval: undefined })('orders/5/payments', { payment });
		expect(sentBodies()).toMatchObject([{ payment: cash() }, { payment: cash() }, { payment }]);
		expect((await entries()).map(journal.phaseOf)).toEqual(['unanswered']);
		expect((await entries())[0].approval).toEqual(approval);
	});

	it('deletes an online record immediately on refusal even without a refresh', async () => {
		refreshWorks = false;
		store.post.mockRejectedValueOnce(httpError(409, 'wcpos_invalid_transition', { status: 409 }));
		await expect(poster()('orders/5/payments', { payment: cash() })).rejects.toThrow(
			'wcpos_invalid_transition'
		);
		expect(await entries()).toEqual([]);
	});

	// POS-338 review: the row comes from the refused re-send only, never from a record the same
	// recovery answered before it.
	it('a close refused after its deferred record was answered is returned as refused with no row', async () => {
		await poster().defer('orders/5/payments', { payment: cash() });
		store.modes = ['drop'];
		await expect(poster()('orders/5/close', {})).rejects.toThrow('Network Error');
		const answer = store.post.getMockImplementation()!;
		store.post
			.mockImplementationOnce(answer)
			.mockRejectedValueOnce(httpError(409, 'wcpos_invalid_transition', { status: 409 }));
		expect(await recover()).toEqual([
			{
				orderUuid: 'order',
				// The record answered before the refusal is settled: its answer is returned with it.
				answers: [
					{ kind: 'record', data: expect.objectContaining({ payment: expect.anything() }) },
				],
				refused: { code: 'wcpos_invalid_transition', row: null, summary: null },
			},
		]);
		expect(store.rows.get('row-1')).toEqual(expect.objectContaining({ status: 'captured' }));
		expect(await entries()).toEqual([]);
	});
});

describe('Try again: resendOpenCommands', () => {
	it('provenance is minted once per command, rides every re-send, and only on the kinds the store stamps from', async () => {
		const provenance = jest.fn(async () => ({ register_id: 'reg', sale_counter: '7' }));
		store.modes = ['lose'];
		await expect(poster({ provenance })('orders/5/close', {})).rejects.toThrow();
		await restart();
		expect(provenance).toHaveBeenCalledTimes(1);
		expect(sentBodies()[1].provenance).toEqual({ register_id: 'reg', sale_counter: '7' });
		await poster({ provenance })('orders/5/payments/leg-1/void', {});
		expect(provenance).toHaveBeenCalledTimes(1);
		expect(sentBodies()[2]).not.toHaveProperty('provenance');
	});

	// C5-D3: Try again codes a refusal by the command it answered, and a void names its payment.
	it.each([
		['void', 'orders/5/payments/leg-1/void', {}, 'leg-1'],
		['close', 'orders/5/close', {}, null],
		['record', 'orders/5/payments', { payment: cash() }, null],
	])('a refused re-sent %s reads its kind, target and body', async (kind, url, body, target) => {
		store.modes = ['lose'];
		await expect(poster()(url, body)).rejects.toThrow();
		store.post.mockRejectedValueOnce(httpError(409, 'wcpos_invalid_transition'));
		const error = await restart().catch((thrown: unknown) => thrown);
		expect(refusedCommand(error)).toEqual({ kind, target, body: expect.objectContaining(body) });
	});

	it('an error no re-send answered reads no command', () => {
		expect(refusedCommand(new Error('x'))).toBeNull();
		expect(refusedCommand({ response: { status: 409 } })).toBeNull();
		expect(answeredBefore(new Error('x'))).toEqual([]);
	});

	// Greptile on #4159: a void answered before a later re-send threw is mirrored and settled, so a
	// later Try again never re-sends it; its answer rides the error for the caller to land.
	it('a re-send that throws carries the answers re-sent before it', async () => {
		store.modes = ['lose'];
		await expect(poster()('orders/5/payments/leg-1/void', {})).rejects.toThrow();
		store.modes = ['drop'];
		await expect(poster()('orders/5/payments/leg-2/void', {})).rejects.toThrow();
		const answer = store.post.getMockImplementation()!;
		store.post
			.mockImplementationOnce(answer)
			.mockRejectedValueOnce(httpError(409, 'wcpos_invalid_transition'));
		const error = await restart().catch((thrown: unknown) => thrown);
		expect(refusedCommand(error)).toMatchObject({ kind: 'void', target: 'leg-2' });
		expect(answeredBefore(error)).toEqual([
			{
				kind: 'void',
				data: expect.objectContaining({
					payment: expect.objectContaining({ id: 'leg-1', status: 'voided' }),
				}),
			},
		]);
	});

	// Greptile on #4163: a later failure that is not the store's (its mirror threw) carries them too.
	it('a re-send whose mirror throws carries the answers re-sent before it', async () => {
		store.modes = ['drop'];
		await expect(poster()('orders/5/payments/leg-1/void', {})).rejects.toThrow();
		store.modes = ['drop'];
		await expect(poster()('orders/5/payments/leg-2/void', {})).rejects.toThrow();
		const original = moneyAnswer.mirrorMoneyAnswer;
		jest.spyOn(moneyAnswer, 'mirrorMoneyAnswer').mockImplementation(async (...args) => {
			if (args[2].payment?.id === 'leg-2') throw new Error('mirror failed');
			return original(...args);
		});
		const error = await restart().catch((thrown: unknown) => thrown);
		expect(error).toMatchObject({ message: 'mirror failed' });
		expect(answeredBefore(error)).toEqual([
			{
				kind: 'void',
				data: expect.objectContaining({ payment: expect.objectContaining({ id: 'leg-1' }) }),
			},
		]);
	});

	// Greptile on #4164: the store-session recovery returns them too, refused or not.
	it('the recovery returns the answers re-sent before a re-send that threw', async () => {
		store.modes = ['drop'];
		await expect(poster()('orders/5/payments/leg-1/void', {})).rejects.toThrow();
		store.modes = ['drop'];
		await expect(poster()('orders/5/payments/leg-2/void', {})).rejects.toThrow();
		const answer = store.post.getMockImplementation()!;
		store.post.mockImplementationOnce(answer).mockRejectedValueOnce(new Error('Network Error'));
		expect(await recover()).toEqual([
			{
				orderUuid: 'order',
				answers: [
					{
						kind: 'void',
						data: expect.objectContaining({ payment: expect.objectContaining({ id: 'leg-1' }) }),
					},
				],
			},
		]);
	});

	it('a retired route is never re-sent', async () => {
		store.modes = ['lose'];
		const post = poster();
		await expect(post('orders/5/payments/leg-1/intent', {})).rejects.toThrow('Network Error');
		await post.retire('intent', 'leg-1');
		expect(await entries()).toEqual([]);
		expect(await restart()).toEqual([]);
		expect(store.post).toHaveBeenCalledTimes(1);
	});

	// Codex 4342609024 on #2831: the refusal settles the entry, so nothing else would correct the
	// resident's stale money.
	it('a replay refused as outstanding runs the corrective refresh before the refusal propagates', async () => {
		store.modes = ['lose'];
		await expect(poster()('orders/5/close', {})).rejects.toThrow('Network Error');
		store.total = '120.00'; // another till recorded money the resident has not seen
		store.n += 1;
		store.post.mockRejectedValueOnce(
			httpError(409, 'wcpos_balance_outstanding', { order: store.summary() })
		);
		requires = [];
		await expect(restart()).rejects.toThrow('wcpos_balance_outstanding');
		expect(requires).toEqual([expect.objectContaining({ readopt: true })]);
		expect((await residentJSON()).payload.total).toBe('120.00');
		expect(await entries()).toEqual([]);
	});

	it('an accepted cash record whose answer is lost is re-sent from the journal and makes no second row', async () => {
		store.modes = ['lose'];
		await expect(poster()('orders/5/payments', { payment: cash() })).rejects.toThrow();
		expect(await entries()).toHaveLength(1);
		await restart();
		const [first, second] = sentBodies();
		expect(JSON.stringify(second)).toBe(JSON.stringify(first));
		expect(store.rows.size).toBe(1);
		expect(await ledgerIds()).toEqual(['row-1']);
		expect(await entries()).toEqual([]);
	});

	// #3647: the answer carries R+ alone. Mirroring it without its R- reads as paid twice, with the
	// original still correctable; the refresh brings R+ and R- together.
	it('a re-sent correct mirrors only the order summary, never its R+ (#3647)', async () => {
		const original = cash('leg', '20.00');
		store.rows.set('leg', original);
		await writeResident((doc) => ({
			...doc,
			payload: { ...doc.payload, meta_data: withLedger(doc.payload.meta_data, [original]) },
		}));
		store.post.mockRejectedValueOnce(new Error('Network Error'));
		await expect(
			poster()('orders/5/payments/leg/correct', { method_id: 'pos_card' })
		).rejects.toThrow('Network Error');
		refreshWorks = false; // the follow-up refresh fails offline
		store.post.mockResolvedValueOnce({
			data: {
				payment: { ...cash('r-plus', '20.00'), corrects: 'leg' },
				order: store.summary(),
				revision: store.revision,
			},
		});
		expect(await restart()).toEqual([expect.objectContaining({ kind: 'correct' })]);
		expect(await ledgerIds()).not.toContain('r-plus');
		const rows = readLedger((await residentJSON()).payload.meta_data as never);
		expect(derive('20.00', rows, []).paid).toBe('20.00');
	});

	it('lost answer, then wcpos_payment_locked: the entry survives and the next re-send makes exactly one row', async () => {
		store.modes = ['lose'];
		await expect(poster()('orders/5/payments', { payment: cash() })).rejects.toThrow();
		store.post.mockRejectedValueOnce(httpError(409, 'wcpos_payment_locked'));
		await expect(restart()).rejects.toThrow('wcpos_payment_locked');
		expect((await entries())[0].sentAt).not.toBeNull();
		await restart();
		expect(store.rows.size).toBe(1);
		expect(await entries()).toEqual([]);
	});

	it('a crash after the 2xx and before the mirror keeps the entry; the re-send after the lease replays it', async () => {
		await poster()('orders/5/payments/leg-1/void', {}); // answered; the process dies before settle()
		const [entry] = await entries();
		// Until the dead process's lease lapses, a live sender may still settle it.
		await expect(restart()).rejects.toMatchObject({ reason: 'in_flight' });
		clock += CLAIM_LEASE_MS;
		await restart();
		expect(sentBodies()[1].command_id).toBe(entry.id);
		expect(store.commands.size).toBe(1);
		expect(await entries()).toEqual([]);
	});

	it.each([
		['intent', 'orders/5/payments/leg-1/intent', 'leg-1'],
		['submit', 'orders/5/payment-methods/cod/submit', 'attempt-1'],
	])(
		'an %s re-sent keeps its command id, which is not its own id, and runs once',
		async (_kind, url, own) => {
			store.modes = ['lose'];
			await expect(poster()(url, { attempt_id: 'attempt-1' })).rejects.toThrow();
			await restart();
			const [first, second] = sentBodies();
			expect(second.command_id).toBe(first.command_id);
			expect(second.command_id).not.toBe(own);
			expect(store.legs).toBe(1);
		}
	);

	// A replayed close is validated like a first close (CodeRabbit 4328977234 on #2798).
	it('Try again never settles a close on a malformed 2xx; the next re-send answers it', async () => {
		store.modes = ['lose'];
		await expect(poster()('orders/5/close', {})).rejects.toThrow('Network Error');
		store.modes = ['malformed'];
		await expect(restart()).rejects.toThrow('close_malformed_response');
		expect(await entries()).toHaveLength(1);
		expect(await restart()).toEqual([expect.objectContaining({ kind: 'close' })]);
		expect(await entries()).toEqual([]);
		expect(store.completions).toBe(1);
	});

	it.each([
		['a paid', 'completed', 0],
		['an open', 'pos-open', 1],
	])('a replayed close answered with no completion and %s summary', async (_, status, kept) => {
		store.modes = ['lose'];
		await expect(poster()('orders/5/close', {})).rejects.toThrow('Network Error');
		store.status = status;
		store.modes = ['unstamped'];
		if (kept) await expect(restart()).rejects.toThrow('close_malformed_response');
		else
			expect(await restart()).toEqual([
				{ kind: 'close', data: expect.objectContaining({ completion: null }) },
			]);
		expect(await entries()).toHaveLength(kept);
	});

	// A replayed submit or cancel cannot carry the stamp change its first answer made; only the
	// store's document does (Codex 4333124084 on #2798).
	it.each([
		['submit', 'orders/5/payment-methods/g/submit', { attempt_id: 'a-1', values: {} }],
		['cancel', 'orders/5/payment-methods/g/cancel', { attempt_id: 'a-1' }],
	])(
		'a replayed %s stays journaled until the refresh adopts the store’s document',
		async (_, url, body) => {
			store.modes = ['lose'];
			await expect(poster()(url, body)).rejects.toThrow('Network Error');
			refreshWorks = false;
			await expect(restart()).rejects.toThrow('money_command_unconfirmed');
			expect(await entries()).toEqual([expect.objectContaining({ claimedBy: null })]);
			refreshWorks = true;
			expect(await restart()).toHaveLength(1);
			expect(await entries()).toEqual([]);
		}
	);

	/** The refresh completes, but another write lands the adoption: its own task wrote nothing. */
	function refreshLanding(write: () => Promise<unknown>) {
		Object.assign(runtime.engine, {
			require: () => ({
				ready: write().then(() => ({ action: 'fetched', appliedRecordIds: [] })),
				release: () => undefined,
				queryKey: '',
			}),
		});
	}

	// The same-millisecond pull case moved to sync-engine's naked-revision suite: the proof is the
	// refresh's own task, so no stamp or time on the resident can stand in for it.
	it('a replayed submit is not confirmed by a pull another drain adopted while it was replayed', async () => {
		store.modes = ['lose'];
		await expect(
			poster()('orders/5/payment-methods/g/submit', { attempt_id: 'a-1', values: {} })
		).rejects.toThrow('Network Error');
		refreshLanding(() => adoptStore(true)); // the normal pull, not the refresh's task
		await expect(restart()).rejects.toThrow('money_command_unconfirmed');
		expect(await entries()).toHaveLength(1);
	});

	it('a replayed submit is not confirmed by an older adoption landing while its refresh writes nothing', async () => {
		store.modes = ['lose'];
		await expect(
			poster()('orders/5/payment-methods/g/submit', { attempt_id: 'a-1', values: {} })
		).rejects.toThrow('Network Error');
		refreshLanding(() =>
			writeResident((doc) => ({
				...doc,
				sync: { ...doc.sync, adopted: { revision: doc.sync.revision, at: Date.now() } },
			}))
		);
		await expect(restart()).rejects.toThrow('money_command_unconfirmed');
		expect(await entries()).toHaveLength(1);
	});

	// A command settled between the snapshot and the claim is gone (adversarial 2 on #2798).
	it('a replaying poster never freezes a new command when the journaled one is gone', async () => {
		await expect(poster({ replay: true })('orders/5/close', {})).rejects.toThrow(
			'money_command_unclaimed'
		);
		expect(store.post).not.toHaveBeenCalled();
		expect(await entries()).toEqual([]);
	});
});

describe('the store-session recovery', () => {
	it('a send that throws frees its claim at once, and an abandoned answer frees it after the lease', async () => {
		store.modes = ['lose'];
		await expect(poster()('orders/5/payments/leg/capture', {})).rejects.toThrow('Network Error');
		expect((await entries())[0].claimedBy).toBeNull();
		expect(await recover()).toHaveLength(1);
		expect(await entries()).toEqual([]);

		await poster()('orders/5/payments/leg-2/void', {}); // answered; the caller never settles
		expect(await recover()).toEqual([]);
		clock += CLAIM_LEASE_MS;
		expect(await recover()).toHaveLength(1);
		expect(await entries()).toEqual([]);
	});

	it('re-sends a sent, unanswered command with no tender on screen, and settles it', async () => {
		store.modes = ['lose'];
		await expect(poster()('orders/5/close', {})).rejects.toThrow('Network Error');
		expect(await recover()).toEqual([
			{ orderUuid: 'order', answers: [expect.objectContaining({ kind: 'close' })] },
		]);
		expect(store.completions).toBe(1);
		expect(await entries()).toEqual([]);
	});

	it('leaves a command on the wire from this process to its sender', async () => {
		let answer!: () => void;
		const held = new Promise<void>((resolve) => (answer = resolve));
		const sending = poster({
			post: async (url, body) => {
				await held;
				return store.post(url, body);
			},
		})('orders/5/close', {});
		while ((await entries())[0]?.sentAt == null)
			await new Promise((resolve) => setTimeout(resolve, 0));
		expect(await recover()).toEqual([]);
		answer();
		await sending;
		expect(store.post).toHaveBeenCalledTimes(1);
	});

	it('is a no-op fired after the answer and before the settle', async () => {
		const post = poster();
		await post('orders/5/close', {});
		expect(await recover()).toEqual([]);
		expect(store.post).toHaveBeenCalledTimes(1);
		await post.mirror({});
		expect(await entries()).toEqual([]);
	});

	it('is a no-op fired during a stale adoption and its re-send', async () => {
		let adopting!: () => void;
		const adoption = new Promise<void>((resolve) => (adopting = resolve));
		const adopt = runtime.engine.adoptOrderSnapshot as jest.Mock;
		const real = adopt.getMockImplementation()!;
		adopt.mockImplementationOnce(async (payload: Record<string, unknown>) => {
			await adoption;
			return real(payload);
		});
		store.modes = ['stale'];
		const sending = poster()('orders/5/payments/leg/capture', {});
		while (adopt.mock.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 0));
		expect(await recover()).toEqual([]);
		adopting();
		await sending;
		expect(store.post).toHaveBeenCalledTimes(2);
	});

	// The session retries an owed command on `RECOVERY_RETRY_DELAYS_MS` (Codex 4333265115).
	it('leaves a re-send that got no definitive answer owed, and answers it on the next run', async () => {
		store.modes = ['lose'];
		await expect(poster()('orders/5/close', {})).rejects.toThrow('Network Error');
		store.modes = ['malformed'];
		expect(await recover()).toEqual([]);
		expect(await entries()).toHaveLength(1);
		expect(owedResend((await entries())[0], 'test-scope')).toBe(true);
		expect(await recover()).toEqual([
			{ orderUuid: 'order', answers: [expect.objectContaining({ kind: 'close' })] },
		]);
		expect(await entries()).toEqual([]);
	});

	// A thrown read is not an absence: the command stays journaled and owed, so the session
	// retries it on RECOVERY_RETRY_DELAYS_MS.
	it('a resident lookup that rejects leaves the command journaled and asks for a retry', async () => {
		store.modes = ['lose'];
		await expect(poster()('orders/5/payments/leg/capture', {})).rejects.toThrow('Network Error');
		const lookup = jest
			.spyOn(residents, 'findEngineResident')
			.mockRejectedValue(new Error('storage read failed'));
		expect(await recover()).toEqual([]);
		expect(await entries()).toEqual([
			expect.objectContaining({ kind: 'capture', claimedBy: null }),
		]);
		expect(owedResend((await entries())[0], 'test-scope')).toBe(true);
		expect(store.post).toHaveBeenCalledTimes(1);
		lookup.mockRestore();
		expect(await recover()).toEqual([
			{ orderUuid: 'order', answers: [expect.objectContaining({ kind: 'capture' })] },
		]);
	});

	// A poster's new command is unsent and claimed while its pre-flight runs (CodeRabbit 4332935302).
	it('never deletes an unsent command another poster has claimed', async () => {
		store.modes = ['lose'];
		await expect(poster()('orders/5/payments/leg/capture', {})).rejects.toThrow('Network Error');
		const fresh: MoneyCommandEntry = {
			orderUuid: 'order',
			kind: 'close',
			path: 'orders/5/close',
			target: null,
			id: 'close-in-preflight',
			body: {},
			approval,
			sentAt: null,
			sentRevision: null,
			scope: 'test-scope',
		};
		const route = { orderUuid: 'order', kind: 'close', target: null, rowId: null } as const;
		expect(await claimRoute(storeDB, route, 'cashier-tab', fresh)).toMatchObject({
			status: 'created',
		});
		expect(await recover()).toHaveLength(1);
		expect(await entries()).toEqual([expect.objectContaining({ id: 'close-in-preflight' })]);
	});

	// The journal is per store, the orders per cashier scope (Codex 4333124076, 4333445290).
	it('a command records its scope, and recovery and Try again re-send only the active scope’s', async () => {
		store.modes = ['lose'];
		await expect(poster()('orders/5/payments/leg/capture', {})).rejects.toThrow('Network Error');
		expect((await entries())[0]).toMatchObject({ scope: 'test-scope' });
		const theirs: MoneyCommandEntry = {
			orderUuid: 'order',
			kind: 'close',
			path: 'orders/5/close',
			target: null,
			id: 'their-close',
			body: {},
			approval,
			sentAt: null,
			sentRevision: null,
			scope: 'another-cashier',
		};
		const route = { orderUuid: 'order', kind: 'close', target: null, rowId: null } as const;
		await claimRoute(storeDB, route, 'x', theirs);
		await markSent(storeDB, 'order', 'their-close', 'sha256:r1', 'x');
		clock += CLAIM_LEASE_MS;
		expect(await restart()).toEqual([expect.objectContaining({ kind: 'capture' })]);
		expect(await recover()).toEqual([]);
		expect(store.post.mock.calls.map(([url]) => url)).not.toContain('orders/5/close');
		expect(await entries()).toEqual([expect.objectContaining({ id: 'their-close' })]);
	});

	it('retires a settled chain once the resident adopts a later revision than its post-answer refresh', async () => {
		const post = poster();
		const { data } = (await post('orders/5/payments', { payment: cash() })) as {
			data: { payment: PaymentRow };
		};
		await post.mirror({ payment: data.payment });
		expect(await chain()).toMatchObject({ adoptedRevision: store.revision });
		await recover();
		expect(await chain()).not.toBeNull();
		store.n += 1; // another till moves the order; the pull adopts the newer document
		await adoptStore(false);
		await recover();
		expect(await chain()).toBeNull();
	});

	it('never retires the chain of an order with an open entry', async () => {
		const post = poster();
		const { data } = (await post('orders/5/payments', { payment: cash() })) as {
			data: { payment: PaymentRow };
		};
		await post.mirror({ payment: data.payment });
		store.modes = ['lose', '503']; // the recovery's re-send fails: the entry stays open
		await expect(post('orders/5/payments', { payment: cash('row-2') })).rejects.toThrow();
		store.n += 1;
		await adoptStore(false);
		await recover();
		expect(await chain()).not.toBeNull();
	});
});

// The completion's guard (#2859): it skips its second whole-order read only when the answers
// are adopted, which no open command and a resident holding the last answer prove together.
describe('answerAdopted', () => {
	it('is false while a command is still journaled', async () => {
		await claim('orders/5/close', {});
		expect(await answerAdopted(runtime, storeDB, 'order')).toBe(false);
	});

	it('is true once the answer is settled and its post-answer refresh adopted the document', async () => {
		const post = poster();
		const { data } = (await post('orders/5/payments', { payment: cash() })) as {
			data: { payment: PaymentRow };
		};
		await post.mirror({ payment: data.payment });
		expect(await entries()).toEqual([]);
		expect(await answerAdopted(runtime, storeDB, 'order')).toBe(true);
	});

	it('is false once the answer is settled but the refresh adopted nothing', async () => {
		const post = poster();
		const { data } = (await post('orders/5/payments', { payment: cash() })) as {
			data: { payment: PaymentRow };
		};
		refreshWorks = false;
		await post.mirror({ payment: data.payment });
		expect(await entries()).toEqual([]);
		expect(await answerAdopted(runtime, storeDB, 'order')).toBe(false);
	});
});

describe('MoneyCommandError.phase: the phase before this send', () => {
	it('a fresh command refused in its pre-flight never left the till: unsent', async () => {
		await dirty();
		jest.mocked(pushRecord).mockRejectedValue(httpError(401, 'rest_not_logged_in'));
		const error = await send('orders/5/payments', { payment: cash() }).catch((e: unknown) => e);
		expect(error).toMatchObject({ reason: 'preflight_failed', phase: 'unsent' });
	});

	it('a re-send refused because another poster holds it was dispatched: unanswered', async () => {
		store.modes = ['lose'];
		await expect(poster()('orders/5/payments/leg/capture', {})).rejects.toThrow('Network Error');
		await claim('orders/5/payments/leg/capture', {}, { claimant: 'other-tab' });
		const error = await poster()('orders/5/payments/leg/capture', {}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(MoneyCommandError);
		expect(error).toMatchObject({ reason: 'in_flight', phase: 'unanswered' });
	});
});

// A crash between claimRoute and markSent leaves a never-sent entry: nothing reached the store,
// so the online recovery drops it once its claim lapses (Codex 4355660786 on #2865).
describe('the store-session recovery drops crash leftovers', () => {
	const route = { orderUuid: 'order', kind: 'close', target: null, rowId: null } as const;
	const leftover = (id: string, scope = 'test-scope'): MoneyCommandEntry => ({
		orderUuid: 'order',
		kind: 'close',
		path: 'orders/5/close',
		target: null,
		id,
		body: {},
		approval,
		sentAt: null,
		sentRevision: null,
		scope,
	});

	it('drops an unheld leftover of the active scope, sending nothing', async () => {
		await claimRoute(storeDB, route, 'crashed-tab', leftover('left'));
		clock += CLAIM_LEASE_MS;
		expect(await recover()).toEqual([]);
		expect(await entries()).toEqual([]);
		expect(store.post).not.toHaveBeenCalled();
	});

	it('keeps one a live poster holds: its pre-flight is running', async () => {
		await claimRoute(storeDB, route, 'cashier-tab', leftover('in-preflight'));
		expect(await recover()).toEqual([]);
		expect(await entries()).toEqual([expect.objectContaining({ id: 'in-preflight' })]);
	});

	// Codex on #2892: chains outlive their orders for days; a run over settled orders writes nothing.
	it('makes no journal write over settled orders whose entries are empty', async () => {
		for (let i = 0; i < 5; i++)
			await settleCommand(storeDB, `settled-${i}`, null, {
				answerRevision: 'r',
				answeredAt: clock,
			});
		const revision = async () => (await storeDB.getLocal('money-commands'))!.revision;
		const before = await revision();
		expect(await recover()).toEqual([]);
		expect(await revision()).toBe(before);
	});

	it("keeps another scope's: only its own session judges it", async () => {
		await claimRoute(storeDB, route, 'crashed-tab', leftover('theirs', 'another-cashier'));
		clock += CLAIM_LEASE_MS;
		expect(await recover()).toEqual([]);
		expect(await entries()).toEqual([expect.objectContaining({ id: 'theirs' })]);
	});
});

// Codex 5076493135 / Greptile 5076527321 on #4406: the recovery's activity is per order. While its
// run waits on order B's POST, order A, already attempted and released, is owed Try again.
it("the gate gives Try again back for an order the recovery's run has passed, while another hangs", async () => {
	const journalSent = async (orderUuid: string) => {
		const entry: MoneyCommandEntry = {
			orderUuid,
			kind: 'close',
			path: 'orders/5/close',
			target: null,
			id: `close-${orderUuid}`,
			body: {},
			approval,
			sentAt: null,
			sentRevision: null,
			scope: 'test-scope',
		};
		await claimRoute(storeDB, { orderUuid, kind: 'close', target: null, rowId: null }, 'p', entry);
		await markSent(storeDB, orderUuid, entry.id, store.revision, 'p');
		await journal.releaseClaim(storeDB, orderUuid, entry.id, 'p');
	};
	// Order A has no resident: its re-send fails before it posts, and releases its claim.
	await journalSent('order-a');
	await journalSent('order');
	let drop!: () => void;
	store.post.mockImplementationOnce(
		() => new Promise((_resolve, reject) => (drop = () => reject(new Error('Network Error'))))
	);
	const recovery = moneyCommandRecovery({
		runtime,
		storeDB,
		client: () => ({ post: store.post }),
		online: () => true,
		due: () => undefined,
	});
	const run = recovery.recover();
	for (let i = 0; i < 100 && store.post.mock.calls.length === 0; i++)
		await new Promise((resolve) => setTimeout(resolve, 5));
	expect(store.post).toHaveBeenCalledTimes(1);
	expect(await firstValueFrom(journal.observeTenderGate(storeDB, 'order-a'))).toBe(true);
	expect(await firstValueFrom(journal.observeGateSending(storeDB, 'order-a'))).toBe(false);
	expect(await firstValueFrom(journal.observeGateSending(storeDB, 'order'))).toBe(true);
	drop();
	await run;
	recovery.suspend();
});
