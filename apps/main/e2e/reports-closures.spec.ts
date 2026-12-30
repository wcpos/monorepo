import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, type Page } from '@playwright/test';

import orderFixture from '../../../packages/core/jest/__fixtures__/order.json';
import en from '../../../packages/core/src/contexts/translations/locales/en/core.json';
import serverDocument from '../../../packages/core/src/services/register-session/__fixtures__/closure.json';
import {
	authenticatedTest,
	getStoreUrl,
	hydrateAuthenticatedPage,
	wcposRestRoute,
} from './fixtures';
import { requestPath } from './request-text';

import type { Correction } from '../../../packages/core/src/services/register-session/settled-figures';

// Last month's middle days always fit one preset, including runs on the first of a month.
const now = new Date();
const businessDays = [10, 11].map((day) =>
	new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, day)).toISOString().slice(0, 10)
);
// Match the server fixture's date tree, rebased to the walk's UTC store and rolling period.
function receiptDate(day: string, time: string) {
	const date = new Date(`${day}T${time}:00Z`);
	const display = (options: Intl.DateTimeFormatOptions) =>
		new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC', hour12: false }).format(date);
	return {
		datetime: display({ dateStyle: 'medium', timeStyle: 'short' }),
		date: display({ dateStyle: 'medium' }),
		time,
		...Object.fromEntries(
			(['short', 'long', 'full'] as const).flatMap((style) => [
				[`datetime_${style}`, display({ dateStyle: style, timeStyle: style })],
				[`date_${style}`, display({ dateStyle: style })],
			])
		),
		date_ymd: day,
		date_dmy: `${day.slice(8)}/${day.slice(5, 7)}/${day.slice(0, 4)}`,
		date_mdy: `${day.slice(5, 7)}/${day.slice(8)}/${day.slice(0, 4)}`,
		weekday_short: display({ weekday: 'short' }),
		weekday_long: display({ weekday: 'long' }),
		day: day.slice(8),
		month: day.slice(5, 7),
		month_short: display({ month: 'short' }),
		month_long: display({ month: 'long' }),
		year: day.slice(0, 4),
	};
}
// Both required layouts run the same financial walk; all writes below stay inside the stub.
const viewports = [
	{ name: 'tablet', width: 1024, height: 768 },
	{ name: 'phone', width: 390, height: 844 },
];
const correctionId = 1;
const recountReason = 'Reports probe recount';
const templateId = 'closure-probe-default';
// Preserve the shipped layout; markers wrap existing values only. Print count is nonvisual.
const templateContent = readFileSync(
	join(
		__dirname,
		'../../../packages/core/src/services/register-session/__fixtures__/closure-default.html'
	),
	'utf8'
)
	.replace('{{i18n.copy}}', '<span data-testid="probe-copy">{{i18n.copy}}</span>')
	.replace(
		'{{closure.opened_at.datetime}}',
		'<span data-testid="probe-opened">{{closure.opened_at.datetime}}</span>'
	)
	.replace(
		'{{closure.closed_at.datetime}}',
		'<span data-testid="probe-closed">{{closure.closed_at.datetime}}</span>'
	)
	.replace(/{{#closure.tenders}}[\s\S]*?{{\/closure.tenders}}/, (tenders) =>
		tenders.replace(
			'{{counted_display}}',
			'<span data-testid="probe-recorded-{{name}}">{{counted_display}}</span>'
		)
	)
	.replace(
		'</article>',
		'<span hidden data-testid="probe-print-count">{{closure.print_count}}</span></article>'
	);

type Probe = {
	ids: string[];
	closureRequests: string[];
	printRequests: string[];
	receiptIntents: string[];
	recounts: { id: string; counted: Record<string, string>; reason: string }[];
	printed: { copy: string | null; count: string | null; recorded: string | null }[];
	unexpectedWrites: string[];
};
const test = authenticatedTest.extend<{ freeLicense: boolean; probe: Probe }>({
	freeLicense: [false, { option: true }],
	// eslint-disable-next-line no-empty-pattern -- Playwright fixtures require a destructured first argument.
	probe: async ({}, use) => {
		// eslint-disable-next-line react-hooks/rules-of-hooks -- Playwright fixture callback
		await use({
			ids: [randomUUID(), randomUUID()],
			closureRequests: [],
			printRequests: [],
			receiptIntents: [],
			recounts: [],
			printed: [],
			unexpectedWrites: [],
		});
	},
	posPage: async ({ page, freeLicense, probe }, use, testInfo) => {
		const registerId = randomUUID();
		const corrections: Correction[] = [
			{
				id: correctionId,
				type: 'recount',
				actor: { id: 1, name: 'Probe cashier' },
				approver: null,
				reason: 'Original probe recount',
				created_at: `${businessDays[1]}T18:00:00Z`,
				figures: { counted: { cash: '180.0000' }, variance: { cash: '0.0000' } },
			},
		];
		let listedStoreId = serverDocument.closure.store_id;
		const rows = probe.ids.map((id, index) => ({
			...serverDocument.closure,
			id,
			register_id: registerId,
			session_id: randomUUID(),
			number: index + 1,
			business_day: businessDays[index],
			opened_at_gmt: `${businessDays[index]} 08:00:00`,
			closed_at_gmt: `${businessDays[index]} 17:00:00`,
			opened_at: receiptDate(businessDays[index], '08:00'),
			closed_at: receiptDate(businessDays[index], '17:00'),
			breakdowns: {
				...serverDocument.closure.breakdowns,
				movements: serverDocument.closure.breakdowns.movements.map((movement) => ({
					...movement,
					created_at_gmt: `${businessDays[index]} 10:00:00`,
					created_at: receiptDate(businessDays[index], '10:00'),
				})),
			},
			corrections_count: index,
			print_count: 1,
		}));
		await page.exposeBinding(
			'captureClosurePrint',
			(_source, printed: Probe['printed'][number]) => {
				probe.printed.push(printed);
			}
		);
		await hydrateAuthenticatedPage(page, testInfo, {
			// Never restore a saved Pro license (or printer profile) into the Free case.
			// This unique, unsaved state name selects the existing cold OAuth path.
			stateName: `reports-closures-${randomUUID()}`,
			waitForCatalogue: false,
			beforeBoot: async () => {
				await page.addInitScript(() => {
					window.print = () => {
						// exposeBinding adds this test-only function to every frame.
						const capture = window as unknown as Window & {
							captureClosurePrint: (value: {
								copy: string | null;
								count: string | null;
								recorded: string | null;
							}) => Promise<void>;
						};
						void capture.captureClosurePrint({
							copy: document.querySelector('[data-testid="probe-copy"]')?.textContent ?? null,
							count:
								document.querySelector('[data-testid="probe-print-count"]')?.textContent ?? null,
							recorded:
								document.querySelector('[data-testid="probe-recorded-cash"]')?.textContent ?? null,
						});
						window.dispatchEvent(new Event('afterprint'));
					};
				});
				await page.route('**/*', async (route) => {
					const request = route.request();
					const url = new URL(request.url());
					if (url.origin !== new URL(getStoreUrl(testInfo)).origin) return route.fallback();
					const path = wcposRestRoute(request.url());
					if (
						request.method() === 'GET' &&
						path === '/wcpos/v2/refunds' &&
						url.searchParams.has('after')
					) {
						return route.fulfill({
							status: 200,
							headers: {
								'access-control-allow-origin': '*',
								'x-wp-total': '0',
								'x-wp-totalpages': '0',
								'access-control-expose-headers': 'X-WP-Total, X-WP-TotalPages',
							},
							json: [],
						});
					}
					// A ranged read's sale-day step and paid-earlier step answer empty: the probe sale
					// is the creation walk's below. Left to the shared store, their serial round trips
					// held the comparison past the hero's wait (#3934).
					if (
						request.method() === 'GET' &&
						path === '/wcpos/v2/orders' &&
						(url.searchParams.has('pos_sale_day_after') ||
							(url.searchParams.has('modified_after') && url.searchParams.has('before')))
					) {
						return route.fulfill({
							status: 200,
							headers: {
								'access-control-allow-origin': '*',
								'x-wp-total': '0',
								'x-wp-totalpages': '0',
								'access-control-expose-headers': 'X-WP-Total, X-WP-TotalPages',
							},
							json: [],
						});
					}
					// A local midnight sale in each requested range makes the Sales comparison
					// deterministic, including on an empty store. No order writes reach the server.
					if (
						request.method() === 'GET' &&
						path === '/wcpos/v2/orders' &&
						url.searchParams.has('after')
					) {
						const stamp = url.searchParams.get('after')!.slice(0, 19);
						const id = 9_000_000 + Math.floor(Date.parse(`${stamp}Z`) / 86_400_000);
						const hex = id.toString(16);
						const excluded = (url.searchParams.get('exclude') ?? '')
							.split(',')
							.includes(String(id));
						return route.fulfill({
							status: 200,
							headers: {
								'access-control-allow-origin': '*',
								'x-wp-total': excluded ? '0' : '1',
								'x-wp-totalpages': '1',
								'access-control-expose-headers': 'X-WP-Total, X-WP-TotalPages',
							},
							json: excluded
								? []
								: [
										{
											...orderFixture,
											id,
											number: String(id),
											created_via: 'woocommerce-pos',
											status: 'completed',
											currency: 'USD',
											total: '10.00',
											total_tax: '0.00',
											customer_id: 0,
											date_created: stamp,
											date_created_gmt: stamp,
											date_modified: stamp,
											date_modified_gmt: stamp,
											line_items: [
												{
													id: 1,
													product_id: null,
													name: 'Report probe',
													quantity: 1,
													total: '10.00',
													total_tax: '0.00',
												},
											],
											tax_lines: [],
											refunds: [],
											meta_data: [
												{
													id: 1,
													key: '_woocommerce_pos_uuid',
													value: `${hex.padStart(8, '0')}-0000-4000-8000-${hex.padStart(12, '0')}`,
												},
												{
													id: 2,
													key: '_wcpos_register',
													value: url.searchParams.get('pos_register') ?? registerId,
												},
												{
													id: 3,
													// The Reports query keeps only orders whose `_pos_store` is the scoped
													// store (`posStoreId`, sync-core pos-carrier). Every request carries
													// that store as `store_id`: 0 on dev-free, a real id on dev-pro.
													key: '_pos_store',
													value:
														url.searchParams.get('store_id') ??
														url.searchParams.get('pos_store') ??
														'0',
												},
											],
										},
									],
						});
					}

					// Discovery is deliberately overridden at page level, before the fixture's
					// context-level Pro mask. Preserve actual plugin compatibility information.
					if (
						request.method() === 'GET' &&
						url.pathname.replace(/\/+$/, '') === '/wp-json' &&
						url.searchParams.has('wcpos')
					) {
						const response = await route.fetch();
						if (!response.ok()) return route.fulfill({ response });
						return route.fulfill({
							response,
							json: {
								...(await response.json()),
								license: freeLicense ? {} : { key: 'probe-pro' },
							},
						});
					}
					if (
						!path ||
						!/^\/wcpos\/v2\/(cashier\/|registers|sessions|movements|closures|receipts|templates)/.test(
							path
						)
					)
						return route.fallback();
					const headers = {
						'access-control-allow-origin': '*',
						'access-control-allow-methods': 'GET, POST, OPTIONS',
						'access-control-allow-headers':
							request.headers()['access-control-request-headers'] ?? '*',
					};
					if (request.method() === 'OPTIONS') return route.fulfill({ headers, status: 200 });
					if (path.includes('/cashier/')) {
						const response = await route.fetch();
						if (!response.ok()) return route.fulfill({ response });
						const body = await response.json();
						body.capabilities = [
							...new Set([
								...(body.capabilities ?? []),
								'view_woocommerce_pos_reports',
								'manage_woocommerce_pos_closures',
							]),
						];
						body.stores = body.stores.map((store: Record<string, unknown>) => ({
							...store,
							register_sessions: true,
							currency: 'USD',
							timezone: 'UTC',
							// Pin the fixture locale so named scope assertions use the bundled catalog.
							locale: 'en',
							active_templates: [],
						}));
						return route.fulfill({ response, json: body });
					}
					if (path === `/wcpos/v2/closures/${probe.ids[1]}/print` && request.method() === 'POST') {
						probe.printRequests.push(requestPath(request.url()));
						return route.fulfill({
							headers,
							json: { print_count: 2, last_printed_at_gmt: new Date().toISOString() },
						});
					}
					if (
						path === `/wcpos/v2/closures/${probe.ids[1]}/recount` &&
						request.method() === 'POST'
					) {
						const body = request.postDataJSON() as Probe['recounts'][number];
						probe.recounts.push(body);
						const correction: Correction = {
							...corrections[0],
							id: corrections.length + 1,
							reason: body.reason,
							created_at: new Date().toISOString(),
							figures: {
								counted: Object.fromEntries(
									Object.entries(body.counted).map(([tender, amount]) => [
										tender,
										Number(amount).toFixed(4),
									])
								),
								variance: { cash: '1.0000', card: '0.0000' },
							},
						};
						corrections.push(correction);
						const json = {
							id: correction.id,
							type: 'recount',
							closure_id: probe.ids[1],
							source_id: body.id,
						};
						return route.fulfill({ headers, status: 200, json });
					}
					// Fail closed for unexpected financial writes; never fall through to the store.
					if (request.method() !== 'GET') {
						probe.unexpectedWrites.push(`${request.method()} ${path}`);
						return route.fulfill({
							headers,
							status: 405,
							json: { message: 'Unexpected probe write' },
						});
					}
					if (path === '/wcpos/v2/registers')
						return route.fulfill({
							headers,
							json: [
								{ id: registerId, name: 'Reports probe', status: 'active', default_float: '100' },
							],
						});
					if (path.startsWith('/wcpos/v2/registers/'))
						return route.fulfill({
							headers,
							json: {
								id: registerId,
								counters: {
									last_closure_number: 2,
									perpetual_sales_total: '0',
									perpetual_refunds_total: '0',
								},
							},
						});
					if (path.startsWith('/wcpos/v2/sessions')) return route.fulfill({ headers, json: [] });
					if (path === '/wcpos/v2/templates')
						return route.fulfill({
							headers,
							json:
								url.searchParams.get('type') === 'closure'
									? [
											{
												uuid: registerId,
												id: templateId,
												title: 'Default closure probe',
												type: 'closure',
												engine: 'logicless',
												output_type: 'html',
												paper_width: null,
												content: templateContent,
												offline_capable: true,
												is_active: true,
												is_virtual: true,
												status: 'publish',
												menu_order: 0,
											},
										]
									: [],
						});
					if (path === '/wcpos/v2/closures') {
						probe.closureRequests.push(requestPath(request.url()));
						const after = url.searchParams.get('after') ?? '';
						const before = url.searchParams.get('before') ?? '9999';
						// The probe rows belong to whichever store the list was asked for; the
						// detail route below reports the same store, as the real server does.
						listedStoreId = Number(url.searchParams.get('store_id') ?? 0);
						return route.fulfill({
							headers,
							json: rows
								.filter((row) => row.business_day >= after && row.business_day <= before)
								.map((row) => ({ ...row, store_id: listedStoreId })),
						});
					}
					if (path === '/wcpos/v2/closures/last') return route.fulfill({ headers, json: rows[1] });
					if (path.startsWith('/wcpos/v2/closures/'))
						return route.fulfill({
							headers,
							json: { ...rows[1], store_id: listedStoreId, corrections },
						});
					if (
						path === '/wcpos/v2/receipts/0' &&
						url.searchParams.get('document')?.startsWith('closure:')
					) {
						if (url.searchParams.has('intent'))
							probe.receiptIntents.push(requestPath(request.url()));
						return route.fulfill({
							headers,
							json: {
								order_id: 0,
								mode: 'fiscal',
								has_snapshot: true,
								submission_status: 'sent',
								data: {
									...serverDocument,
									store: { name: 'Reports probe store', address_lines: [] },
									register: { name: 'Reports probe' },
									fiscal: { ...serverDocument.fiscal, receipt_number: String(rows[1].number) },
									closure: { ...rows[1], corrections },
								},
							},
						});
					}
					return route.fulfill({ headers, status: 404, json: { message: 'No probe record' } });
				});
			},
		});
		// eslint-disable-next-line react-hooks/rules-of-hooks -- Playwright fixture callback
		await use(page);
		expect(probe.unexpectedWrites).toEqual([]);
		await page.unrouteAll({ behavior: 'ignoreErrors' });
	},
});

// Sales is the same page on both plans: the till strip, the scope strip, the hero and the cards.
async function walkSales(page: Page) {
	if ((page.viewportSize()?.width ?? 0) < 640) {
		await page.getByTestId('pos-drawer-open-button').first().click();
	}
	await expect(page.getByTestId('drawer-item-reports')).toBeVisible();
	await page.getByTestId('drawer-item-reports').click();
	await expect(page.getByTestId('reports-bar')).toBeVisible();
	await expect(page.getByTestId('reports-scope')).toBeVisible();
	await expect(page.getByTestId('hero-total')).toBeVisible();
	// While the comparison read (yesterday's orders) is in flight the hero draws
	// `hero-delta-loading`, not `hero-delta`; on a busy store that read outlives the
	// 5 s expect default (run 47817097348 shard 3: both phone walks red, the hero
	// otherwise complete). Wait the skeleton out first.
	await expect(page.getByTestId('hero-delta-loading')).toHaveCount(0, { timeout: 60_000 });
	// The delta line is a figure or the no-comparison dash; its wording is the catalogue's.
	await expect(page.getByTestId('hero-delta')).toHaveText(/\S/);
	await page.getByTestId('hero-chip-status').click();
	await expect(page.getByTestId('hero-status-menu')).toBeVisible();
	await page.getByTestId('hero-status-all').click();
	// A selected Chip is a tinted block (#3068, Paul 2026-10-29): `bg-selected border-selected`,
	// never a primary border. The class is the only selection signal the chip exposes.
	await expect(page.getByTestId('hero-chip-status')).toHaveClass(/\bborder-selected\b/);
	await page.getByTestId('hero-chip-status-clear').click();
	await expect(page.getByTestId('hero-chip-status')).not.toHaveClass(/\bborder-selected\b/);
	await page.getByTestId('hero-chip-compare').click();
	await expect(page.getByTestId('hero-compare-menu')).toBeVisible();
	await page.getByTestId('hero-compare-yesterday').click();
	await page.getByTestId('hero-chart-toggle-run').click();
	await expect(page.getByTestId('hero-chart-toggle-run')).toHaveAttribute('aria-checked', 'true');
	await expect(page.getByTestId('hero-chart-comparison-total')).toBeVisible();
	await page.getByTestId('hero-chart-toggle-hour').click();
	await expect(page.getByTestId('hero-chart-toggle-hour')).toHaveAttribute('aria-checked', 'true');
	await expect(page.getByTestId('hero-chart-comparison-total')).toHaveCount(0);
	// #3098 put one scope strip above every card and dropped the period title; the
	// period section is the anchor now (cards/index.test.tsx pins the title's absence).
	await expect(page.getByTestId('reports-period-section')).toBeVisible();
	await expect(page.getByTestId('card-orders-figure')).toHaveText(/\d/);
	await expect(page.getByTestId('card-taxes')).toBeVisible();
	// The refund amount is zero regardless of store currency or locale.
	await expect(page.getByTestId('card-refunds-refunded')).toHaveText(/^[^1-9]*0[^1-9]*$/);
	await expect(page.getByTestId('card-payments')).toBeVisible();
	await expect(page.getByTestId('card-payments-figure')).toHaveText(/\d/);
	// The Brands card is not asserted here: since #3191 it follows the brands, not the costs (it shows
	// when any joined product carries a brand, which dev-pro's catalogue does); cards/index.tsx owns that rule.
	// A non-Orders panel is the report document's preview over its print footer (panels/panel.tsx,
	// PrintSheetInner); the rows are drawn inside the document, so the panel itself is the anchor.
	await page.getByTestId('card-products-open').click();
	await expect(page.getByTestId('detail-panel')).toBeVisible();
	if ((page.viewportSize()?.width ?? 0) < 640) await page.getByTestId('detail-panel-back').click();
	else await page.getByTestId('detail-panel-close').click();
	// Revert: replace the page with the panel; the page comes back at the top.
	const taxes = page.getByTestId('card-taxes');
	let taxesY: number | undefined;
	if ((page.viewportSize()?.width ?? 0) < 640) {
		await expect(page.getByTestId('till-unavailable')).toHaveCount(0);
		await taxes.scrollIntoViewIfNeeded();
		taxesY = (await taxes.boundingBox())!.y;
	}
	await page.getByTestId('card-taxes-open').click();
	await expect(page.getByTestId('detail-panel')).toBeVisible();
	await expect(page.getByTestId('detail-panel-export')).toBeVisible();
	// The stub has no templates route: Print must be usable or visibly explain its wait.
	await expect(async () => {
		const print = page.getByTestId('detail-panel-print');
		await expect(print).toBeVisible();
		if (await print.isEnabled()) return;
		const waiting = page.getByTestId('detail-panel').getByTestId('print-sheet-waiting');
		await expect(waiting).toBeVisible();
		await expect(waiting).toHaveText(/\S/);
	}).toPass();
	if ((page.viewportSize()?.width ?? 0) < 640) {
		await page.getByTestId('detail-panel-back').click();
		await expect(page.getByTestId('hero-total')).toBeVisible();
		await expect
			.poll(async () => Math.abs((await taxes.boundingBox())!.y - taxesY!))
			.toBeLessThanOrEqual(1);
	} else {
		await page.getByTestId('detail-panel-close').click();
	}
	await expect(page.getByTestId('detail-panel')).toHaveCount(0);
	await page.getByTestId('card-orders-open').click();
	await expect(page.getByTestId('orders-list')).toBeVisible();
	// The stub answers every range with one order, so a row is there; an empty period would
	// have nothing to untick and the chip walk would not apply.
	const firstTick = page.getByTestId(/^orders-panel-tick-(?!all$)/).first();
	await expect(firstTick).toBeVisible();
	await firstTick.click();
	if ((page.viewportSize()?.width ?? 0) < 640) {
		await page.getByTestId('detail-panel-back').click();
	}
	// The chip's number is in its label; it carries no count pill.
	await expect(page.getByTestId('hero-chip-left-out')).toBeVisible();
	await expect(page.getByTestId('hero-chip-left-out')).toContainText('1');
	if ((page.viewportSize()?.width ?? 0) >= 640) {
		await page.getByTestId('detail-panel-close').click();
	}
	await page.getByTestId('hero-chip-left-out-clear').click();
	await expect(page.getByTestId('hero-chip-left-out')).toHaveCount(0);

	await page.getByTestId('reports-scope').click();
	await expect(page.getByTestId('reports-scope-menu')).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(page.getByTestId('reports-till')).toBeVisible();
}

// Pro only: the till strip is the one door into the Closures room (reports LEDGER line 21).
async function openClosures(page: Page) {
	await walkSales(page);
	await page.getByTestId('till-closures').click();
	await expect(page.getByTestId('reports-closures')).toBeVisible();
	await page.getByTestId('reports-back-sales').click();
	await expect(page.getByTestId('till-closures')).toBeVisible();
	await page.getByTestId('till-closures').click();
	await expect(page.getByTestId('reports-closures')).toBeVisible();
}

for (const viewport of viewports) {
	test.describe(viewport.name, () => {
		test.use({ viewport: { width: viewport.width, height: viewport.height } });

		// Revert: remove stamped grouping, settled derivation, single print mutation/copy
		// marking, recount refetch or CSV dispatch; the corresponding walk assertion fails.
		test('walks grouped closures, settled recount, reprint and CSV', async ({
			posPage: page,
			probe,
		}, testInfo) => {
			await openClosures(page);
			await page.getByTestId('reports-period').click();
			const listResponse = page.waitForResponse(
				(response) => wcposRestRoute(response.url()) === '/wcpos/v2/closures'
			);
			await page.getByTestId('reports-period-lastMonth').click();
			expect((await listResponse).status()).toBe(200);
			await page.keyboard.press('Escape');
			// A historical scope hides today's open tills (closure-list.tsx, Codex #3048), so no session
			// card is drawn here.
			for (const day of businessDays)
				await expect(page.getByTestId(`closure-day-${day}`)).toBeVisible();
			await expect(page.getByTestId(`closure-badge-${probe.ids[1]}`)).toBeVisible();
			await expect(page.getByTestId(`closure-badge-${probe.ids[0]}`)).toHaveCount(0);
			await page.screenshot({ path: testInfo.outputPath(`${viewport.name}-list.png`) });
			await page.getByTestId(`closure-row-${probe.ids[1]}`).click();
			await expect(page.getByTestId('closure-panel')).toBeVisible();
			// The document is a fold in the closure body (#3036): open it to read the template.
			await page.getByTestId('closure-paper').click();
			await expect(page.getByTestId('receipt-template-select')).toContainText(
				'Default closure probe'
			);
			const preview = page
				.getByTestId('closure-panel-body')
				.getByTestId('receipt-preview-frame')
				.contentFrame();
			// Revert: replace the receipt date objects with raw timestamps; these markers disappear.
			await expect(preview.getByTestId('probe-opened')).toHaveText(
				/^[A-Z][a-z]{2} 11, \d{4}, 08:00$/
			);
			await expect(preview.getByTestId('probe-closed')).toHaveText(
				/^[A-Z][a-z]{2} 11, \d{4}, 17:00$/
			);
			await expect(preview.getByTestId('probe-recorded-cash')).toHaveText('$178.00');
			// The settled notice's deliberate referent is its Recorded … Settled pair of amounts; the
			// regex reads only those two constituents, never the catalogue's wording around them.
			await expect(page.getByTestId('closure-settled')).toContainText(/178.*180/);
			await expect(page.getByTestId(`closure-correction-${correctionId}`)).toContainText(
				'Original probe recount'
			);
			await expect(page.getByTestId('closure-recount')).toBeInViewport({ ratio: 1 });
			await expect(page.getByTestId('closure-reprint')).toBeInViewport({ ratio: 1 });
			await page.screenshot({ path: testInfo.outputPath(`${viewport.name}-drill-in.png`) });
			// Reprint opens the closure's print sheet; its Print dispatches the reprint.
			await page.getByTestId('closure-reprint').click();
			const printSheet = page.getByTestId('closure-print-sheet');
			await expect(printSheet).toBeVisible();
			const printResponse = page.waitForResponse(
				(response) =>
					wcposRestRoute(response.url()) === `/wcpos/v2/closures/${probe.ids[1]}/print` &&
					response.request().method() === 'POST'
			);
			await printSheet.getByTestId('print-sheet-print').click();
			expect((await printResponse).status()).toBe(200);
			await expect
				.poll(() => probe.printed)
				.toEqual([{ copy: 'COPY', count: '2', recorded: '$178.00' }]);
			expect(probe.printRequests).toHaveLength(1);
			expect(probe.receiptIntents).toEqual([]);
			await page.getByTestId('closure-print-sheet-close').click();
			await expect(printSheet).toHaveCount(0);
			await page.getByTestId('closure-recount').click();
			await page.getByTestId('recount-cash').fill('181');
			await page.getByTestId('recount-card').fill('120');
			await page.getByTestId('recount-reason').fill(recountReason);
			const recountResponse = page.waitForResponse(
				(response) =>
					wcposRestRoute(response.url()) === `/wcpos/v2/closures/${probe.ids[1]}/recount` &&
					response.request().method() === 'POST'
			);
			await page.getByTestId('recount-save').click();
			const savedResponse = await recountResponse;
			expect(savedResponse.status()).toBe(200);
			const savedCorrection = (await savedResponse.json()) as Correction;
			expect(probe.recounts).toEqual([
				{ id: expect.any(String), counted: { cash: '181', card: '120' }, reason: recountReason },
			]);
			await expect(page.getByTestId('recount-sheet')).toHaveCount(0);
			await expect(page.getByTestId(`closure-correction-${savedCorrection.id}`)).toContainText(
				recountReason
			);
			await expect(page.getByTestId('closure-settled')).toContainText(/178.*181/);
			await expect(preview.getByTestId('probe-recorded-cash')).toHaveText('$178.00');
			if (viewport.name === 'phone') await page.getByTestId('closure-back').click();
			else await page.keyboard.press('Escape');
			await expect(page.getByTestId('closure-panel')).toHaveCount(0);
			// Export CSV sits on the scope strip; there is no overflow menu.
			const downloaded = page.waitForEvent('download');
			await page.getByTestId('closures-export').click();
			const download = await downloaded;
			expect(download.suggestedFilename()).toMatch(/^closures-.*\.csv$/);
			await download.saveAs(testInfo.outputPath(`${viewport.name}-closures.csv`));
			expect(await download.failure()).toBeNull();
			expect(probe.printRequests).toHaveLength(1);
		});

		test.describe('Free', () => {
			test.use({ freeLicense: true });

			// Revert: remove the mount gate in report-panel.tsx and the Sales page covers
			// the wide panel, intercepting the click on closure-paper.
			test('opens the last closure over the page', async ({ posPage: page }, testInfo) => {
				await walkSales(page);
				await page.getByTestId('till-last-closure').click();
				const panel = page.getByTestId('closure-panel');
				await expect(panel).toBeVisible();
				await panel.getByTestId('closure-paper').click();
				await expect(page.getByTestId('receipt-template-select')).toBeVisible();
				await page.screenshot({ path: testInfo.outputPath(`${viewport.name}-free-closure.png`) });
			});

			// Revert: allow a non-Today period or activate the Pro server pager for Free;
			// the named locked hint or zero-request assertion fails under the Pro project too.
			// Free has no Closures room (Paul 2026-10-28, #3058): the lock is the Sales date button's.
			test('locks historical dates without issuing a closures request', async ({
				posPage: page,
				probe,
			}, testInfo) => {
				await walkSales(page);
				await page.getByTestId('reports-period').click();
				// Every width draws the presets as MenuRows; a locked row resolves to the same
				// 0.45 opacity as a disabled one (MenuRow LEDGER line 9).
				await expect(page.getByTestId('reports-period-today')).toHaveCSS('opacity', '1');
				for (const period of ['yesterday', 'thisWeek', 'lastWeek', 'thisMonth', 'lastMonth']) {
					const option = page.getByTestId(`reports-period-${period}`);
					await expect(option).toHaveCSS('opacity', '0.45');
					await option.click();
					await expect(page.getByTestId('reports-lock-hint')).toBeVisible();
					await expect(page.getByTestId('reports-lock-hint')).toHaveText(
						en['reports.pro_scope'].replace('{scope}', en['reports.earlier_days'])
					);
					await expect(page.getByTestId('reports-see-pro')).toHaveCount(1);
					await expect(page.getByTestId('reports-see-pro')).toBeVisible();
					expect(probe.closureRequests).toEqual([]);
				}
				await page.screenshot({ path: testInfo.outputPath(`${viewport.name}-free-hint.png`) });
				expect(probe.closureRequests).toEqual([]);
			});
		});
	});
}
