import { expect, type Page, type Request, type Response } from '@playwright/test';

import copy from '../../../packages/core/src/contexts/translations/locales/en/core.json';
import { addCheckoutProbeProductAgain } from './checkout-probe';
import {
	clickAndExpectPaymentWrite,
	createPaymentResponseMatcher,
	type Descriptor,
	expectPaymentAnswer,
	ledgerRows,
	newOrderAtCheckout,
	openCheckout,
	pollOrder,
	readAmountMinor,
	requireTenderCheckout,
} from './checkout-shared';
import {
	getStoreVariant,
	navigateToPage,
	pinAppLanguageToEnglish,
	wcposRestRoute,
} from './fixtures';
import {
	expectOrderPaid,
	liveOrderTest as liveTest,
	newRunLabel,
	readCartMoney,
	readOrder,
	stampRunLabel,
} from './order-lifecycle';
import { requestPath } from './request-text';

function simulatedTerminal(descriptors: Descriptor[]): Descriptor | null {
	return (
		descriptors.find((method) => {
			const capture = method.capture as { mode?: string; provider?: string } | undefined;
			return method.pos_enabled && capture?.mode === 'server' && capture.provider === 'simulated';
		}) ?? null
	);
}

function terminalRoutePattern(orderId: number, action: string): RegExp {
	return new RegExp(`^/wcpos/v2/orders/${orderId}/payments/[^/]+/${action}$`);
}

function terminalMethod(action: string): 'GET' | 'POST' {
	return action === 'status' ? 'GET' : 'POST';
}

function terminalRoute(request: Request, orderId: number, action: string): boolean {
	return (
		request.method() === terminalMethod(action) &&
		terminalRoutePattern(orderId, action).test(wcposRestRoute(request.url()) ?? '')
	);
}

function terminalResponse(page: Page, orderId: number, action: 'intent' | 'status' | 'void') {
	// The app re-sends once on a 401; that first answer is not the answer. A 409 always is.
	const pending = page.waitForResponse(
		createPaymentResponseMatcher(terminalRoutePattern(orderId, action), terminalMethod(action)),
		{ timeout: 90_000 }
	);
	// Match the existing write helper: a UI failure must not leave an unhandled rejection.
	pending.catch(() => {});
	return pending;
}

/**
 * A preselected reader (the store default, or the one this till confirmed last) collapses
 * the chip row to "Terminal: X · Change" (roadmap#228); open the row before touching a chip.
 */
async function showReaderChips(page: Page): Promise<void> {
	await expect(page.getByTestId('checkout-keypad')).toBeVisible({ timeout: 15_000 });
	const change = page.getByTestId('checkout-reader-change');
	if (await change.isVisible().catch(() => false)) await change.click();
}

async function takeTerminal(page: Page, orderId: number, reader: string): Promise<void> {
	const intent = terminalResponse(page, orderId, 'intent');
	await page.getByTestId('checkout-commit').click();
	const response = await intent;
	await expectPaymentAnswer(response, 'intent payment POST must succeed');
	expect(response.request().postDataJSON()).toMatchObject({ context: { reader } });
	await expect(page.getByTestId('checkout-terminal-leg')).toBeVisible({ timeout: 30_000 });
}

async function expectReceipt(page: Page): Promise<void> {
	await expect(page.getByTestId('checkout-receipt-stage')).toBeVisible({ timeout: 60_000 });
	await expect(page.getByTestId('receipt-paid-banner')).toBeVisible();
}

liveTest.describe('POS terminal (server capture-mode) checkout (live store)', () => {
	// eslint-disable-next-line no-empty-pattern -- Playwright requires object destructuring for fixtures.
	liveTest.beforeEach(async ({}, testInfo) => {
		liveTest.skip(getStoreVariant(testInfo) !== 'pro', 'terminal checkout smoke runs on Pro');
	});
	// Status sentences below come from the English catalog, so pin this device's app language to English; the store's language is untouched.
	liveTest.beforeEach(async ({ posPage: page }) => {
		await pinAppLanguageToEnglish(page);
	});

	liveTest(
		'approves and closes the leg',
		async ({ posPage: page, trackOrder, storeAuthorization, request }, testInfo) => {
			liveTest.slow();
			const { orderId, mode } = await newOrderAtCheckout(page, trackOrder);
			const { authorization, descriptors } = await requireTenderCheckout(
				request,
				testInfo,
				storeAuthorization,
				mode
			);
			const terminal = simulatedTerminal(descriptors);
			liveTest.skip(!terminal, 'store has no simulated terminal provider');
			const balance = await readAmountMinor(page, 'checkout-balance');
			await page.getByTestId(`checkout-method-${terminal!.id}`).click();
			await expect(page.getByTestId('checkout-keypad')).toBeVisible({ timeout: 15_000 });
			await showReaderChips(page);
			await expect(page.getByTestId('checkout-reader-sim-approve')).toBeVisible();
			// A reader is a Chip; the selected one is a tinted block, `bg-selected border-selected`
			// (#3068, Paul 2026-10-29), with no aria-selected.
			await expect(page.getByTestId('checkout-reader-sim-approve')).toHaveClass(
				/\bborder-selected\b/
			);
			await expect(page.getByTestId('checkout-commit')).toBeEnabled();
			await expect
				.poll(() => readAmountMinor(page, 'checkout-entry'), { timeout: 15_000 })
				.toBe(balance);
			const status = terminalResponse(page, orderId, 'status');
			await takeTerminal(page, orderId, 'sim-approve');
			await expect
				.poll(() => page.getByTestId('checkout-terminal-step-1').getAttribute('aria-selected'), {
					timeout: 60_000,
				})
				.toBe('true');
			await expect(page.getByTestId('checkout-terminal-status')).toBeVisible();
			await expect(page.getByTestId('checkout-terminal-status')).toHaveText(
				copy['pos_checkout.waiting_for_terminal']
			);
			await expectPaymentAnswer(await status, 'terminal status GET must succeed');
			await expectReceipt(page);
			const server = await pollOrder(
				request,
				testInfo,
				authorization,
				orderId,
				(order) => {
					const rows = ledgerRows(order);
					return rows.length === 1 && rows[0].status === 'captured';
				},
				'the terminal must capture exactly one leg',
				storeAuthorization
			);
			const [row] = ledgerRows(server);
			expect(row).toMatchObject({
				status: 'captured',
				method_id: terminal!.id,
				provider_refs: { charge: expect.stringMatching(/\S/) },
			});
			expect(Number(row.amount)).toBeCloseTo(Number(server.total), 2);
			expectOrderPaid(server);
		}
	);

	liveTest(
		'declines, then retries as a NEW row',
		async ({ posPage: page, trackOrder, storeAuthorization, request }, testInfo) => {
			liveTest.slow();
			const { orderId, mode } = await newOrderAtCheckout(page, trackOrder);
			const { authorization, descriptors } = await requireTenderCheckout(
				request,
				testInfo,
				storeAuthorization,
				mode
			);
			const terminal = simulatedTerminal(descriptors);
			liveTest.skip(!terminal, 'store has no simulated terminal provider');
			const balance = await readAmountMinor(page, 'checkout-balance');
			await page.getByTestId(`checkout-method-${terminal!.id}`).click();
			await showReaderChips(page);
			await page.getByTestId('checkout-reader-sim-decline').click();
			await takeTerminal(page, orderId, 'sim-decline');
			await expect(page.getByTestId('checkout-terminal-status')).toContainText(
				copy['pos_checkout.reason_card_declined'],
				{ timeout: 60_000 }
			);
			await expect(page.getByTestId('checkout-terminal-retry')).toBeVisible();
			await expect(page.getByTestId('checkout-terminal-another')).toBeVisible();
			await page.getByTestId('checkout-terminal-retry').click();
			await expect(page.getByTestId('checkout-keypad')).toBeVisible({ timeout: 15_000 });
			await expect
				.poll(() => readAmountMinor(page, 'checkout-entry'), { timeout: 15_000 })
				.toBe(balance);
			await showReaderChips(page);
			await expect(page.getByTestId('checkout-reader-sim-decline')).toHaveClass(
				/\bborder-selected\b/
			);
			await page.getByTestId('checkout-reader-sim-approve').click();
			await takeTerminal(page, orderId, 'sim-approve');
			await expectReceipt(page);
			const server = await pollOrder(
				request,
				testInfo,
				authorization,
				orderId,
				(order) => {
					const rows = ledgerRows(order);
					return rows.length === 2 && rows.some((row) => row.status === 'captured');
				},
				'retry must create a second payment row',
				storeAuthorization
			);
			const rows = ledgerRows(server);
			expect(rows).toHaveLength(2);
			const failed = rows.find((row) => row.status === 'failed');
			const captured = rows.find((row) => row.status === 'captured');
			expect(failed).toMatchObject({
				id: expect.any(String),
				failure_reason: 'card_declined',
				method_id: terminal!.id,
			});
			expect(captured).toMatchObject({ id: expect.any(String), method_id: terminal!.id });
			expect(failed!.id).not.toBe(captured!.id);
			expectOrderPaid(server);
		}
	);

	liveTest(
		'cancel is a request; a late capture wins',
		async ({ posPage: page, trackOrder, storeAuthorization, request }, testInfo) => {
			liveTest.slow();
			const { orderId, mode } = await newOrderAtCheckout(page, trackOrder);
			const { authorization, descriptors } = await requireTenderCheckout(
				request,
				testInfo,
				storeAuthorization,
				mode
			);
			const terminal = simulatedTerminal(descriptors);
			liveTest.skip(!terminal, 'store has no simulated terminal provider');
			await page.getByTestId(`checkout-method-${terminal!.id}`).click();
			await showReaderChips(page);
			await page.getByTestId('checkout-reader-sim-late-capture').click();
			await takeTerminal(page, orderId, 'sim-late-capture');
			await clickAndExpectPaymentWrite(page, 'checkout-terminal-cancel', orderId, 'void');
			await expect(page.getByTestId('checkout-terminal-status')).toHaveText(
				copy['pos_checkout.terminal_cancel_waiting']
			);
			await expectReceipt(page);
			const server = await pollOrder(
				request,
				testInfo,
				authorization,
				orderId,
				(order) => {
					const rows = ledgerRows(order);
					return rows.length === 1 && rows[0].status === 'captured';
				},
				'late capture must win over the cancel request',
				storeAuthorization
			);
			expect(ledgerRows(server)).toHaveLength(1);
			expect(ledgerRows(server)[0].status).toBe('captured');
			expectOrderPaid(server);
		}
	);

	liveTest(
		'deadline voids the leg',
		async ({ posPage: page, trackOrder, storeAuthorization, request }, testInfo) => {
			liveTest.slow();
			const { orderId, mode } = await newOrderAtCheckout(page, trackOrder);
			const { authorization, descriptors } = await requireTenderCheckout(
				request,
				testInfo,
				storeAuthorization,
				mode
			);
			const terminal = simulatedTerminal(descriptors);
			liveTest.skip(!terminal, 'store has no simulated terminal provider');
			const balance = await readAmountMinor(page, 'checkout-balance');
			await page.getByTestId(`checkout-method-${terminal!.id}`).click();
			await showReaderChips(page);
			await page.getByTestId('checkout-reader-sim-expire').click();
			const voided = terminalResponse(page, orderId, 'void');
			await takeTerminal(page, orderId, 'sim-expire');
			await expect(page.getByTestId('checkout-terminal-status')).toHaveText(
				copy['pos_checkout.payment_timed_out'],
				{ timeout: 90_000 }
			);
			await expectPaymentAnswer(await voided, 'deadline void POST must succeed');
			await expect(page.getByTestId('checkout-terminal-retry')).toBeVisible();
			await expect(page.getByTestId('checkout-terminal-another')).toBeVisible();
			await page.getByTestId('checkout-terminal-another').click();
			await expect(page.getByTestId(`checkout-method-${terminal!.id}`)).toBeVisible();
			await expect
				.poll(() => readAmountMinor(page, 'checkout-balance'), { timeout: 30_000 })
				.toBe(balance);
			const server = await pollOrder(
				request,
				testInfo,
				authorization,
				orderId,
				(order) => {
					const rows = ledgerRows(order);
					return rows.length === 1 && rows[0].status === 'voided';
				},
				'the deadline must void the only leg',
				storeAuthorization
			);
			expect(ledgerRows(server)).toHaveLength(1);
			expect(ledgerRows(server)[0].status).toBe('voided');
			expect(['pos-open', 'pending']).toContain(String(server.status ?? '').replace(/^wc-/, ''));
			expect(server.date_paid ?? server.date_paid_gmt).toBeFalsy();
		}
	);

	liveTest(
		'leaving and reopening resumes the same leg — no second intent',
		async ({ posPage: page, trackOrder, storeAuthorization, request }, testInfo) => {
			liveTest.slow();
			const intents: Request[] = [];
			// Register before creating the order, so the count covers its entire lifetime in this test.
			page.on('request', (sent) => intents.push(sent));
			const { orderId, uuid, mode } = await newOrderAtCheckout(page, trackOrder);
			const { authorization, descriptors } = await requireTenderCheckout(
				request,
				testInfo,
				storeAuthorization,
				mode
			);
			const terminal = simulatedTerminal(descriptors);
			liveTest.skip(!terminal, 'store has no simulated terminal provider');
			await page.getByTestId(`checkout-method-${terminal!.id}`).click();
			const amount = (await page.getByTestId('checkout-entry').textContent())!;
			await showReaderChips(page);
			await page.getByTestId('checkout-reader-sim-slow').click();
			await takeTerminal(page, orderId, 'sim-slow');
			// Leaving mid-leg on the wide layout is switching tabs: the checkout column
			// stays the order's stage while its row is live, and the leg polls from the
			// service. Chips only render on inactive tabs; this empty draft is never saved.
			await page.getByTestId('new-order-tab').click();
			await expect(page.getByTestId('checkout-tender-pane')).toBeHidden({ timeout: 30_000 });
			await expect(page.getByTestId(`open-order-chip-${uuid}`)).toHaveText(
				copy['pos_checkout.chip_waiting_for_terminal'].replace('{amount}', amount)
			);
			// The column is still that order's stage (its row is live), so there is no
			// checkout button to press: the tab itself brings the leg view back.
			await page.getByTestId(`open-order-tab-${uuid}`).click();
			await expect(page.getByTestId('checkout-terminal-leg')).toBeVisible({ timeout: 30_000 });
			await expect(page.getByTestId('checkout-terminal-cancel')).toBeVisible();
			expect(
				intents
					.filter((sent) => terminalRoute(sent, orderId, 'intent'))
					.map((sent) => requestPath(sent.url()))
			).toHaveLength(1);
			await clickAndExpectPaymentWrite(page, 'checkout-terminal-cancel', orderId, 'void');
			await expect(page.getByTestId('checkout-terminal-status')).toHaveText(
				copy['pos_checkout.payment_cancelled_on_terminal'],
				{ timeout: 60_000 }
			);
			const server = await pollOrder(
				request,
				testInfo,
				authorization,
				orderId,
				(order) => {
					const rows = ledgerRows(order);
					return rows.length === 1 && rows[0].status === 'voided';
				},
				'resumed cancellation must void the same leg',
				storeAuthorization
			);
			expect(ledgerRows(server)).toHaveLength(1);
			expect(ledgerRows(server)[0].status).toBe('voided');
			expect(
				intents
					.filter((sent) => terminalRoute(sent, orderId, 'intent'))
					.map((sent) => requestPath(sent.url()))
			).toHaveLength(1);
		}
	);

	liveTest(
		'reloading mid-capture completes once without taking over the receipt stage',
		async ({ posPage: page, trackOrder, storeAuthorization, request }, testInfo) => {
			// Failed three times on run 35333465670 (2026-09-18) with no failure detail: shard 4
			// is cancelled at the E2E job's 60-minute timeout before Playwright prints its
			// failure blocks or uploads screenshots. The neighbouring terminal cases pass live,
			// so the flow is reachable; this case needs a run whose artifacts survive (an owner
			// call on the next-lane timeout) before it can gate. Until then it is recorded, not run.
			liveTest.fixme(
				true,
				'needs live failure detail: shard 4 of the next lane cancels at the 60-min timeout (run 35333465670)'
			);
			liveTest.slow();
			// Count ACCEPTED intents, not transport attempts: an expired cashier token costs one
			// 401 and a retry on the same logical intent, which is not a duplicate payment.
			const intents: Request[] = [];
			const recordRequest = (received: Response) => {
				if (received.ok()) intents.push(received.request());
			};
			page.on('response', recordRequest);
			const { orderId, uuid, mode } = await newOrderAtCheckout(page, trackOrder);
			const { authorization, descriptors } = await requireTenderCheckout(
				request,
				testInfo,
				storeAuthorization,
				mode
			);
			const terminal = simulatedTerminal(descriptors);
			liveTest.skip(!terminal, 'store has no simulated terminal provider');
			await page.getByTestId(`checkout-method-${terminal!.id}`).click();
			await showReaderChips(page);
			await page.getByTestId('checkout-reader-sim-approve').click();
			// sim-slow never captures without cancel. sim-approve is pending on its first
			// fetch, then captures; its server-side transient survives a browser reload.
			// takeTerminal awaits the intent response and the visible leg: reload NOW.
			await takeTerminal(page, orderId, 'sim-approve');
			// The reload must land while capture is still pending, or this exercises a plain
			// restart, not the journal: a live leg still shows its cancel control, and the store
			// has not captured yet (sim-approve captures on the second status poll, ~2 s later).
			await expect(page.getByTestId('checkout-terminal-cancel')).toBeVisible();
			const beforeReload = await readOrder(request, testInfo, authorization, orderId);
			expect(
				ledgerRows(beforeReload).map((row) => row.status),
				'capture landed before the reload; the runner was too slow to hit the window'
			).not.toContain('captured');
			await page.reload();
			// Page listeners survive reload: keep coverage during boot, then re-register
			// without resetting the pre-reload count or double-registering the listener.
			page.off('response', recordRequest);
			page.on('response', recordRequest);
			await expect(page.getByTestId('screen-pos')).toBeVisible({ timeout: 60_000 });
			const server = await pollOrder(
				request,
				testInfo,
				authorization,
				orderId,
				(order) => {
					const rows = ledgerRows(order);
					return (
						rows.length === 1 &&
						rows[0].status === 'captured' &&
						!!(order.date_paid ?? order.date_paid_gmt)
					);
				},
				'the reloaded terminal must capture exactly one leg and mark the order paid',
				storeAuthorization
			);
			expectOrderPaid(server);
			expect(ledgerRows(server)).toHaveLength(1);
			expect(ledgerRows(server)[0].status).toBe('captured');
			await expect(page.getByTestId(`open-order-tab-${uuid}`)).toHaveCount(0, {
				timeout: 60_000,
			});
			await expect(page.getByTestId('checkout-receipt-stage')).toBeHidden();
			await navigateToPage(page, 'health');
			await page.getByTestId('health-nav-logs').click();
			const logs = page.getByTestId('screen-logs');
			await expect(logs.getByTestId('search-logs')).toBeVisible({ timeout: 30_000 });
			// Event code and order UUID are indexed log facts, not translated UI copy.
			await logs.getByTestId('search-logs').fill(`checkout.completed ${uuid}`);
			await expect(logs.getByTestId('logs-loaded-count')).toHaveText('1', { timeout: 30_000 });
			await expect(logs.getByTestId('logs-total-count')).toHaveText('1');
			const rows = logs.getByTestId(/^logs-row-/).filter({ visible: true });
			await expect(rows).toHaveCount(1);
			await rows.click();
			const detail = logs.getByTestId(/^logs-detail-/);
			await expect(detail).toContainText('checkout.completed');
			await expect(detail).toContainText(uuid);
			// The logger folds identical rows within its repeat window into one row with a
			// count, so one row is not exactly-once: the row's own occurrence count must be 1.
			await expect(logs.getByTestId(/^logs-attempts-/)).toHaveText('1');
			expect(
				intents
					.filter((sent) => terminalRoute(sent, orderId, 'intent'))
					.map((sent) => requestPath(sent.url()))
			).toHaveLength(1);
		}
	);

	liveTest(
		'a reader held by another order is disabled with the reason',
		async ({ posPage: page, trackOrder, storeAuthorization, request }, testInfo) => {
			liveTest.slow();
			const orderA = await newOrderAtCheckout(page, trackOrder);
			const { authorization, descriptors } = await requireTenderCheckout(
				request,
				testInfo,
				storeAuthorization,
				orderA.mode
			);
			const terminal = simulatedTerminal(descriptors);
			liveTest.skip(!terminal, 'store has no simulated terminal provider');
			const serverA = await readOrder(request, testInfo, authorization, orderA.orderId);
			expect(
				serverA.number,
				'use the store-assigned order number in the reader reason'
			).toBeTruthy();
			await page.getByTestId(`checkout-method-${terminal!.id}`).click();
			await showReaderChips(page);
			await page.getByTestId('checkout-reader-sim-stuck').click();
			await takeTerminal(page, orderA.orderId, 'sim-stuck');
			await page.getByTestId('new-order-tab').click();
			await addCheckoutProbeProductAgain(page);
			const labelB = newRunLabel();
			await stampRunLabel(page, labelB);
			await readCartMoney(page);
			const orderB = await openCheckout(page, (order) => trackOrder({ ...order, label: labelB }));
			expect(orderB.mode).toBe('tender');
			expect(orderB.uuid).not.toBe(orderA.uuid);
			await page.getByTestId(`checkout-method-${terminal!.id}`).click();
			await showReaderChips(page);
			await expect(page.getByTestId('checkout-reader-sim-stuck')).toBeDisabled();
			// The reason renders under the reader chip with its own test ID.
			await expect(page.getByTestId('checkout-reader-sim-stuck-reason')).toHaveText(
				copy['pos_checkout.reader_in_use'].replace('{number}', String(serverA.number))
			);
			await showReaderChips(page);
			await expect(page.getByTestId('checkout-reader-sim-approve')).toBeEnabled();
			await page.getByTestId(`open-order-tab-${orderA.uuid}`).click();
			await expect(page.getByTestId('checkout-server-order-id')).toHaveText(String(orderA.orderId));
			await expect(page.getByTestId('checkout-terminal-leg')).toBeVisible({ timeout: 30_000 });
			await clickAndExpectPaymentWrite(page, 'checkout-terminal-cancel', orderA.orderId, 'void');
			await expect(page.getByTestId('checkout-terminal-release')).toBeVisible({ timeout: 60_000 });
			await page.getByTestId('checkout-terminal-release').click();
			await expect(page.getByTestId('checkout-terminal-status')).toHaveText(
				copy['pos_checkout.payment_released']
			);
			await page.getByTestId('checkout-terminal-another').click();
			await expect(page.getByTestId(`checkout-method-${terminal!.id}`)).toBeVisible();
		}
	);
});
