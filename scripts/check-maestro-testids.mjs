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

// The source with comments blanked and each string literal replaced by `"<n>"`, where
// strings[n] is its value (null for a template that interpolates), so brackets, `>` and
// braces inside either are never read as code.
function tokenise(src) {
	const strings = [];
	let code = '';
	for (let i = 0; i < src.length; i++) {
		const c = src[i];
		if (c === '"' || c === "'" || c === '`') {
			let j = i + 1;
			while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
			const body = src.slice(i + 1, j);
			strings.push(c === '`' && body.includes('${') ? null : body);
			code += `"${strings.length - 1}"`;
			i = j;
		} else if (src.startsWith('//', i) || src.startsWith('/*', i)) {
			const end = src[i + 1] === '/' ? '\n' : '*/';
			const close = src.indexOf(end, i + 2);
			i = close === -1 ? src.length : close + end.length - 1;
			code += ' ';
		} else code += c;
	}
	return { code, strings };
}

// Index of the first `end` at bracket depth 0 from `from` in tokenised code (or its length).
function closing(code, from, end) {
	let depth = 0;
	for (let i = from; i < code.length; i++) {
		if (depth === 0 && code[i] === end) return i;
		if ('{[('.includes(code[i])) depth++;
		else if ('}])'.includes(code[i])) depth--;
	}
	return code.length;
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
		// FormSegmentedControl (components/src/form/segmented-control.tsx) draws each segment as
		// `${testID}-${value}` unless the segment names its own testID. Derived only from a literal
		// testID prop and an inline `segments={[…]}` of literal values; anything else stays unseen.
		for (const m of text.matchAll(/<FormSegmentedControl\b/g)) {
			// An element inside a comment is not rendered.
			const line = text.slice(text.lastIndexOf('\n', m.index) + 1, m.index);
			const before = text.slice(0, m.index);
			if (line.includes('//') || before.lastIndexOf('/*') > before.lastIndexOf('*/')) continue;
			// Tokenised from the tag on: only the element's own source has to be code.
			const { code, strings } = tokenise(text.slice(m.index));
			// A literal is a whole prop or property value that is exactly one string token.
			const literal = (pattern, source) => strings[pattern.exec(source)?.[1]];
			const element = code.slice(0, closing(code, m[0].length, '>'));
			const base =
				literal(/\stestID\s*=\s*"(\d+)"/, element) ??
				literal(/\stestID\s*=\s*\{\s*"(\d+)"\s*\}/, element);
			const start = element.indexOf('segments={[');
			if (!base || start === -1) continue;
			const segments = element.slice(start + 11, closing(element, start + 11, ']'));
			for (let i = segments.indexOf('{'); i !== -1; i = segments.indexOf('{', i + 1)) {
				const end = closing(segments, i + 1, '}');
				const segment = segments.slice(i, end + 1);
				const value = literal(/\bvalue:\s*"(\d+)"\s*[,}]/, segment);
				if (value && !/\btestID\s*:/.test(segment)) literals.add(`${base}-${value}`);
				i = end;
			}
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

// 3. Match: exact literal, or dynamic-tail flow id / template prefix overlap.
export function missingTestIds(flowId, literals, prefixes) {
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
