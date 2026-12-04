import assert from 'node:assert/strict';
import test from 'node:test';

import { filesMatching, sourceFiles } from './fence.mjs';

/**
 * One door into the till: `openTill()` in till-route.ts is the only place that navigates into a cart
 * route (#3283). A second door let a re-opened order stack a second till, and one scan added two
 * units.
 */
const SCANNED = ['packages/core/src', 'apps/main/app', 'apps/main/components'];
const HOME = 'packages/core/src/screens/main/pos/checkout/till-route.ts';
const CART_PATHNAME = /pathname:\s*['"]\/cart(?!\/receipt|\/\[orderId\]\/checkout)/;
const CART_NAVIGATION = /(push|navigate|replace)\(\s*['"]\/cart/;
const CART_ROUTE = new RegExp(`${CART_PATHNAME.source}|${CART_NAVIGATION.source}`);

// Two real doors, verbatim from `pos/cart/buttons/pay.tsx` before #2363 (df52b46ca^).
const OLD_ABANDON = `if (tenderFlow && screenSize === 'sm') router.replace('/cart');`;
const OLD_RETURN_TO_CART = `onPress={() => router.replace({ pathname: '/cart' })}`;

test('bites on the old cart doors in pay.tsx', () => {
	assert.match(OLD_ABANDON, CART_NAVIGATION);
	assert.match(OLD_RETURN_TO_CART, CART_PATHNAME);
});

test('routes every entry into the till through openTill', () => {
	const files = sourceFiles(SCANNED, {
		skipDirs: /^(?:node_modules|__tests__)$/,
		skip: /\.test\./,
	});
	// A moved fence must fail rather than silently scan the wrong directory.
	assert.ok(files.includes(HOME));
	assert.ok(files.some((file) => file.startsWith('apps/main/app/')));
	// The door itself navigates to the cart; it is the one file allowed to.
	assert.deepEqual(filesMatching([HOME], CART_ROUTE), [HOME]);
	const offenders = filesMatching(
		files.filter((file) => file !== HOME),
		CART_ROUTE
	).map((file) => `${file}: navigate into the till through openTill() in till-route.ts`);
	assert.deepEqual(offenders, []);
});
