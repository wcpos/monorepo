import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import ts from 'typescript';

import { ROOT, scanFiles, sourceFiles } from './fence.mjs';

// `scripts/extract-js-strings.js` reads a key only from `t('literal')` (or `ctx.t('literal')`).
// A key built from a template or passed through a variable is invisible to it and drops out
// of the catalog sent to translators. A site is any `t(…)` / `….t(…)` call whose first
// argument is not a plain string literal; the fix is a table or switch of literal calls.
const TREES = ['apps/main', 'packages'];
// Sources only: no build output, native project, test tree or dot-dir.
const WALK = {
	ext: /\.[jt]sx?$/,
	skipDirs:
		/^(?:node_modules|dist|build|web-build|public|ios|android|__tests__|__mocks__|fixtures|tests?|\..*)$/,
	skip: /\.(?:test|spec|d)\.[jt]sx?$/,
};
export const CONSTRUCT = 'i18n-computed-key';
// A catalog key handed to any other function (`translate('common.x')`) is invisible too.
const CATALOG = new Set(
	Object.keys(
		JSON.parse(
			readFileSync(
				join(ROOT, 'packages/core/src/contexts/translations/locales/en/core.json'),
				'utf8'
			)
		)
	).map((key) => key.replace(/_(?:zero|one|two|few|many|other)$/, ''))
);

export function scanSource(text, path) {
	// A `.ts` file parses as TS: read as TSX, an angle-bracket cast swallows the code after it.
	const kind = /\.[jt]s$/.test(path) ? ts.ScriptKind.TS : ts.ScriptKind.TSX;
	const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
	const sites = [];
	function visit(node) {
		if (ts.isCallExpression(node)) {
			const callee = node.expression;
			const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
			const key = node.arguments[0];
			const literal = key && (ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key));
			const isT = ts.isIdentifier(name) && name.text === 't';
			if (key && (isT ? !literal : literal && CATALOG.has(key.text))) {
				const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
				sites.push(`${path}:${line + 1}:1:${CONSTRUCT}`);
			}
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
	return sites.sort();
}

export function scanRepository() {
	return scanFiles(sourceFiles(TREES, WALK), scanSource);
}
