const ansi = '\x1b\\[[0-9;]*m';
const colors = new RegExp(ansi, 'g');
const query = new RegExp(
	String.raw`\?(?:[\w.~%[\]+-]|${ansi})+=(?:[^\s"'\x60<>)\\]|\\(?!["']))*`,
	'g'
);
const header = new RegExp(
	String.raw`^((?:[ \t+-]|${ansi})*(?:authorization|cookie|set-cookie|x-wp-nonce):).*`,
	'gim'
);
const field =
	/((?:^|[{,\s])["']?(?:authorization|cookie|set-cookie|x-wp-nonce|access_token|refresh_token|order_key)["']?\s*:\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi;

/** Keep the request path without its query, including on plain-permalink stores. */
export function requestPath(url: string | URL): string {
	try {
		if (typeof url === 'string' && /^[^/?]*\s/.test(url)) return withoutQueries(url);
		const parsed = typeof url === 'string' ? new URL(url, 'https://store.example') : url;
		return parsed.searchParams.get('rest_route')?.split(/[?&]/, 1)[0] ?? parsed.pathname;
	} catch {
		return withoutQueries(String(url));
	}
}

export function withoutQueries(text: string): string {
	return text
		.replace(query, (match) => {
			const route = match.replace(colors, '').match(/(?:^\?|&)rest_route=([^?&]*)/);
			return route ? `?rest_route=${route[1]}` : '';
		})
		.replace(header, '$1 [withheld]')
		.replace(field, (_, key, value) => `${key}${value[0]}[withheld]${value[0]}`)
		.replace(/((?:Bearer|Basic)(?:\s+|%20))[a-z0-9._~+/=-]{16,}/gi, '$1[withheld]')
		.replace(/eyJ[\w-]{10,}(?:\.[\w-]+){0,2}/g, '[withheld]');
}

export function errorText(error: unknown): string {
	try {
		return withoutQueries(error instanceof Error ? error.message : String(error));
	} catch {
		return '';
	}
}

export function errorStack(error: unknown): string {
	try {
		return withoutQueries(error instanceof Error ? (error.stack ?? error.message) : String(error));
	} catch {
		return '';
	}
}
