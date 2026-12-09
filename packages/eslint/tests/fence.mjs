/**
 * The walker and the PR-base ratchet the source-text fences in this directory share. They live
 * here, not beside the code they scan, because this package's tests run in the Lint job on every
 * non-docs PR, while a Jest fence runs only when its own package changes (`scripts/ci-plan.mjs`).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { prContext, readBlob, readEvent } from '../../../scripts/check-test-removal.mjs';

export const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * Repo-relative POSIX paths of the files under `trees` whose name matches `ext` and not `skip`,
 * sorted. A directory whose name matches `skipDirs` is not entered.
 */
export function sourceFiles(
	trees,
	{ ext = /\.tsx?$/, skipDirs = /^node_modules$/, skip = /\.(?:test|spec)\./ } = {}
) {
	const walk = (dir) =>
		readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
			const file = `${dir}/${entry.name}`;
			if (entry.isDirectory()) return skipDirs.test(entry.name) ? [] : walk(file);
			return ext.test(entry.name) && !skip.test(entry.name) ? [file] : [];
		});
	return trees.flatMap(walk).sort();
}

/** The files whose text matches `pattern`. */
export function filesMatching(files, pattern) {
	return files.filter((file) => pattern.test(readFileSync(join(ROOT, file), 'utf8')));
}

/** Every site `path:line:col:construct` that `scanSource(text, path)` reports in `files`, sorted. */
export function scanFiles(files, scanSource) {
	return files.flatMap((file) => scanSource(readFileSync(join(ROOT, file), 'utf8'), file)).sort();
}

function groupSites(sites) {
	const grouped = {};
	for (const site of sites) {
		const [, path, line, construct] = site.match(/^(.*):(\d+):\d+:(.*)$/);
		((grouped[path] ??= {})[construct] ??= []).push(Number(line));
	}
	return grouped;
}

/** The allowlist shape `{ path: { construct: count } }`, keys sorted. */
export function countSites(sites) {
	const grouped = groupSites(sites);
	return Object.fromEntries(
		Object.keys(grouped)
			.sort()
			.map((path) => [
				path,
				Object.fromEntries(
					Object.keys(grouped[path])
						.sort()
						.map((construct) => [construct, grouped[path][construct].length])
				),
			])
	);
}

/** The one-construct allowlist shape `{ path: count }`, keys sorted. */
export function countByPath(sites) {
	return Object.fromEntries(
		Object.entries(countSites(sites)).map(([path, constructs]) => [
			path,
			Object.values(constructs).reduce((sum, count) => sum + count, 0),
		])
	);
}

export function ratchetErrors(sites, allowlist, baseline = allowlist) {
	const live = groupSites(sites);
	const errors = [];
	for (const [path, constructs] of Object.entries(allowlist)) {
		for (const [construct, allowed] of Object.entries(constructs)) {
			const prior = baseline[path]?.[construct] ?? 0;
			const count = live[path]?.[construct]?.length ?? 0;
			if (allowed > prior)
				errors.push(`Allowlist grew: ${path}:${construct} (${allowed} > ${prior})`);
			if (allowed > count)
				errors.push(`Stale allowlist entry: ${path}:${construct} (${allowed} > ${count})`);
		}
	}
	for (const [path, constructs] of Object.entries(live)) {
		for (const [construct, lines] of Object.entries(constructs)) {
			const allowed = allowlist[path]?.[construct] ?? 0;
			if (lines.length > allowed)
				errors.push(
					`New violation: ${path}:${construct} (${lines.length} > ${allowed}) at lines ${lines.sort((a, b) => a - b).join(', ')}`
				);
		}
	}
	return errors;
}

/**
 * `ratchetErrors` of `sites` against the allowlist file, whose PR-base copy is the baseline (the
 * Lint job's immutable base; a local run compares with HEAD; no fetch). With no allowlist at the
 * base, the baseline is its files rescanned at the base: today's exceptions must already exist in
 * the base source. `construct`: the file is `{ path: count }` of that one construct.
 * `seedNewConstructs`: a construct the base allowlist never names (one the change adds) may seed
 * only its base sites, so it starts green on today's code and still licenses no new site.
 */
export function ratchetAgainstBase({ allowlistPath, sites, rescan, construct, seedNewConstructs }) {
	const parse = (text) => {
		const counts = JSON.parse(text);
		if (!construct) return counts;
		return Object.fromEntries(Object.entries(counts).map(([p, n]) => [p, { [construct]: n }]));
	};
	const allowlist = parse(readFileSync(join(ROOT, allowlistPath), 'utf8'));
	const base = readEvent(prContext()?.eventPath)?.pull_request?.base?.sha ?? 'HEAD';
	const prior = readBlob(base, allowlistPath, ROOT);
	const scanBase = (paths) =>
		countSites(paths.flatMap((path) => rescan(readBlob(base, path, ROOT), path)));
	const baseline = prior ? parse(prior) : scanBase(Object.keys(allowlist));
	if (prior && seedNewConstructs) {
		const known = new Set(Object.values(baseline).flatMap((constructs) => Object.keys(constructs)));
		const added = Object.entries(allowlist).filter(([, constructs]) =>
			Object.keys(constructs).some((name) => !known.has(name))
		);
		const scanned = scanBase(added.map(([path]) => path));
		for (const [path, constructs] of added)
			for (const name of Object.keys(constructs))
				if (!known.has(name)) (baseline[path] ??= {})[name] = scanned[path]?.[name] ?? 0;
	}
	return ratchetErrors(sites, allowlist, baseline);
}
