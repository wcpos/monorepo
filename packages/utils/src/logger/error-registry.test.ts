import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import registry from './error-registry.json';

const DOMAINS = ['AUTH', 'SYNC', 'CHECKOUT', 'PAYMENT', 'PRINT', 'PRODUCT', 'LICENSE', 'CLIENT'];
DOMAINS.push('HOST');
DOMAINS.push('DISPLAY');
DOMAINS.push('REGISTER');
const SEVERITIES = ['info', 'warn', 'error'];
/**
 * Required of every registry entry. Wider than what the generator EMITS: the
 * authored prose (docsBody, evidence, troubleshooting, logSources, escalation,
 * retryPolicy, introducedIn) feeds the hand-authored docs pages in wcpos/docs
 * and stays required here, so a new code cannot land undocumented — it is just
 * no longer bundled into the app.
 */
const REQUIRED_FIELDS = [
	'code',
	'symbol',
	'domain',
	'severity',
	'actionHint',
	'retryPolicy',
	'dataSafety',
	'escalation',
	'summary',
	'docsBody',
	'introducedIn',
	'evidence',
	'troubleshooting',
	'logSources',
];
/**
 * Every symbol in the registry, and nothing else — so a new code cannot land
 * without someone editing this list on purpose.
 *
 * ADDING A CODE IS A TWO-REPO JOB. The app links every code to
 * `https://docs.wcpos.com/error-codes/{CODE}` (see `getErrorCodeDocURL`), and
 * NOTHING generates that page: the error-docs lane was retired, and no bot
 * mirrors this registry into wcpos/docs. A code added here and nowhere else
 * ships a 404 behind the merchant's "Learn more" link, and no check in THIS
 * repo will tell you — that is how CHECKOUT411 and CHECKOUT421 shipped bare
 * (monorepo#1560, docs#399).
 *
 * So when you add an entry, open a companion PR on wcpos/docs adding BOTH:
 *   - `versioned_docs/version-1.x/error-codes/{CODE}.mdx` — the help prose,
 *     which the `docsBody` / `troubleshooting` / `actionHint` you author below
 *     are the source material for;
 *   - the matching entry in `src/data/error-catalogue.json` — the facts box.
 * That repo's `pnpm check:error-codes` fails if either half is missing.
 */
const SEED_SYMBOLS = [
	'APP_START_FAILED',
	'APP_START_SLOW',
	'APP_UPDATE_REQUIRED',
	'AUTH_PLUGIN_CONFLICT',
	'AUTH_TOKEN_BLOCKED_BY_HOST',
	'AUTH_TOKEN_TOO_LARGE',
	'AUTH_UNEXPECTED',
	'AUTOPRINT_DID_NOT_START',
	'BARCODE_AMBIGUOUS',
	'BARCODE_CONFIG_UNAVAILABLE',
	'BOT_CHALLENGE_BLOCKING_API',
	'CACHE_SHARED_REPLAY',
	'CART_LINE_PRICE_BASIS_UNREADABLE',
	'CART_UPDATE_FAILED',
	'CASHIER_IDENTITY_CLASH',
	'CASH_MOVEMENT_REFUSED',
	'CASH_MOVEMENT_VOID_REFUSED',
	'CHECKOUT_EMPTY_RESPONSE',
	'CHECKOUT_FAILED_CART_SAFE',
	'CHECKOUT_OUTCOME_UNKNOWN',
	'CHECKOUT_UNEXPECTED',
	'CLOCK_OUT_OF_SYNC',
	'CORS_MISCONFIGURED',
	'CORS_PREFLIGHT_BLOCKED',
	'CREDENTIALS_REJECTED',
	'CUSTOMER_DISPLAY_SNAPSHOT_FAILED',
	'DEMAND_REQUEST_FLOOD',
	'GATEWAY_UNAVAILABLE',
	'HOST_RATE_LIMITED',
	'INSUFFICIENT_ROLE',
	'LICENSE_NOT_ACTIVE_HERE',
	'LICENSE_UNEXPECTED',
	'LOCAL_DB_CORRUPTED',
	'LOCAL_DB_SETUP_FAILED',
	'LOCAL_DB_STALLED',
	'LOCAL_DB_UNAVAILABLE',
	'LOCAL_DB_WRITE_FAILED',
	'LOCAL_RECORD_DIVERGED',
	'MULTI_TAB_LIMITED',
	'NATIVE_CRASH',
	'ORDER_CLOSED_ON_STORE',
	'ORDER_TAX_RATE_UNKNOWN',
	'OUT_OF_MEMORY',
	'PAYMENT_ALREADY_PAID_ONLINE',
	'PAYMENT_CAPTURED_ORDER_UNFINISHED',
	'PAYMENT_EXCEEDS_BALANCE',
	'PAYMENT_GATEWAY_REFUSED',
	'PAYMENT_INVOICE_NOT_MIRRORED',
	'PAYMENT_OK_STATUS_CHECK_FAILED',
	'PAYMENT_ORDER_CLOSED',
	'PAYMENT_OUTCOME_UNKNOWN',
	'PAYMENT_RECORDED_NOT_MIRRORED',
	'PAYMENT_RECORD_REFUSED',
	'PAYMENT_TERMINAL_REFUSED',
	'PAYMENT_UNEXPECTED',
	'PAYMENT_VOID_REFUSED',
	'PRINTER_UNREACHABLE',
	'PRINT_JOB_FAILED',
	'PRINT_UNEXPECTED',
	'PRODUCT_IMAGE_UNAVAILABLE',
	'PRODUCT_SAVE_FAILED',
	'PRODUCT_UNEXPECTED',
	'RECEIPT_DELIVERY_FAILED',
	'RECORD_CONFLICT',
	'RECORD_GONE_ON_STORE',
	'RECORD_INVALID_FIELD',
	'RECORD_REJECTED',
	'RECORD_REVERTED',
	'RECORD_SENT_UNRECORDED',
	'REFUND_OUTCOME_UNKNOWN',
	'REFUND_RECORD_LOST',
	'REGISTER_APPROVAL_REFUSED',
	'REGISTER_CARRY_FAILED',
	'REGISTER_CASH_NOT_PERMITTED',
	'REGISTER_CLOSE_REFUSED',
	'REGISTER_OPEN_REFUSED',
	'REGISTER_TAB_NOT_OWNED',
	'REGISTER_TAKEN_OVER',
	'REQUEST_QUEUE_OVERFLOW',
	'RESPONSE_HEADERS_REJECTED',
	'REST_ROUTE_MISSING',
	'REST_TRANSPORT_BLOCKED',
	'SCHEMA_MISMATCH',
	'SCREEN_RENDER_FAILED',
	'SEARCH_BLOCKED_BY_WAF',
	'SEARCH_INDEX_DIVERGENCE',
	'SEARCH_INDEX_FALSE_MISS',
	'SEARCH_INDEX_REBUILD_FAILED',
	'SEARCH_INDEX_STALLED',
	'SEARCH_NO_RESULTS_REASON',
	'SESSION_EXPIRED',
	'SIGNED_IN_AS_WRONG_USER',
	'SITE_IDENTITY_CLASH',
	'SKU_DUPLICATE',
	'STOCK_STALE',
	'STORE_EDIT_OVERWRITTEN',
	'STORE_RATE_LIMITED',
	'STORE_RESPONSE_MALFORMED',
	'STORE_SERVER_ERROR',
	'STORE_SESSION_INCOMPLETE',
	'STORE_SWITCH_FAILED',
	'STORE_URL_INVALID',
	'SYNC_BEHIND_HEAD',
	'SYNC_PARTIAL',
	'SYNC_TASK_CRASHED',
	'SYNC_UNEXPECTED',
	'SYNC_UNREACHABLE',
	'TERMINAL_PAIRING_INCOMPLETE',
	'TLS_UNTRUSTED',
	'TOTALS_DIVERGED',
	'UNEXPECTED_ERROR',
	'UPDATER_NOT_AUTHORIZED',
	'VARIABLE_PRICE_META_INVALID',
	'VARIATION_ADD_FAILED',
	'VERSION_SKEW_PRO_DISABLED',
	'WCPOS_PLUGIN_OUTDATED',
	'WOOCOMMERCE_MISSING',
	'WRITE_STILL_SENDING',
];

const generatorScript = path.resolve(__dirname, '../../../../scripts/generate-error-codes.mjs');
const generatedDirectory = path.join(__dirname, 'generated');
const entryFor = (code: string) => {
	const entry = registry.find((candidate) => candidate.code === code);
	if (!entry?.troubleshooting) throw new Error(`Missing registry entry ${code}`);
	return entry;
};

function runGenerator(outputDirectory: string, registryPath?: string) {
	const args = [generatorScript, '--output-dir', outputDirectory];
	if (registryPath) args.push('--registry', registryPath);
	execFileSync(process.execPath, args);
}

describe('error registry', () => {
	it('contains every evidence-backed seed symbol and nothing else', () => {
		expect(registry.map(({ symbol }) => symbol).sort()).toEqual(SEED_SYMBOLS);
	});

	it('has complete, unique entries whose prefixes match their domains', () => {
		const codes = new Set<string>();
		const symbols = new Set<string>();

		for (const entry of registry) {
			for (const field of REQUIRED_FIELDS) {
				expect(entry[field as keyof typeof entry]).toBeTruthy();
			}
			expect(DOMAINS).toContain(entry.domain);
			expect(SEVERITIES).toContain(entry.severity);
			expect(entry.code).toMatch(new RegExp(`^${entry.domain}\\d{3}$`));
			expect(codes.has(entry.code)).toBe(false);
			expect(symbols.has(entry.symbol)).toBe(false);
			codes.add(entry.code);
			symbols.add(entry.symbol);
		}
	});

	it('regenerates the byte-identical checked-in catalogue', () => {
		const outputDirectory = mkdtempSync(path.join(tmpdir(), 'wcpos-error-codes-'));
		try {
			runGenerator(outputDirectory);
			const filename = 'error-codes.generated.ts';
			expect(readFileSync(path.join(outputDirectory, filename), 'utf8')).toBe(
				readFileSync(path.join(generatedDirectory, filename), 'utf8')
			);
		} finally {
			rmSync(outputDirectory, { recursive: true, force: true });
		}
	});

	it('keeps PAYMENT501 method- and connectivity-neutral', () => {
		const entry = entryFor('PAYMENT501');
		const guidance = [entry.actionHint, entry.summary, entry.docsBody].join(' ');
		expect(guidance).not.toMatch(/\bcash\b|\boffline\b/i);
	});

	// PAYMENT201 is raised for manual (cash, card-manual), gateway and terminal
	// payments alike, and its row carries no method, so its copy names none.
	it('keeps PAYMENT201 true for any payment method', () => {
		const entry = entryFor('PAYMENT201');
		expect([entry.summary, entry.actionHint].join(' ')).not.toMatch(/\b(terminal|card|reader)\b/i);
	});

	it('covers non-record local write failures in SYNC101 guidance', () => {
		const guidance = entryFor('SYNC101').troubleshooting.join(' ');
		expect(guidance).toContain('Site and credential writes');
		expect(guidance).toContain('may name only the failed operation and error');
	});

	it('distinguishes queued and pre-queue SYNC999 failures', () => {
		const guidance = entryFor('SYNC999').troubleshooting.join(' ');
		expect(guidance).toContain('already queued, WCPOS retries automatically');
		expect(guidance).toContain('nothing was queued');
		expect(guidance).toContain('save it again');
	});

	it('checks the endpoint before treating SYNC211 as a record error', () => {
		const guidance = entryFor('SYNC211').troubleshooting.join(' ');
		expect(guidance).toContain('settings, authentication or other non-record request');
		expect(guidance).toContain("If it is not a record request, follow the server's message");
	});

	// A needs-current-version row shows Send again with Discard device change in its
	// menu; SYNC221's rows show Use server version. SYNC211 names its own workflow.
	it("gives SYNC211's current-version case its own row actions, not SYNC221's", () => {
		const guidance = entryFor('SYNC211').troubleshooting.join(' ');
		expect(guidance).toContain('Press Send again');
		expect(guidance).toContain("choose Discard device change from the row's ⋮ menu");
		expect(guidance).not.toContain('as described for SYNC221');
		expect(guidance).not.toContain('Use server version');
	});

	it('covers email and PDF paths in PRINT311 guidance', () => {
		const guidance = entryFor('PRINT311').troubleshooting.join(' ');
		expect(guidance).toContain('an email address or server status identifies email delivery');
		expect(guidance).toContain("device's free storage and download permissions");
	});

	it('keeps PRINT999 guidance specific to the logged operation', () => {
		const guidance = entryFor('PRINT999').troubleshooting.join(' ');
		expect(guidance).toContain('receipt-email queue actions and receipt-template sync');
		expect(guidance).toContain('Reprint from the order screen only for a physical print attempt');
	});

	it('tests both WordPress REST permalink styles in AUTH311 guidance', () => {
		const guidance = entryFor('AUTH311').troubleshooting.join(' ');
		expect(guidance).toContain('/wp-json/');
		expect(guidance).toContain('/index.php?rest_route=/');
		expect(guidance).toContain('Only diagnose a REST block if neither address returns JSON');
	});

	it('does not claim every SYNC151 response was repaired', () => {
		const guidance = entryFor('SYNC151').troubleshooting.join(' ');
		expect(guidance).toContain('Check whether the related request ultimately succeeded');
		expect(guidance).toContain("if it failed, follow that request's error");
	});

	it('describes the actual recovery paths for storage stalls and failed search rebuilds', () => {
		const storageStall = entryFor('SYNC181');
		expect(storageStall.retryPolicy).toBe('manual');
		expect(storageStall.dataSafety).toBe('outcome-unknown');
		expect(storageStall.summary).toContain('outcome is not yet known');
		expect(storageStall.docsBody).toContain('does not cancel or retry');

		const searchRebuild = entryFor('CLIENT144');
		expect(searchRebuild.retryPolicy).toBe('automatic');
		expect(searchRebuild.docsBody).toContain('next search');
	});

	it('tells the cashier what a boundary-caught render failure did and did not touch', () => {
		const entry = entryFor('CLIENT151');
		expect(entry.severity).toBe('error');
		expect(entry.dataSafety).toBe('no-impact');
		const guidance = entry.troubleshooting.join(' ');
		expect(guidance).toContain('Close the error message');
		expect(guidance).toContain('reload the app');
		expect(guidance).toContain('export debug info');
	});

	it('routes an incomplete saved session back to the store list and owns the re-added-site caveat', () => {
		const entry = entryFor('AUTH131');
		expect(entry.severity).toBe('error');
		// A re-added site hashes to a new store localID, so the old local copy —
		// and any sales waiting in it — is not picked up: local data IS at stake.
		expect(entry.dataSafety).toBe('local-only');
		expect(entry.summary).toContain('returned to the store list');
		const guidance = entry.troubleshooting.join(' ');
		expect(guidance).toContain('Choose the site and store again');
		expect(guidance).toContain('only the remembered session was cleared');
		expect(guidance).toContain('fresh local copy of the store');
		expect(guidance).toContain('which part of the session was missing');
	});

	it('gives status-aware repair guidance for SYNC331 tombstones', () => {
		const entry = entryFor('SYNC331');
		const guidance = entry.troubleshooting.join(' ');
		expect(entry.summary).not.toContain('downloading');
		expect(guidance).toContain('must be removed from this device');
		expect(guidance).toContain('a deleted record is removed rather than downloaded');
	});

	// Clearing local data deletes sales that never reached the store, and on a
	// database that cannot open there is no way to send them first. The in-app
	// hint is one line (toast and log row), so it must never say "clear" without
	// sending the cashier to the help page's unsent-sales check first, and the
	// troubleshooting steps must put that check before the clear (docs#444).
	it.each(['CLIENT101', 'SYNC311'])(
		'never tells a cashier to clear local data without the unsent-sales check (%s)',
		(code) => {
			const entry = entryFor(code);
			// The in-app action never offers clearing (main #2669); the ordered steps live on the help page.
			expect(entry.actionHint).toMatch(
				/contact support before clearing anything|tap Copy debug info and contact support/
			);
			const steps = entry.troubleshooting;
			const check = steps.findIndex((step) => step.includes('contact support before clearing'));
			const clear = steps.findIndex((step) => /clear the local database and reopen/i.test(step));
			expect(check).toBeGreaterThanOrEqual(0);
			expect(clear).toBeGreaterThan(check);
		}
	);

	// SYNC111's fix is a per-collection Clear & re-download…, which is safe only
	// once nothing is waiting to send and every open cart is saved (clearing
	// Orders deletes a never-saved cart). A one-line hint cannot carry both
	// checks, and toasts show it without the steps, so it points at the page.
	it('sends SYNC111 to the help page before any Clear & re-download', () => {
		const entry = entryFor('SYNC111');
		// The in-app action sends the merchant to support (main #2669); Clear & re-download stays on the help page.
		expect(entry.actionHint).toMatch(/^Tap Copy debug info at the top of Logs/);
		expect(entry.actionHint).not.toMatch(/Clear & re-download/);
		const guidance = entry.troubleshooting.join(' ');
		expect(guidance).toContain('changes waiting to send is 0');
		expect(guidance).toContain('save every open cart with Save to store');
	});

	// A device that cannot open its data, or cannot start, may be holding the
	// only copy of sales that never reached the store. SYNC311 and CLIENT101
	// once told the cashier to clear the local database — against their own
	// troubleshooting (2026-10-17 audit). No in-app action may say it again.
	it('never tells the cashier to clear local data in an in-app action', () => {
		const offenders = registry
			.filter(({ actionHint }) =>
				/clear (the |this device's |)local (database|data)|loses any unsynced/i.test(actionHint)
			)
			.map(({ code }) => code);
		expect(offenders).toEqual([]);
	});

	it('documents the passive SYNC411 flood alarm without implying throttling', () => {
		const entry = entryFor('SYNC411');
		const guidance = entry.troubleshooting.join(' ');
		expect(guidance).toContain('Keep working');
		expect(guidance).toContain('does not slow, queue or drop any request');
		expect(guidance).toContain('Copy debug info');
		expect(entry.logSources).toEqual([]);
	});

	// Every registry string is emitted into a TypeScript string literal, and the
	// summaries and action hints into the JSON translation catalogue too — a raw
	// newline or NUL there is a syntax error, not a formatting nuisance. (The
	// original reason, MDX frontmatter, went away with the generated docs pages.)
	it('rejects control characters in registry strings — they break the generated literals', () => {
		const directory = mkdtempSync(path.join(tmpdir(), 'wcpos-error-codes-newline-'));
		const invalidRegistry = path.join(directory, 'registry.json');
		writeFileSync(
			invalidRegistry,
			JSON.stringify([{ ...registry[0], summary: 'line one\nline two' }])
		);

		try {
			expect(() => runGenerator(directory, invalidRegistry)).toThrow();
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it('rejects an entry whose troubleshooting is missing, empty, or contains control characters', () => {
		const directory = mkdtempSync(path.join(tmpdir(), 'wcpos-error-codes-troubleshooting-'));
		const invalidRegistry = path.join(directory, 'registry.json');

		try {
			for (const troubleshooting of [
				undefined,
				[],
				['ok step', 'line one\nline two'],
				['ok step', '\u0000'],
				['ok step', '\u007f'],
			]) {
				writeFileSync(invalidRegistry, JSON.stringify([{ ...registry[0], troubleshooting }]));
				expect(() => runGenerator(directory, invalidRegistry)).toThrow();
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it('rejects an entry with an unknown or duplicate logSource', () => {
		const directory = mkdtempSync(path.join(tmpdir(), 'wcpos-error-codes-logsources-'));
		const invalidRegistry = path.join(directory, 'registry.json');

		try {
			for (const logSources of [['sentry'], ['woo-status-logs', 'woo-status-logs']]) {
				writeFileSync(invalidRegistry, JSON.stringify([{ ...registry[0], logSources }]));
				expect(() => runGenerator(directory, invalidRegistry)).toThrow();
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it('exits non-zero when registry validation fails', () => {
		const directory = mkdtempSync(path.join(tmpdir(), 'wcpos-error-codes-invalid-'));
		const invalidRegistry = path.join(directory, 'registry.json');
		writeFileSync(
			invalidRegistry,
			JSON.stringify([...registry, { ...registry[0], symbol: 'DUPLICATE_CODE' }])
		);

		try {
			expect(() => runGenerator(directory, invalidRegistry)).toThrow();
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
