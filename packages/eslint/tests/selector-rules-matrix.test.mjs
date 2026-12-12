import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { ESLint } from 'eslint';

import mainConfig from '../../../apps/main/eslint.config.mjs';
import componentsConfig from '../../components/eslint.config.mjs';
import coreConfig from '../../core/eslint.config.mjs';
import orderMathConfig from '../../order-math/eslint.config.mjs';
import queryConfig from '../../query/eslint.config.mjs';
import { config } from '../index.js';

// Where each named selector rule applies, per lint entry point: per package (CI's `pnpm lint`)
// and from the repo root (lint-staged). Each row is the enabled set read from
// `eslint --print-config` before these were `no-restricted-syntax` selector groups, so a block
// that stops enabling a rule (or starts enabling one) fails here.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CORE = join(REPO_ROOT, 'packages/core');
const MAIN = join(REPO_ROOT, 'apps/main');
const QUERY = join(REPO_ROOT, 'packages/query');
const COMPONENTS = join(REPO_ROOT, 'packages/components');
const ORDER_MATH = join(REPO_ROOT, 'packages/order-math');

const RULES = [
	'tinted-alert',
	'design-system-ownership',
	'gate-screen',
	'server-delete',
	'e2e-testid',
];

// [scope, file, config, cwd, enabled rules]
const MATRIX = [
	[
		'core src/screens .tsx',
		'packages/core/src/screens/main/health/database.tsx',
		coreConfig,
		CORE,
		['tinted-alert', 'design-system-ownership', 'gate-screen', 'server-delete'],
	],
	[
		'core src/screens .ts',
		'packages/core/src/screens/main/reports/use-report-formats.ts',
		coreConfig,
		CORE,
		['tinted-alert', 'design-system-ownership', 'gate-screen', 'server-delete'],
	],
	[
		'core src/screens test',
		'packages/core/src/screens/auth/connect.test.tsx',
		coreConfig,
		CORE,
		['tinted-alert'],
	],
	[
		'core outside screens .tsx',
		'packages/core/src/contexts/theme-setting/index.tsx',
		coreConfig,
		CORE,
		['tinted-alert', 'design-system-ownership'],
	],
	[
		'core outside screens .ts',
		'packages/core/src/hooks/use-roomy.ts',
		coreConfig,
		CORE,
		['tinted-alert'],
	],
	[
		'apps/main app/',
		'apps/main/app/+not-found.tsx',
		mainConfig,
		MAIN,
		['tinted-alert', 'design-system-ownership', 'gate-screen'],
	],
	[
		'apps/main components',
		'apps/main/components/health/uptime-strip.tsx',
		mainConfig,
		MAIN,
		['tinted-alert', 'design-system-ownership'],
	],
	[
		'query src .ts',
		'packages/query/src/engine-query.ts',
		queryConfig,
		QUERY,
		['tinted-alert', 'design-system-ownership', 'server-delete'],
	],
	[
		'query src .tsx',
		'packages/query/src/provider.tsx',
		queryConfig,
		QUERY,
		['tinted-alert', 'design-system-ownership', 'server-delete'],
	],
	[
		'query delete-intent read',
		'packages/query/src/mutations/request-server-delete.ts',
		queryConfig,
		QUERY,
		['tinted-alert'],
	],
	[
		'packages/components',
		'packages/components/src/button/index.tsx',
		componentsConfig,
		COMPONENTS,
		[],
	],
	[
		'order-math src',
		'packages/order-math/src/cart-line.ts',
		orderMathConfig,
		ORDER_MATH,
		['tinted-alert'],
	],
	[
		'order-math test',
		'packages/order-math/src/cart-line.test.ts',
		orderMathConfig,
		ORDER_MATH,
		['tinted-alert'],
	],
	[
		'other package',
		'packages/hooks/src/check-website-reachability.ts',
		config,
		REPO_ROOT,
		['tinted-alert'],
	],
	[
		'root: core src/screens',
		'packages/core/src/screens/main/health/database.tsx',
		config,
		REPO_ROOT,
		['tinted-alert', 'design-system-ownership', 'gate-screen'],
	],
	[
		'root: core outside screens',
		'packages/core/src/contexts/theme-setting/index.tsx',
		config,
		REPO_ROOT,
		['tinted-alert', 'design-system-ownership'],
	],
	[
		'root: apps/main app/',
		'apps/main/app/+not-found.tsx',
		config,
		REPO_ROOT,
		['tinted-alert', 'design-system-ownership', 'gate-screen'],
	],
	[
		'root: apps/main components',
		'apps/main/components/health/uptime-strip.tsx',
		config,
		REPO_ROOT,
		['tinted-alert', 'design-system-ownership'],
	],
	['root: query src', 'packages/query/src/provider.tsx', config, REPO_ROOT, ['tinted-alert']],
	['root: packages/components', 'packages/components/src/button/index.tsx', config, REPO_ROOT, []],
	[
		'root: apps/main e2e',
		'apps/main/e2e/auth.spec.ts',
		config,
		REPO_ROOT,
		['tinted-alert', 'e2e-testid'],
	],
	[
		'root: core e2e .tsx',
		'packages/core/e2e/cart-add-timing-readout.tsx',
		config,
		REPO_ROOT,
		['tinted-alert', 'e2e-testid'],
	],
	[
		'root: order-math src',
		'packages/order-math/src/cart-line.ts',
		config,
		REPO_ROOT,
		['tinted-alert'],
	],
];

// One fixture per rule; `jsx` fixtures only parse at a .tsx path, so a .ts cell is asserted on
// the resolved config alone (a JSX selector cannot match in a file that holds no JSX).
const FIXTURES = {
	'tinted-alert': {
		jsx: true,
		count: 1,
		code: 'export const T = () => <View className="bg-info/10" />;',
	},
	'design-system-ownership': {
		jsx: true,
		count: 4,
		code: [
			'export const A = () => <DialogFooter aside={<Button/>} close />;',
			'export const B = () => <Button className="bg-primary">Pay</Button>;',
			'export const C = () => <Button className="min-h-12">Retry</Button>;',
			'export const D = () => <FormField name="t" render={({ field }) => <Select {...field} />} />;',
		].join('\n'),
	},
	'gate-screen': {
		jsx: true,
		count: 1,
		code: "export const G = () => <View style={[StyleSheet.absoluteFill, { justifyContent: 'center' }]} />;",
	},
	'server-delete': { jsx: false, count: 1, code: "export const write = { operation: 'delete' };" },
	'e2e-testid': {
		jsx: false,
		count: 5,
		code: "export const e = (page) => [page.getByText('a'), page.getByPlaceholder('b'), page.getByLabel('c'), page.getByRole('button', { name: 'd' }), page.locator('text=e')];",
	},
};

const severity = (entry) => (Array.isArray(entry) ? entry[0] : entry);

for (const [scope, relative, baseConfig, cwd, enabled] of MATRIX) {
	test(`selector rules under ${scope}: ${enabled.join(', ') || 'none'}`, async () => {
		const filePath = join(REPO_ROOT, relative);
		const eslint = new ESLint({ baseConfig, overrideConfigFile: true, cwd });
		const resolved = await eslint.calculateConfigForFile(filePath);
		for (const rule of RULES) {
			const on = enabled.includes(rule);
			assert.equal(severity(resolved.rules[`wcpos/${rule}`]) === 2, on, `${rule} resolved state`);
			const fixture = FIXTURES[rule];
			if (fixture.jsx && !relative.endsWith('.tsx')) continue;
			const [result] = await eslint.lintText(fixture.code, { filePath });
			assert(!result.messages.some((m) => m.fatal), `${rule} fixture failed to parse`);
			const reported = result.messages.filter((m) => m.ruleId === `wcpos/${rule}`).length;
			assert.equal(reported, on ? fixture.count : 0, `${rule} fixture`);
		}
		// Every group is a named rule now; no selector is left behind in the replacing rule.
		const restricted = resolved.rules['no-restricted-syntax'];
		assert(!restricted || severity(restricted) === 0 || relative.startsWith('packages/order-math'));
	});
}

const DATABASE_TYPE = "export type Line = import('@wcpos/database').OrderDocument;";

test('order-math src keeps its @wcpos/database type ban beside the shared tinted-alert rule', async () => {
	const eslint = new ESLint({
		baseConfig: orderMathConfig,
		overrideConfigFile: true,
		cwd: ORDER_MATH,
	});
	const [src] = await eslint.lintText(DATABASE_TYPE, {
		filePath: join(ORDER_MATH, 'src/cart-line.ts'),
	});
	const banned = src.messages.filter((m) => m.ruleId === 'no-restricted-syntax');
	assert.equal(banned.length, 1);
	assert.match(banned[0].message, /^order-math takes its own structural \*Input types/);

	const [testFile] = await eslint.lintText(DATABASE_TYPE, {
		filePath: join(ORDER_MATH, 'src/cart-line.test.ts'),
	});
	assert.deepEqual(
		testFile.messages.filter((m) => m.ruleId === 'no-restricted-syntax'),
		[]
	);
});

test('query keeps its own server-delete wording', async () => {
	const eslint = new ESLint({ baseConfig: queryConfig, overrideConfigFile: true, cwd: QUERY });
	const [result] = await eslint.lintText(FIXTURES['server-delete'].code, {
		filePath: join(QUERY, 'src/engine-query.ts'),
	});
	assert.deepEqual(
		result.messages.filter((m) => m.ruleId === 'wcpos/server-delete').map((m) => m.message),
		[
			"operation:'delete' is a SERVER delete (#1093). Use requestServerDelete(); local cache eviction uses scope.resetCollection().",
		]
	);
});
