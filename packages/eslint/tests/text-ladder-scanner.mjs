import ts from 'typescript';

import { scanFiles, sourceFiles } from './fence.mjs';
import { APP_WALK } from './uniwind-scanner.mjs';

// The type ladder is `Text`'s `variant` axis (`packages/components/src/text/ladder.ts`). A `Text`
// whose classes restate one of these ranks is a site: one site per `className`. A combination
// counts only when all its classes sit in ONE string literal or ONE local constant (followed):
// a control's own label size with a conditional weight in another `cn()` branch (a chip's `sm`,
// a segment's selected weight) is the control's design, not the ladder.
const LADDER_LITERALS = [
	['text-muted-foreground', 'text-xs'], // variant="help"
	['text-muted-foreground', 'text-sm'], // variant="key"
	['text-sm', 'font-medium'], // variant="subheading": the legacy 13 that migrates to it
	['text-base', 'font-medium'], // variant="subheading": the rank itself restated
	['text-xs', 'uppercase'], // variant="caption"
];
const TREES = [
	'packages/components/src',
	'packages/core/src',
	'apps/main/app',
	'apps/main/components',
	'apps/main/lib',
];
export const CONSTRUCT = 'text-ladder-literal';

export function scanSource(text, path) {
	const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
	// A local-only checker resolves class constants with lexical scope (no imports or types).
	const host = ts.createCompilerHost({ noLib: true, noResolve: true });
	host.getSourceFile = (filename) => (filename === path ? source : undefined);
	const checker = ts.createProgram([path], { noLib: true, noResolve: true }, host).getTypeChecker();
	const sites = [];
	// Every class in a constant's initializer, its nested constants included: one unit.
	function constantTokens(node, tokens, seen) {
		if (ts.isIdentifier(node)) {
			const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
			if (
				declaration &&
				ts.isVariableDeclaration(declaration) &&
				declaration.initializer &&
				!seen.has(declaration)
			)
				constantTokens(declaration.initializer, tokens, seen.add(declaration));
		}
		if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node))
			for (const token of node.text.split(/\s+/)) tokens.add(token);
		// A truthy callback result stops `forEachChild`, so the walk returns nothing.
		ts.forEachChild(node, (child) => void constantTokens(child, tokens, seen));
		return tokens;
	}
	// The attribute's units: each string literal on its own, each followed constant as a whole.
	function classUnits(node, units) {
		if (ts.isIdentifier(node)) {
			const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
			if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer)
				units.push(constantTokens(declaration.initializer, new Set(), new Set([declaration])));
		}
		if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node))
			units.push(new Set(node.text.split(/\s+/)));
		ts.forEachChild(node, (child) => void classUnits(child, units));
		return units;
	}
	function visit(node) {
		if (
			ts.isJsxAttribute(node) &&
			node.name.getText(source) === 'className' &&
			node.initializer &&
			node.parent.parent.tagName.getText(source) === 'Text'
		) {
			const units = classUnits(node.initializer, []);
			const restates = (tokens) =>
				LADDER_LITERALS.some((combo) => combo.every((name) => tokens.has(name)));
			if (units.some(restates)) {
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
	return scanFiles(sourceFiles(TREES, APP_WALK), scanSource);
}
