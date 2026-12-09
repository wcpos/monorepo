import assert from 'node:assert/strict';
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkOffline, checkOnline, MANIFEST_PATH, pull } from './free-contracts.mjs';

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

const PINNED = 'a'.repeat(40);
const MAIN = 'b'.repeat(40);
const API = 'https://api.github.com/repos/wcpos/woocommerce-pos/';

/** A fake Free tree per ref, served the way the GitHub contents API serves it. */
function stubGitHub(trees) {
	const original = globalThis.fetch;
	globalThis.fetch = async (url) => {
		const [apiPath, ref] = url.slice(API.length).split('?ref=');
		if (apiPath === 'commits/main') return Response.json({ sha: MAIN });
		const tree = trees[ref] ?? {};
		const dir = apiPath.replace(/^contents\//, '');
		if (dir in tree) return new Response(tree[dir]);
		const listing = Object.keys(tree)
			.filter((file) => path.posix.dirname(file) === dir)
			.map((file) => ({ type: 'file', name: path.posix.basename(file), path: file }));
		const subdirs = new Set(
			Object.keys(tree)
				.filter((file) => file.startsWith(`${dir}/`) && path.posix.dirname(file) !== dir)
				.map((file) => file.slice(dir.length + 1).split('/')[0])
		);
		for (const name of subdirs) listing.push({ type: 'dir', name, path: `${dir}/${name}` });
		return listing.length ? Response.json(listing) : new Response('', { status: 404 });
	};
	return () => (globalThis.fetch = original);
}

const freeManifest = () => ({
	repo: 'wcpos/woocommerce-pos',
	commit: '',
	entries: [{ free: 'contract', app: 'packages/x/contract', files: {} }],
});

test('pull copies every Free .json byte for byte, drops stale copies and rewrites the manifest', async () => {
	const root = mkdtempSync(path.join(tmpdir(), 'free-contracts-'));
	const restore = stubGitHub({
		[PINNED]: {
			'contract/schema.json': '{ "a": 1 }\n',
			'contract/README.md': '# not copied\n',
			'contract/fixtures/nested.json': '[1,\n2]',
		},
	});
	try {
		const app = path.join(root, 'packages/x/contract');
		mkdirSync(path.join(app, 'fixtures'), { recursive: true });
		mkdirSync(path.join(root, 'scripts'));
		writeFileSync(path.join(app, 'fixtures', 'stale.json'), '{}');
		const manifest = freeManifest();

		await pull(manifest, PINNED, root);

		assert.equal(readFileSync(path.join(app, 'schema.json'), 'utf8'), '{ "a": 1 }\n');
		assert.equal(readFileSync(path.join(app, 'fixtures/nested.json'), 'utf8'), '[1,\n2]');
		assert.equal(existsSync(path.join(app, 'fixtures/stale.json')), false);
		assert.equal(existsSync(path.join(app, 'README.md')), false);
		const written = JSON.parse(
			readFileSync(path.join(root, 'scripts/free-contracts.json'), 'utf8')
		);
		assert.equal(written.commit, PINNED);
		assert.deepEqual(Object.keys(written.entries[0].files), [
			'fixtures/nested.json',
			'schema.json',
		]);
		assert.deepEqual(checkOffline(written, root), []);
		await assert.rejects(pull(manifest, 'abc123', root), /full 40-char/);
	} finally {
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test('the online check passes while Free main matches and names each file once it moves', async () => {
	const pinned = { 'contract/schema.json': '{}', 'contract/fixtures/a.json': '[]' };
	const root = mkdtempSync(path.join(tmpdir(), 'free-contracts-'));
	mkdirSync(path.join(root, 'scripts'));
	let restore = stubGitHub({ [PINNED]: pinned, [MAIN]: pinned });
	try {
		const manifest = freeManifest();
		await pull(manifest, PINNED, root);
		assert.deepEqual(await checkOnline(manifest), []);
		restore();

		restore = stubGitHub({
			[MAIN]: { 'contract/schema.json': '{"x":1}', 'contract/fixtures/b.json': '[]' },
		});
		const problems = await checkOnline(manifest);
		assert.equal(problems.length, 4);
		assert.match(problems[0], /^contract\/fixtures\/a\.json: missing$/);
		assert.match(problems[1], /^contract\/schema\.json: sha256:\w+ != sha256:\w+$/);
		assert.match(problems[2], /^contract\/fixtures\/b\.json: not in the manifest$/);
		assert.equal(problems[3], `Free moved: node scripts/free-contracts.mjs pull ${MAIN}`);
	} finally {
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});
