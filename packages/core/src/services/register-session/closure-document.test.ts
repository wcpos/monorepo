import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { of } from 'rxjs';
import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';

import type { ClosureRow, RegisterSessionRow, StoreDatabase, UserDatabase } from '@wcpos/database';
import { closeRegister } from '@wcpos/query/register-session';
import { renderLogiclessTemplate } from '@wcpos/receipt-renderer/render-template';
import { recordMutationQueueSchema } from '@wcpos/sync-core';
import { schedulerTaskStateSchema } from '@wcpos/sync-engine/testing';
import { cashMovementsLiteral } from '@wcpos/database/collections/schemas/cash-movements';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';
import { registerSessionsLiteral } from '@wcpos/database/collections/schemas/register-sessions';

import {
	buildClosureDocument,
	buildXReportDocument,
	formatClosureDate,
	resetDateFormatterCache,
	withPrintedNumber,
} from './closure-document';
import { incompleteLine } from './incomplete-line';
import { deriveSettled } from './settled-figures';
import { createTestT } from '../../../jest/translate';
import { remintRegister } from '../../../../query/src/register-session/register-document';
import { openSession } from '../../../../query/src/register-session/session-store';
import { createEngineDatabase, createFakeEngine } from '../../../../query/src/testing';

addRxPlugin(RxDBLocalDocumentsPlugin);
// close.ts imports the reads file by path, so the fake site's populate$ is mocked there.
jest.mock('../../../../query/src/user-db/reads', () => ({
	...jest.requireActual('../../../../query/src/user-db/reads'),
	observeSiteCredentials: (site: { populate$: () => unknown }) => site.populate$(),
}));

// Copied key contract from plugin templates/gallery/preview-data/closure.json (closure-template).
const dateKeys = [
	'datetime',
	'date',
	'time',
	'datetime_short',
	'datetime_long',
	'datetime_full',
	'date_short',
	'date_long',
	'date_full',
	'date_ymd',
	'date_dmy',
	'date_mdy',
	'weekday_short',
	'weekday_long',
	'day',
	'month',
	'month_short',
	'month_long',
	'year',
];
const row: ClosureRow = {
	id: 'c',
	session_id: 's',
	register_id: 'r',
	store_id: 1,
	number: 42,
	opened_at: '2026-09-11T08:00:00Z',
	closed_at: '2026-09-11T17:00:00Z',
	till_expected: { cash: '180.0000' },
	expected: { cash: '180.0000' },
	counted: { cash: '178.0000' },
	variance: { cash: '-2.0000' },
	period_sales_total: '250.0000',
	period_refunds_total: '50.0000',
	perpetual_sales_total: '5250.0000',
	perpetual_refunds_total: '250.0000',
	unsynced_count: 2,
	unsynced_total: '12.0000',
	software_version: 'preview',
	breakdowns: {
		register_name: 'Main register',
		opened_by_name: 'Alex',
		closed_by_name: 'Alex',
		payment_methods: { cash: { name: 'Cash', sales: '130.0000', refunds: '50.0000' } },
		tax_rates: { vat: { name: 'VAT 20%', net: '166.6667', tax: '33.3333', gross: '200.0000' } },
		opening_float: { expected: '100.0000', counted: '100.0000', variance: '0.0000' },
		movements: [
			{
				type: 'paid_out',
				amount: '5.0000',
				reason: 'Petty cash',
				voided_by: 'sample-void',
				created_at_gmt: '2026-09-11 10:00:00',
			},
		],
		cashiers: ['1'],
		transaction_count: 12,
		refund_count: 2,
	},
	order_ids: [],
	movement_ids: [],
	print_count: 0,
	sync_status: 'synced',
	sync_attempts: 0,
};
const context = {
	store: { name: 'Shop' },
	currency: 'USD',
	timezone: 'Europe/Madrid',
	locale: 'en-US',
	printedAt: '2026-09-12T09:00:00Z',
	formatMoney: (v: string) =>
		v === ''
			? ''
			: new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(Number(v)),
	i18n: { paid_out: 'Paid out', over: 'Over', short: 'Short', exact: 'Exact' },
};
it('displays a reversal amount from its voided target, not the reversal', () => {
	const doc = buildClosureDocument(
		{
			...row,
			breakdowns: {
				...row.breakdowns,
				movements: [
					{ id: 'target', type: 'paid_in', amount: '7', voided_by: 'reversal' },
					{ id: 'reversal', type: 'void', amount: '0', reason: '', voids: 'target' },
				],
			},
		},
		context
	);
	expect(doc.closure.breakdowns.movements[1]).toMatchObject({
		id: 'reversal',
		type: 'void',
		amount_display: '$7.00',
	});
});
// Revert: leave out either number, write into the store's document, or drop another field.
it('#4482 D1: puts the number on the paper into the store’s document and nothing else', () => {
	const document = buildClosureDocument({ ...row, number: 6 }, context);
	const before = structuredClone(document);
	expect(withPrintedNumber(document, { printed_number: 5 })).toEqual({
		...before,
		closure: { ...before.closure, number: 5 },
		fiscal: { ...before.fiscal, receipt_number: '5' },
	});
	expect(document).toEqual(before);
	expect(withPrintedNumber({ order: {} }, { printed_number: 5 })).toEqual({ order: {} });
});
it.each([{ printed_number: null }, {}])('#4482 D2: %j keeps the same document', (closure) => {
	const document = buildClosureDocument({ ...row, number: 6 }, context);
	expect(withPrintedNumber(document, closure)).toBe(document);
});
// Revert: put a superseded row's number into the store's document, or leave it out of the till's own.
it('#4482 T1: a superseded row’s number is only for the till’s own document', () => {
	const superseded = { printed_number: 5, sync_status: 'superseded' as const };
	const document = buildClosureDocument({ ...row, number: 3 }, context);
	expect(withPrintedNumber(document, superseded)).toBe(document);
	expect(buildClosureDocument({ ...row, number: 9, ...superseded }, context)).toMatchObject({
		closure: { number: 5 },
		fiscal: { receipt_number: '5' },
	});
});
// Revert: pass local maps/ISO dates directly to Mustache, omit money companions, or mutate recorded data.
it('maps a local snapshot into the server closure envelope and display companions', () => {
	const before = JSON.stringify(row);
	const doc = buildClosureDocument(row, context);
	expect(Object.keys(doc).sort()).toEqual([
		'closure',
		'fiscal',
		'i18n',
		'order',
		'register',
		'software',
		'store',
	]);
	expect(Object.keys(doc.closure.opened_at).sort()).toEqual(dateKeys.sort());
	expect(doc.closure.opened_at.time).toBe('10:00');
	expect(doc.closure.opened_at.date_ymd).toBe('2026-09-11');
	expect(doc.closure.tenders[0]).toMatchObject({
		name: 'cash',
		label: 'Cash',
		expected: '180.0000',
		expected_display: '$180.00',
		counted_display: '$178.00',
		variance_display: '-$2.00',
		has_variance: true,
		variance_label: 'Short',
		variance_absolute_display: '$2.00',
	});
	expect(doc.closure).toMatchObject({
		has_sales: true,
		has_perpetual: true,
		has_movements: true,
		has_payment_methods: true,
		has_tax_rates: true,
	});
	expect(doc.closure.period_sales_total_display).toBe('$250.00');
	expect(doc.closure.breakdowns.payment_methods).toEqual([
		{
			name: 'Cash',
			sales: '130.0000',
			refunds: '50.0000',
			sales_display: '$130.00',
			refunds_display: '$50.00',
		},
	]);
	expect(doc.closure.breakdowns.tax_rates[0]).toMatchObject({
		net_display: '$166.67',
		tax_display: '$33.33',
		gross_display: '$200.00',
	});
	expect(doc.closure.breakdowns.movements[0]).toMatchObject({
		type_label: 'Paid out',
		voided: true,
		amount_display: '$5.00',
	});
	expect(doc.closure.breakdowns.labels).toMatchObject({
		opened_by_name: 'Alex',
		closed_by_name: 'Alex',
	});
	expect(doc.fiscal).toMatchObject({
		document_type: 'closure',
		receipt_number: '42',
		is_closure_document: true,
		is_x_report: false,
		is_handover: false,
		is_reprint: false,
		reprint_count: 0,
	});
	expect(doc.register.name).toBe('Main register');
	expect(doc.order).toMatchObject({ currency: 'USD', printed: { time: '11:00' } });
	expect(JSON.stringify(row)).toBe(before);
});
// Revert: omit local copy marking or number the X-report.
it('marks local copies but never numbers or persists an X-report', () => {
	expect(buildClosureDocument({ ...row, print_count: 2 }, context).fiscal).toMatchObject({
		is_reprint: true,
		reprint_count: 2,
	});
	const session = {
		id: 's',
		register_id: 'r',
		status: 'open' as const,
		opened_at_gmt: row.opened_at,
		counted_float: '100',
		sync_status: 'pending' as const,
		sync_attempts: 0,
	};
	const doc = buildXReportDocument(session, { ...context, expected: { cash: '110.0000' } });
	expect(doc.closure).not.toHaveProperty('number');
	expect(doc.fiscal).toMatchObject({
		document_type: 'xreport',
		is_closure_document: true,
		receipt_number: '',
		is_x_report: true,
		is_handover: false,
		is_reprint: false,
	});
	expect(doc.closure.tenders[0].expected).toBe('110.0000');
});

// Revert: drop any server-template financial section flags/companions at the document seam.
it('renders the shipped closure template financial sections and matches the fixture field tree', () => {
	const fixture = require('./__fixtures__/closure.json');
	const html = require('fs').readFileSync(
		require('path').join(__dirname, '__fixtures__/closure-default.html'),
		'utf8'
	);
	const doc = buildClosureDocument(row, { ...context, i18n: { ...fixture.i18n, ...context.i18n } });
	const rendered = require('@wcpos/receipt-renderer/render-template').renderLogiclessTemplate(
		html,
		doc
	);
	for (const amount of ['$250.00', '$5,250.00', '$5.00', '$166.67', '$130.00'])
		expect(rendered).toContain(amount);
	expect(Object.keys(doc.closure.tenders[0]).sort()).toEqual(
		Object.keys(fixture.closure.tenders[0]).sort()
	);
	expect(Object.keys(doc.closure.opened_at).sort()).toEqual(
		Object.keys(fixture.closure.opened_at).sort()
	);
	for (const key of Object.keys(fixture.closure).filter(
		(key) => key.endsWith('_display') || key.startsWith('has_')
	))
		expect(doc.closure).toHaveProperty(key);
});
// Revert: let the shared printer normalizer discard closure fields before thermal encoding.
it('keeps the closure envelope through printer normalization and formatting', () => {
	const { mapReceiptData } = require('@wcpos/printer/encoder/map-receipt-data');
	const { formatReceiptData } = require('@wcpos/printer/encoder/format-receipt-data');
	const { renderThermalPreview } = require('@wcpos/receipt-renderer/render-template');
	const doc = buildClosureDocument(row, context);
	const formatted = formatReceiptData(mapReceiptData(mapReceiptData(doc)));
	const html = renderThermalPreview(
		'<receipt><text>{{closure.number}} {{closure.period_sales_total_display}}</text></receipt>',
		formatted
	);
	expect(html).toContain('42 $250.00');
	expect(formatted.order.printed).toEqual(doc.order.printed);
});

// Revert: remove a nested template field or stop transforming local maps into server rows.
it('matches the local-row fixture to the server fixture key-for-key at every template section', () => {
	const local: ClosureRow = require('./__fixtures__/closure-local-row.json');
	const server = JSON.parse(readFileSync(join(__dirname, '__fixtures__/closure.json'), 'utf8'));
	const doc = buildClosureDocument(local, { ...context, i18n: server.i18n });
	// These are the objects read by the shipped template; local sync metadata is not its contract.
	for (const [actual, expected] of [
		[doc.closure.tenders, server.closure.tenders],
		[doc.closure.breakdowns.payment_methods, server.closure.breakdowns.payment_methods],
		[doc.closure.breakdowns.tax_rates, server.closure.breakdowns.tax_rates],
		[doc.closure.breakdowns.opening_float, server.closure.breakdowns.opening_float],
		[doc.closure.breakdowns.cashiers, server.closure.breakdowns.cashiers],
		[doc.software, server.software],
		[doc.i18n, server.i18n],
	]) {
		expect(actual).toEqual(expected);
	}
	for (const [actual, expected] of [
		[doc.closure.opened_at, server.closure.opened_at],
		[doc.closure.closed_at, server.closure.closed_at],
		[
			doc.closure.breakdowns.movements[0].created_at,
			server.closure.breakdowns.movements[0].created_at,
		],
	]) {
		// Intl punctuation/long timezone labels differ from PHP; the keys and store-local values don't.
		expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
		expect(actual).toMatchObject({ time: expected.time, date_ymd: expected.date_ymd });
	}
	// The local labels may also retain register_name; the template reads register.name instead.
	expect(doc.closure.breakdowns.labels).toMatchObject(server.closure.breakdowns.labels);
	const { created_at: _date, ...movement } = server.closure.breakdowns.movements[0];
	expect(doc.closure.breakdowns.movements[0]).toMatchObject(movement);
	expect(Object.keys(doc.closure.breakdowns.movements[0]).sort()).toEqual(
		Object.keys(server.closure.breakdowns.movements[0]).sort()
	);
	for (const key of Object.keys(server.closure).filter(
		(key) => key.endsWith('_display') || key.startsWith('has_')
	))
		expect(doc.closure).toHaveProperty(key, server.closure[key]);
	expect(doc.closure).toMatchObject({ number: 42, unsynced_count: 2 });
	expect(doc.closure.breakdowns).toMatchObject({ transaction_count: 12, refund_count: 2 });
	expect(doc.register.name).toBe(server.register.name);
	expect(doc.fiscal).toMatchObject(server.fiscal);
	const html = readFileSync(join(__dirname, '__fixtures__/closure-default.html'), 'utf8');
	const rendered = renderLogiclessTemplate(html, doc);
	for (const value of ['$178.00', '$120.00', 'Alex', 'Main register', '12:00', 'Petty cash'])
		expect(rendered).toContain(value);
});

// Revert: pass a closure number/copy flag into X-report or omit the open session's expected tender.
it('renders the X-report fixture through the shipped template without a closure number or copy', () => {
	const fixture: {
		session: RegisterSessionRow;
		fiscal: Record<string, unknown>;
		expected_tender: Record<string, string>;
	} = require('./__fixtures__/x-report.json');
	const server = require('./__fixtures__/closure.json');
	const before = JSON.stringify(fixture.session);
	const doc = buildXReportDocument(fixture.session, { ...context, i18n: server.i18n });
	expect(doc.fiscal).toMatchObject(fixture.fiscal);
	expect(doc.closure).not.toHaveProperty('number');
	expect(doc.closure.tenders).toEqual([expect.objectContaining(fixture.expected_tender)]);
	const html = readFileSync(join(__dirname, '__fixtures__/closure-default.html'), 'utf8');
	const rendered = renderLogiclessTemplate(html, doc);
	expect(rendered).toContain('X-report');
	expect(rendered).toContain('$180.00');
	expect(rendered).not.toContain('Closure ');
	expect(rendered).not.toContain('COPY');
	expect(JSON.stringify(fixture.session)).toBe(before);
});

// Revert: derive has_sales from totals only, hiding offline X-report transactions.
it.each([0, 3])(
	'renders the offline X-report transaction count %s through the shipped template',
	(count) => {
		const { session } = require('./__fixtures__/x-report.json');
		const { i18n } = require('./__fixtures__/closure.json');
		const doc = buildXReportDocument(session, {
			...context,
			i18n,
			breakdowns: { transaction_count: count },
		});
		expect(doc.closure.has_sales).toBe(count > 0);
		const html = readFileSync(join(__dirname, '__fixtures__/closure-default.html'), 'utf8');
		const rendered = renderLogiclessTemplate(html, doc);
		if (count > 0) {
			expect(rendered).toContain(i18n.transactions);
			expect(rendered).toMatch(/>3</);
		} else {
			expect(rendered).not.toContain(i18n.transactions);
		}
	}
);

it('formats new closure fields without inventing them on old rows', () => {
	const doc = buildClosureDocument(
		{
			...row,
			breakdowns: {
				...row.breakdowns,
				discounts: { count: 3, amount: '12.5000' },
				average_sale: '20.8333',
				items_sold: '47',
				drawer_openings: 2,
				variance_note: 'Found notes',
				denominations: [{ value: '5', pieces: 2, amount: '10.0000' }],
			},
		},
		context
	);
	expect(doc.closure).toMatchObject({
		has_discounts: true,
		has_variance_note: true,
		has_denominations: true,
		breakdowns: {
			discounts: { count: 3, amount: '12.5000', amount_display: '$12.50' },
			average_sale_display: '$20.83',
			items_sold: '47',
			drawer_openings: 2,
			denominations: [{ value_display: '$5.00', amount_display: '$10.00', pieces: 2 }],
		},
	});
	// Net sales is sales minus refunds, formatted like the period totals.
	expect(doc.closure.net_sales_display).toBe(
		context.formatMoney(
			String(Number(row.period_sales_total) - Number(row.period_refunds_total ?? '0'))
		)
	);
	const old = buildClosureDocument(row, context).closure;
	expect(old).toMatchObject({
		has_discounts: false,
		has_variance_note: false,
		has_denominations: false,
	});
	expect(old.breakdowns).not.toHaveProperty('discounts');
	expect(old.breakdowns).not.toHaveProperty('average_sale_display');
});
it.each([
	[0, '0.0000', false],
	[1, '0.0000', true],
	[0, '0.0001', true],
])('flags discounts for count %s and amount %s', (count, amount, expected) => {
	const doc = buildClosureDocument(
		{
			...row,
			breakdowns: { discounts: { count, amount }, variance_note: '  ', denominations: [] },
		},
		context
	);
	expect(doc.closure).toMatchObject({
		has_discounts: expected,
		has_variance_note: false,
		has_denominations: false,
	});
});
it('counts only live drawer openings on X-reports and excludes close-only fields', () => {
	const { session } = require('./__fixtures__/x-report.json');
	const breakdowns = {
		movements: [{ type: 'no_sale' }, { type: 'no_sale', voided_by: 'v' }, { type: 'paid_in' }],
		discounts: { count: 1, amount: '1' },
		items_sold: '3',
		average_sale: '10',
		variance_note: 'Not an X-report note',
		denominations: [{ value: '5', pieces: 1, amount: '5' }],
	};
	const doc = buildXReportDocument(session, { ...context, breakdowns });
	expect(doc.closure.breakdowns).toHaveProperty('drawer_openings', 1);
	for (const key of ['discounts', 'items_sold', 'average_sale', 'variance_note', 'denominations'])
		expect(doc.closure.breakdowns).not.toHaveProperty(key);
	expect(
		buildXReportDocument(session, { ...context, breakdowns: { ...breakdowns, drawer_openings: 0 } })
			.closure.breakdowns
	).toHaveProperty('drawer_openings', 0);
});

it('falls back to capitalised tender keys when stored titles are unknown', () => {
	const doc = buildClosureDocument(
		{
			...row,
			breakdowns: {
				payment_methods: { cash: { method: 'cash', name: '', sales: '10', refunds: '0' } },
			},
		},
		context
	);
	expect(doc.closure.breakdowns.payment_methods[0]).toMatchObject({ method: 'cash', name: 'Cash' });
	expect(doc.closure.tenders[0].label).toBe('Cash');
});

// Revert: drop has_corrections, corrections_display, the zero check or has_corrections_line.
it('a corrected tender carries its signed Corrections line, an uncorrected one none (#3647)', () => {
	const payment_methods = {
		cash: { method: 'cash', sales: '12.0000', refunds: '0.0000', corrections: '-12.0000' },
		pos_card: { method: 'pos_card', sales: '0.0000', refunds: '0.0000', corrections: '12.0000' },
		cheque: { method: 'cheque', sales: '5.0000', refunds: '0.0000', corrections: '0.0000' },
	};
	const [breakdowns, i18n] = [{ ...row.breakdowns, payment_methods }, { corrections: 'Fix' }];
	const doc = buildClosureDocument({ ...row, breakdowns }, { ...context, i18n });
	const template =
		'{{#closure.breakdowns.payment_methods}}{{name}} {{sales_display}}' +
		'{{#has_corrections}} {{i18n.corrections}} {{corrections_display}}{{/has_corrections}};' +
		'{{/closure.breakdowns.payment_methods}}';
	expect(renderLogiclessTemplate(template, doc)).toBe(
		'Cash $12.00 Fix -$12.00;Pos_card $0.00 Fix $12.00;Cheque $5.00;'
	);
	expect(doc.closure.has_corrections_line).toBe(true);
	expect(buildClosureDocument(row, context).closure.has_corrections_line).toBe(false);
});

// Without the hand-over flag/name the local paper renders an ordinary X-report.
it('marks the hand-over as an unnumbered X-report naming the handing-over cashier', () => {
	const session: RegisterSessionRow = {
		id: 's',
		register_id: 'r',
		status: 'open',
		opened_at_gmt: row.opened_at,
		counted_float: '100',
		sync_status: 'pending',
		sync_attempts: 0,
	};
	const doc = buildXReportDocument(
		session,
		{
			...context,
			breakdowns: { cashier_name: 'Pat' },
		},
		{ handover: true }
	);
	expect(doc.fiscal).toMatchObject({
		is_handover: true,
		is_x_report: true,
		document_type: 'handover',
		receipt_number: '',
	});
	expect(doc.closure.breakdowns.labels.cashier_name).toBe('Pat');
	expect(buildXReportDocument(session, context).closure.breakdowns.labels.cashier_name).toBe('');
});

// Moved from the hook's suite with the close (query owns the names it persists).
// Revert: persist transaction cashier ids instead of credential display names.
it('prints the persisted closer and cashier names', () => {
	const named: ClosureRow = {
		...row,
		breakdowns: {
			...row.breakdowns,
			closed_by_name: 'Pat',
			cashiers: [
				{ id: 7, name: 'Pat' },
				{ id: 8, name: 'Alex' },
				{ id: 99, name: '99' },
			],
		},
	};
	const document = buildClosureDocument(named, {
		store: {},
		currency: 'USD',
		timezone: 'UTC',
		locale: 'en-US',
		printedAt: '2026-09-17T12:00:00Z',
		formatMoney: (value) => value,
		i18n: {},
	});
	expect(document.closure.breakdowns.labels.closed_by_name).toBe('Pat');
	expect(
		renderLogiclessTemplate(
			'{{#closure.breakdowns.cashiers}}{{name}};{{/closure.breakdowns.cashiers}}',
			document
		)
	).toBe('Pat;Alex;99;');
});

/** The pre-cache Intl keys: a new Intl.DateTimeFormat for every one. */
function uncachedClosureDate(
	value: string | null | undefined,
	context: { timezone: string; locale: string }
) {
	const date = value
		? new Date(/[Zz]|[+-]\d\d:\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`)
		: null;
	const options = context.timezone === 'device' ? {} : { timeZone: context.timezone };
	const display = (settings: Intl.DateTimeFormatOptions) =>
		date
			? new Intl.DateTimeFormat(context.locale, { ...options, ...settings, hour12: false }).format(
					date
				)
			: '';
	const result: Record<string, string> = {
		datetime: display({ dateStyle: 'medium', timeStyle: 'short' }),
		date: display({ dateStyle: 'medium' }),
		time: display({ timeStyle: 'short' }),
	};
	for (const style of ['short', 'long', 'full'] as const) {
		result[`datetime_${style}`] = display({ dateStyle: style, timeStyle: style });
		result[`date_${style}`] = display({ dateStyle: style });
	}
	for (const style of ['short', 'long'] as const) {
		result[`weekday_${style}`] = display({ weekday: style });
		result[`month_${style}`] = display({ month: style });
	}
	return result;
}

describe('formatClosureDate formatter cache', () => {
	afterEach(() => jest.restoreAllMocks());

	// Revert: key the cache on less than the locale and every option (a key would be served
	// another style's or zone's formatter).
	it.each([
		['en-US', 'Europe/Madrid'],
		['de-DE', 'Asia/Tokyo'],
		['ja-JP', 'device'],
		['ar-EG', 'America/New_York'],
	])('formats %s in %s exactly as an uncached formatter does', (locale, timezone) => {
		for (const value of ['2026-09-11T08:05:00Z', '2026-12-31 23:59:00', null]) {
			const expected = uncachedClosureDate(value, { locale, timezone });
			for (let pass = 0; pass < 2; pass++) {
				expect(formatClosureDate(value, { locale, timezone })).toMatchObject(expected);
			}
		}
		expect(formatClosureDate(null, { locale, timezone })).toMatchObject(
			Object.fromEntries(dateKeys.map((key) => [key, '']))
		);
	});

	// Revert: build a new Intl.DateTimeFormat per key again.
	it('builds no new formatter for a repeat locale and zone', () => {
		const zone = { locale: 'en-GB', timezone: 'Europe/London' };
		// The spy replaces Intl.DateTimeFormat, which starts the cache over, so warm under it.
		const spy = jest.spyOn(Intl, 'DateTimeFormat');
		formatClosureDate('2026-09-11T08:00:00Z', zone);
		spy.mockClear();
		const repeat = formatClosureDate('2026-10-01T12:30:00Z', zone);
		expect(spy).not.toHaveBeenCalled();
		expect(repeat.time).toBe('13:30');
	});

	// Revert: key the cache on the zone alone.
	it('builds new formatters for another locale', () => {
		formatClosureDate('2026-09-11T08:00:00Z', { locale: 'en-GB', timezone: 'Europe/Paris' });
		const spy = jest.spyOn(Intl, 'DateTimeFormat');
		const french = formatClosureDate('2026-09-11T08:00:00Z', {
			locale: 'fr-FR',
			timezone: 'Europe/Paris',
		});
		expect(spy.mock.calls.filter(([locale]) => locale === 'fr-FR')).toHaveLength(13);
		expect(french.month_long).toBe('septembre');
	});

	// Revert: serve a cached formatter after Intl.DateTimeFormat changes.
	it('throws, as the uncached code does, when Intl.DateTimeFormat starts throwing', () => {
		const zone = { locale: 'en-GB', timezone: 'Europe/London' };
		formatClosureDate('2026-09-11T08:00:00Z', zone);
		const spy = jest.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => {
			throw new RangeError('Intl date formatting unavailable');
		});
		expect(() => uncachedClosureDate('2026-09-11T08:00:00Z', zone)).toThrow(RangeError);
		expect(() => formatClosureDate('2026-09-11T08:00:00Z', zone)).toThrow(RangeError);
		spy.mockRestore();
		expect(formatClosureDate('2026-09-11T08:00:00Z', zone).time).toBe('09:00');
	});

	// Revert: make resetDateFormatterCache leave its entries behind.
	it('builds afresh after resetDateFormatterCache, then caches again', () => {
		const zone = { locale: 'en-GB', timezone: 'Europe/London' };
		const spy = jest.spyOn(Intl, 'DateTimeFormat');
		formatClosureDate('2026-09-11T08:00:00Z', zone);
		resetDateFormatterCache();
		spy.mockClear();
		formatClosureDate('2026-09-11T08:00:00Z', zone);
		formatClosureDate('2026-09-11T08:00:00Z', zone);
		// One construction per Intl key (13) for the first call, none for the repeat.
		expect(spy.mock.calls.filter(([locale]) => locale === 'en-GB')).toHaveLength(13);
	});
});

describe('#4420: a closure made before the till has read the store totals', () => {
	const notChecked = 'Running total not checked';
	const expectNoRunningTotal = (closure: ReturnType<typeof buildClosureDocument>['closure']) => {
		expect(closure).toMatchObject({
			has_perpetual: false,
			perpetual_sales_total_display: '',
			perpetual_refunds_total_display: '',
		});
		expect(closure).not.toHaveProperty('perpetual_sales_total');
		expect(closure).not.toHaveProperty('perpetual_refunds_total');
	};

	it('U1: closes with no network and prints without a running total', async () => {
		const options = { storage: getRxStorageMemory(), localDocuments: true, multiInstance: false };
		const storeDB = await createRxDatabase({ ...options, name: 'u1store' });
		const userDB = (await createRxDatabase({
			...options,
			name: 'u1user',
		})) as unknown as UserDatabase;
		const engineDB = await createEngineDatabase(['orders', 'refunds']);
		try {
			await storeDB.addCollections({
				closures: { schema: closuresLiteral, autoMigrate: false },
				register_sessions: { schema: registerSessionsLiteral, autoMigrate: false },
				cash_movements: { schema: cashMovementsLiteral, autoMigrate: false },
			});
			await engineDB.addCollections({
				recordMutations: { schema: recordMutationQueueSchema },
				schedulerTaskStates: { schema: schedulerTaskStateSchema },
			});
			await remintRegister(userDB);
			const { id } = await openSession(storeDB as unknown as StoreDatabase, {
				registerId: 'r',
				expectedFloat: null,
				countedFloat: '100',
				openedBy: 7,
				businessDay: { year: 2026, month: 12, day: 29 },
			});
			const offline = () => Promise.reject(new Error('Network Error'));
			const { closure } = await closeRegister(
				{
					storeDB: storeDB as unknown as StoreDatabase,
					userDB,
					siteUuid: 'site',
					actor: { id: '7', name: 'Pat' },
					engine: createFakeEngine(engineDB),
					http: { get: offline, post: offline },
					site: { populate$: () => of([]) } as never,
					credentials: { id: 7, display_name: 'Pat' },
					timezone: 'device',
					registerName: 'Front',
				},
				id,
				{ counted: { cash: '100' } }
			);
			const written = closure.getLatest().toMutableJSON();
			expect(written).toMatchObject({ number: 1, sync_status: 'pending' });
			expectNoRunningTotal(buildClosureDocument(written, context).closure);
			expect(incompleteLine(written, createTestT(), String)).toContain(notChecked);
			expect(written.breakdowns.totals_unread).toBe(true);
		} finally {
			await Promise.all([storeDB.remove(), userDB.remove(), engineDB.close()]);
		}
	});

	it('late sales put no running total back', () => {
		const unread = { ...row, breakdowns: { ...row.breakdowns, totals_unread: true } };
		const { settled } = deriveSettled(unread, [
			{
				id: 1,
				type: 'late_sale',
				created_at: '2026-09-12T10:00:00Z',
				actor: { id: 1, name: 'Alex' },
				approver: null,
				reason: '',
				figures: { expected_delta: { cash: '10' }, sales_delta: '10', refunds_delta: '0' },
			},
		]);
		expect(settled.period_sales_total).toBe('260.0000');
		const { closure } = buildClosureDocument({ ...unread, ...settled }, context);
		expect(closure.period_sales_total_display).toBe('$260.00');
		expectNoRunningTotal(closure);
	});
});
