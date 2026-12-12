#!/usr/bin/env node
/**
 * Contracts are canonical in Free (wcpos/woocommerce-pos); edit them there, never here. The app
 * keeps a byte-exact copy of every `.json` file under each entry's Free directory, pulled from the
 * commit in free-contracts.json, which records a sha256 per file.
 *   pull <40-char sha>   rewrite the copies and the manifest
 *   check                offline, in Lint: the copies match the manifest
 *   check --online       not required: the manifest matches Free `main`
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MANIFEST_PATH = path.join(ROOT, 'scripts', 'free-contracts.json');

const sha256 = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/** Every `.json` file under `dir`, as sorted paths relative to it. */
function localJsonFiles(dir) {
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
		.map((entry) =>
			path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')
		)
		.sort();
}

/** Compare two `{ file: hash }` maps; one line per difference. */
function diffHashes(expected, actual, label) {
	const problems = [];
	for (const [file, hash] of Object.entries(expected)) {
		if (!(file in actual)) problems.push(`${label}/${file}: missing`);
		else if (actual[file] !== hash) problems.push(`${label}/${file}: ${actual[file]} != ${hash}`);
	}
	for (const file of Object.keys(actual))
		if (!(file in expected)) problems.push(`${label}/${file}: not in the manifest`);
	return problems;
}

/** Offline: every app copy is byte-identical to the manifest's hash, with no extra files. */
export function checkOffline(manifest, root = ROOT) {
	return manifest.entries.flatMap((entry) => {
		const dir = path.join(root, entry.app);
		const actual = Object.fromEntries(
			localJsonFiles(dir).map((file) => [file, sha256(readFileSync(path.join(dir, file)))])
		);
		return diffHashes(entry.files, actual, entry.app);
	});
}

async function github(repo, apiPath, accept) {
	const headers = { Accept: accept, 'User-Agent': 'free-contracts' };
	if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
	const response = await fetch(`https://api.github.com/repos/${repo}/${apiPath}`, { headers });
	if (!response.ok) throw new Error(`GET ${repo}/${apiPath}: HTTP ${response.status}`);
	return accept.endsWith('raw') ? Buffer.from(await response.arrayBuffer()) : response.json();
}

/** Every `.json` file under a Free directory at `ref`, as `{ relativePath: Buffer }`. */
async function freeJsonFiles(repo, ref, dir, prefix = '') {
	const files = {};
	const contents = (p) => `contents/${p.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`;
	const listing = await github(repo, contents(dir), 'application/vnd.github+json');
	for (const { type, name, path: freePath } of listing) {
		const raw = contents(freePath);
		if (type === 'dir')
			Object.assign(files, await freeJsonFiles(repo, ref, freePath, `${prefix}${name}/`));
		else if (type === 'file' && name.endsWith('.json'))
			files[`${prefix}${name}`] = await github(repo, raw, 'application/vnd.github.raw');
	}
	return files;
}

const hashesOf = (files) =>
	Object.fromEntries(
		Object.keys(files)
			.sort()
			.map((file) => [file, sha256(files[file])])
	);

export async function pull(manifest, commit, root = ROOT) {
	if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('pull needs a full 40-char Free sha');
	for (const entry of manifest.entries) {
		const files = await freeJsonFiles(manifest.repo, commit, entry.free);
		if (!Object.keys(files).length) throw new Error(`no .json files in ${entry.free}`);
		const dir = path.join(root, entry.app);
		mkdirSync(dir, { recursive: true });
		for (const file of localJsonFiles(dir)) if (!(file in files)) rmSync(path.join(dir, file));
		for (const [file, bytes] of Object.entries(files)) {
			mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
			writeFileSync(path.join(dir, file), bytes);
		}
		entry.files = hashesOf(files);
	}
	manifest.commit = commit;
	const manifestPath = path.join(root, path.relative(ROOT, MANIFEST_PATH));
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, '\t')}\n`);
	console.log(`Pulled ${manifest.repo}@${commit}`);
}

export async function checkOnline(manifest) {
	const { sha } = await github(manifest.repo, 'commits/main', 'application/vnd.github+json');
	const problems = [];
	for (const { free, files } of manifest.entries) {
		const current = hashesOf(await freeJsonFiles(manifest.repo, sha, free));
		problems.push(...diffHashes(files, current, free));
	}
	if (problems.length > 0) problems.push(`Free moved: node scripts/free-contracts.mjs pull ${sha}`);
	return problems;
}

async function main([command, flag, ...rest]) {
	const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
	if (command === 'pull' && rest.length === 0) return pull(manifest, flag);
	if (command !== 'check' || rest.length > 0 || (flag && flag !== '--online'))
		throw new Error('usage: free-contracts.mjs pull <sha> | check [--online]');
	const problems = flag ? await checkOnline(manifest) : checkOffline(manifest);
	const target = flag ? `${manifest.repo} main` : `the manifest (${manifest.commit})`;
	for (const problem of problems) console.error(problem);
	if (problems.length > 0) process.exitCode = 1;
	else console.log(`Free contract copies match ${target}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
	main(process.argv.slice(2)).catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
