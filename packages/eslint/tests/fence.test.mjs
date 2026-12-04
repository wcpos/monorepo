import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';

import { filesMatching, ROOT, sourceFiles } from './fence.mjs';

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
