import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';

const main = resolve(__dirname, '..');
const cli = join(dirname(require.resolve('@expo/fingerprint/package.json')), 'bin/cli.js');

// The runtime versions of the store builds merchants have (2.0.5). If this test fails, the change
// cannot reach them over the air and needs a store build. Change a value only when that is meant,
// or when a new store build has shipped.
const STORE_BUILDS = {
	ios: '8530a297a1955cef0eb780a960b96aba8933206d',
	android: '909e2370399e282fd5e942a61a96c59c8f2a576a',
};

describe('native fingerprint', () => {
	it.each(Object.entries(STORE_BUILDS))(
		'%s still matches the store build',
		(platform, hash) => {
			const env: NodeJS.ProcessEnv = { ...process.env, EAS_BUILD_PROFILE: 'production' };
			for (const name of [
				'EXPO_PUBLIC_WCPOS_E2E',
				'WCPOS_E2E_RUNTIME_VERSION',
				'WCPOS_BASEURL_PLACEHOLDER',
			]) {
				delete env[name];
			}
			const result = spawnSync(
				process.execPath,
				[cli, 'fingerprint:generate', '--platform', platform],
				{ cwd: main, encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 }
			);
			expect({ status: result.status, stderr: result.stderr }).toMatchObject({ status: 0 });
			expect(JSON.parse(result.stdout).hash).toBe(hash);
		},
		60_000
	);
});
