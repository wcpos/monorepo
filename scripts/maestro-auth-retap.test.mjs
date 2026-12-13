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
