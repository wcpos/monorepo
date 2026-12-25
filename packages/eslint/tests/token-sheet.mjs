/**
 * The one reader of the token sheet (`apps/main/global.css`) for the tests that check its values.
 * It lives here so those tests run in the Lint job, which every non-docs PR plans, including one
 * that changes only `global.css` (`scripts/ci-plan.mjs`).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT } from './fence.mjs';

export function readTokenSheet(path = 'apps/main/global.css') {
	const css = readFileSync(join(ROOT, path), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
	/** Every `@variant <name> { … }` block, in sheet order. */
	const themes = [...css.matchAll(/@variant\s+([\w-]+)\s*\{([^{}]*)\}/g)].map(([, name, body]) => ({
		name,
		body,
	}));
	/** A token's value in one theme, following `var(--x)` until it reaches a literal. */
	function token(theme, name) {
		const body = themes.find((t) => t.name === theme)?.body;
		if (body === undefined) throw new Error(`Missing ${theme} theme`);
		const value = new RegExp(`(?<![\\w-])${name}\\s*:\\s*([^;]+);`).exec(body)?.[1].trim();
		if (value === undefined) throw new Error(`${theme}: ${name} is not declared`);
		const alias = /^var\((--[\w-]+)\)$/.exec(value)?.[1];
		return alias ? token(theme, alias) : value;
	}
	return { css, themes, token };
}
