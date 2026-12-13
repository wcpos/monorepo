import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import test from 'node:test';

const execFileAsync = promisify(execFile);
const probeScript = new URL('./probe-store-health.mjs', import.meta.url);

async function withServer(handler, callback) {
	const server = createServer(handler);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const { port } = server.address();

	try {
		await callback(`http://127.0.0.1:${port}`);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
}

async function runProbe(storeUrl, phase, ...flags) {
	return execFileAsync(process.execPath, [
		probeScript.pathname,
		...flags,
		storeUrl,
		'test store',
		phase,
	]);
}

test('retries the auth probe with the plain-permalink route after a pretty-route 404', async () => {
	const requests = [];
	await withServer(
		(request, response) => {
			requests.push(request.url);
			response.writeHead(request.url.startsWith('/wp-json/') ? 404 : 401).end();
		},
		async (storeUrl) => {
			const { stdout } = await runProbe(storeUrl, 'before the tests started');
			assert.match(stdout, /healthy/);
		}
	);

	assert.deepEqual(requests, [
		'/wp-json/wcpos/v2/auth/test',
		'/index.php?rest_route=/wcpos/v2/auth/test',
		'/wp-json/wcpos/v2/auth/test',
		'/index.php?rest_route=/wcpos/v2/auth/test',
		'/wp-json/wcpos/v2/auth/test',
		'/index.php?rest_route=/wcpos/v2/auth/test',
	]);
});

test('reports the caller-supplied phase when the store is saturated', async () => {
	await withServer(
		(request) => {
			request.socket.destroy();
		},
		async (storeUrl) => {
			const { stdout } = await runProbe(storeUrl, 'after the tests failed');
			assert.match(stdout, /::error title=E2E store saturated::/);
			assert.match(stdout, /after the tests failed/);
			assert.doesNotMatch(stdout, /before the tests started/i);
		}
	);
});

test('a 404 on both route forms is reported as a missing store, never as healthy', async () => {
	await withServer(
		(request, response) => {
			response.writeHead(404).end();
		},
		async (storeUrl) => {
			const { stdout } = await runProbe(storeUrl, 'before the tests started');
			assert.match(stdout, /::error title=E2E store not found::/);
			assert.doesNotMatch(stdout, /healthy/);
		}
	);
});

test('does not wait when both routes return 404 for every sample', async () => {
	await withServer(
		(_request, response) => response.writeHead(404).end(),
		async (storeUrl) => {
			const { stdout } = await runProbe(
				storeUrl,
				'before the flows',
				'--wait-until-healthy',
				'--wait-interval-ms=20',
				'--wait-budget-ms=200'
			);
			assert.equal(stdout.match(/^\[store-health\] samples:/gm)?.length, 1);
			assert.doesNotMatch(stdout, /\bwaiting\b/);
			assert.match(stdout, /::error title=E2E store not found::/);
		}
	);
});

test('waits for a degraded store to recover and reports only its final health', async () => {
	let requests = 0;
	await withServer(
		(_request, response) => {
			requests += 1;
			if (requests <= 3) setTimeout(() => response.writeHead(401).end(), 100);
			else response.writeHead(401).end();
		},
		async (storeUrl) => {
			const { stdout } = await runProbe(
				storeUrl,
				'before the flows',
				'--wait-until-healthy',
				'--wait-interval-ms=50',
				'--wait-budget-ms=5000',
				'--request-timeout-ms=400',
				'--degraded-ms=50'
			);
			assert.equal(stdout.match(/samples:/g)?.length, 2);
			assert.equal(stdout.match(/waiting /g)?.length, 1);
			assert.match(stdout, /waited 0\.05 s for the store before the flows/);
			assert.match(stdout, /test store healthy/);
			assert.doesNotMatch(stdout, /::warning|::error/);
		}
	);
});

for (const [name, flags, shouldWait] of [
	[
		'gives up after the wait budget',
		[
			'--wait-until-healthy',
			'--wait-interval-ms=20',
			'--wait-budget-ms=2000',
			'--request-timeout-ms=200',
		],
		true,
	],
	['does not wait without the flag', [], false],
]) {
	test(name, async () => {
		await withServer(
			(_request, response) => setTimeout(() => response.writeHead(401).end(), 100),
			async (storeUrl) => {
				const { stdout } = await runProbe(
					storeUrl,
					'before the flows',
					'--degraded-ms=50',
					...flags
				);
				const waits = stdout.match(/waiting /g)?.length ?? 0;
				if (shouldWait) assert.ok(waits >= 1);
				else assert.equal(waits, 0);
				assert.equal(stdout.match(/samples:/g)?.length, waits + 1);
				assert.match(stdout, /::warning title=E2E store degraded::/);
			}
		);
	});
}

test('stops waiting in time when every request hangs, and still reports the store as saturated', async () => {
	const responses = [];
	await withServer(
		(_request, response) => responses.push(response),
		async (storeUrl) => {
			try {
				const started = Date.now();
				const { stdout } = await runProbe(
					storeUrl,
					'before the flows',
					'--wait-until-healthy',
					'--wait-interval-ms=50',
					'--wait-budget-ms=1000',
					'--request-timeout-ms=100'
				);
				const elapsed = Date.now() - started;
				assert.ok(elapsed < 2500, `probe took ${elapsed} ms`);
				assert.match(stdout, /::error title=E2E store saturated::/);
				assert.match(stdout, /waiting /);
			} finally {
				for (const response of responses) response.destroy();
			}
		}
	);
});
