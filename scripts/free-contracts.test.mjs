import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkOffline, MANIFEST_PATH } from './free-contracts.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));

test('the manifest pins a full Free commit and every copy matches it', () => {
	assert.match(manifest.commit, /^[0-9a-f]{40}$/);
	assert.ok(manifest.entries.every((entry) => Object.keys(entry.files).length > 0));
	assert.deepEqual(checkOffline(manifest), []);
});

test('the offline check names an edited, an added and a deleted copy', () => {
	const root = mkdtempSync(path.join(tmpdir(), 'free-contracts-'));
	try {
		const [entry] = manifest.entries;
		const dir = path.join(root, entry.app);
		cpSync(path.join(ROOT, entry.app), dir, { recursive: true });
		writeFileSync(path.join(dir, 'schema.json'), '{}\n');
		writeFileSync(path.join(dir, 'fixtures', 'app-only.json'), '[]\n');
		rmSync(path.join(dir, 'fixtures', 'responses.json'));

		const problems = checkOffline({ ...manifest, entries: [entry] }, root);
		assert.equal(problems.length, 3);
		assert.match(problems[0], /write-contract\/fixtures\/responses\.json: missing$/);
		assert.match(problems[1], /write-contract\/schema\.json: sha256:\w+ != sha256:\w+$/);
		assert.match(problems[2], /write-contract\/fixtures\/app-only\.json: not in the manifest$/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
