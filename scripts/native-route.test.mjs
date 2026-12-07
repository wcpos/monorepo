import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkVersion, nativeRoute, pluginFloor } from './release/native-route.mjs';

const sha = 'a'.repeat(40);
const fingerprint = { hash: 'b'.repeat(40) };
const other = { hash: 'c'.repeat(40) };
const floorLine = "export const MINIMUM_WCPOS_PLUGIN_VERSION = '1.2.3';";

function build(overrides = {}) {
	return {
		id: 'base',
		status: 'FINISHED',
		createdAt: '2026-01-01T00:00:00Z',
		fingerprint,
		...overrides,
	};
}

function route(builds) {
	return nativeRoute({ sha, fingerprint, builds });
}

test('checkVersion refuses a tag that does not match apps/main/package.json', () => {
	const tag = 'v2.1.0';
	checkVersion(tag, '{"version":"2.1.0"}');
	assert.throws(() => checkVersion(tag, '{"version":"2.0.0"}'), /v2\.1\.0.*2\.0\.0/);
	assert.throws(() => checkVersion(tag, '{'), /v2\.1\.0.*version/);
	assert.throws(() => checkVersion(tag, '{}'), /v2\.1\.0.*version/);
});

test('pluginFloor reads the one floor line and refuses none or two', () => {
	assert.equal(pluginFloor(`before\n${floorLine}\nafter`), '1.2.3');
	assert.throws(() => pluginFloor(`// ${floorLine}`));
	assert.throws(() => pluginFloor(`${floorLine}\n${floorLine}`));
});

test('nativeRoute is none when a build of this exact commit is finished or on its way', () => {
	const sameCommit = { id: 'same', gitCommitHash: sha, createdAt: '2026-02-01T00:00:00Z' };
	for (const status of ['NEW', 'IN_QUEUE', 'IN_PROGRESS', 'FINISHED']) {
		assert.deepEqual(route([build({ ...sameCommit, status })]), {
			route: 'none',
			runtime: fingerprint.hash,
			buildId: 'same',
		});
	}
	for (const status of ['ERRORED', 'CANCELED']) {
		assert.deepEqual(route([build({ ...sameCommit, status }), build()]), {
			route: 'ota',
			runtime: fingerprint.hash,
			buildId: 'base',
		});
	}
});

test('nativeRoute waits when a build with this runtime is in flight at another commit', () => {
	const base = build({ fingerprint: other });
	const waiting = { route: 'wait', runtime: fingerprint.hash, buildId: 'pending' };
	for (const status of ['NEW', 'IN_QUEUE', 'IN_PROGRESS']) {
		const pending = build({
			id: 'pending',
			gitCommitHash: 'd'.repeat(40),
			createdAt: '2026-02-01T00:00:00Z',
			status,
		});
		assert.deepEqual(route([base, pending]), { ...waiting, buildSha: 'd'.repeat(40) });
	}
	// The newest finished build already has this runtime, but the build in flight
	// carries another commit's JS, so the release still waits for it.
	const unrelated = build({
		id: 'pending',
		gitCommitHash: 'd'.repeat(40),
		status: 'IN_PROGRESS',
		createdAt: '2026-02-01T00:00:00Z',
	});
	assert.deepEqual(route([build(), unrelated]), { ...waiting, buildSha: 'd'.repeat(40) });
	const unknown = build({
		id: 'pending',
		status: 'IN_PROGRESS',
		createdAt: '2026-02-01T00:00:00Z',
	});
	assert.deepEqual(route([base, unknown]), { ...waiting, buildSha: 'an unknown commit' });
});

test('nativeRoute is ota on the re-run once the build with this runtime has finished', () => {
	const base = build({ fingerprint: other });
	const finished = build({
		id: 'pending',
		gitCommitHash: 'd'.repeat(40),
		createdAt: '2026-02-01T00:00:00Z',
	});
	assert.deepEqual(route([base, finished]), {
		route: 'ota',
		runtime: fingerprint.hash,
		buildId: 'pending',
	});
});

test('nativeRoute is ota when the newest finished build has this fingerprint', () => {
	const older = build({ fingerprint: other });
	const newest = build({ id: 'newest', createdAt: '2025-12-31T23:30:00-01:00' });
	const oldest = build({ fingerprint: other, createdAt: '2025-01-01T00:00:00Z' });
	assert.deepEqual(route([older, newest, oldest]), {
		route: 'ota',
		runtime: fingerprint.hash,
		buildId: 'newest',
	});
});

test('nativeRoute is store when the newest finished build has another fingerprint', () => {
	for (const source of [
		{ fingerprint: other, runtime: { version: fingerprint.hash } },
		{ fingerprint: undefined, runtime: { version: other.hash } },
	]) {
		const newest = build({ ...source, id: 'newest', createdAt: '2026-02-01T00:00:00Z' });
		assert.deepEqual(route([build(), newest]), {
			route: 'store',
			runtime: fingerprint.hash,
			buildId: 'newest',
		});
	}
	const pending = build({
		id: 'pending',
		gitCommitHash: 'd'.repeat(40),
		status: 'IN_PROGRESS',
		fingerprint: other,
	});
	assert.deepEqual(route([pending, build({ fingerprint: other })]), {
		route: 'store',
		runtime: fingerprint.hash,
		buildId: 'base',
	});
});

test('nativeRoute fails closed on unreadable input', () => {
	const input = { sha, fingerprint, builds: [build()] };
	for (const invalid of [{ sha: 'bad' }, { fingerprint: {} }, { builds: {} }]) {
		assert.throws(() => nativeRoute({ ...input, ...invalid }));
	}
	for (const invalid of [{ status: undefined }, { createdAt: 'not a date' }]) {
		assert.throws(() => route([build({ gitCommitHash: sha }), build(invalid)]));
	}
	assert.throws(() => route([build({ status: 'ERRORED' })]));
	for (const invalid of [undefined, { hash: 'bad' }]) {
		const newest = build({ fingerprint: invalid, createdAt: '2026-02-01T00:00:00Z' });
		assert.throws(() => route([build(), newest]));
	}
});

test('the CLI prints GITHUB_OUTPUT lines and exits 1 on bad input', (context) => {
	const dir = mkdtempSync(join(tmpdir(), 'native-route-'));
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	const modulePath = fileURLToPath(new URL('./release/native-route.mjs', import.meta.url));
	const cli = (...args) => spawnSync(process.execPath, [modulePath, ...args], { encoding: 'utf8' });
	const file = (name, text) => {
		const path = join(dir, name);
		writeFileSync(path, text);
		return path;
	};
	const hashPath = file('fingerprint.json', JSON.stringify(fingerprint));
	const routed = cli('route', sha, hashPath, file('builds.json', JSON.stringify([build()])));
	assert.equal(routed.status, 0, routed.stderr);
	assert.equal(routed.stdout, `route=ota\nruntime=${fingerprint.hash}\nbuild_id=base\n`);
	const pending = build({
		id: 'pending',
		gitCommitHash: 'd'.repeat(40),
		status: 'IN_PROGRESS',
		createdAt: '2026-02-01T00:00:00Z',
	});
	const waitBuilds = JSON.stringify([build({ fingerprint: other }), pending]);
	const waited = cli('route', sha, hashPath, file('builds.json', waitBuilds));
	assert.equal(waited.status, 0, waited.stderr);
	assert.equal(
		waited.stdout,
		`route=wait\nruntime=${fingerprint.hash}\nbuild_id=pending\nbuild_sha=${'d'.repeat(40)}\n`
	);
	const floor = cli('floor', file('current.ts', floorLine), file('previous.ts', floorLine));
	assert.equal(floor.status, 0, floor.stderr);
	assert.equal(floor.stdout, 'current=1.2.3\nprevious=1.2.3\nmoved=false\n');
	for (const text of ['[]', '{']) {
		const failed = cli('route', sha, hashPath, file('builds.json', text));
		assert.equal(failed.status, 1);
		assert.match(failed.stderr, /^::error::/);
		assert.equal(failed.stdout, '');
	}
	for (const usage of [cli('unknown'), cli('route', sha, hashPath)]) {
		assert.equal(usage.status, 2);
		assert.match(usage.stderr, /^Usage:[^\n]+\n$/);
		assert.equal(usage.stdout, '');
	}
});
