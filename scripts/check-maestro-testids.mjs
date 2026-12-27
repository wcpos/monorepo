#!/usr/bin/env node
/**
 * Maestro testID drift lint (native E2E spec, wayfinder #688 / decision #694).
 *
 * Every `id:` referenced in apps/main/.maestro/{flows,subflows}/ must exist as
 * a testID in application source, so YAML flows can't silently drift from the app.
 * Dynamic ids are supported on both sides:
 *   - flow ids may end in a regex tail (e.g. "store-option-.*") — matched by prefix
 *   - source testIDs may be template literals (e.g. `open-order-tab-${id}`) — matched by prefix
 */
import fs from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

const isMain = process.argv[1] === new URL(import.meta.url).pathname;
const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const maestroDir = path.join(repoRoot, 'apps/main/.maestro');
const maestroFlowDirs = ['flows', 'subflows'].map((dir) => path.join(maestroDir, dir));
const sourceDirs = ['packages/core/src', 'packages/components/src', 'apps/main/app'].map((p) =>
	path.join(repoRoot, p)
);

// E2E-build-only UI is deliberately kept outside production source.
sourceDirs.push(path.join(repoRoot, 'packages/core/e2e'));

function walk(dir, exts, files = []) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) walk(full, exts, files);
		else if (exts.some((e) => entry.name.endsWith(e))) files.push(full);
	}
	return files;
}

// FormSegmentedControl (components/src/form/segmented-control.tsx) draws each segment as
// `${testID}-${value}` unless the segment names its own testID. Read from the parsed source,
// only for a literal testID and an inline array of object literals with literal values;
// anything else stays unseen.
function formSegmentIds(file, text) {
	const ids = [];
	const literal = (node) =>
		node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
			? node.text
			: undefined;
	const visit = (node) => {
		if (
			(ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
			node.tagName.getText() === 'FormSegmentedControl'
		) {
			const attribute = (name) =>
				node.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText() === name)
					?.initializer;
			const unwrap = (init) => (init && ts.isJsxExpression(init) ? init.expression : init);
			const base = literal(unwrap(attribute('testID')));
			const segments = unwrap(attribute('segments'));
			if (base && segments && ts.isArrayLiteralExpression(segments)) {
				for (const segment of segments.elements) {
					if (!ts.isObjectLiteralExpression(segment)) continue;
					const property = (name) => segment.properties.find((p) => p.name?.getText() === name);
					const value = property('value');
					const own = property('testID');
					const id =
						value && ts.isPropertyAssignment(value) ? literal(value.initializer) : undefined;
					if (id && !own) ids.push(`${base}-${id}`);
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
	return ids;
}

// Every Keypad draws all ten digits. Decimal, backspace and other keys depend on
// the caller, so leave them out.
function keypadDigitIds(file, text) {
	const ids = [];
	const visit = (node) => {
		if (
			(ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
			node.tagName.getText() === 'Keypad'
		) {
			const init = node.attributes.properties.find(
				(a) => ts.isJsxAttribute(a) && a.name.getText() === 'testID'
			)?.initializer;
			const base = init && ts.isJsxExpression(init) ? init.expression : init;
			if (base && ts.isStringLiteralLike(base)) {
				for (let digit = 0; digit < 10; digit++) ids.push(`${base.text}-key-${digit}`);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
	return ids;
}

// 1. Collect ids referenced by flows.
// A quoted value may itself contain quotes when the id interpolates a Maestro
// expression (e.g. "tile-${typeof VAR === 'undefined' ? '.*' : VAR}"), so the
// quoted forms are matched to the END of the line rather than to the first inner
// quote — otherwise such an id silently drops out of the lint. Everything from
// the first `${` is runtime-substituted, so only the static prefix is checkable.
// An id that is ENTIRELY one variable (`id: "${READY_ID}"`) has no static
// prefix to check; its values are the variable's assignments — the subflow's
// own `env:` default and every caller's `runFlow: env:` override — so those
// are what the lint checks (subflows/relaunch-app.yml, flow 09).
const flowIds = new Set();
const envAssignments = new Map();
const flowTexts = [];
for (const dir of isMain ? maestroFlowDirs : []) {
	for (const file of walk(dir, ['.yml', '.yaml'])) {
		const text = fs.readFileSync(file, 'utf8');
		flowTexts.push(text);
		for (const match of text.matchAll(/^\s+([A-Z][A-Z0-9_]*):\s*"?([A-Za-z0-9_.-]+)"?\s*$/gm)) {
			if (!envAssignments.has(match[1])) envAssignments.set(match[1], new Set());
			envAssignments.get(match[1]).add(match[2]);
		}
	}
}
for (const text of flowTexts) {
	for (const match of text.matchAll(/^\s*id:\s*(?:"(.*)"|'(.*)'|([^"'\n]+?))\s*$/gm)) {
		const raw = (match[1] ?? match[2] ?? match[3]).trim();
		const whole = /^\${([A-Z][A-Z0-9_]*)}$/.exec(raw);
		if (whole) {
			const values = envAssignments.get(whole[1]);
			if (!values || values.size === 0) flowIds.add(raw);
			else for (const value of values) flowIds.add(value);
			continue;
		}
		const interpolation = raw.indexOf('${');
		flowIds.add(interpolation === -1 ? raw : raw.slice(0, interpolation));
	}
}

// 2. Collect testIDs defined in source: literals and template-literal prefixes.
const literals = new Set();
const prefixes = new Set();
for (const dir of isMain ? sourceDirs : []) {
	for (const file of walk(dir, ['.tsx', '.ts'])) {
		if (file.endsWith('.web.tsx') || file.endsWith('.web.ts')) continue;
		// Test-only literals must not satisfy the lint — a removed production
		// testID would otherwise stay "present" via its unit test.
		if (/\.(test|spec)\.[jt]sx?$/.test(file) || file.includes('__tests__')) continue;
		const text = fs.readFileSync(file, 'utf8');
		// Any *TestID prop (testID, removeTestID, screenTestID, …), string literal value.
		for (const m of text.matchAll(/\w*[tT]estID\s*[=:]\s*\{?\s*["']([^"']+)["']/g)) {
			literals.add(m[1]);
		}
		// Ternary results only, bounded to this JSX expression on this line.
		for (const m of text.matchAll(/\w*[tT]estID\s*=\s*\{[^}\n]*?\?([^}\n]*)\}/g)) {
			for (const value of m[1].matchAll(/["']([^"']+)["']/g)) literals.add(value[1]);
		}
		// A ternary assigned to a *TestID variable (`const testID: string = drill ? 'a' : 'b';`,
		// then `testID={testID}`): its results only, bounded to the statement on this line. The
		// arms start at the conditional `?`, never at optional chaining (`?.`) or `??` in the
		// condition, whose literals are not testIDs.
		for (const m of text.matchAll(
			/\b(?:const|let)\s+\w*[tT]estID\s*(?::[^=;\n]+)?=\s*([^;\n]*)/g
		)) {
			const conditional = /(?<!\?)\?(?![.?])/.exec(m[1]);
			if (!conditional) continue;
			// An arm counts only when it IS a literal (after `?` or `:`, before `:` or the end),
			// never a string nested in a call such as `makeID('suffix')`.
			const arms = m[1].slice(conditional.index);
			// A parenthesised arm, `? ('a') :`, is still the literal; a template arm adds its
			// static prefix (or the whole template when it interpolates nothing).
			for (const value of arms.matchAll(
				/[?:]\s*\(?\s*(?:["']([^"']+)["']|`([^`]*)`)\s*\)?\s*(?=:|$|[;)\]}])/g
			)) {
				if (value[1] !== undefined) literals.add(value[1]);
				else {
					const dynamicStart = value[2].indexOf('${');
					if (dynamicStart === -1) literals.add(value[2]);
					else if (dynamicStart > 0) prefixes.add(value[2].slice(0, dynamicStart));
				}
			}
		}
		if (text.includes('FormSegmentedControl')) {
			for (const id of formSegmentIds(file, text)) literals.add(id);
		}
		if (text.includes('<Keypad')) {
			for (const id of keypadDigitIds(file, text)) literals.add(id);
		}
		// Template-literal values, including inside short expressions (ternaries).
		for (const m of text.matchAll(/\w*[tT]estID\s*[=:][^`\n]{0,80}`([^`]+)`/g)) {
			const template = m[1];
			const dynamicStart = template.indexOf('${');
			if (dynamicStart > 0) prefixes.add(template.slice(0, dynamicStart));
			else if (dynamicStart === -1) literals.add(template);
		}
	}
}

// Keys of the iOS system keyboard, not app testIDs.
const iosKeyboardIds = new Set(['Return']);

// 3. Match: exact literal, or dynamic-tail flow id / template prefix overlap.
export function missingTestIds(flowId, literals, prefixes) {
	if (iosKeyboardIds.has(flowId)) return [];
	if (/^\([^.*+?^${}()|[\]\\]+(?:\|[^.*+?^${}()|[\]\\]+)+\)$/.test(flowId)) {
		return flowId
			.slice(1, -1)
			.split('|')
			.flatMap((id) => missingTestIds(id, literals, prefixes));
	}
	const regexTail = flowId.match(/^(.*?)(\.\*|\[|\(|\\d)/); // id ends in a regex construct
	const wanted = regexTail ? regexTail[1] : flowId;
	const ok =
		literals.has(wanted) ||
		(regexTail
			? [...literals, ...prefixes].some((s) => s.startsWith(wanted))
			: [...prefixes].some((p) => wanted.startsWith(p)));
	return ok ? [] : [flowId];
}

const missing = [...flowIds].flatMap((id) => missingTestIds(id, literals, prefixes));
if (isMain && missing.length) {
	console.error('✖ Maestro flows reference testIDs missing from source:');
	for (const id of missing.sort()) console.error(`  - ${id}`);
	process.exit(1);
}
if (isMain) console.log(`✔ All ${flowIds.size} Maestro-referenced testIDs exist in source.`);
