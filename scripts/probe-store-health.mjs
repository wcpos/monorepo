#!/usr/bin/env node
/**
 * Probe an E2E store's responsiveness and say plainly whether it is healthy
 * enough for the run's results to mean anything.
 *
 * Why this exists: on 2026-08-19 every main-lane gate went red at global-setup
 * because the shared dev store's PHP pool was saturated by concurrent CI runs —
 * not because any diff was wrong. Read as ordinary failures, those reds sent
 * people (and agents) hunting bugs in their own code for hours. A saturated
 * store is an environment fact, and CI should say so in its own voice.
 *
 * Exit code is ALWAYS 0: this reports, it never gates. A slow store still
 * produces a usable run; the point is that the annotation is there when the
 * failures are read.
 *
 * Usage: node scripts/probe-store-health.mjs [--wait-until-healthy] <storeUrl> [label] [phase]
 * Test-only overrides: --wait-interval-ms=<n>, --wait-budget-ms=<n>, --degraded-ms=<n>, --request-timeout-ms=<n>.
 */

const SAMPLES = 3;
const REQUEST_TIMEOUT_MS = 20_000;
/** Above this, queueing is real and flakes should be read as environmental. */
const DEGRADED_MS = 3_000;
/** Above this, the store is effectively unusable for a parallel E2E run. */
const SATURATED_MS = 8_000;
/** Time between measurements of an unhealthy store. */
const WAIT_INTERVAL_MS = 60_000;
/** Maximum time the probe runs in wait mode, measurements included; the CI step is capped at 12 minutes. */
const WAIT_BUDGET_MS = 600_000;

function annotate(level, title, message) {
	// GitHub picks these up as run annotations; harmless locally.
	console.log(`::${level} title=${title}::${message}`);
}

async function sample(url, fallbackUrl) {
	const started = Date.now();
	try {
		let response = await fetch(url, {
			headers: { 'X-WCPOS': '1' },
			signal: AbortSignal.timeout(requestTimeoutMs),
		});
		if (response.status === 404) {
			response = await fetch(fallbackUrl, {
				headers: { 'X-WCPOS': '1' },
				signal: AbortSignal.timeout(requestTimeoutMs),
			});
		}
		// 401 is expected and fine — it proves PHP answered, which is what we measure.
		return { ms: Date.now() - started, status: response.status };
	} catch (error) {
		return {
			ms: Date.now() - started,
			status: 0,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

let waitUntilHealthy = false;
let interval = WAIT_INTERVAL_MS;
let budget = WAIT_BUDGET_MS;
let degradedMs = DEGRADED_MS;
let requestTimeoutMs = REQUEST_TIMEOUT_MS;
const [storeUrl, label = storeUrl, phase = 'at probe time'] = process.argv
	.slice(2)
	.filter((arg) => {
		if (arg === '--wait-until-healthy') waitUntilHealthy = true;
		else if (arg.startsWith('--wait-interval-ms=')) interval = Number(arg.split('=')[1]);
		else if (arg.startsWith('--wait-budget-ms=')) budget = Number(arg.split('=')[1]);
		else if (arg.startsWith('--degraded-ms=')) degradedMs = Number(arg.split('=')[1]);
		else if (arg.startsWith('--request-timeout-ms=')) requestTimeoutMs = Number(arg.split('=')[1]);
		else return true;
		return false;
	});
if (!storeUrl) {
	console.log('probe-store-health: no store URL given, nothing to probe');
	process.exit(0);
}

const root = storeUrl.replace(/\/+$/, '');
const endpoint = `${root}/wp-json/wcpos/v2/auth/test`;
const fallbackEndpoint = `${root}/index.php?rest_route=/wcpos/v2/auth/test`;
async function measure() {
	const results = [];
	for (let index = 0; index < SAMPLES; index += 1) {
		results.push(await sample(endpoint, fallbackEndpoint));
	}

	const timings = results.map((result) => result.ms).sort((a, b) => a - b);
	const median = timings[Math.floor(timings.length / 2)];
	// A 404 after the plain-permalink fallback means the host answered but the store is not
	// there (wrong host, hijacked port, plugin inactive): a failure, never health. Two days of a
	// hijacked :8443 read as healthy before this (2026-10-19).
	const notFound = results.filter((result) => result.status === 404).length;
	const failures = results.filter((result) => result.status === 0).length + notFound;
	const summary = results
		.map((result) =>
			result.status === 0 ? `timeout(${result.ms}ms)` : `${result.status}/${result.ms}ms`
		)
		.join(' ');
	console.log(`[store-health] samples: ${summary} — median ${median}ms`);
	return { results, timings, median, notFound, failures, summary };
}

const worstMeasureMs = SAMPLES * 2 * requestTimeoutMs;
console.log(`[store-health] ${label} ${endpoint}`);
const started = Date.now();
let { results, median, notFound, failures } = await measure();
let waited = 0;
while (
	waitUntilHealthy &&
	notFound !== results.length &&
	(failures > 0 || median >= degradedMs) &&
	Date.now() - started + interval + worstMeasureMs <= budget
) {
	console.log(
		`[store-health] median ${median}ms is not healthy; waiting ${interval / 1000} s ` +
			`and probing again (${waited / 1000} s of ${budget / 1000} s waited)`
	);
	await new Promise((resolve) => setTimeout(resolve, interval));
	waited += interval;
	({ results, median, notFound, failures } = await measure());
}
if (waited) console.log(`[store-health] waited ${waited / 1000} s for the store before the flows`);

if (notFound === results.length) {
	annotate(
		'error',
		'E2E store not found',
		`${label} answered 404 on both REST route forms ${phase}: the host is up but the store is not ` +
			`there (wrong host or port, or the plugin is inactive). Nothing in this run tested the diff.`
	);
} else if (failures > 0 || median >= SATURATED_MS) {
	annotate(
		'error',
		'E2E store saturated',
		`${label} responded in ${median}ms median (${failures} failed sample(s)) ${phase}. ` +
			`Failures in this run are very likely environmental — the store could not serve the run, ` +
			`whatever the diff does. Re-run when the queue drains rather than debugging the diff.`
	);
} else if (median >= degradedMs) {
	annotate(
		'warning',
		'E2E store degraded',
		`${label} responded in ${median}ms median ${phase} (healthy is well under ` +
			`${degradedMs}ms). Treat timeouts and global-setup failures in this run as suspect.`
	);
} else {
	console.log(`[store-health] ${label} healthy (median ${median}ms)`);
}

process.exit(0);
