import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const main = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(main, 'package.json'));
const from = (owner, name) => createRequire(require.resolve(`${owner}/package.json`)).resolve(name);
const { default: generate } = require(from('@babel/core', '@babel/generator'));
const transformerPath = from('expo', '@expo/metro-config/babel-transformer');
const router = path.dirname(require.resolve('expo-router/package.json'));

// The transformer remembers the first Babel config it loads, so each call gets fresh modules.
function transformer() {
	const build = path.dirname(transformerPath);
	for (const file of Object.keys(require.cache)) {
		if (file.startsWith(build + path.sep)) delete require.cache[file];
	}
	return require(transformerPath);
}

// What a web production export passes, with async routes ON (the router plugin's default).
function transform(file, projectConfig = true) {
	const filename = path.join(router, file);
	const { ast } = transformer().transform({
		filename: path.relative(main, filename),
		src: readFileSync(filename, 'utf8'),
		plugins: [],
		options: {
			projectRoot: main,
			platform: 'web',
			dev: false,
			minify: true,
			type: 'module',
			experimentalImportSupport: true,
			enableBabelRCLookup: projectConfig ? undefined : false,
			extendsBabelConfigPath: projectConfig ? 'babel.config.js' : undefined,
			customTransformOptions: { asyncRoutes: 'true', routerRoot: 'app', reactCompiler: 'true' },
		},
	});
	return generate(ast).code;
}

const contextMode = (code) => code.match(/require\.context\([\s\S]*,\s*(\S+?)\s*\)/)?.[1];

test('the web route context is sync with async routes on', () => {
	const code = transform('_ctx.web.js');
	assert.match(contextMode(code), /^['"]sync['"]$/);
	assert.doesNotMatch(code, /['"]lazy['"]/);
});

test('control: the preset alone makes the same context lazy', () => {
	assert.match(contextMode(transform('_ctx.web.js', false)), /^['"]lazy['"]$/);
});

for (const [file, read] of [
	['build/useScreens.js', /(\S+) === ['"]lazy['"]/g],
	['build/getRoutesCore.js', /options\.importMode \|\| ([^\s;]+)/g],
]) {
	test(`both reads in ${file} are sync`, () => {
		const code = transform(file);
		assert.doesNotMatch(code, /EXPO_ROUTER_IMPORT_MODE/);
		const modes = [...code.matchAll(read)].map(([, mode]) => mode.replace(/[^a-z]/g, ''));
		assert.deepEqual(modes, ['sync', 'sync']);
	});
}

test('the testing library keeps its assignment', () => {
	assert.match(
		transform('build/testing-library/index.js'),
		/process\.env\.EXPO_ROUTER_IMPORT_MODE = ['"]sync['"]/
	);
});

test('the Metro cache key loads the project config, which has no filename then', () => {
	const options = { projectRoot: main, extendsBabelConfigPath: 'babel.config.js' };
	assert.notEqual(transformer().getCacheKey(options), '');
});
