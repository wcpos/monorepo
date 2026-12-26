import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const main = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(main, '../..');
const alias = '@wcpos/main/lib/e2e-touch-log';
const real = path.join(main, 'lib/e2e-touch-log.ts');
const stub = path.join(main, 'lib/e2e-touch-log.stub.ts');

// Exercise the actual configured resolver, as gallery-resolver.test.mjs does.
function resolver(flag) {
	const modules = {
		path,
		dotenv: { config() {} },
		'@sentry/react-native/metro': {
			getSentryExpoConfig: () => ({ resolver: { assetExts: [] } }),
		},
		'metro-cache': { FileStore: class {} },
		'uniwind/metro': { withUniwindConfig: (config) => config },
		'./metro/bundle-serializer-cache': { withBundleSerializerCache: (config) => config },
		'./extra-themes.json': JSON.parse(readFileSync(path.join(main, 'extra-themes.json'), 'utf8')),
	};
	const require = (name) => {
		assert.ok(name in modules, `Unexpected require: ${name}`);
		return modules[name];
	};
	require.resolve = (name) => `/node_modules/${name}`;
	const env = flag === undefined ? {} : { EXPO_PUBLIC_WCPOS_E2E: flag };
	const sandbox = { require, __dirname: main, module: { exports: {} }, process: { env } };
	vm.runInNewContext(readFileSync(path.join(main, 'metro.config.js'), 'utf8'), sandbox);
	return sandbox.module.exports.resolver.resolveRequest;
}

for (const flag of [undefined, '', '0', '1']) {
	for (const platform of ['ios', 'android', 'web']) {
		const expected = flag === '1' && platform !== 'web' ? real : stub;
		test(`flag=${flag} platform=${platform} resolves to ${path.basename(expected)}`, () => {
			const context = {
				originModulePath: path.join(main, 'app/_layout.tsx'),
				resolveRequest: (_context, name) => ({ type: 'sourceFile', filePath: `${name}.tsx` }),
			};
			const result = resolver(flag)(context, alias, platform);
			assert.equal(result.filePath, expected);
			assert.equal(result.type, 'sourceFile');
			assert.ok(existsSync(expected));
		});
	}
}

test('the stub holds nothing of the log', () => {
	assert.doesNotMatch(readFileSync(stub, 'utf8'), /WCPOS_E2E|Pressability|onTouch/);
});

function* sources(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (!/^(\..*|node_modules|dist)$/.test(entry.name)) yield* sources(file);
		} else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.test\.|^metro\.config/.test(entry.name))
			yield file;
	}
}

test('only the root layout names the log, and only through the alias', () => {
	const packages = readdirSync(path.join(repo, 'packages'))
		.map((name) => path.join(repo, 'packages', name, 'src'))
		.filter(existsSync);
	const named = [main, ...packages]
		.flatMap((dir) => [...sources(dir)])
		.flatMap((file) =>
			[...readFileSync(file, 'utf8').matchAll(/[^\s'"`]*e2e-touch-log[^\s'"`]*/g)].map(
				([specifier]) => `${path.relative(repo, file)} ${specifier}`
			)
		);
	assert.deepEqual(named, [`apps/main/app/_layout.tsx ${alias}`]);
});
