import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// jest-expo installs winter globals lazily; a new test file in this package
// must reset modules at module scope or the suite fails before it runs.
jest.resetModules();

const E2E_DIR = path.join(__dirname, '..', 'e2e');
const SCRIPT = path.join(__dirname, '..', 'scripts', 'e2e-shard-plan.js');
const SHARDS = 6;

/** Every spec file under `dir`, as absolute paths. The test's own walk, never the script's. */
function specsOnDisk(dir: string): string[] {
	return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) return specsOnDisk(full);
		return entry.name.endsWith('.spec.ts') ? [full] : [];
	});
}

const isOptIn = (file: string) =>
	['.cold.spec.ts', '.live.spec.ts', '.perf.spec.ts'].some((suffix) => file.endsWith(suffix));

describe('E2E shard plan', () => {
	const patterns = Array.from({ length: SHARDS }, (_, i) =>
		execFileSync(process.execPath, [SCRIPT, String(i + 1), String(SHARDS)], { encoding: 'utf8' })
	);
	// Playwright tests a positional filter against the absolute path, ignoring case.
	const regexes = patterns.map((pattern) => new RegExp(pattern, 'i'));
	const shardsRunning = (file: string) => regexes.filter((regex) => regex.test(file)).length;
	const specs = specsOnDisk(E2E_DIR);

	it('runs every collected spec in exactly one shard', () => {
		const collected = specs.filter((file) => !isOptIn(file));
		expect(collected.length).toBeGreaterThan(0);
		expect(collected.filter((file) => shardsRunning(file) !== 1)).toEqual([]);
	});

	it('leaves the cold, live and perf specs out', () => {
		const optIn = specs.filter(isOptIn);
		expect(optIn.length).toBeGreaterThan(0);
		expect(optIn.filter((file) => shardsRunning(file) !== 0)).toEqual([]);
	});

	it('runs the journey specs', () => {
		const matched = specs.filter((file) => shardsRunning(file) === 1);
		expect(matched.map((file) => path.relative(E2E_DIR, file))).toContain(
			path.join('journeys', 'sell-to-a-guest.spec.ts')
		);
	});

	it('never prints a pattern Playwright would read as a /regex/ literal', () => {
		expect(patterns.filter((pattern) => pattern.startsWith('/'))).toEqual([]);
	});
});
