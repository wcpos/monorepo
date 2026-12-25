import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { errorStack, errorText, requestPath, withoutQueries } from './request-text';
import RequestTextReporter from './request-text-reporter';
import { expect, test } from './test';

import type { TestCase, TestResult, TestStep } from '@playwright/test/reporter';

test('requestPath returns the request path without its query', () => {
	expect(requestPath('https://store.example/wp-json/wcpos/v2/orders?page=2')).toBe(
		'/wp-json/wcpos/v2/orders'
	);
	expect(requestPath('https://store.example/?rest_route=/wcpos/v2/orders&page=2')).toBe(
		'/wcpos/v2/orders'
	);
	expect(requestPath(new URL('https://store.example/items?size=2'))).toBe('/items');
	expect(requestPath('orders/3?view=full')).toBe('/orders/3');
	expect(requestPath('/?rest_route=%2Forders%3Fpage%3D2')).toBe('/orders');
	expect(requestPath('/?rest_route=%2Fitems%26size%3D2')).toBe('/items');
	expect(requestPath('not an address?x=1')).toBe('not an address');
	expect(requestPath('https://[bad/path?x=1')).toBe('https://[bad/path');
});

test('removes queries from absolute, scheme-less and relative addresses', () => {
	expect(withoutQueries('GET https://store.example/items?size=2')).toBe(
		'GET https://store.example/items'
	);
	expect(withoutQueries('127.0.0.1:8081/x?a=b')).toBe('127.0.0.1:8081/x');
	expect(withoutQueries('orders?f.1_~%20[]+-=x')).toBe('orders');
	expect(withoutQueries('?a=b')).toBe('');
	expect(withoutQueries('(/a?x=y) and </b?page=1>')).toBe('(/a) and </b>');
	expect(withoutQueries('`/a?x=1` "/b?y=2" \'/c?z=3\'')).toBe('`/a` "/b" \'/c\'');
});

test('keeps only the plain-permalink route between two credentials', () => {
	expect(
		withoutQueries(
			'/?authorization=first&rest_route=/wcpos/v2/site&access_token=last timeout of 5s'
		)
	).toBe('/?rest_route=/wcpos/v2/site timeout of 5s');
	expect(withoutQueries('/?rest_route=/orders?x=1&page=2')).toBe('/?rest_route=/orders');
});

test('removes queries with ANSI codes in the key and value', () => {
	expect(withoutQueries('/items?pa\x1b[31mge\x1b[0m=1&size=\x1b[32m2\x1b[0m done')).toBe(
		'/items done'
	);
});

test('keeps escaped JSON quotes and removes escaped slashes in the query', () => {
	expect(withoutQueries(String.raw`{\"url\":\"/items?a=one\/two&b=3\"}`)).toBe(
		String.raw`{\"url\":\"/items\"}`
	);
});

test('leaves questions and regular expressions unchanged', () => {
	const text = 'why? because (?:a|b) (?=x)';
	expect(withoutQueries(text)).toBe(text);
});

test('withholds header values and keeps prefixes and the next line', () => {
	const text =
		'    - Authorization: example\n\tcookie: abc\n\x1b[31m+ Set-Cookie: xyz\x1b[0m\nX-WP-Nonce: 123\nnext';
	expect(withoutQueries(text)).toBe(
		'    - Authorization: [withheld]\n\tcookie: [withheld]\n\x1b[31m+ Set-Cookie: [withheld]\nX-WP-Nonce: [withheld]\nnext'
	);
});

test('withholds quoted field values and keeps the remaining JSON fields', () => {
	const input = JSON.stringify({
		Authorization: 'quoted "value"',
		cookie: 'a',
		'set-cookie': 'b',
		'x-wp-nonce': 'c',
		access_token: 'd',
		refresh_token: 'e',
		order_key: 'f',
		order_id: 31,
		label: 'kept',
	});
	expect(JSON.parse(withoutQueries(input))).toEqual({
		Authorization: '[withheld]',
		cookie: '[withheld]',
		'set-cookie': '[withheld]',
		'x-wp-nonce': '[withheld]',
		access_token: '[withheld]',
		refresh_token: '[withheld]',
		order_key: '[withheld]',
		order_id: 31,
		label: 'kept',
	});
	expect(withoutQueries("{cookie: 'a', 'order_key': \"b\"}")).toBe(
		"{cookie: '[withheld]', 'order_key': \"[withheld]\"}"
	);
});

test('withholds Bearer, Basic and JWT credentials in ordinary text', () => {
	const value = 'abcdefghij._~+/=-';
	const jwt = ['eyJ' + 'madeup' + 'first', 'second', 'third'].join('.');
	expect(withoutQueries(`sent Bearer ${value} or Basic ${value}`)).toBe(
		'sent Bearer [withheld] or Basic [withheld]'
	);
	expect(withoutQueries(`Bearer%20${value}`)).toBe('Bearer%20[withheld]');
	expect(withoutQueries(`received ${jwt} here`)).toBe('received [withheld] here');
	expect(withoutQueries('Basic information')).toBe('Basic information');
});

test('rewriting twice gives the same text as once', () => {
	const once = withoutQueries('/?rest_route=/orders&x=1\n- Cookie: a\n{"order_key":"b"}');
	expect(once).toBe('/?rest_route=/orders\n- Cookie: [withheld]\n{"order_key":"[withheld]"}');
	expect(withoutQueries(once)).toBe(once);
});

test('errorText and errorStack use the message or stack without queries', () => {
	const error = new Error('GET /items?page=1');
	error.stack = 'at (/orders?x=y)';
	expect(errorText(error)).toBe('GET /items');
	expect(errorStack(error)).toBe('at (/orders)');
	error.stack = undefined;
	expect(errorStack(error)).toBe('GET /items');
	expect(errorText('GET /items?page=1')).toBe('GET /items');
	expect(errorStack('GET /items?page=1')).toBe('GET /items');
	expect(errorText(undefined)).toBe('undefined');
	expect(errorStack(undefined)).toBe('undefined');
});

test('the reporter rewrites step, result and test text in place', () => {
	const reporter = new RequestTextReporter();
	expect(reporter.printsToStdio()).toBe(false);
	const url = '/orders?page=1';
	const nested = { url };
	const params = { url, items: [nested, url, 2, null] };
	const cause = { message: url };
	const error = { message: url, stack: url, value: url, snippet: url, cause };
	const annotation = { type: 'note', description: url };
	const step = {
		title: `GET ${url}`,
		subtitle: `store.example${url}`,
		params,
		error,
		annotations: [annotation],
	} as Partial<TestStep> as TestStep;
	const testNote = { ...annotation };
	const resultNote = { ...annotation };
	const first = { message: url };
	const another = { message: url };
	const testCase = { annotations: [testNote] } as TestCase;
	const result = {
		errors: [another],
		error: first,
		annotations: [resultNote],
		attachments: [],
	} as Partial<TestResult> as TestResult;

	reporter.onStepBegin(testCase, result, step);
	expect(step.title).toBe('GET /orders');
	expect(step.subtitle).toBe('store.example/orders');
	expect(step.params).toBe(params);
	expect(params.items[0]).toBe(nested);
	expect(params).toEqual({ url: '/orders', items: [{ url: '/orders' }, '/orders', 2, null] });

	reporter.onStepEnd(testCase, result, step);
	expect(step.error).toBe(error);
	expect(error.cause).toBe(cause);
	expect(error).toEqual({
		message: '/orders',
		stack: '/orders',
		value: '/orders',
		snippet: '/orders',
		cause: { message: '/orders' },
	});
	expect(step.annotations[0]).toBe(annotation);
	expect(annotation).toEqual({ type: 'note', description: '/orders' });

	reporter.onTestEnd(testCase, result);
	expect(result.errors[0]).toBe(another);
	expect(result.error).toBe(first);
	expect(first.message).toBe('/orders');
	expect(another.message).toBe('/orders');
	expect(testCase.annotations[0]).toBe(testNote);
	expect(result.annotations[0]).toBe(resultNote);
	expect(testNote.description).toBe('/orders');
	expect(resultNote.description).toBe('/orders');

	const globalError = { message: url };
	reporter.onError(globalError);
	expect(globalError.message).toBe('/orders');
});

test('the reporter rewrites text bodies and markdown files once and leaves binary and CSV alone', () => {
	const reporter = new RequestTextReporter();
	const testInfo = test.info();
	const markdown = testInfo.outputPath('error-context.md');
	const csv = testInfo.outputPath('requests.csv');
	const url = '/items?size=1';
	writeFileSync(markdown, url);
	writeFileSync(csv, url);
	const json = {
		name: 'data',
		contentType: 'application/json',
		body: Buffer.from(JSON.stringify({ url })),
	};
	const bytes = Buffer.from(url);
	const binary = { name: 'image', contentType: 'image/png', body: bytes };
	const files = [
		{ name: 'error-context', contentType: 'text/markdown', path: markdown },
		{ name: 'requests', contentType: 'text/csv', path: csv },
	];
	const result = {
		errors: [],
		annotations: [],
		attachments: [json, binary, ...files],
	} as Partial<TestResult> as TestResult;
	const testCase = { annotations: [] } as Partial<TestCase> as TestCase;
	reporter.onStepEnd(testCase, result, { annotations: [] } as Partial<TestStep> as TestStep);
	expect(result.attachments[0]).toBe(json);
	expect(json.body.toString()).toBe('{"url":"/items"}');
	expect(result.attachments[1]).toBe(binary);
	expect(binary.body).toBe(bytes);
	expect(binary.body.toString()).toBe(url);
	expect(readFileSync(markdown, 'utf8')).toBe('/items');
	expect(readFileSync(csv, 'utf8')).toBe(url);

	const rewritten = json.body;
	const text = { name: 'log', contentType: 'text/plain', body: Buffer.from(url) };
	result.attachments.push(text);
	reporter.onTestEnd(testCase, result);
	expect(json.body).toBe(rewritten);
	expect(text.body.toString()).toBe('/items');
});

test('the request text reporter precedes github in CI', () => {
	const config = readFileSync(join(__dirname, '../playwright.config.ts'), 'utf8');
	const reporter = config.indexOf("['./e2e/request-text-reporter.ts']");
	expect(reporter).toBeGreaterThanOrEqual(0);
	expect(reporter).toBeLessThan(config.indexOf("['github']"));
});
