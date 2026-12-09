import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';

import {
	countByPath,
	countSites,
	filesMatching,
	ratchetAgainstBase,
	ROOT,
	scanFiles,
	sourceFiles,
} from './fence.mjs';

/** A throwaway tree; returns its path relative to ROOT, the form `sourceFiles` takes. */
function tree(t, files) {
	const dir = mkdtempSync(join(tmpdir(), 'fence-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, file)), { recursive: true });
		writeFileSync(join(dir, file), text);
	}
	return relative(ROOT, dir);
}

test('ROOT is the repo root', () => {
	assert.ok(existsSync(join(ROOT, 'pnpm-workspace.yaml')));
});

test('lists .ts and .tsx files, sorted, skipping tests and specs', (t) => {
	const dir = tree(t, {
		'b.tsx': '',
		'a/z.ts': '',
		'a/y.js': '',
		'c.test.ts': '',
		'd.spec.tsx': '',
	});
	assert.deepEqual(sourceFiles([dir]), [`${dir}/a/z.ts`, `${dir}/b.tsx`]);
});

test('never enters a directory whose name matches skipDirs', (t) => {
	const dir = tree(t, { 'node_modules/x.ts': '', '__tests__/y.ts': '', 'src/z.ts': '' });
	assert.deepEqual(sourceFiles([dir]), [`${dir}/__tests__/y.ts`, `${dir}/src/z.ts`]);
	assert.deepEqual(sourceFiles([dir], { skipDirs: /^(?:node_modules|__tests__)$/ }), [
		`${dir}/src/z.ts`,
	]);
});

test('ext and skip are options', (t) => {
	const dir = tree(t, { 'a.js': '', 'b.ts': '', 'gallery.tsx': '', 'c.spec.ts': '' });
	assert.deepEqual(sourceFiles([dir], { ext: /\.js$/ }), [`${dir}/a.js`]);
	assert.deepEqual(sourceFiles([dir], { skip: /^gallery\.tsx$/ }), [
		`${dir}/b.ts`,
		`${dir}/c.spec.ts`,
	]);
});

test('filesMatching keeps the files whose text matches', (t) => {
	const dir = tree(t, { 'a.ts': 'router.push', 'b.ts': 'nothing' });
	assert.deepEqual(filesMatching(sourceFiles([dir]), /router\./), [`${dir}/a.ts`]);
});

test('scanFiles hands each file its text and repo-relative path, and sorts the sites', (t) => {
	const dir = tree(t, { 'b.ts': 'two', 'a.ts': 'one' });
	const sites = scanFiles(sourceFiles([dir]), (text, path) => [
		`${path}:9:1:${text}`,
		`${path}:1:1:x`,
	]);
	assert.deepEqual(sites, [
		`${dir}/a.ts:1:1:x`,
		`${dir}/a.ts:9:1:one`,
		`${dir}/b.ts:1:1:x`,
		`${dir}/b.ts:9:1:two`,
	]);
});

test('countSites and countByPath give the two allowlist shapes', () => {
	const sites = ['b.ts:3:1:hover:', 'a.ts:1:1:hex-colour', 'a.ts:2:5:hover:', 'a.ts:7:1:hover:'];
	assert.deepEqual(countSites(sites), {
		'a.ts': { 'hex-colour': 1, 'hover:': 2 },
		'b.ts': { 'hover:': 1 },
	});
	assert.deepEqual(countByPath(sites), { 'a.ts': 3, 'b.ts': 1 });
});

test('ratchetAgainstBase reads a one-construct allowlist as that construct', () => {
	const allowlistPath = 'packages/eslint/tests/i18n-literal-allowlist.json';
	const entries = Object.entries(JSON.parse(readFileSync(join(ROOT, allowlistPath), 'utf8')));
	const site = (file, line) => `${file}:${line}:1:i18n-computed-key`;
	const allowed = entries.flatMap(([path, count]) =>
		Array.from({ length: count }, (_, i) => site(path, i + 1))
	);
	const ratchet = (sites) =>
		ratchetAgainstBase({ allowlistPath, sites, rescan: () => [], construct: 'i18n-computed-key' });
	assert.deepEqual(ratchet(allowed), []);
	assert.deepEqual(ratchet([...allowed, site('new.ts', 4)]), [
		'New violation: new.ts:i18n-computed-key (1 > 0) at lines 4',
	]);
	assert.deepEqual(
		ratchet([]),
		entries.map(
			([path, count]) => `Stale allowlist entry: ${path}:i18n-computed-key (${count} > 0)`
		)
	);
});
