const path = require('path');

// Load .env from monorepo root before Metro starts
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

const { getSentryExpoConfig } = require('@sentry/react-native/metro');
const { FileStore } = require('metro-cache');
const { withUniwindConfig } = require('uniwind/metro');

const { withBundleSerializerCache } = require('./metro/bundle-serializer-cache');

// Sentry stamps exported bundles and source maps with matching Debug IDs,
// allowing crashes from OTA bundles to symbolicate after each JS-only update.
let config = getSentryExpoConfig(__dirname);

// Bundle the zxing-wasm barcode reader as a static asset so the Electron shell
// can load it from the app origin instead of the CSP-blocked jsDelivr CDN
// (wcpos/monorepo#741). Harmless on plain web, which keeps the CDN default.
if (!config.resolver.assetExts.includes('wasm')) {
	config.resolver.assetExts.push('wasm');
}

// rxdb and rxdb-premium ship both CJS and ESM builds. Metro resolves bare-specifier
// imports (e.g. `rxdb/plugins/utils`, `rxdb-premium/plugins/shared`) via the "require"
// export condition → CJS, while internal relative imports within the ESM builds stay ESM.
// This creates two separate module instances with independent state:
//
// 1. `setPremiumFlag()` called via CJS does not affect the ESM
//    copies that storage and collection code actually use.
// 2. `RXDB_UTILS_GLOBAL` (a plain module-scoped object) is duplicated, so
//    setPremiumFlag() sets it on one copy while hasPremiumFlag() checks the other.
//
// Fix: redirect both package exports to their ESM builds so all import paths resolve to
// the same module instances.
const rxdbPremiumESMShared = path.join(
	path.dirname(require.resolve('rxdb-premium/package.json')),
	'dist/esm/plugins/shared/index.js'
);
const rxdbESMUtils = path.join(
	path.dirname(require.resolve('rxdb/package.json')),
	'dist/esm/plugins/utils/index.js'
);

const workspaceSourceRoots = {
	'@wcpos/main': path.resolve(__dirname),
	'@wcpos/components': path.resolve(__dirname, '../../packages/components/src'),
	'@wcpos/core': path.resolve(__dirname, '../../packages/core/src'),
	'@wcpos/database': path.resolve(__dirname, '../../packages/database/src'),
	'@wcpos/hooks': path.resolve(__dirname, '../../packages/hooks/src'),
	'@wcpos/printer': path.resolve(__dirname, '../../packages/printer/src'),
	'@wcpos/receipt-renderer': path.resolve(__dirname, '../../packages/receipt-renderer/src'),
	'@wcpos/query': path.resolve(__dirname, '../../packages/query/src'),
	'@wcpos/utils': path.resolve(__dirname, '../../packages/utils/src'),
};

const _baseResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
	if (moduleName === '@wcpos/main/components/gallery/registry') {
		const gallery = process.env.EXPO_PUBLIC_WCPOS_GALLERY === '1' && platform === 'web';
		return {
			type: 'sourceFile',
			filePath: path.join(__dirname, `components/gallery/registry${gallery ? '' : '.stub'}.tsx`),
		};
	}
	if (moduleName === '@wcpos/main/lib/e2e-touch-log') {
		const e2e = process.env.EXPO_PUBLIC_WCPOS_E2E === '1' && platform !== 'web';
		return {
			type: 'sourceFile',
			filePath: path.join(__dirname, `lib/e2e-touch-log${e2e ? '' : '.stub'}.ts`),
		};
	}
	if (moduleName === 'rxdb-premium/plugins/shared') {
		return { type: 'sourceFile', filePath: rxdbPremiumESMShared };
	}
	if (moduleName === 'rxdb/plugins/utils') {
		return { type: 'sourceFile', filePath: rxdbESMUtils };
	}
	for (const [packageName, sourceRoot] of Object.entries(workspaceSourceRoots)) {
		if (moduleName === packageName || moduleName.startsWith(`${packageName}/`)) {
			const subpath = moduleName === packageName ? '' : moduleName.slice(packageName.length + 1);
			return context.resolveRequest(context, path.join(sourceRoot, subpath), platform);
		}
	}
	if (_baseResolveRequest) {
		return _baseResolveRequest(context, moduleName, platform);
	}
	return context.resolveRequest(context, moduleName, platform);
};

// Add electron support
if (process.env.ELECTRON === 'true') {
	config.resolver.sourceExts = config.resolver.sourceExts || [];
	config.resolver.sourceExts.unshift(
		'electron.ts',
		'electron.tsx',
		'electron.js',
		'electron.jsx',
		'electron.json',
		'electron.cjs',
		'electron.mjs'
	);
}

// Use turborepo to restore the cache when possible, using the community standard `node_modules/.cache` folder
// Moving this folder within the project allows for simple cache management in CI, and is easy to reset
config.cacheStores = [
	new FileStore({ root: path.join(__dirname, 'node_modules', '.cache', 'metro') }),
];

// Enable Atlas analytics when EXPO_UNSTABLE_ATLAS is set
// This must be done last to wrap all other Metro configurations
if (process.env.EXPO_UNSTABLE_ATLAS === 'true') {
	const { withExpoAtlas } = require('expo-atlas/metro');
	config = withExpoAtlas(config);
}

// The themes beyond light and dark, from the one list the gallery shoot reads too; a unit test
// (__tests__/gallery/themes.test.ts) pins that list to the components package's THEME_RULES.
config = withUniwindConfig(config, {
	cssEntryFile: './global.css',
	extraThemes: require('./extra-themes.json'),
});

// Outermost on purpose: every serializer wrapper above (Expo, Atlas, uniwind)
// is inside the cache, so a hit skips all of them. See the module for why.
module.exports = withBundleSerializerCache(config);
