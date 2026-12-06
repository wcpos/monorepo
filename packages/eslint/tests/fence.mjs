/**
 * The walker the source-text fences in this directory share. They live here, not beside the code
 * they scan, because this package's tests run in the Lint job on every non-docs PR, while a Jest
 * fence runs only when its own package changes (`scripts/ci-plan.mjs`).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
