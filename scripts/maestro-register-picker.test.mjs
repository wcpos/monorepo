import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseAllDocuments } from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const commands = parseAllDocuments(
	readFileSync(path.join(ROOT, 'apps/main/.maestro/subflows/ensure-pos-ready.yml'), 'utf8')
)
	.at(-1)
	.toJS();

// The labels both platforms gave the picker rows in run 43121066541 (dev-pro 24128).
const SUITE_ROW = 'Register, Abierta desde 22:11 · Demo Cashier';
const CLIMB_ROW = 'Climb Register, Abierta desde 22:17 · e2e-cashier-2';

const STATUS = 'Abierta desde 22:11 · Demo Cashier';
const NATIVE_REGISTERS = ['E2E iPhone', 'E2E iPad', 'E2E Android phone', 'E2E Android tablet'];

test("ensure-pos-ready picks the device's own register when the picker is up", () => {
	const guard = commands.find((step) => step.runFlow?.when?.visible?.id === 'register-bar-pill')?.runFlow;
	assert.ok(guard, 'ensure-pos-ready checks the register bar pill');
	const pick = guard.commands.find((step) => step.runFlow?.when?.visible?.id === 'register-picker-row-.*');
	assert.ok(pick, 'the guard checks for a picker row');
	const steps = pick.runFlow.commands;
	const choose = steps.findIndex((step) => /output\.laneRegister = /.test(step.evalScript ?? ''));
	const tapIndex = steps.findIndex((step) => step.tapOn);
	assert.ok(choose !== -1 && choose < tapIndex, 'the register is chosen before the tap');
	const { id, text } = steps[tapIndex].tapOn;
	assert.equal(id, 'register-picker-row-.*');
	const expression = /^\$\{(.*)\}$/.exec(steps[choose].evalScript)[1];

	for (const [platform, deviceClass, expected] of [
		['ios', 'phone', 'E2E iPhone'],
		['ios', 'tablet', 'E2E iPad'],
		['ios', undefined, 'E2E iPhone'],
		['android', 'phone', 'E2E Android phone'],
		['android', 'tablet', 'E2E Android tablet'],
		['android', undefined, 'E2E Android phone'],
	]) {
		const output = {};
		new Function('maestro', 'DEVICE_CLASS', 'output', expression)({ platform }, deviceClass, output);
		assert.equal(output.laneRegister, expected, `${platform} ${deviceClass}`);
		// Maestro text selectors are full-match regexes.
		const row = new RegExp(`^(?:${text.replace('${output.laneRegister}', output.laneRegister)})$`);
		const rows = [...NATIVE_REGISTERS.map((name) => `${name}, ${STATUS}`), SUITE_ROW, CLIMB_ROW];
		assert.deepEqual(rows.filter((label) => row.test(label)), [`${expected}, ${STATUS}`]);
	}
	assert.ok(
		pick.runFlow.commands.some((step) => /WCPOS_E2E register picker shown/.test(step.evalScript ?? '')),
		'the recovery guard logs'
	);
});

test('the web suite and the seed name the same device registers as the subflow', () => {
	for (const file of ['apps/main/e2e/suite-register.ts', 'scripts/e2e-native-seed.mjs']) {
		const source = readFileSync(path.join(ROOT, file), 'utf8');
		for (const name of NATIVE_REGISTERS) assert.ok(source.includes(`'${name}'`), `${file}: ${name}`);
	}
});

test('ensure-pos-ready opens a closed suite register before going back to products', () => {
	const guard = commands.find((step) => step.runFlow?.when?.visible?.id === 'register-bar-pill')?.runFlow;
	assert.ok(guard, 'ensure-pos-ready checks the register bar pill');
	const indexOf = (id) => guard.commands.findIndex((step) => step.runFlow?.when?.visible?.id === id);
	const open = indexOf('open-register-button');
	const pick = indexOf('register-picker-row-.*');
	const back = indexOf('pos-tab-products');
	assert.ok(open !== -1, 'the guard checks for the open-register button');
	assert.ok(pick !== -1 && back !== -1, 'the guard keeps the picker and tap-back branches');
	assert.ok(open > pick, 'the register is opened after the picker branch');
	assert.ok(open < back, 'the register is opened before going back to products');
	const steps = guard.commands[open].runFlow.commands;
	const log = steps.findIndex((step) => /WCPOS_E2E register closed at flow start/.test(step.evalScript ?? ''));
	const tap = steps.findIndex((step) => step.tapOn?.id === 'open-register-button');
	const wait = steps.findIndex((step) => step.extendedWaitUntil?.notVisible?.id === 'open-register-card');
	assert.ok(log !== -1, 'the recovery logs');
	assert.ok(tap !== -1, 'the recovery taps the open-register button');
	assert.ok(wait !== -1, 'the recovery waits for the card to go');
	assert.ok(log < tap && tap < wait, 'log, tap, then wait');
});

test('ensure-pos-ready enters 0 before opening a never-counted register', () => {
	const guard = commands.find((step) => step.runFlow?.when?.visible?.id === 'register-bar-pill')?.runFlow;
	const open = guard.commands.find((step) => step.runFlow?.when?.visible?.id === 'open-register-button');
	const steps = open.runFlow.commands;
	const log = steps.findIndex((step) => /WCPOS_E2E register closed at flow start/.test(step.evalScript ?? ''));
	const fill = steps.findIndex((step) => step.runFlow?.when?.visible?.id === 'open-register-button');
	const tap = steps.findIndex((step) => step.tapOn?.id === 'open-register-button');
	assert.ok(log !== -1 && log < fill && fill < tap, 'check for a disabled button after logging and before opening');
	const flow = steps[fill].runFlow;
	assert.deepEqual(flow.when, { visible: { id: 'open-register-button', enabled: false } });
	assert.deepEqual(flow.commands, [
		{ evalScript: "${console.log('WCPOS_E2E register never counted, opening it with 0')}" },
		{ tapOn: { id: 'open-register-key-0' } },
		{
			extendedWaitUntil: {
				visible: { id: 'open-register-button', enabled: true },
				timeout: 10000,
			},
		},
	]);
});
