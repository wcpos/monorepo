/**
 * OKLCH → sRGB for the token-sheet tests. Two algorithms, on purpose: `gamutMapToSrgb` is the CSS
 * Color 4 chroma reduction a browser paints (pinned to Chromium pixels in
 * `scripts/theme-token-contract.test.mjs`); `clipToSrgb` is the hard clip that `PRE_THEME_COLOURS`
 * was written against (`theme-sheet.test.mjs`). They agree on today's pre-theme tokens, but swapping
 * one for the other is a behaviour change.
 */
const parse = (value) =>
	value
		.match(/oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)/)
		.slice(1)
		.map(Number);

function oklchToLab(L, C, h) {
	const a = C * Math.cos((h * Math.PI) / 180);
	const b = C * Math.sin((h * Math.PI) / 180);
	return [L, a, b];
}
function labToLinearRgb([L, a, b]) {
	const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
	return [
		4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
		-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
		-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
	];
}
function linearRgbToLab([r, g, b]) {
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	return [
		0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
		1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
		0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
	];
}

/** Linear sRGB of an `oklch(L C H)` literal (Björn Ottosson's OKLab matrices), unclamped. */
export function oklchToLinearRgb(value) {
	const [L, C, h] = parse(value);
	return labToLinearRgb(oklchToLab(L, C, h));
}

/** Each linear channel clipped to [0, 1]. */
export function clipToSrgb(rgb) {
	return rgb.map((c) => Math.min(1, Math.max(0, c)));
}

// CSS Color 4 binary-search gamut mapping with local MINDE, targeting sRGB; returns linear sRGB.
// https://www.w3.org/TR/css-color-4/#binsearch
export function gamutMapToSrgb(value) {
	const [L, C, h] = parse(value);
	if (L >= 1) return [1, 1, 1];
	if (L <= 0) return [0, 0, 0];
	const inGamut = (rgb) => rgb.every((c) => c >= 0 && c <= 1);
	const delta = (rgb, lab) => Math.hypot(...linearRgbToLab(rgb).map((c, i) => c - lab[i]));
	const JND = 0.02;
	const epsilon = 0.0001;
	let current = oklchToLab(L, C, h);
	let rgb = labToLinearRgb(current);
	if (inGamut(rgb)) return rgb;
	let clipped = clipToSrgb(rgb);
	if (delta(clipped, current) < JND) return clipped;
	let min = 0;
	let max = C;
	let minInGamut = true;
	while (max - min > epsilon) {
		const chroma = (min + max) / 2;
		current = oklchToLab(L, chroma, h);
		rgb = labToLinearRgb(current);
		if (minInGamut && inGamut(rgb)) {
			min = chroma;
			continue;
		}
		clipped = clipToSrgb(rgb);
		const E = delta(clipped, current);
		if (E < JND) {
			if (JND - E < epsilon) return clipped;
			minInGamut = false;
			min = chroma;
		} else {
			max = chroma;
		}
	}
	return clipped;
}

/** One linear channel, gamma-encoded. */
export function encodeSrgb(c) {
	return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
}

/** `#rrggbb` of gamma-encoded channels in [0, 1]. */
export function toHex(rgb) {
	return `#${rgb
		.map((c) =>
			Math.round(c * 255)
				.toString(16)
				.padStart(2, '0')
		)
		.join('')}`;
}
