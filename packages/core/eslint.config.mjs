import { config, designSystemOwnershipFiles, gateScreenFiles } from '../eslint/index.js';

export default [
	// The shared ownership globs are repo-root-relative, but `pnpm lint` runs ESLint from
	// packages/core, where they match nothing. Rebase that block onto this package's tree.
	...config.map((entry) =>
		entry.files === designSystemOwnershipFiles
			? { ...entry, files: ['src/**/*.tsx'] }
			: entry.files === gateScreenFiles
				? { ...entry, files: ['src/screens/**/*.tsx'] }
				: entry
	),

	// #1093 guardrail: `engine.write({ operation: 'delete' })` is a durable
	// SERVER delete. UI code must go through requestServerDelete() — a named,
	// single-purpose choke point — so a destructive intent can never hide inside
	// a refresh/clear affordance again. Local cache eviction rides
	// useCollectionReset() / scope.resetCollection().
	{
		files: ['src/screens/**/*.ts', 'src/screens/**/*.tsx'],
		// Tests may spell the literal: pinning delete intents in tests is the point.
		ignores: ['src/screens/**/*.test.ts', 'src/screens/**/*.test.tsx'],
		rules: {
			'wcpos/server-delete': 'error',
			// The blocks above cover src/screens/**/*.tsx; these also cover its .ts files.
			'wcpos/design-system-ownership': 'error',
			'wcpos/gate-screen': 'error',
		},
	},
];
