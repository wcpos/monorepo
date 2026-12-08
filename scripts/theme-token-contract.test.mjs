import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { encodeSrgb, gamutMapToSrgb } from '../packages/eslint/tests/oklch.mjs';
import { readTokenSheet } from '../packages/eslint/tests/token-sheet.mjs';

const { css, themes, token } = readTokenSheet();
const variant = (name) => themes.find((theme) => theme.name === name)?.body;

test('the token sheet does not declare retired colors or duration', () => {
	const retired = css.match(
		/--(?:(?:color-)?(?:tertiary|error)(?:-foreground)?|duration-750)\s*:/g
	);
	assert.equal(retired, null, `Retired declarations: ${retired?.join(', ')}`);
});

test('the theme exposes radius-md to rounded utilities', () => {
	const themes = [...css.matchAll(/@theme\b[^{}]*\{([^{}]*)\}/g)];
	assert.ok(themes.some(([, body]) => /--radius-md\s*:/.test(body)));
});

const themeBody = [...css.matchAll(/@theme\s*\{([^{}]*)\}/g)].map(([, body]) => body).join('\n');
const inlineThemeBody = [...css.matchAll(/@theme\s+inline\s*\{([^{}]*)\}/g)]
	.map(([, body]) => body)
	.join('\n');

// The type tokens a step scopes directly (scale.ts SCALE_STEPS); every other
// text token derives from these, so it must resolve inline.
const SCALE_TEXT_TOKENS = ['--text-base', '--text-amt', '--text-xs', '--text-2xs'];

test('derived type and radius tokens are inline so scopes recompute them', () => {
	const declarations = /--(?:text-[\w-]+|radius-[\w-]+)\s*:/g;
	const derived = [...css.matchAll(declarations)]
		.map(([declaration]) => declaration.replace(/\s*:$/, ''))
		.filter((token) => !SCALE_TEXT_TOKENS.includes(token));
	assert.ok(derived.length > 0);
	for (const token of derived) {
		const declaration = new RegExp(`${token}\\s*:`);
		assert.match(inlineThemeBody, declaration, `${token} must be inline`);
		assert.doesNotMatch(themeBody, declaration, `${token} must not be in plain @theme`);
	}
});
test('shape, shadow and weight utilities resolve inline', () => {
	const mappings = {
		'radius-control': 'shape-radius-control',
		'radius-tile': 'shape-radius-tile',
		'radius-media': 'shape-radius-media',
		'radius-commit': 'shape-radius-commit',
		'radius-field': 'shape-radius-field',
		'radius-chip': 'shape-radius-chip',
		'shadow-commit': 'shape-commit-shadow',
		'shadow-commit-press': 'shape-commit-shadow-press',
		'font-weight-ui': 'type-w-ui',
		'font-weight-strong': 'type-w-strong',
		'font-weight-commit': 'type-w-commit',
	};
	for (const [utility, token] of Object.entries(mappings)) {
		// A radius is a unitless multiple of --radius applied HERE, where the density scope's --radius is
		// in force; a px token computed in the variant would read the root's 8 (the compact gallery cells
		// moved 15 px before this). Shadows and weights map straight through.
		const value = utility.startsWith('radius-')
			? `calc\\(var\\(--radius\\) \\* var\\(--${token}\\)\\)`
			: `var\\(--${token}\\)`;
		assert.match(inlineThemeBody, new RegExp(`--${utility}\\s*:\\s*${value}\\s*;`), utility);
		assert.doesNotMatch(themeBody, new RegExp(`--${utility}\\s*:`));
	}
});

const themeNames = [
	'light',
	'dark',
	'ocean',
	'sunset',
	'monochrome',
	'paper',
	'warm',
	'bold',
	'market',
];

for (const name of themeNames) {
	test(`${name}: every shape radius is a unitless multiple (999 is a pill or a circle)`, () => {
		const body = variant(name);
		assert.ok(body, `Missing ${name} theme`);
		for (const token of ['control', 'tile', 'media', 'commit', 'field', 'chip']) {
			const value = body.match(new RegExp(`--shape-radius-${token}\\s*:\\s*([^;]+);`))?.[1].trim();
			assert.ok(value, `${name}: --shape-radius-${token}`);
			assert.match(
				value,
				/^\d+(\.\d+)?$/,
				`${name}: --shape-radius-${token} is ${value}, not a unitless number`
			);
		}
	});
}

test('the contract covers every variant in the theme layer, in sheet order', () => {
	const layer = css.match(/@layer\s+theme\s*\{([\s\S]*?)^\}/m)?.[1];
	assert.ok(layer, 'Missing theme layer');
	const variants = [...layer.matchAll(/@variant\s+([\w-]+)\s*\{/g)].map(([, name]) => name);
	assert.deepEqual(themeNames, variants);
});
const shapeTokens = [
	'shape-rule-style',
	'shape-radius-control',
	'shape-radius-tile',
	'shape-radius-media',
	'shape-radius-commit',
	'shape-radius-field',
	'shape-radius-chip',
	'shape-ctl-border',
	'shape-commit-shadow',
	'shape-commit-shadow-press',
	'shape-commit-press-y',
	'primary-shadow',
	'type-w-ui',
	'type-w-strong',
	'type-w-commit',
	'chip',
	'chip-border',
];

const newColors = [
	'tile-ink',
	'cart',
	'price-chip',
	'price-chip-foreground',
	'chip',
	'chip-border',
	'primary-shadow',
	'selected',
	'selected-foreground',
	// The hover and press wash: a value of its own in light (the accent's step 3, 2026-10-30), an
	// alias of muted in the other themes until their own pass.
	'accent',
	'rail',
	'rail-foreground',
	'rail-border',
	// The rail's active square and its wash (2026-10-30): card + the selected ink in light, the
	// selected tint elsewhere. Three tokens so the construction flips in one place.
	'rail-selected',
	'rail-selected-foreground',
	'rail-accent',
	'ok',
	'ok-bg',
	'warning',
	'warning-text',
	'warning-bg',
	'bad',
	'bad-bg',
	'neutral',
	'scrim',
	'c1',
	'c2',
	'c3',
	'c4',
	'c5',
];
const aliases = {
	sidebar: 'rail',
	'sidebar-foreground': 'rail-foreground',
	'sidebar-border': 'rail-border',
	success: 'ok',
	attention: 'warning',
	// One red: a state that is bad and an action that destroys are the same colour (card 16).
	bad: 'destructive',
	'accent-foreground': 'foreground',
	popover: 'card',
	'popover-foreground': 'card-foreground',
	input: 'card',
	'card-header': 'muted',
	footer: 'muted',
	'table-header': 'muted',
	'table-row': 'card',
	'table-row-alt': 'background',
	secondary: 'muted-foreground',
	'secondary-foreground': 'card',
	'chart-1': 'c1',
	'chart-2': 'c2',
	'chart-3': 'c3',
	'chart-4': 'c4',
	'chart-5': 'c5',
};

test('the nine scale tokens are plain px numbers in @theme', () => {
	for (const token of [
		'spacing',
		'text-base',
		'spacing-ctl',
		'spacing-row',
		'spacing-tile',
		'radius',
		'text-amt',
		'text-xs',
		'text-2xs',
	]) {
		assert.match(themeBody, new RegExp(`--${token}\\s*:\\s*\\d+(?:\\.\\d+)?px\\s*;`), token);
	}
});

// Text a cashier reads is never under 12 px in any step; 2xs is glyph-only and
// 3xs is gone (CODING_STANDARDS.md § Design).
test('the type floor: xs is 12 px, 2xs is 11 px, and there is no 3xs', () => {
	assert.match(themeBody, /--text-xs\s*:\s*12px\s*;/);
	assert.match(themeBody, /--text-2xs\s*:\s*11px\s*;/);
	assert.doesNotMatch(css, /--text-3xs/);
});

test('@theme contains no rem units', () => {
	assert.doesNotMatch(themeBody, /[\d.]rem\b/i);
});

test('the sheet does not scale the root to 87.5%', () => {
	assert.doesNotMatch(css, /font-size\s*:\s*87\.5\s*%/);
});

test('new colors are mapped to Tailwind utilities', () => {
	for (const token of newColors) {
		assert.match(themeBody, new RegExp(`--color-${token}\\s*:\\s*var\\(--${token}\\)\\s*;`), token);
	}
});

for (const name of themeNames) {
	test(`${name} declares every new color and legacy alias without a theme radius`, () => {
		const body = variant(name);
		assert.ok(body, `Missing ${name} theme`);
		for (const token of [
			...newColors,
			'info',
			'success-foreground',
			'warning-foreground',
			'info-foreground',
			'attention-foreground',
			'action',
			'action-foreground',
		]) {
			assert.match(body, new RegExp(`--${token}\\s*:\\s*[^;]+;`), `${name}: ${token}`);
		}
		for (const [alias, target] of Object.entries(aliases)) {
			assert.match(
				body,
				new RegExp(`--${alias}\\s*:\\s*var\\(--${target}\\)\\s*;`),
				`${name}: ${alias}`
			);
		}
		assert.doesNotMatch(body, /--radius\s*:/);
		for (const token of shapeTokens) {
			assert.match(body, new RegExp(`--${token}\\s*:\\s*[^;]+;`), `${name}: ${token}`);
		}
	});
}

// The token pass (roadmap#357) aliased table-row-alt to the background and kept the two
// imperative reads alive; the overlays tier (roadmap#379) retired the stripe and both reads.
// The alias stays mapped until the housekeeping PR that removes it reads zero consumers.
test('the table-row-alt alias stays mapped and no imperative read names it', () => {
	assert.match(themeBody, /--color-table-row-alt\s*:\s*var\(--table-row-alt\)\s*;/);
	for (const file of ['index.tsx', 'pulse-row.tsx']) {
		const source = readFileSync(
			new URL(`../packages/components/src/table/${file}`, import.meta.url),
			'utf8'
		);
		assert.doesNotMatch(source, /table-row-alt/, file);
	}
});

// A class-string grep missed `useCSSVariable('--color-error')` in pulse-row.tsx on the
// first cut of this PR (caught in review). Imperative reads of a token are consumers
// too, so the retired names are banned from source, not only from the sheet.
// `warn*` folded into the `warning` family (card 16): one name per tone.
const RETIRED_IN_SOURCE =
	/--(?:color-)?(?:tertiary|error)(?:-foreground)?\b|--(?:color-)?warn(?:-text|-bg)?\b|\b(?:bg|text|border)-warn(?:-text|-bg)?\b|duration-750/;
const SOURCE_ROOTS = ['apps/main', 'packages/components/src', 'packages/core/src'];
const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|css)$/;

function* walk(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) yield* walk(full);
		else if (SOURCE_EXT.test(entry.name)) yield full;
	}
}

test('no source file reads a retired token by name', () => {
	const repoRoot = fileURLToPath(new URL('..', import.meta.url));
	const offenders = [];
	for (const root of SOURCE_ROOTS) {
		for (const file of walk(join(repoRoot, root))) {
			if (file.endsWith('global.css')) continue;
			const text = readFileSync(file, 'utf8');
			if (RETIRED_IN_SOURCE.test(text)) offenders.push(relative(repoRoot, file));
		}
	}
	assert.deepEqual(offenders, []);
});

test('controls share the web keyboard focus outline', () => {
	assert.match(
		css,
		/:focus-visible\s*\{\s*outline: 2px solid var\(--ring\);\s*outline-offset: 2px;/
	);
	assert.match(
		css,
		/:where\(input, textarea, \[contenteditable\]\):focus-visible\s*\{\s*outline: none;/
	);
});

function luminance([r, g, bl]) {
	return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
}
// A tile's words sit straight on its tint at 70 % of the foreground (no scrim on a tint), so the
// blended ink must still read 4.5:1 on every tint of every theme (Codex on #3146: Warm's swatches
// had dropped to 3.2:1).
for (const name of themeNames) {
	test(`${name}: the words' 70 % foreground reads 4.5:1 on every tile tint`, () => {
		for (const i of [0, 1, 2, 3, 4, 5]) {
			const tint = token(name, `--tile-tint-${i}`);
			const ratio = luminanceContrast(
				blend(token(name, '--foreground'), 0.7, tint),
				oklchLuminance(tint)
			);
			assert.ok(
				ratio >= TEXT_CONTRAST,
				`${name}: foreground/70 on tile-tint-${i} is ${ratio.toFixed(2)}:1`
			);
		}
	});
}

function oklchLuminance(value) {
	return luminance(gamutMapToSrgb(value));
}
function luminanceContrast(x, y) {
	const [hi, lo] = [x, y].sort((p, q) => q - p);
	return (hi + 0.05) / (lo + 0.05);
}
function contrast(x, y) {
	return luminanceContrast(oklchLuminance(x), oklchLuminance(y));
}
// Alpha compositing happens in gamma-encoded sRGB, not linear light. Return
// the painted surface's luminance after decoding the blended channels.
function blend(tint, alpha, surface) {
	const decode = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
	const background = gamutMapToSrgb(surface).map(encodeSrgb);
	return luminance(
		gamutMapToSrgb(tint).map((c, i) => decode(alpha * encodeSrgb(c) + (1 - alpha) * background[i]))
	);
}

// Pixels measured in Chrome 155 (headless, sRGB canvas, 2026-10-18). The amber words are
// outside the sRGB gamut; a hard clip paints them lighter than the browser's chroma
// reduction does, which is why the mapping is here. L 0.55 is what the round-1 gallery
// baseline shot; L 0.50 is the shipped light --warning-text.
test("gamut mapping matches Chromium's rendered pixels", () => {
	const warnText55 = gamutMapToSrgb('oklch(0.55 0.13 70)').map(encodeSrgb);
	const warnText50 = gamutMapToSrgb('oklch(0.50 0.13 70)').map(encodeSrgb);
	const warn = gamutMapToSrgb('oklch(0.68 0.16 70)').map(encodeSrgb);
	const card = gamutMapToSrgb('oklch(1 0 0)').map(encodeSrgb);
	const wash = warn.map((c, i) => 0.1 * c + 0.9 * card[i]);
	for (const [actual, expected] of [
		[warnText55, [161, 97, 0]],
		[warnText50, [145, 82, 0]],
		[wash, [250, 242, 229]],
	]) {
		const pixels = actual.map((c) => Math.round(c * 255));
		actual.forEach((c, i) => {
			assert.ok(Math.abs(Math.round(c * 255) - expected[i]) <= 1, `${pixels} != ${expected}`);
		});
	}
});

// Text contrast 4.5:1 (CODING_STANDARDS § Design 7). The light theme's --ok read 4.16:1 under
// its own success-foreground at L 0.55; every success green is drawn from it.
const TEXT_CONTRAST = 4.5;
// Market's primary is the mockup's coral fill, kept below the floor on Paul's word (2026-11-02,
// market-commit-button-2026-10-30.html, "use the colour as we had in the mockup"): white words on it
// read 2.96:1 and it reads 3.08:1 as ink on card. The three primary pairs pin that value for Market
// instead of the floor, so a later "fix" to 4.5:1 fails here and reads why.
const MARKET_COMMIT_CORAL = 'oklch(0.686 0.205 34)';
const MARKET_CORAL_PAIRS = [
	'primary on card',
	'primary on background',
	'primary-foreground on primary',
];
// Warning washes appear in register-count, legacy-tab, Badge, ListItem, Avatar
// and log-view; destructive/10 with destructive words appears in legacy-tab and log-view.
for (const name of themeNames) {
	for (const [text, tint, alpha] of [
		['warning-text', 'warning', 0.1],
		['warning-text', 'warning', 0.15],
		['destructive', 'destructive', 0.1],
	]) {
		for (const surface of ['card', 'background']) {
			const pair = `${text} on ${tint}/${alpha * 100} over ${surface}`;
			test(`${name}: ${pair} reaches 4.5:1`, () => {
				const ratio = luminanceContrast(
					oklchLuminance(token(name, `--${text}`)),
					blend(token(name, `--${tint}`), alpha, token(name, `--${surface}`))
				);
				assert.ok(ratio >= TEXT_CONTRAST, `${name}: ${pair} is ${ratio.toFixed(2)}:1`);
			});
		}
	}
}

for (const name of themeNames) {
	test(`${name}: success text and the words on a success fill reach 4.5:1`, () => {
		const ok = token(name, '--success');
		for (const [pair, ground] of [
			['success-foreground on success', token(name, '--success-foreground')],
			['text-success on card', token(name, '--card')],
			['text-success on background', token(name, '--background')],
		]) {
			const ratio = contrast(ok, ground);
			assert.ok(ratio >= TEXT_CONTRAST, `${name}: ${pair} is ${ratio.toFixed(2)}:1`);
		}
	});
}

for (const name of themeNames) {
	for (const [text, ground] of [
		['price-chip-foreground', 'price-chip'],
		['selected-foreground', 'selected'],
		// `text-primary` is ink on links and the Split action, not only a fill (Codex on #3124).
		['primary', 'card'],
		['primary', 'background'],
		['primary-foreground', 'primary'],
		['warning-text', 'card'],
		['warning-text', 'background'],
		['destructive', 'card'],
		['destructive', 'background'],
		['destructive-foreground', 'destructive'],
		['action-foreground', 'action'],
		['warning-foreground', 'warning'],
		['info-foreground', 'info'],
		['info', 'card'],
		['info', 'background'],
	]) {
		test(`${name}: ${text} on ${ground} reaches 4.5:1`, () => {
			if (ground === 'price-chip' && token(name, `--${ground}`) === 'transparent') return;
			if (name === 'market' && MARKET_CORAL_PAIRS.includes(`${text} on ${ground}`)) {
				assert.equal(
					token(name, '--primary'),
					MARKET_COMMIT_CORAL,
					'Market keeps the mockup coral'
				);
				return;
			}
			const ratio = contrast(token(name, `--${text}`), token(name, `--${ground}`));
			assert.ok(ratio >= TEXT_CONTRAST, `${name}: ${text} on ${ground} is ${ratio.toFixed(2)}:1`);
		});
	}
}
