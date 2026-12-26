import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseAllDocuments } from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const commands = parseAllDocuments(
	readFileSync(path.join(ROOT, 'apps/main/.maestro/flows/02-auth-setup.yml'), 'utf8')
)
	.at(-1)
	.toJS();

test('Connect waits up to 120 seconds for the add-user button', () => {
	function findConnectWait(steps) {
		for (const [index, step] of steps.entries()) {
			if (step.tapOn?.id === 'connect-store-button') return steps[index + 1]?.extendedWaitUntil;
			if (step.runFlow?.commands) {
				const wait = findConnectWait(step.runFlow.commands);
				if (wait) return wait;
			}
		}
	}
	assert.deepEqual(findConnectWait(commands), {
		visible: { id: 'add-user-button' },
		timeout: 120000,
	});
});

test('the logged add-user re-tap is optional but the following sign-in wait is required', () => {
	const index = commands.findIndex((step) =>
		step.runFlow?.when?.notVisible?.includes?.('Use without an account')
	);
	assert.ok(index >= 0);
	const retry = commands[index].runFlow.commands.find(
		(step) => step.runFlow?.when?.visible?.id === 'add-user-button'
	)?.runFlow;
	assert.deepEqual(retry?.when.visible, { id: 'add-user-button' });
	assert.ok(
		retry.commands.some((step) =>
			/WCPOS_E2E add-user tap did not open sign-in within 20 s, tapping again/.test(
				step.evalScript ?? ''
			)
		)
	);
	assert.deepEqual(retry.commands.find((step) => step.tapOn)?.tapOn, {
		id: 'add-user-button',
		optional: true,
	});
	const wait = commands[index + 1].extendedWaitUntil;
	assert.equal(wait?.timeout, 60000);
	assert.notEqual(wait.optional, true);
});

test('a blank iOS sign-in sheet is closed and opened once more, logged, before the required login-form wait', () => {
	const logLine = /sign-in sheet showed no login form within 30 s/;
	const loginForm = 'Username or Email Address|Nombre de usuario o correo electrónico';
	const index = commands.findIndex((step) => logLine.test(JSON.stringify(step)));
	assert.ok(index > 0);
	assert.equal(commands[index - 1].runFlow?.when?.visible, 'Continue');

	const { when, commands: inner } = commands[index].runFlow;
	assert.deepEqual(when, { platform: 'iOS' });
	assert.equal(inner.length, 2);
	assert.deepEqual(inner[0], {
		extendedWaitUntil: { visible: loginForm, timeout: 30000, optional: true },
	});
	const reopen = inner[1].runFlow;
	assert.deepEqual(reopen.when, { notVisible: loginForm });
	assert.match(reopen.commands[0].evalScript, logLine);
	assert.deepEqual(reopen.commands.slice(1), [
		{ tapOn: { text: 'Cancel', optional: true } },
		{ waitForAnimationToEnd: { timeout: 5000 } },
		{ tapOn: { id: 'add-user-button', optional: true } },
		{ extendedWaitUntil: { visible: `Continue|${loginForm}`, timeout: 20000, optional: true } },
		{ runFlow: { when: { visible: 'Continue' }, commands: [{ tapOn: 'Continue' }] } },
	]);

	// One reopen, never two.
	assert.equal(JSON.stringify(commands).split(logLine).length - 1, 1);

	const wait = commands[index + 1].extendedWaitUntil;
	assert.equal(wait?.timeout, 60000);
	assert.ok(wait.visible.includes('Use without an account'));
	assert.notEqual(wait.optional, true);
});
