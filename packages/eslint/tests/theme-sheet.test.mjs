import assert from 'node:assert/strict';
import test from 'node:test';

import {
	PRE_THEME_COLOURS,
	PRE_THEME_RADIUS,
} from '../../components/src/gate-screen/pre-theme-colours.ts';
import { clipToSrgb, encodeSrgb, oklchToLinearRgb, toHex } from './oklch.mjs';
import { readTokenSheet } from './token-sheet.mjs';

const { css, themes, token } = readTokenSheet();

// The pre-theme gate's palette (`gate-screen/pre-theme-colours.ts`) is the light theme's tokens as hex.
const TOKEN = {
	background: '--background',
	foreground: '--foreground',
	card: '--card',
	border: '--border',
	primary: '--primary',
	primaryForeground: '--primary-foreground',
	muted: '--muted',
	mutedForeground: '--muted-foreground',
	warningBg: '--warning-bg',
	warningText: '--warning-text',
	badBg: '--bad-bg',
	destructive: '--destructive',
	destructiveForeground: '--destructive-foreground',
};

/** A light token as hex, clipped to the sRGB gamut (not gamut-mapped: see oklch.mjs). */
function lightHex(name) {
	const value = token('light', name);
	assert.match(value, /^oklch\(/, `${name} is not an oklch() in the light theme`);
	return toHex(clipToSrgb(oklchToLinearRgb(value)).map(encodeSrgb));
}

// The Jest test typed TOKEN as `Record<keyof typeof PRE_THEME_COLOURS, string>`; this is that check.
test('maps every pre-theme colour to a token', () => {
	assert.deepEqual(Object.keys(TOKEN).sort(), Object.keys(PRE_THEME_COLOURS).sort());
});

for (const [key, name] of Object.entries(TOKEN)) {
	test(`${key} is the light theme’s ${name}`, () => {
		assert.equal(PRE_THEME_COLOURS[key], lightHex(name));
	});
}

test('keeps the token sheet’s one radius', () => {
	assert.ok(css.includes(`--radius: ${PRE_THEME_RADIUS}px;`));
});

// A destructive confirm fills `bg-destructive` (alert-dialog.test.tsx); `bad` is the same red.
for (const { name } of themes) {
	test(`${name}: a bad state and the Button’s destructive action are one red`, () => {
		assert.equal(token(name, '--bad'), token(name, '--destructive'));
		assert.match(token(name, '--bad'), /^oklch\(/);
	});
}

test('reads nine themes and no retired warn token in any of them', () => {
	assert.deepEqual(
		themes.map((theme) => theme.name),
		['light', 'dark', 'ocean', 'sunset', 'monochrome', 'paper', 'warm', 'bold', 'market']
	);
	assert.doesNotMatch(css, /--(?:color-)?warn(?:-text|-bg)?\s*:/);
});
