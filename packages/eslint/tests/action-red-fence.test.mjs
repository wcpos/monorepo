import assert from 'node:assert/strict';
import test from 'node:test';

import { filesMatching, sourceFiles } from './fence.mjs';

// `destructive` is an ACTION's red: a Button/IconButton/MenuRow variant and the wash it presses with, a
// delete glyph inside a destructive menu item, the cart line's swipe-to-remove strip, a remove row.
// A STATE (an error line, a refused amount, a failed step, a short count) reads the tone map's `bad`.
const ACTION_FILES = [
	'components/src/button/index.tsx',
	'components/src/icon-button/index.tsx',
	'components/src/menu-row/index.tsx',
	'components/src/pressable-surface/index.tsx',
	'core/src/screens/auth/components/site.tsx',
	'core/src/screens/auth/components/sites.tsx',
	'core/src/screens/main/health/conflicted-mutations.tsx',
	'core/src/screens/main/health/database.tsx',
	'core/src/screens/main/health/rejected-mutations.tsx',
	'core/src/screens/main/pos/cart/cells/line-strip.tsx',
	'core/src/screens/main/pos/products/filter-bar/quick-filter-editor.tsx',
	'core/src/screens/main/settings/barcode-scanning/input-sources.tsx',
	'core/src/screens/main/settings/card-readers/reader-row.tsx',
	'core/src/screens/main/settings/customer-display/paired-displays.tsx',
	'core/src/screens/main/settings/printing/printer-row.tsx',
].map((file) => `packages/${file}`);
const ACTION_RED = /\b(?:text|bg|border|fill|ring)-destructive(?!-foreground)/;

// A state painted in the action red, verbatim from `auth/components/url-input.tsx` before #3024.
const OLD_CONNECT_ERROR = `<Text testID="connect-error-message" className="text-destructive text-sm">`;

test('bites on the old connect error line in url-input.tsx', () => {
	assert.match(OLD_CONNECT_ERROR, ACTION_RED);
});

test('paints no state in the action red: destructive classes stay in action files', () => {
	const files = sourceFiles(['packages/components/src', 'packages/core/src'], {
		skipDirs: /^(?:node_modules|__tests__)$/,
		skip: /\.test\./,
	});
	// Every action file is in the walk, so a moved tree fails instead of passing on nothing.
	assert.ok(ACTION_FILES.every((file) => files.includes(file)));
	const red = filesMatching(files, ACTION_RED);
	assert.deepEqual(
		red.filter((file) => !ACTION_FILES.includes(file)),
		[]
	);
});
