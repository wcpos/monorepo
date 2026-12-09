import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import ts from 'typescript';

import { scanFiles, sourceFiles } from './fence.mjs';
import { readTokenSheet } from './token-sheet.mjs';

const require = createRequire(new URL('../../../apps/main/package.json', import.meta.url));
const rules = {
	'group-*': /(?:^|:)group-[^:]+:/,
	'before:/after:': /(?:^|:)(?:before|after):/,
	'motion-reduce:/motion-safe:': /(?:^|:)motion-(?:reduce|safe):/,
	'focus-visible:': /(?:^|:)focus-visible:/,
	'clamp(': /clamp\(/,
	filter: /(?:^|:)filter(?:-[^:]+)?$|\[filter:/,
	'backdrop-filter':
		/(?:^|:)backdrop-(?:filter|blur|brightness|contrast|grayscale|hue-rotate|invert|opacity|saturate|sepia)(?:-|$)|\[backdrop-filter:/,
	'mask-image': /(?:^|:)mask-(?:image|linear|radial|conic|none)(?:-|$)|\[mask-image:/,
	sticky: /(?:^|:)sticky$/,
	truncate: /(?:^|:)truncate$/,
	'whitespace-nowrap': /(?:^|:)whitespace-nowrap$/,
	'text-ellipsis': /(?:^|:)text-ellipsis$/,
	'grid/grid-cols-*': /(?:^|:)(?:grid|grid-cols-[^:]+)$/,
	'outline-focus-ring': /(?:^|:)focus(?:-visible|-within)?:outline(?:$|-(?!none$|hidden$)[^:]+$)/,
	'data-axis': /data-\[(?:theme|scale|pointer)(?:[=\]~|^$*])/,
	'arbitrary-px': /\[[^\]]*(?:\d+(?:\.\d+)?|\.\d+)px(?![a-zA-Z0-9])[^\]]*\]/,
};
// CODING_STANDARDS § Design 4: one layout boundary, `useIsPhone()`. A width-only breakpoint on a
// layout class lays a phone on its side (844 × 390) out as a tablet; type and spacing may step.
const BREAKPOINT_LAYOUT =
	/(?:^|:)(?:sm|md|lg|xl|2xl):(?:[^:]+:)*-?(?:flex|grid|hidden|block|inline|absolute|relative|inset|top|right|bottom|left|w|min-w|max-w|h|min-h|max-h|size|basis|grow|shrink|order|items|justify|self)(?:-|$)/;

// Decision 11 (2026-10-16): a pressable outside the design system is a component from
// packages/components (ListRow, Tile, NavItem, Button…), never a raw React Native one.
const RAW_PRESSABLES = new Set([
	'Pressable',
	'TouchableOpacity',
	'TouchableHighlight',
	'TouchableWithoutFeedback',
	'TouchableNativeFeedback',
]);
// CODING_STANDARDS § Design 7: never a hex colour in a component; the semantic tokens carry it.
const HEX_COLOUR = /(?<![\w&#-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/g;
// Files that legitimately carry hex: the native app config and the static HTML shell. The one
// pre-theme palette lives in the design system (`gate-screen/pre-theme-colours.ts`), exempt below.
const HEX_EXEMPT = new Set(['apps/main/app.config.ts', 'apps/main/app/+html.tsx']);
// The app trees whose screens the two rules above guard (the design system itself is exempt).
const APP_TREES = ['packages/core/src', 'apps/main/app', 'apps/main/components', 'apps/main/lib'];
// JS and TS sources, test fixtures and declarations aside (the text-ladder fence walks the same).
export const APP_WALK = {
	ext: /\.[jt]sx?$/,
	skipDirs: /^(?:__tests__|__mocks__|fixtures)$/,
	skip: /\.(?:test|spec|d)\.[jt]sx?$/,
};

export function animationTokens() {
	// The token sheet and the two imported animation-owning sheets, not a hand-maintained name list.
	const sheets = [
		readTokenSheet().css,
		...[
			require.resolve('tailwindcss/theme.css'),
			require.resolve
				.paths('tw-animate-css')
				.map((dir) => join(dir, 'tw-animate-css/dist/tw-animate.css'))
				.find(existsSync),
		].map((path) => readFileSync(path, 'utf8')),
	];
	return new Set(
		sheets.flatMap((css) => [...css.matchAll(/--animate-([\w-]+)\s*:/g)].map((m) => m[1]))
	);
}

export function scanSource(text, path, tokens = new Set()) {
	const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
	// A local-only checker resolves class constants with lexical scope (no imports or types).
	const host = ts.createCompilerHost({ noLib: true, noResolve: true });
	host.getSourceFile = (filename) => (filename === path ? source : undefined);
	const checker = ts.createProgram([path], { noLib: true, noResolve: true }, host).getTypeChecker();
	const followed = new Set();
	const sites = new Set();
	const namespaces = new Set();
	// The class rules are the packages' contract; the app rules cover every app tree.
	const classRules = !path.startsWith('apps/');
	const appRules = !path.startsWith('packages/components/');
	const report = (position, construct) => {
		const { line, character } = source.getLineAndCharacterOfPosition(position);
		sites.add(`${path}:${line + 1}:${character + 1}:${construct}`);
	};
	function classes(node) {
		const start = node.getStart(source) + 1;
		for (const match of node.text.matchAll(/\S+/g)) {
			const token = match[0];
			const position = start + match.index;
			const variants = token.split(/:(?![^\[]*\])/);
			const utility = variants.pop();
			if (BREAKPOINT_LAYOUT.test(token)) report(position, 'breakpoint-layout');
			if (!classRules) continue;
			if (/^duration-(?:\d+(?:\.\d+)?|\[.+\])$/.test(utility)) report(position, 'duration-literal');
			if (variants.includes('hover') && !variants.includes('web')) report(position, 'hover:');
			for (const [name, pattern] of Object.entries(rules))
				if (pattern.test(token)) report(position, name);
			if (utility.startsWith('animate-') && utility !== 'animate-none') {
				if (!variants.includes('web')) report(position, 'animate-*');
				else if (!tokens.has(utility.slice(8)))
					report(position, `missing-animation:${utility.slice(8)}`);
			}
		}
	}
	function hasNumber(node) {
		return ts.isNumericLiteral(node) || ts.forEachChild(node, hasNumber);
	}
	function visit(node, inClasses = false) {
		const classContext =
			inClasses ||
			(ts.isJsxAttribute(node) && /className$/i.test(node.name.getText(source))) ||
			(ts.isCallExpression(node) && /^(cn|cva)$/.test(node.expression.getText(source)));
		if (classContext && ts.isIdentifier(node)) {
			const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
			if (
				declaration &&
				ts.isVariableDeclaration(declaration) &&
				declaration.initializer &&
				!followed.has(declaration)
			) {
				followed.add(declaration);
				visit(declaration.initializer, true);
			}
		}
		if (classContext && (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node)))
			classes(node);
		if (
			appRules &&
			!HEX_EXEMPT.has(path) &&
			(ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node))
		) {
			const start = node.getStart(source) + 1;
			for (const match of node.text.matchAll(HEX_COLOUR)) report(start + match.index, 'hex-colour');
		}
		if (
			appRules &&
			ts.isImportDeclaration(node) &&
			node.moduleSpecifier.text === 'react-native' &&
			node.importClause?.namedBindings &&
			!node.importClause.isTypeOnly
		) {
			const bindings = node.importClause.namedBindings;
			if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
			else
				for (const element of bindings.elements)
					if (
						!element.isTypeOnly &&
						RAW_PRESSABLES.has((element.propertyName ?? element.name).text)
					)
						report(element.getStart(source), 'raw-pressable');
		}
		// `import * as RN from 'react-native'` then `RN.Pressable`: each use is a site, its
		// closing JSX tag aside.
		if (
			appRules &&
			ts.isPropertyAccessExpression(node) &&
			ts.isIdentifier(node.expression) &&
			namespaces.has(node.expression.text) &&
			RAW_PRESSABLES.has(node.name.text) &&
			!ts.isJsxClosingElement(node.parent)
		)
			report(node.getStart(source), 'raw-pressable');
		if (classRules && !path.endsWith('/lib/motion.ts')) {
			if (
				ts.isPropertyAssignment(node) &&
				node.name.getText(source).replace(/['"]/g, '') === 'duration' &&
				hasNumber(node.initializer)
			)
				report(node.getStart(source), 'duration-literal');
			if (
				ts.isCallExpression(node) &&
				ts.isPropertyAccessExpression(node.expression) &&
				node.expression.name.text === 'duration' &&
				node.arguments.some(hasNumber)
			)
				report(node.getStart(source), 'duration-literal');
		}
		if (
			classRules &&
			/^packages\/core\/src\/screens\/.*\/index\.tsx$/.test(path) &&
			(ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
			/^(React\.)?Suspense$/.test(node.tagName.getText(source))
		) {
			const fallback = node.attributes.properties.find(
				(prop) => ts.isJsxAttribute(prop) && prop.name.text === 'fallback'
			);
			if (!fallback || fallback.initializer?.getText(source).match(/^\{\s*null\s*\}$/))
				report(node.getStart(source), 'bare-Suspense');
		}
		ts.forEachChild(node, (child) => visit(child, classContext));
	}
	visit(source);
	return [...sites].sort();
}

export function scanRepository() {
	const tokens = animationTokens();
	return scanFiles(sourceFiles(['packages/components/src', ...APP_TREES], APP_WALK), (text, path) =>
		scanSource(text, path, tokens)
	);
}
