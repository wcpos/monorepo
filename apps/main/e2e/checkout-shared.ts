import {
	type APIRequestContext,
	expect,
	type Page,
	type Response,
	type TestInfo,
} from '@playwright/test';

import { tryAddRunPrivateSimpleProduct } from './checkout-probe';
import { ensureRegisterOpen, getStoreUrl, wcposRestRoute } from './fixtures';
import {
	cartRecordUuid,
	createPushOrdersResponseMatcher,
	liveOrderTest as liveTest,
	newRunLabel,
	orderIdFromPaymentFrame,
	readCartMoney,
	readOrder,
	type ServerOrder,
	stampRunLabel,
	type TrackedOrder,
} from './order-lifecycle';
import {
	resolveProbeAuthorization,
	type StoreAuthorization,
	storeRequestOptions,
} from './probe-credential';

export function digitsOf(value: string): string {
	return value.replace(/\D/g, '');
}

/** Digits after the last decimal separator of a shown amount: its minor-unit precision. */
export function decimalPlaces(text: string): number {
	return /[.,](\d+)\D*$/.exec(text)?.[1].length ?? 0;
}

export async function readAmountMinor(page: Page, testId: string): Promise<number> {
	const text = (await page.getByTestId(testId).textContent()) ?? '';
	const digits = digitsOf(text);
	expect(digits, `${testId} must render an amount, got "${text}"`).not.toBe('');
	return Number(digits);
}

export interface Descriptor {
	id: string;
	title?: string;
	kind?: string;
	pos_enabled?: boolean;
	capture?: { mode?: string };
	capabilities?: { change?: boolean };
}

/** `authorization` in the answer is the one that worked; a null getter means no retry on a 401. */
export async function fetchDescriptors(
	request: APIRequestContext,
	testInfo: TestInfo,
	authorization: StoreAuthorization,
	storeAuthorization: (() => StoreAuthorization | null) | null
): Promise<{ descriptors: Descriptor[] | null; authorization: StoreAuthorization }> {
	const base = getStoreUrl(testInfo).replace(/\/+$/, '');
	const route = '/wcpos/v2/payment-methods';
	const { headers, params } = storeRequestOptions(authorization);

	// Pretty permalinks first, then the plain `?rest_route=` spelling (store-agnostic policy).
	let response = await request.get(`${base}/wp-json${route}`, {
		headers,
		params,
		failOnStatusCode: false,
	});
	if (response.status() === 404) {
		response = await request.get(`${base}/index.php`, {
			headers,
			params: { ...params, rest_route: route },
			failOnStatusCode: false,
		});
	}
	// The token can expire after it was resolved: ask once more with a fresh one, never twice.
	if (response.status() === 401 && storeAuthorization) {
		const fresh = await resolveProbeAuthorization(request, base, storeAuthorization, {
			route: '/wcpos/v2/orders',
		});
		return fetchDescriptors(request, testInfo, fresh, null);
	}
	if (response.status() === 404) return { descriptors: null, authorization };
	expect(response.status(), `${route} must answer or 404, not error`).toBeLessThan(400);

	const body = (await response.json()) as { schema?: number; methods?: Descriptor[] };
	expect(body?.schema, `${route} must serve payments contract schema 1`).toBe(1);
	expect(Array.isArray(body?.methods), `${route} must carry a methods array`).toBe(true);
	return { descriptors: body.methods ?? [], authorization };
}

export async function requireTenderCheckout(
	request: APIRequestContext,
	testInfo: TestInfo,
	storeAuthorization: () => StoreAuthorization | null,
	mode: 'tender' | 'legacy'
): Promise<{ authorization: StoreAuthorization; descriptors: Descriptor[] }> {
	const resolved = await resolveProbeAuthorization(
		request,
		getStoreUrl(testInfo),
		storeAuthorization,
		{ route: '/wcpos/v2/orders' }
	);
	const { authorization, descriptors } = await fetchDescriptors(
		request,
		testInfo,
		resolved,
		storeAuthorization
	);
	liveTest.skip(descriptors === null, 'store does not serve the payments contract');
	expect(mode, 'a store serving the payments contract must render the tender checkout').toBe(
		'tender'
	);
	return { authorization, descriptors: descriptors! };
}

type PaymentWrite = 'record' | 'void';

/**
 * Matches the settled answer to a money command on `route` (a `wcpos/v2` REST route). It skips
 * at most ONE 401, the re-send the app makes after refreshing its token, and takes the next
 * answer; a second 401 is the answer, so a client that loops fails the test.
 *
 * A 409 is ALWAYS the answer, `wcpos_revision_stale` included. The app does re-send once on a
 * stale revision (ADR 0040 protocol 3), and until wcpos/woocommerce-pos#2413 the server moved a
 * fresh order's revision on its first read, so every first money command on a taxed order was
 * stale and this matcher tolerated one. That server defect is fixed; a stale answer on a money
 * command now means a regression on one side or the other, and the spec must name it instead of
 * waiting out a second round trip.
 */
export function createPaymentResponseMatcher(
	route: RegExp,
	method: 'POST' | 'GET' = 'POST'
): (response: Response) => boolean {
	let sawUnauthorized = false;
	return (response) => {
		if (response.request().method() !== method) return false;
		if (!route.test(wcposRestRoute(response.url()) ?? '')) return false;
		if (response.status() !== 401 || sawUnauthorized) return true;
		sawUnauthorized = true;
		return false;
	};
}

export async function clickAndExpectPaymentWrite(
	page: Page,
	testId: string,
	orderId: number,
	write: PaymentWrite
): Promise<void> {
	const base = `/wcpos/v2/orders/${orderId}/payments`;
	const route = write === 'record' ? new RegExp(`^${base}$`) : new RegExp(`^${base}/[^/]+/void$`);
	const pending = page.waitForResponse(createPaymentResponseMatcher(route), { timeout: 90_000 });
	pending.catch(() => {});
	await page.getByTestId(testId).click();
	const response = await pending;
	await expectPaymentAnswer(response, `${write} payment POST must succeed`);
}

/**
 * Asserts a money command's answer is 2xx/3xx. A refusal's message carries the body's `code`
 * (`wcpos_revision_stale`, `wcpos_invalid_transition`, …), so a red run names the regression
 * instead of leaving "409" to be attributed from a trace (run 39887094457 had no body).
 */
export async function expectPaymentAnswer(response: Response, label: string): Promise<void> {
	const status = response.status();
	if (status < 400) return;
	const body = (await response.json().catch(() => null)) as { code?: unknown } | null;
	expect(status, `${label} (answered ${status} ${String(body?.code ?? 'no code')})`).toBeLessThan(
		400
	);
}

interface LedgerRow {
	id?: string;
	method_id?: string;
	kind?: string;
	amount?: string;
	status?: string;
}

export function ledgerRows(order: ServerOrder): LedgerRow[] {
	const parse = (value: unknown): unknown => {
		if (typeof value !== 'string') return value;
		try {
			return JSON.parse(value) as unknown;
		} catch {
			return null;
		}
	};
	const meta = (order.meta_data as { key?: string; value?: unknown }[] | undefined)?.find(
		({ key }) => key === '_wcpos_payments'
	)?.value;
	for (const candidate of [meta, order._wcpos_payments, order.payments, order.ledger]) {
		const parsed = parse(candidate);
		if (Array.isArray(parsed)) return parsed as LedgerRow[];
		const payments = (parsed as { payments?: unknown } | null)?.payments;
		if (Array.isArray(payments)) return payments as LedgerRow[];
	}
	return [];
}

export async function pollOrder(
	request: APIRequestContext,
	testInfo: TestInfo,
	authorization: StoreAuthorization,
	orderId: number,
	check: (order: ServerOrder) => boolean,
	message: string,
	storeAuthorization?: () => StoreAuthorization | null
): Promise<ServerOrder> {
	const seen: { order: ServerOrder | null } = { order: null };
	let credential = authorization;
	await expect
		.poll(
			async () => {
				try {
					seen.order = await readOrder(request, testInfo, credential, orderId);
				} catch (error) {
					// #4052: the access token lives 30 min (probe-credential.ts), so a long or retried
					// test outlives the one resolved at its start. Re-resolve once per 401, poll on.
					const expired = error instanceof Error && /: HTTP 401$/.test(error.message);
					if (!expired || storeAuthorization === undefined) throw error;
					credential = await resolveProbeAuthorization(
						request,
						getStoreUrl(testInfo),
						storeAuthorization,
						{ route: '/wcpos/v2/orders' }
					);
					return false;
				}
				return check(seen.order);
			},
			{ timeout: 90_000, intervals: [1_000, 2_000, 3_000, 5_000], message }
		)
		.toBe(true);
	return seen.order!;
}

export async function openCheckout(
	page: Page,
	onOrderCreated: (order: TrackedOrder) => void
): Promise<{ orderId: number; uuid: string; mode: 'tender' | 'legacy' }> {
	await ensureRegisterOpen(page);
	const recordId = await cartRecordUuid(page);
	const saved = page.waitForResponse(createPushOrdersResponseMatcher(recordId), {
		timeout: 90_000,
	});
	// An unhandled rejection here takes down the whole worker process (#997).
	saved.catch(() => {});

	await page.getByTestId('checkout-button').click();

	const response = await saved;
	const uuid = (response.request().postDataJSON()?.recordId ?? '') as string;
	if (response.status() >= 400) {
		throw new Error(
			`Order save failed: POST push/orders -> HTTP ${response.status()}. ` +
				`The app stays on the cart when the save fails, so no checkout will open.`
		);
	}
	const ack = (await response.json().catch(() => null)) as { document?: { id?: number } } | null;
	let orderId = Number(ack?.document?.id ?? 0);
	// Register before any wait that can fail: the order exists on the server from here on.
	if (orderId > 0) onOrderCreated({ id: orderId, uuid });

	// Tender checkout swaps into the products column; legacy stores still open a modal.
	// Neither container appearing is a failure, not a missing-contract skip.
	const tender = page.getByTestId('checkout-tender-pane');
	const legacy = page.getByTestId('checkout-dialog');
	await expect(tender.or(legacy).filter({ visible: true }).first()).toBeVisible({
		timeout: 60_000,
	});
	// A phone has no columns: its tender flow opens in the full-screen dialog, whose header
	// carries the payments tab (tender-checkout.tsx). The legacy gateway dialog has no tab.
	const phoneTender = legacy.getByTestId('checkout-tab-payments');
	const mode = (await tender.isVisible()) || (await phoneTender.isVisible()) ? 'tender' : 'legacy';

	if (orderId <= 0) {
		if (mode === 'tender') {
			await expect
				.poll(
					async () =>
						Number((await page.getByTestId('checkout-server-order-id').textContent()) ?? 0),
					{
						timeout: 30_000,
						message: 'the tender checkout must expose its server-assigned order id',
					}
				)
				.toBeGreaterThan(0);
			orderId = Number((await page.getByTestId('checkout-server-order-id').textContent()) ?? 0);
		} else {
			orderId = await orderIdFromPaymentFrame(page);
		}
		expect(orderId, 'server-assigned order id (push ack had none)').toBeGreaterThan(0);
		onOrderCreated({ id: orderId, uuid });
	}
	return { orderId, uuid, mode };
}

export async function newOrderAtCheckout(
	page: Page,
	trackOrder: (order: TrackedOrder) => void
): Promise<{ orderId: number; uuid: string; mode: 'tender' | 'legacy'; cartTotal: string }> {
	await ensureRegisterOpen(page);
	const added = await tryAddRunPrivateSimpleProduct(page);
	liveTest.skip(!added, 'product-writer credentials are unavailable');
	const label = newRunLabel();
	await stampRunLabel(page, label);
	const { total: cartTotal } = await readCartMoney(page);
	const { orderId, uuid, mode } = await openCheckout(page, (order) =>
		trackOrder({ ...order, label })
	);
	return { orderId, uuid, mode, cartTotal };
}
