import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { withoutQueries } from './request-text';

import type {
	Reporter,
	TestCase,
	TestError,
	TestResult,
	TestStep,
} from '@playwright/test/reporter';

function rewriteParams(params: NonNullable<TestStep['params']>) {
	for (const [key, value] of Object.entries(params)) {
		if (typeof value === 'string') params[key] = withoutQueries(value);
		else if (value && typeof value === 'object') rewriteParams(value);
	}
}

function rewriteError(error?: TestError) {
	if (!error) return;
	for (const key of ['message', 'stack', 'value', 'snippet'] as const) {
		if (error[key]) error[key] = withoutQueries(error[key]);
	}
	rewriteError(error.cause);
}

function rewriteAnnotations(annotations: TestResult['annotations']) {
	for (const annotation of annotations) {
		if (annotation.description) annotation.description = withoutQueries(annotation.description);
	}
}

// eslint-disable-next-line import/no-default-export -- Playwright loads the reporter as the default export.
export default class RequestTextReporter implements Reporter {
	private handled = new WeakSet<TestResult['attachments'][number]>();

	printsToStdio() {
		return false;
	}

	onStepBegin(test: TestCase, result: TestResult, step: TestStep) {
		step.title = withoutQueries(step.title);
		if (step.subtitle) step.subtitle = withoutQueries(step.subtitle);
		if (step.params) rewriteParams(step.params);
	}

	onStepEnd(test: TestCase, result: TestResult, step: TestStep) {
		rewriteError(step.error);
		rewriteAnnotations(step.annotations);
		this.rewriteAttachments(result.attachments);
	}

	onTestEnd(test: TestCase, result: TestResult) {
		result.errors.forEach(rewriteError);
		rewriteError(result.error);
		rewriteAnnotations(test.annotations);
		rewriteAnnotations(result.annotations);
		this.rewriteAttachments(result.attachments);
	}

	onError(error: TestError) {
		rewriteError(error);
	}

	private rewriteAttachments(attachments: TestResult['attachments']) {
		for (const attachment of attachments) {
			if (this.handled.has(attachment)) continue;
			this.handled.add(attachment);
			const { body, contentType, path } = attachment;
			if (body && (contentType.startsWith('text/') || contentType === 'application/json')) {
				attachment.body = Buffer.from(withoutQueries(body.toString()));
			}
			if (path && contentType === 'text/markdown' && existsSync(path)) {
				try {
					writeFileSync(path, withoutQueries(readFileSync(path, 'utf8')));
				} catch {
					// Keep reporting if the error context cannot be read or written.
				}
			}
		}
	}
}
