import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { parseAllDocuments } from 'yaml';

const file = new URL('../apps/main/.maestro/subflows/drop-search-keyboard.yml', import.meta.url);
const steps = parseAllDocuments(readFileSync(file, 'utf8')).at(-1).toJS();

test('iOS detects Return on any device and waits for it to disappear after Enter', () => {
	assert.equal(steps.length, 2);
	const ios = steps[1].runFlow;
	assert.deepEqual(ios.when, { platform: 'iOS', visible: { id: 'Return' } });
	assert.deepEqual(ios.commands, [
		{ evalScript: "${console.log('WCPOS_E2E iOS keyboard open after the add, dismissing')}" },
		{ pressKey: 'Enter' },
		{ extendedWaitUntil: { notVisible: { id: 'Return' }, timeout: 5000 } },
	]);
});

test('the first block still checks for a visible search box and a hidden cart tab', () => {
	const { when } = steps[0].runFlow;
	assert.deepEqual(when.visible, { id: 'search-products' });
	assert.deepEqual(when.notVisible, { id: 'pos-tab-cart' });
});

test('neither block calls hideKeyboard', () => {
	for (const { runFlow } of steps) {
		for (const command of runFlow.commands) {
			const name = typeof command === 'string' ? command : Object.keys(command)[0];
			assert.notEqual(name, 'hideKeyboard');
		}
	}
});
