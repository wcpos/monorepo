import { describe, expect, it } from 'vitest';

import { readServerSentence, readWpFatalDetail } from './serverSentence';

describe('readServerSentence', () => {
	it('prefers the fatal detail only on a 5xx', () => {
		const body = {
			code: 'rest_invalid_param',
			message: '<p>Invalid parameter(s): email</p>',
			data: { error: { message: 'Out of memory' }, params: { email: 'Invalid email address.' } },
		};
		expect(readServerSentence(body, 500)).toBe('Out of memory');
		expect(readServerSentence(body, 400)).toBe('email: Invalid email address.');
	});

	it('returns undefined for a non-string message, as before', () => {
		expect(readServerSentence({ code: 'x', message: 42 }, 400)).toBeUndefined();
		expect(
			readServerSentence({ code: 'x', message: { text: 'Coupon &quot;x&quot;' } }, 400)
		).toBeUndefined();
	});

	it('returns undefined for a null, string or array body', () => {
		for (const body of [
			null,
			undefined,
			'error',
			5,
			true,
			[],
			Object.assign([], { message: 'Not a body' }),
		]) {
			expect(readServerSentence(body, 500)).toBeUndefined();
		}
	});

	it('keeps the message when params carry no string reasons', () => {
		expect(
			readServerSentence(
				{
					code: 'rest_invalid_param',
					message: '<p>Invalid parameter(s): email</p>',
					data: { params: { email: 123, billing: null } },
				},
				400
			)
		).toBe('Invalid parameter(s): email');
	});

	it('passes a status of null or undefined as "not a fatal"', () => {
		const body = { message: 'Validation error', data: { error: { message: 'Diagnostic' } } };
		expect(readServerSentence(body, null)).toBe('Validation error');
		expect(readServerSentence(body, undefined)).toBe('Validation error');
	});

	it('keeps a lone `<` as text and stays linear on a run of them', () => {
		const run = '<'.repeat(5_000);
		expect(
			readServerSentence({ code: 'x', message: `Stock <b>fell</b> below 3 ${run}` }, 500)
		).toBe(`Stock fell below 3 ${run}`);
	});

	it('stays linear on a long run of unclosed tag openers', () => {
		const run = '<a'.repeat(100_000);
		const started = Date.now();
		expect(readServerSentence({ code: 'x', message: `${run}>` }, 500)).toEqual(
			expect.stringContaining('<a<a<a')
		);
		expect(Date.now() - started).toBeLessThan(2_000);
	});

	it('keeps comparison operators as text — only tag syntax opens a tag', () => {
		expect(
			readServerSentence(
				{ code: 'x', message: 'Expected x < 5 and y > 2 in <b>wpdb</b> <!-- note -->' },
				500
			)
		).toBe('Expected x < 5 and y > 2 in wpdb');
		expect(
			readServerSentence({ code: 'x', message: 'Expected x<y and z>2 in <b>wpdb</b>' }, 500)
		).toBe('Expected x<y and z>2 in wpdb');
		expect(
			readServerSentence({ code: 'x', message: 'Expected x<a and z>2 in <b>wpdb</b>' }, 500)
		).toBe('Expected x<a and z>2 in wpdb');
	});

	it('decodes the HTML entities WooCommerce escapes its REST messages with', () => {
		const coupon = {
			code: 'woocommerce_rest_invalid_coupon',
			message: 'Coupon &quot;x&quot; has expired.',
		};
		expect(readServerSentence(coupon, 400)).toBe('Coupon "x" has expired.');
		expect(
			readServerSentence(
				{ code: 'x', message: 'Fish &amp; Chips isn&#8217;t &#x201C;in stock&#x201D;' },
				400
			)
		).toBe('Fish & Chips isn’t “in stock”');
		expect(readServerSentence({ code: 'x', message: 'It&#039;s &#39;gone&#39;' }, 400)).toBe(
			"It's 'gone'"
		);
	});

	it('keeps an escaped tag as text and decodes once', () => {
		expect(readServerSentence({ code: 'x', message: 'Use &lt;b&gt; for bold' }, 400)).toBe(
			'Use <b> for bold'
		);
		expect(readServerSentence({ code: 'x', message: 'Literal &amp;quot; stays' }, 400)).toBe(
			'Literal &quot; stays'
		);
		expect(readServerSentence({ code: 'x', message: 'Bad &#99999999; &nbsp; kept' }, 400)).toBe(
			'Bad &#99999999; &nbsp; kept'
		);
	});

	it('decodes the invalid-param reasons and the fatal line', () => {
		expect(
			readServerSentence(
				{
					code: 'rest_invalid_param',
					message: 'Invalid parameter(s): email',
					data: { params: { email: '&quot;a@b&quot; is not valid.' } },
				},
				400
			)
		).toBe('email: "a@b" is not valid.');
		expect(readWpFatalDetail({ error: { message: 'Can&#039;t connect' } })).toBe("Can't connect");
	});

	it('keeps the location within the ledger’s 200-character cap: first line only, budgeted, host path dropped', () => {
		const detail = readWpFatalDetail({
			error: {
				message: `Uncaught Exception: ${'x'.repeat(300)}\nStack trace:\n#0 boom()`,
				file: '/home/u1/domains/shop.example/public_html/wp-content/plugins/acme/includes/class-acme-sync.php',
				line: 412,
			},
		});

		expect(detail).toMatch(
			/^Uncaught Exception: x+… in wp-content\/plugins\/acme\/includes\/class-acme-sync\.php:412$/
		);
		expect(detail!.length).toBeLessThanOrEqual(200);
		expect(detail).not.toContain('Stack trace');
		expect(
			readWpFatalDetail({ error: { message: 'Boom', file: '/opt/app/boot.php', line: 3 } })
		).toBe('Boom in boot.php:3');
	});

	it('drops a long plugin path to its file name so the line number still fits under the cap', () => {
		const detail = readWpFatalDetail({
			error: {
				message: `Uncaught Exception: ${'x'.repeat(300)}`,
				file: `/home/u1/public_html/wp-content/plugins/${'very-long-vendor-segment/'.repeat(8)}class-acme-sync.php`,
				line: 412,
			},
		});

		expect(detail).toMatch(/^Uncaught Exception: x+… in class-acme-sync\.php:412$/);
		expect(detail!.length).toBeLessThanOrEqual(200);
	});

	it('reads a Windows host path and bounds an absurd file name, keeping the line number', () => {
		const read = (file: string) =>
			readWpFatalDetail({ error: { message: 'Boom', file, line: 7 } })!;

		expect(read('C:\\inetpub\\wwwroot\\wp-includes\\class-wpdb.php')).toBe(
			'Boom in wp-includes/class-wpdb.php:7'
		);
		expect(read('C:\\inetpub\\wwwroot\\boot.php')).toBe('Boom in boot.php:7');
		const silly = read(`/srv/${'f'.repeat(400)}.php`);
		expect(silly).toMatch(/^Boom in …f+\.php:7$/);
		expect(silly.length).toBeLessThanOrEqual(200);
	});

	it('reads the detail without a file as the bare message, and ignores an empty one', () => {
		expect(readWpFatalDetail({ error: { message: 'Out of memory' } })).toBe('Out of memory');
		expect(
			readWpFatalDetail({ error: { message: '   ', file: 'x.php', line: 1 } })
		).toBeUndefined();
		expect(readWpFatalDetail({ error: 'a string, as some plugins send' })).toBeUndefined();
		expect(readWpFatalDetail(null)).toBeUndefined();
	});
});
