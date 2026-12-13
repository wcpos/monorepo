/**
 * Burn-down: every translation key is a literal `t('…')` call, because the string extractor
 * (`scripts/extract-js-strings.js`) reads no other form and a computed key drops out of the
 * catalog sent to translators. Each baselined file moves its keys into a table or switch of
 * literal calls and lowers its count; the baseline only shrinks. Regenerate it, from the repo root:
 *   node --input-type=module -e "import { countByPath } from './packages/eslint/tests/fence.mjs'; import { scanRepository } from './packages/eslint/tests/i18n-literal-scanner.mjs'; import { writeFileSync } from 'node:fs'; writeFileSync('packages/eslint/tests/i18n-literal-allowlist.json', JSON.stringify(countByPath(scanRepository()), null, '\t') + '\n');"
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { ratchetAgainstBase, ratchetErrors } from './fence.mjs';
import { CONSTRUCT, scanRepository, scanSource } from './i18n-literal-scanner.mjs';

const path = 'packages/core/src/screens/main/new-file.tsx';

test('computed translation keys match the shrinking baseline exactly', () => {
	const errors = ratchetAgainstBase({
		allowlistPath: 'packages/eslint/tests/i18n-literal-allowlist.json',
		sites: scanRepository(),
		rescan: scanSource,
		construct: CONSTRUCT,
	});
	assert.deepEqual(errors, []);
});

test('a template, a variable or a ternary key is a site; a literal is none', () => {
	for (const call of [
		't(`settings.setup_${key}`)',
		't(key)',
		't(LABELS[kind], { n })',
		"t(open ? 'reports.open' : 'register.closed')",
		'ctx.t(reasonKey, params)',
	])
		assert.deepEqual(scanSource(`const label = ${call};`, path), [`${path}:1:1:${CONSTRUCT}`]);
	for (const call of [
		"t('settings.setup_ok')",
		't("common.yes", { n })',
		't(`common.no`)',
		"open ? t('reports.open') : t('register.closed')",
		"t(\n\t'common.retry'\n)",
		'format(key)',
	])
		assert.deepEqual(scanSource(`const label = ${call};`, path), []);
});

test('a catalog key passed to any function but t is a site', () => {
	assert.deepEqual(scanSource("const a = translate('common.saved');", path), [
		`${path}:1:1:${CONSTRUCT}`,
	]);
	assert.deepEqual(scanSource("const a = logger.info('common.not_a_key_here');", path), []);
});

test('a .ts file parses as TS, so a cast does not hide the site after it', () => {
	const ts = 'packages/core/src/screens/main/new-file.ts';
	assert.deepEqual(scanSource('const a = <string>b;\nconst c = t(key);', ts), [
		`${ts}:2:1:${CONSTRUCT}`,
	]);
});

test('a new site in any file fails, and so does a grown baseline', () => {
	const live = scanSource('const label = t(`common.${value}`);', path);
	assert.match(ratchetErrors(live, {})[0], /New violation/);
	assert.match(ratchetErrors(live, { [path]: { [CONSTRUCT]: 1 } }, {})[0], /Allowlist grew/);
});
