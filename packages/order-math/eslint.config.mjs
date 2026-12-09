import { config, tintedAlertSelector } from '../eslint/index.js';

const purePaths = [
	{ name: 'react', message: 'order-math is pure — no React.' },
	{ name: 'rxdb', message: 'order-math is pure — no RxDB.' },
	{ name: 'rxjs', message: 'order-math is pure — no observables.' },
	{ name: 'observable-hooks', message: 'order-math is pure — no observables.' },
	{ name: '@wcpos/utils/logger', message: 'Faults are EngineWarning data, not logs.' },
	{ name: '@wcpos/query', message: 'order-math is pure — no data layer.' },
	{ name: '@wcpos/hooks', message: 'order-math is pure — no hooks.' },
];
const purePatterns = ['react-*', 'rxdb/*', 'rxjs/*'];

const databaseMessage =
	'order-math takes its own structural *Input types (./types), never @wcpos/database. ' +
	'types.assignability.test.ts is where the two are checked against each other.';

export default [
	...config,
	{
		rules: {
			'no-restricted-imports': ['error', { paths: purePaths, patterns: purePatterns }],
		},
	},
	// Engine source never names a database type, in an import or in an inline `import('…')`
	// type. Tests may (the assignability test must). Flat config REPLACES rather than merges
	// these two rules for the files below, so the pure list and the shared selector are restated.
	{
		files: ['src/**/*.ts'],
		ignores: ['src/**/*.test.ts'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					paths: [...purePaths, { name: '@wcpos/database', message: databaseMessage }],
					patterns: [...purePatterns, '@wcpos/database/*'],
				},
			],
			'no-restricted-syntax': [
				'error',
				tintedAlertSelector,
				{
					selector: 'TSImportType[argument.literal.value=/^@wcpos\\u002Fdatabase(\\u002F|$)/]',
					message: databaseMessage,
				},
			],
		},
	},
];
