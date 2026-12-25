/**
 * One register, two tills (#4225): the store's side of the register for two browser contexts.
 *
 * Covers: two tills opening the same register, the second one refused with a 409 and its session
 * joined to the first, the joined session's figures, and the closure of both.
 * Fakes: counters, sessions, movements and closures, in memory and shared by both tills, so no
 * real till or cash ledger is changed. Orders and payments are real, but an order reaches the
 * store without its session stamp: the store never saw that session, and its Store health would
 * list it as unknown. The app gets its stamp back in every answer that carries the order.
 */
import { expect, type Page, type Route, type TestInfo } from '@playwright/test';

import { getStoreUrl, hydrateAuthenticatedPage, isRouteTeardownError } from '../fixtures';
import { errorStack } from '../request-text';
import { SUITE_REGISTER_NAME } from '../suite-register';
import { rewrapWireBody, unwrapWireBody } from '../wire-envelope';
import { flagCashier, minor, serverGmt, wirePath } from './register-wire-stub';

type Row = Record<string, unknown>;

/** A cash sale as the store holds it, told to the stub by the spec that made it. */
export interface TillSale {
	orderId: number;
	total: string;
	/** The session the sale was made in: the refused till's own, also after the join. */
	sessionId: string;
	ledgerRow: Row;
}

export type TwoTillStore = ReturnType<typeof twoTillStore>;

const REGISTER_ROUTES = /\/wcpos\/v2\/(cashier\/|registers|sessions|movements|closures)/;
const ORDER_ROUTES = /\/wcpos\/v2\/(push\/)?orders(\/|$)/;
const SESSION_STAMP = '_wcpos_session';
const RECORD_UUID = '_woocommerce_pos_uuid';

/** Four-decimal strings, as the store serves register money. */
const money = (amount: number) => (amount / 10_000).toFixed(4);

/** Every record in a JSON body that carries a uuid in its `meta_data`, however deep it sits. */
function eachRecord(value: unknown, visit: (uuid: string, record: Row, meta: Row[]) => void) {
	if (typeof value !== 'object' || value === null) return;
	const meta = (value as Row).meta_data;
	if (Array.isArray(meta)) {
		const uuid = meta.find((entry: Row) => entry?.key === RECORD_UUID)?.value;
		if (typeof uuid === 'string') visit(uuid, value as Row, meta);
	}
	for (const child of Object.values(value)) eachRecord(child, visit);
}

export function twoTillStore() {
	const sessions = new Map<string, Row>();
	const sales: TillSale[] = [];
	const closures: Row[] = [];
	const cut = new Set<Page>();
	/** The session stamps held back from the store, by order uuid. */
	const stamps = new Map<string, Row>();
	let register: Row | null = null;

	const own = () => [...sessions.values()].find((row) => !row.joined_session_id) ?? null;

	/** A session's own figures plus those of the sessions joined to it; a joined float is not cash. */
	const detail = (session: Row): Row => {
		const joined = [...sessions.values()].filter((row) => row.joined_session_id === session.id);
		const members = [session, ...joined].map((row) => row.id);
		const counted = sales.filter((sale) => members.includes(sale.sessionId));
		const cashSales = counted.reduce((sum, sale) => sum + minor(sale.total), 0);
		const orderIds = counted.map((sale) => sale.orderId);
		const none = { amount: money(0), count: 0 };
		return {
			...session,
			joined_sessions: joined.map(({ id, opened_at_gmt, opened_by, counted_float }) => ({
				id,
				opened_at_gmt,
				opened_by,
				counted_float,
			})),
			movements: [],
			sales_count: counted.length,
			sale_order_ids: orderIds,
			order_ids: orderIds,
			ledger_row_ids: counted.map((sale) => sale.ledgerRow.id),
			ledger_rows: counted.map(({ ledgerRow }) => ({
				id: ledgerRow.id,
				updated_at_gmt: ledgerRow.updated_at_gmt,
				status: ledgerRow.status,
				version: ledgerRow.version,
			})),
			refund_ids: [],
			refunds: [],
			as_of_gmt: serverGmt(new Date().toISOString()),
			expected: { cash: money(minor(session.counted_float) + cashSales) },
			terms: {
				float: session.counted_float,
				cash_sales: { amount: money(cashSales), count: counted.length },
				paid_in: [],
				paid_out: { ...none, note: null },
				cash_refunds: none,
				cash_corrections: money(0),
				no_sales: 0,
				voids: 0,
			},
		};
	};

	/** 201 for the register's open session, the 409 for one that lost the race; the same on a resend. */
	const open = (body: Row) => {
		const winner = own();
		const joins = winner && winner.status !== 'closed' ? winner.id : null;
		const row: Row = sessions.get(String(body.id)) ?? {
			id: body.id,
			register_id: body.register_id,
			store_id: null,
			status: joins ? 'closed' : 'open',
			opened_at_gmt: serverGmt(body.opened_at),
			business_day: body.business_day,
			opened_by: 0,
			expected_float: null,
			counted_float: money(minor(body.counted_float)),
			joined_session_id: joins,
			closed_at_gmt: null,
		};
		sessions.set(String(body.id), row);
		if (!row.joined_session_id) return { status: 201, json: row };
		return {
			status: 409,
			json: {
				code: 'wcpos_session_already_open',
				message: 'This register already has an open session.',
				data: { status: 409, joined: true, session_id: row.joined_session_id },
			},
		};
	};

	const close = (body: Row) => {
		closures.push(body);
		// The real route's refusal of a non-ISO `opened_at` (monorepo#3251).
		if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(String(body.opened_at)))
			return { status: 400, json: { code: 'rest_invalid_param' } };
		const { cash } = detail(sessions.get(String(body.session_id))!).expected as { cash: string };
		const variance = money(minor((body.counted as Row | undefined)?.cash) - minor(cash));
		const figures = { expected: { cash }, variance: { cash: variance } };
		return { status: 201, json: { ...body, print_count: 0, findings: {}, ...figures } };
	};

	const answer = (method: string, path: string, body: Row): { status?: number; json: unknown } => {
		const [, collection, id, action] = /\/v2\/(\w+)(?:\/([^/]+))?(?:\/(\w+))?$/.exec(path) ?? [];
		const post = method === 'POST';
		const session = sessions.get(id);
		const counters = { perpetual_sales_total: '0', perpetual_refunds_total: '0' };
		if (collection === 'registers' && id && !post)
			return { json: { id, counters: { last_closure_number: 0, ...counters } } };
		if (collection === 'closures' && !id) return post ? close(body) : { json: [] };
		if (collection === 'sessions' && !id) {
			if (post) return open(body);
			return { json: [...sessions.values()].filter((row) => !row.joined_session_id) };
		}
		if (collection === 'sessions' && session && !action) return { json: detail(session) };
		if (collection === 'sessions' && session && action === 'status' && post) {
			Object.assign(session, body, body.status === 'closed' ? { closed_at_gmt: body.at } : {});
			return { status: 201, json: session };
		}
		// Nothing in this walk needs another route, and none may reach the real store.
		return { status: 501, json: { code: 'two_till_stub_unanswered', message: path } };
	};

	/** The real list, narrowed to the suite's register, on a store where nothing is open. */
	const listRegisters = async (route: Route) => {
		const response = await route.fetch();
		if (!response.ok()) return route.fulfill({ response });
		const body = (await response.json()) as unknown;
		const rows = unwrapWireBody(body) as Row[];
		register = rows.find((row) => row.name === SUITE_REGISTER_NAME) ?? null;
		const fresh = { default_float: '100', session: null, last_closure: null };
		const listed = register ? [{ ...register, ...fresh }] : [];
		return route.fulfill({ response, json: rewrapWireBody(body, listed) });
	};

	/** Orders are real: only the session stamp is held back on the way out and put back on return. */
	const passOrder = async (route: Route) => {
		const sent = route.request().postData();
		let postData: string | undefined;
		if (sent?.includes(`"${SESSION_STAMP}"`)) {
			const body = JSON.parse(sent) as unknown;
			eachRecord(body, (uuid, record, meta) => {
				const stamp = meta.find((entry) => entry.key === SESSION_STAMP);
				if (!stamp) return;
				stamps.set(uuid, stamp);
				record.meta_data = meta.filter((entry) => entry !== stamp);
			});
			postData = JSON.stringify(body);
		}
		if (stamps.size === 0) return route.fallback();
		const response = await route.fetch({ postData });
		const text = await response.text();
		if (![...stamps.keys()].some((uuid) => text.includes(uuid))) return route.fulfill({ response });
		const json = JSON.parse(text) as unknown;
		eachRecord(json, (uuid, _record, meta) => {
			const stamp = stamps.get(uuid);
			if (stamp && !meta.some((entry) => entry.key === SESSION_STAMP)) meta.push(stamp);
		});
		return route.fulfill({ response, json });
	};

	const handle = async (page: Page, origin: string, route: Route) => {
		const request = route.request();
		const url = new URL(request.url());
		const path = wirePath(url);
		if (url.origin !== origin) return route.fallback();
		if (!REGISTER_ROUTES.test(path))
			return ORDER_ROUTES.test(path) ? passOrder(route) : route.fallback();
		if (cut.has(page) && /\/v2\/sessions(\/|$)/.test(path))
			return route.abort('internetdisconnected');
		const headers = {
			'access-control-allow-origin': '*',
			'access-control-allow-methods': 'GET, POST, OPTIONS',
			'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '*',
		};
		if (request.method() === 'OPTIONS') return route.fulfill({ status: 200, headers });
		// No close time: an Overdue pill would hang on the store's clock, not on the walk.
		if (path.includes('/cashier/')) return flagCashier(route, { expected_close_time: '' });
		if (path.endsWith('/registers')) return listRegisters(route);
		const body = request.method() === 'POST' ? (request.postDataJSON() as Row) : {};
		return route.fulfill({ headers, ...answer(request.method(), path, body) });
	};

	const boot = async (page: Page, testInfo: TestInfo) => {
		const origin = new URL(getStoreUrl(testInfo)).origin;
		await hydrateAuthenticatedPage(page, testInfo, {
			beforeBoot: async () => {
				await page.route('**/*', (route) =>
					handle(page, origin, route).catch(async (error: unknown) => {
						if (isRouteTeardownError(error)) return;
						// A throw here would kill the worker; an aborted request fails this test alone.
						console.warn(
							'[two-till-wire-stub] Route handler failed; aborting request:',
							errorStack(error)
						);
						await route.abort().catch(() => {});
					})
				);
			},
		});
		await expect
			.poll(() => register?.name, {
				message: `the store must list a register named "${SUITE_REGISTER_NAME}"`,
				timeout: 60_000,
			})
			.toBe(SUITE_REGISTER_NAME);
	};

	return {
		/** Boot a till on this store: the saved login, sessions on, the register routes answered here. */
		boot,
		/** Cut one till off the sessions routes only, and let it back in. */
		cutOff: (page: Page) => void cut.add(page),
		letBackIn: (page: Page) => void cut.delete(page),
		addSale: (sale: TillSale) => void sales.push(sale),
		/** The register's session as `GET sessions/<id>` answers it, or null before the first open. */
		currentSession: () => (own() ? detail(own()!) : null),
		/** The closure bodies the app pushed, in order. */
		closures,
	};
}
