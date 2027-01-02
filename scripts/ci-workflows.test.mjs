import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { parse, parseAllDocuments } from 'yaml';

import { classify, planFor } from './ci-plan.mjs';
import { QUEUE_STEP_NAME, QUEUE_WORKFLOWS } from './wait-devnext-free.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readWorkflow(filename) {
	return parse(readFileSync(path.join(ROOT, '.github', 'workflows', filename), 'utf8'));
}

function evaluateGuard(expression, { event_name, ref_name, quarantine_only, target }) {
	const values = {
		'github.event_name': event_name,
		'github.ref_name': ref_name,
		'inputs.quarantine_only': quarantine_only,
		'inputs.target': target,
	};
	const rewritten = expression
		.replace(
			/github\.event_name|github\.ref_name|inputs\.quarantine_only|inputs\.target/g,
			(reference) => JSON.stringify(values[reference])
		)
		.replace(/==|!=/g, (operator) => (operator === '==' ? '===' : '!=='));
	const withoutStrings = rewritten.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '');
	const identifiers = withoutStrings.match(/[A-Za-z_$][\w$]*/g) ?? [];
	assert.deepEqual(
		identifiers.filter((identifier) => !['true', 'false', 'null'].includes(identifier)),
		[]
	);
	return new Function(`return (${rewritten});`)();
}

/**
 * Evaluates a `${{ }}` expression for the given context. Every github./inputs.
 * reference must be supplied, so a new reference cannot silently read as null.
 */
function evaluateExpression(expression, context) {
	const body = expression.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '');
	const rewritten = body
		.replace(/\b(?:github|inputs)\.[\w.]+/g, (reference) => {
			assert.ok(reference in context, `no value for ${reference}`);
			return JSON.stringify(context[reference]);
		})
		.replace(/\bformat\(/g, '__format(')
		.replace(/\bstartsWith\(/g, '__startsWith(')
		.replace(/==|!=/g, (operator) => (operator === '==' ? '===' : '!=='));
	const format = (template, ...args) =>
		template.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)]));
	const startsWith = (value, prefix) =>
		String(value).toLowerCase().startsWith(String(prefix).toLowerCase());
	return new Function('__format', '__startsWith', `return (${rewritten});`)(format, startsWith);
}

function readAction(filename) {
	return parse(readFileSync(path.join(ROOT, '.github', 'actions', filename), 'utf8'));
}

function readMaestroFlow(filename) {
	const documents = parseAllDocuments(
		readFileSync(path.join(ROOT, 'apps', 'main', '.maestro', 'flows', filename), 'utf8')
	);
	return documents.at(-1).toJS();
}

function findStep(workflow, jobName, stepName) {
	const step = workflow.jobs[jobName].steps.find(({ name }) => name === stepName);
	assert.ok(step, `missing ${stepName} step`);
	return step;
}

function runShell(script, { cwd = ROOT, env = {}, unsetEnv = [] } = {}) {
	const shellEnv = { ...process.env, ...env };
	for (const name of unsetEnv) delete shellEnv[name];

	return spawnSync('bash', ['-c', script], {
		cwd,
		encoding: 'utf8',
		env: shellEnv,
	});
}

function runLocalNative({ platform, device = 'phone', timestamp = '20260829T120000Z' }) {
	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-local-native-'));
	const bin = path.join(workspace, 'bin');
	const trace = path.join(workspace, 'commands.log');
	mkdirSync(bin);
	const command = (name, body) => {
		const filename = path.join(bin, name);
		writeFileSync(filename, `#!/usr/bin/env bash\n${body}\n`);
		chmodSync(filename, 0o755);
	};
	command('curl', 'echo packager-status:running');
	command('date', 'echo "$FIXED_TIMESTAMP"');
	// The runner starts log capture in the BACKGROUND and its EXIT trap kills that
	// process the moment maestro returns — so on a loaded runner the capture stub can
	// be killed before it ever appends its line, and the trace is missing it FOREVER
	// (waiting after spawnSync cannot recover it: the runner already reaped the child).
	// maestro is the runner's foreground, so block here until the capture has recorded
	// itself; that is the only point at which waiting still keeps the child alive.
	command(
		'maestro',
		`echo "maestro $*" >> "$COMMAND_TRACE"
i=0
while [ "$i" -lt 100 ]; do
	grep -q -- "$CAPTURE_TRACE_PATTERN" "$COMMAND_TRACE" && break
	sleep 0.05
	i=$((i + 1))
done`
	);
	command(
		'xcrun',
		`echo "xcrun $*" >> "$COMMAND_TRACE"
if [ "$*" = "simctl list devices booted" ]; then
	printf '%s\n' '    iPhone 16 Pro (11111111-1111-1111-1111-111111111111) (Booted)' '    iPad Pro (22222222-2222-2222-2222-222222222222) (Booted)'
fi`
	);
	command(
		'adb',
		`echo "adb $*" >> "$COMMAND_TRACE"
if [ "$1" = devices ]; then
	printf 'List of devices attached\nemulator-5554\tdevice\n'
fi`
	);

	const result = spawnSync(
		'bash',
		[
			path.join(ROOT, 'scripts', 'e2e-native-local.sh'),
			'--platform',
			platform,
			'--device',
			device,
			'--flow',
			'apps/main/.maestro/flows/01-clean-launch-connect.yml',
			'--no-video',
		],
		{
			cwd: ROOT,
			encoding: 'utf8',
			env: {
				...process.env,
				CAPTURE_TRACE_PATTERN: platform === 'ios' ? 'log stream' : 'logcat -v threadtime',
				COMMAND_TRACE: trace,
				FIXED_TIMESTAMP: timestamp,
				PATH: `${bin}:${process.env.PATH}`,
			},
		}
	);
	const consolePath = result.stdout.match(/^Console log: (.+)$/m)?.[1];
	return {
		result,
		consolePath,
		trace: readFileSync(trace, 'utf8'),
		cleanup: () => {
			if (consolePath) rmSync(path.dirname(consolePath), { recursive: true, force: true });
			rmSync(workspace, { recursive: true, force: true });
		},
	};
}

test('the shared setup action uses a Node version supported by jsdom 30', () => {
	// Composite-action defaults are evaluated by hosted Actions, so this pins
	// the parsed declarative contract exercised by every setup-monorepo caller.
	const setup = readAction('setup-monorepo/action.yml');

	assert.equal(setup.inputs['node-version'].default, '22.22.2');
});

test('setup action keeps the licensed rxdb-premium dist out of every cache', () => {
	const setup = readAction('setup-monorepo/action.yml');
	const node = setup.runs.steps.find((step) => step.uses?.startsWith('actions/setup-node'));
	assert.ok(node, 'no setup-node step');
	assert.equal(node.with['package-manager-cache'], false);
	assert.equal('cache' in node.with, false);

	const names = setup.runs.steps.map((step) => step.name);
	const disable = names.indexOf('🔒 Disable the pnpm side-effects cache');
	const install = names.indexOf('📦 Install dependencies');
	const assertion = names.indexOf('🔒 Assert licensed dist stays out of every cache');
	assert.ok(install >= 0, 'no install step');
	assert.ok(
		disable >= 0 && disable < install,
		'the side-effects cache must be disabled before the install'
	);
	assert.match(setup.runs.steps[disable].run, /pnpm_config_side_effects_cache=false/);
	assert.match(setup.runs.steps[disable].run, /GITHUB_ENV/);
	assert.ok(assertion > install, 'the licensed dist assertion must exist after the install');
	assert.match(setup.runs.steps[assertion].run, /pnpm config get side-effects-cache/);
});

test('the shared setup action initialises the apps/web workspace submodule BEFORE it installs', () => {
	// apps/web is both a submodule and a pnpm workspace member. Initialised by
	// the root preinstall script mid-install, the tree pnpm left behind never
	// matched the workspace it had installed for, and every later `pnpm run`
	// saw a stale tree ("The workspace structure has changed since last
	// install") — the trigger for the pre-#1799 implicit re-installs.
	const setup = readAction('setup-monorepo/action.yml');
	const names = setup.runs.steps.map((step) => step.name);
	const init = names.findIndex((name) => /apps\/web/.test(name ?? ''));
	const install = names.indexOf('📦 Install dependencies');
	assert.ok(init >= 0, 'no submodule init step');
	assert.ok(install >= 0, 'no install step');
	assert.ok(init < install, 'the submodule must be initialised before the install');
	assert.match(setup.runs.steps[init].run, /git submodule update --init apps\/web/);
});

test('the E2E aggregator runs on cancellation and fails the cancelled deploy', () => {
	const gate = readWorkflow('deploy.yml').jobs['e2e-gate'];

	assert.equal(gate.if, 'always()');

	const result = runShell(gate.steps[0].run, {
		env: {
			CHANGES_RESULT: 'success',
			COLD_START_RESULT: 'skipped',
			DEPLOY_RESULT: 'cancelled',
			DEPLOY_URL: '',
			E2E_RESULT: 'skipped',
			EVENT_NAME: 'pull_request',
			SKIP_E2E_INPUT: 'false',
		},
	});

	assert.notEqual(result.status, 0, result.stdout + result.stderr);
	assert.match(result.stdout + result.stderr, /cancelled/);
});

test('the E2E aggregator fails closed when change detection fails', () => {
	const gate = readWorkflow('deploy.yml').jobs['e2e-gate'];

	assert.deepEqual([...gate.needs].sort(), ['changes', 'cold-start', 'deploy', 'e2e', 'e2e-setup']);
	assert.equal(gate.steps[0].env.CHANGES_RESULT, '${{ needs.changes.result }}');

	const failedDetection = runShell(gate.steps[0].run, {
		env: {
			CHANGES_RESULT: 'failure',
			COLD_START_RESULT: 'skipped',
			DEPLOY_RESULT: 'skipped',
			DEPLOY_URL: '',
			E2E_RESULT: 'skipped',
			EVENT_NAME: 'pull_request',
			SKIP_E2E_INPUT: 'false',
		},
	});
	assert.notEqual(failedDetection.status, 0, failedDetection.stdout + failedDetection.stderr);
	assert.match(failedDetection.stdout + failedDetection.stderr, /Change detection did not succeed/);

	const legitimateSkip = runShell(gate.steps[0].run, {
		env: {
			CHANGES_RESULT: 'success',
			COLD_START_RESULT: 'skipped',
			DEPLOY_RESULT: 'skipped',
			DEPLOY_URL: '',
			E2E_RESULT: 'skipped',
			EVENT_NAME: 'pull_request',
			SKIP_E2E_INPUT: 'false',
		},
	});
	assert.equal(legitimateSkip.status, 0, legitimateSkip.stdout + legitimateSkip.stderr);
});

test('the E2E gate passes a superseded main push and only a push', () => {
	const gate = readWorkflow('deploy.yml').jobs['e2e-gate'];
	const env = {
		CHANGES_RESULT: 'success',
		COLD_START_RESULT: 'cancelled',
		DEPLOY_RESULT: 'success',
		DEPLOY_URL: 'https://preview.test',
		E2E_RESULT: 'skipped',
		EVENT_NAME: 'push',
		SKIP_E2E_INPUT: 'false',
		SUPERSEDED: 'true',
		SUPERSEDED_BY: 'bbb',
	};

	const push = runShell(gate.steps[0].run, { env });
	assert.equal(push.status, 0, push.stdout + push.stderr);
	assert.match(push.stdout, /superseded by main@bbb/);

	const pullRequest = runShell(gate.steps[0].run, {
		env: { ...env, EVENT_NAME: 'pull_request', COLD_START_RESULT: 'skipped', BASE_REF: 'main' },
	});
	assert.notEqual(pullRequest.status, 0, pullRequest.stdout + pullRequest.stderr);
	assert.match(pullRequest.stdout + pullRequest.stderr, /E2E shards were skipped/);
});

test('e2e-setup skips a superseded main push only when the newer head is deploying', () => {
	const workflow = readWorkflow('deploy.yml');
	const setup = workflow.jobs['e2e-setup'];
	const head = setup.steps.find((step) => step.id === 'head');
	assert.ok(setup.steps[0].uses?.startsWith('actions/checkout'));
	assert.equal(head.run, 'bash .github/scripts/main-push-e2e-superseded.sh');
	assert.match(head.if, /github\.event_name == 'push'/);
	assert.match(head.if, /github\.ref == 'refs\/heads\/main'/);
	assert.equal(head['continue-on-error'], true);
	for (const name of [
		'🏗 Setup monorepo',
		'🎭 Install Playwright browsers',
		"🔑 Log in and sync every shard's cashier, one at a time",
		'🔐 Encrypt the shared auth state',
	]) {
		assert.ok(
			findStep(workflow, 'e2e-setup', name).if?.includes("steps.head.outputs.superseded != 'true'"),
			`${name} must skip when superseded`
		);
	}
	assert.ok(workflow.jobs.e2e.if.includes("needs.e2e-setup.outputs.superseded != 'true'"));

	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-e2e-coalesce-'));
	const binDir = path.join(workspace, 'bin');
	const output = path.join(workspace, 'output');
	mkdirSync(binDir);
	writeFileSync(
		path.join(binDir, 'gh'),
		`#!/usr/bin/env bash
case "$2" in
  *commits/main*) printf '%s' "$FAKE_HEAD" ;;
  *"/runs?"*) printf '%s' "$FAKE_RUN" ;;
  */jobs*) printf '%s' "$FAKE_DEPLOY" ;;
esac
[ "$2" != "$FAKE_FAIL_ENDPOINT" ] || exit 1
exit "\${FAKE_EXIT:-0}"
`,
		{ mode: 0o755 }
	);
	const run = (fake, shard = '') => {
		writeFileSync(output, '');
		writeFileSync(path.join(workspace, 'summary'), '');
		const result = runShell(`${head.run} ${shard}`, {
			env: {
				PATH: `${binDir}:${process.env.PATH}`,
				GITHUB_SHA: 'aaa',
				GITHUB_REPOSITORY: 'wcpos/monorepo',
				GITHUB_OUTPUT: output,
				GITHUB_STEP_SUMMARY: path.join(workspace, 'summary'),
				FAKE_EXIT: '0',
				...fake,
			},
		});
		assert.equal(result.status, 0, result.stdout + result.stderr);
		return { result, output: readFileSync(output, 'utf8') };
	};

	try {
		assert.equal(run({ FAKE_HEAD: 'aaa' }).output, '');

		const newer = { FAKE_HEAD: 'bbb', FAKE_RUN: '7' };
		const running = run({ ...newer, FAKE_DEPLOY: 'running' });
		assert.match(running.output, /^superseded=true\nhead=bbb$/m);
		assert.match(running.result.stdout, /::notice title=E2E coalesced::.*main@bbb \(run 7\)/);
		assert.match(run({ ...newer, FAKE_DEPLOY: 'success' }).output, /^superseded=true$/m);
		for (let index = 1; index <= 6; index++) {
			const shard = run({ ...newer, FAKE_DEPLOY: 'success' }, index);
			assert.equal(shard.output, `superseded=true\nhead=bbb\nsuperseded_${index}=true\n`);
			assert.match(readFileSync(path.join(workspace, 'summary'), 'utf8'), /main@bbb/);
		}
		for (const endpoint of [
			'repos/wcpos/monorepo/commits/main',
			'repos/wcpos/monorepo/actions/workflows/deploy.yml/runs?event=push&branch=main&head_sha=bbb',
			'repos/wcpos/monorepo/actions/runs/7/jobs?per_page=100',
		]) {
			assert.equal(
				run({ ...newer, FAKE_DEPLOY: 'running', FAKE_FAIL_ENDPOINT: endpoint }).output,
				''
			);
		}
		assert.equal(run({ FAKE_HEAD: '' }).output, '');
		for (const deploy of ['', 'failure', 'cancelled']) {
			assert.equal(run({ ...newer, FAKE_DEPLOY: deploy }).output, '');
		}
		// A docs-only head skips its deploy and runs no E2E: never superseded by it.
		assert.equal(run({ ...newer, FAKE_DEPLOY: 'skipped' }).output, '');
		assert.equal(run({ ...newer, FAKE_DEPLOY: 'absent' }).output, '');
		assert.equal(run({ FAKE_HEAD: 'bbb', FAKE_RUN: '' }).output, '');
		// An API error fails open, even when the output looks superseded.
		assert.equal(run({ ...newer, FAKE_DEPLOY: 'running', FAKE_EXIT: '1' }).output, '');
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('queued shards recheck supersession and skip every later step', () => {
	const jobs = readWorkflow('deploy.yml').jobs;
	const shard = jobs.e2e;
	const index = shard.steps.findIndex((step) => step.id === 'head');
	assert.ok(index > 0, 'missing shard supersession check');
	const head = shard.steps[index];
	assert.equal(
		head.run,
		'bash .github/scripts/main-push-e2e-superseded.sh "${{ matrix.shardIndex }}"'
	);
	assert.equal(head.if, jobs['e2e-setup'].steps.find((step) => step.id === 'head').if);
	assert.equal(head['continue-on-error'], true);
	assert.deepEqual(shard.permissions, { contents: 'read', actions: 'read' });
	assert.ok(shard.steps[index - 1].uses.startsWith('actions/checkout'));
	assert.equal(
		shard.steps.slice(0, index - 1).filter((step) => step.name.includes('Refuse')).length,
		3
	);
	for (const step of shard.steps.slice(index + 1)) {
		assert.ok(step.if?.includes("steps.head.outputs.superseded != 'true'"), step.name);
		if (step.name.includes('on failure') || step.name.includes('after failure')) {
			assert.match(step.if, /failure\(\) &&/);
		}
		if (step.name.includes('Upload blob')) assert.match(step.if, /always\(\) &&/);
	}
	for (let i = 1; i <= 6; i++) {
		assert.equal(
			shard.outputs[`superseded_${i}`],
			'${{ steps.head.outputs.superseded_' + i + ' }}'
		);
		assert.ok(jobs['e2e-gate'].steps[0].run.includes(`needs.e2e.outputs.superseded_${i}`));
	}
	assert.equal(Object.keys(shard.outputs).length, 6);
	for (let i = 1; i <= 6; i++) {
		assert.ok(
			jobs['main-ledger'].steps[0].env.SUPERSEDED.includes(
				`needs.e2e.outputs.superseded_${i} == 'true'`
			)
		);
	}
});

test('the gate counts superseded shards only on success and never hides a failure', () => {
	const gate = readWorkflow('deploy.yml').jobs['e2e-gate'].steps[0];
	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-shard-gate-'));
	const summary = path.join(workspace, 'summary');
	try {
		for (const count of [0, 1, 3, 6]) {
			const script = gate.run.replace(
				/\$\{\{ needs\.e2e\.outputs\.superseded_(\d) \}\}/g,
				(_, index) => (Number(index) <= count ? 'true' : '')
			);
			for (const e2e of ['success', 'failure', 'cancelled', 'skipped']) {
				writeFileSync(summary, '');
				const result = runShell(script, {
					env: {
						CHANGES_RESULT: 'success',
						DEPLOY_RESULT: 'success',
						DEPLOY_URL: 'https://preview.test',
						COLD_START_RESULT: 'success',
						E2E_RESULT: e2e,
						EVENT_NAME: 'push',
						SUPERSEDED: '',
						SKIP_E2E_INPUT: 'false',
						GITHUB_STEP_SUMMARY: summary,
					},
				});
				assert.equal(result.status, e2e === 'success' ? 0 : 1, result.stdout + result.stderr);
				if (e2e === 'success' && count > 0) {
					const message = `⏭️ Web E2E partly skipped: ${count} of 6 shards were superseded by a newer main push, whose run verifies this commit as an ancestor`;
					assert.ok(result.stdout.includes(message));
					assert.equal(readFileSync(summary, 'utf8'), `${message}\n`);
					assert.doesNotMatch(result.stdout, /All E2E shards passed/);
				} else if (e2e === 'success') assert.match(result.stdout, /All E2E shards passed/);
			}
		}
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('no workflow step turns Playwright traces on', () => {
	const dir = path.join(ROOT, '.github', 'workflows');
	const found = new Set();
	for (const file of readdirSync(dir).filter((name) => /\.ya?ml$/.test(name))) {
		for (const [jobName, job] of Object.entries(readWorkflow(file).jobs ?? {})) {
			for (const [index, step] of (job.steps ?? []).entries()) {
				if (!step.run?.includes('playwright test')) continue;
				found.add(file);
				const location = `${file}: ${jobName}: ${step.name ?? step.id ?? `step ${index + 1}`}`;
				assert.doesNotMatch(step.run, /--trace/, `${location} uses --trace`);
				const configs = /(?:^|\s)(?:-c\s+|--config(?:\s+|=))['"]?([^\s'";&|]+)/g;
				for (const [, config] of step.run.matchAll(configs)) {
					const configPath = path.join(ROOT, 'apps', 'main', config);
					assert.ok(
						existsSync(configPath) && readFileSync(configPath, 'utf8').includes("trace: 'off'"),
						`${location} requires trace: 'off' in ${config}`
					);
				}
			}
		}
	}
	for (const file of ['deploy.yml', 'test.yml']) {
		assert.ok(found.has(file), `${file}: no job step runs playwright test`);
	}
});

test('every job lists each job whose needs context it reads', () => {
	// A needs.<job> reference to an unlisted job evaluates to '' without any
	// error: main-ledger read needs.deploy.result that way, so a cancelled
	// deploy could never count as superseded.
	const dir = path.join(ROOT, '.github', 'workflows');
	const files = readdirSync(dir).filter((file) => /\.ya?ml$/.test(file));
	assert.ok(files.length > 0);
	for (const file of files) {
		for (const [jobName, job] of Object.entries(readWorkflow(file).jobs ?? {})) {
			const { needs, ...rest } = job;
			const listed = [needs ?? []].flat();
			for (const [, referenced] of JSON.stringify(rest).matchAll(/needs\.([\w-]+)\./g)) {
				assert.ok(
					listed.includes(referenced),
					`${file}: ${jobName} reads needs.${referenced} without listing it in needs`
				);
			}
		}
	}
});

test('the main verification ledger maintains one issue and ignores superseded runs', () => {
	const ledger = readWorkflow('deploy.yml').jobs['main-ledger'];
	assert.match(ledger.if, /github\.event_name == 'push'/);
	assert.match(ledger.if, /github\.ref == 'refs\/heads\/main'/);
	assert.ok([ledger.needs].flat().includes('e2e-gate'));

	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-main-ledger-'));
	const binDir = path.join(workspace, 'bin');
	const trace = path.join(workspace, 'gh.log');
	mkdirSync(binDir);
	writeFileSync(
		path.join(binDir, 'gh'),
		`#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GH_TRACE"
if [ "$1 $2" = "issue list" ]; then printf '%s' "$GH_ISSUES"; fi
`,
		{ mode: 0o755 }
	);
	// The job has no checkout, so gh must be told the repo explicitly.
	assert.equal(ledger.steps[0].env.GH_REPO, '${{ github.repository }}');
	assert.ok([ledger.needs].flat().includes('cold-start'), 'ledger must see cold-start too');
	assert.ok([ledger.needs].flat().includes('e2e-setup'), 'ledger must see the superseded flag');
	const run = ({
		gate,
		deploy = 'success',
		e2e = 'success',
		cold = 'success',
		issues,
		superseded = '',
	}) => {
		writeFileSync(trace, '');
		const result = runShell(ledger.steps[0].run, {
			env: {
				PATH: `${binDir}:${process.env.PATH}`,
				GH_TRACE: trace,
				GH_ISSUES: issues,
				GATE_RESULT: gate,
				DEPLOY_RESULT: deploy,
				E2E_RESULT: e2e,
				COLD_START_RESULT: cold,
				SUPERSEDED: superseded,
				SHA: '0123456789abcdef',
				RUN_URL: 'https://github.test/actions/runs/1',
			},
		});
		return { result, trace: readFileSync(trace, 'utf8') };
	};

	try {
		const created = run({ gate: 'failure', issues: '[]' });
		assert.equal(created.result.status, 0, created.result.stdout + created.result.stderr);
		assert.match(created.trace, /issue create .*--label ci:main-red/);

		const refreshed = run({ gate: 'failure', issues: '[{"number":42}]' });
		assert.equal(refreshed.result.status, 0, refreshed.result.stdout + refreshed.result.stderr);
		assert.match(refreshed.trace, /issue comment 42/);
		assert.doesNotMatch(refreshed.trace, /issue create/);

		const closed = run({ gate: 'success', issues: '[{"number":42}]' });
		assert.equal(closed.result.status, 0, closed.result.stdout + closed.result.stderr);
		assert.match(closed.trace, /issue close 42/);

		const alreadyGreen = run({ gate: 'success', issues: '[]' });
		assert.equal(
			alreadyGreen.result.status,
			0,
			alreadyGreen.result.stdout + alreadyGreen.result.stderr
		);
		assert.doesNotMatch(alreadyGreen.trace, /issue (create|comment|close)|label create/);

		const superseded = run({ gate: 'failure', e2e: 'cancelled', issues: '[{"number":42}]' });
		assert.equal(superseded.result.status, 0, superseded.result.stdout + superseded.result.stderr);
		assert.equal(superseded.trace, '');
		assert.match(superseded.result.stdout, /superseded/i);

		// A cancelled cold-start is the same superseded run — never a red ledger.
		const supersededCold = run({ gate: 'failure', cold: 'cancelled', issues: '[]' });
		assert.equal(supersededCold.result.status, 0, supersededCold.result.stdout);
		assert.equal(supersededCold.trace, '');

		// A pending deploy replaced by a newer main push: e2e/cold-start are
		// skipped and the gate is red, but nothing shipped — superseded too.
		const supersededDeploy = run({
			gate: 'failure',
			deploy: 'cancelled',
			e2e: 'skipped',
			cold: 'skipped',
			issues: '[]',
		});
		assert.equal(supersededDeploy.result.status, 0, supersededDeploy.result.stdout);
		assert.equal(supersededDeploy.trace, '');

		// A real shard failure wins even when cold-start was cancelled and another shard skipped.
		for (const issues of ['[]', '[{"number":42}]']) {
			const failed = run({
				gate: 'failure',
				e2e: 'failure',
				cold: 'cancelled',
				issues,
				superseded: 'true',
			});
			assert.equal(failed.result.status, 0, failed.result.stderr);
			assert.match(failed.trace, issues === '[]' ? /issue create/ : /issue comment 42/);
			assert.doesNotMatch(failed.trace, /^issue close /m);
		}
		// A cold-start failure is real too: a late-superseded shard must not hide it.
		const coldFailed = run({ gate: 'failure', cold: 'failure', issues: '[]', superseded: 'true' });
		assert.equal(coldFailed.result.status, 0, coldFailed.result.stderr);
		assert.match(coldFailed.trace, /issue create/);
		// Setup-superseded (gate green) with a failed cold-start: refresh the issue, never close it.
		const coldRed = run({
			gate: 'success',
			cold: 'failure',
			issues: '[{"number":42}]',
			superseded: 'true',
		});
		assert.match(coldRed.trace, /issue comment 42/);
		assert.doesNotMatch(coldRed.trace, /^issue close /m);
		// A main push coalesced into a newer head: a green gate must not close the issue.
		const coalesced = run({ gate: 'success', issues: '[{"number":42}]', superseded: 'true' });
		assert.equal(coalesced.result.status, 0, coalesced.result.stdout + coalesced.result.stderr);
		assert.equal(coalesced.trace, '');
		assert.match(coalesced.result.stdout, /superseded/i);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('the main native ledger tracks only completed device verification', () => {
	const ledger = readWorkflow('e2e-native.yml').jobs['main-ledger'];
	assert.match(ledger.if, /github\.event_name == 'push'/);
	assert.match(ledger.if, /github\.ref == 'refs\/heads\/main'/);
	for (const need of ['native-gate', 'android', 'ios']) {
		assert.ok([ledger.needs].flat().includes(need), `ledger must need ${need}`);
	}
	assert.equal(ledger.steps[0].env.GH_REPO, '${{ github.repository }}');

	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-main-native-ledger-'));
	const binDir = path.join(workspace, 'bin');
	const trace = path.join(workspace, 'gh.log');
	mkdirSync(binDir);
	writeFileSync(
		path.join(binDir, 'gh'),
		`#!/usr/bin/env bash
printf '%s\n' "$*" >> "$GH_TRACE"
if [ "$1 $2" = "issue list" ]; then printf '%s' "$GH_ISSUES"; fi
if [ "$1" = "api" ]; then printf '%s' "$GH_MAIN_SHA"; fi
`,
		{ mode: 0o755 }
	);

	const run = ({
		gate,
		android = 'success',
		ios = 'success',
		issues,
		mainSha = '0123456789abcdef',
		attempt = '1',
	}) => {
		writeFileSync(trace, '');
		const result = runShell(ledger.steps[0].run, {
			env: {
				PATH: `${binDir}:${process.env.PATH}`,
				GH_TRACE: trace,
				GH_ISSUES: issues,
				GATE_RESULT: gate,
				ANDROID_RESULT: android,
				IOS_RESULT: ios,
				SHA: '0123456789abcdef',
				RUN_URL: 'https://github.test/actions/runs/2',
				GH_MAIN_SHA: mainSha,
				GH_REPO: 'wcpos/monorepo',
				RUN_ATTEMPT: attempt,
			},
		});
		return { result, trace: readFileSync(trace, 'utf8') };
	};

	try {
		const created = run({ gate: 'failure', android: 'failure', issues: '[]' });
		assert.equal(created.result.status, 0, created.result.stdout + created.result.stderr);
		assert.match(created.trace, /api repos\/wcpos\/monorepo\/commits\/main/);
		assert.match(created.trace, /label create ci:main-native-red --color B60205/);
		assert.match(created.trace, /--description Main native \(Maestro\) verification is red/);
		assert.match(created.trace, /issue create --title main native E2E is red at 0123456/);
		assert.match(created.trace, /0123456789abcdef.*https:\/\/github\.test\/actions\/runs\/2/);
		assert.match(created.trace, /android: failure, ios: success/);
		assert.match(created.trace, /closes itself on the next fully green device run/);

		const refreshed = run({ gate: 'failure', ios: 'failure', issues: '[{"number":42}]' });
		assert.equal(refreshed.result.status, 0, refreshed.result.stdout + refreshed.result.stderr);
		assert.match(refreshed.trace, /issue comment 42/);
		assert.match(refreshed.trace, /android: success, ios: failure/);
		assert.doesNotMatch(refreshed.trace, /issue create/);

		const closed = run({ gate: 'success', issues: '[{"number":42}]' });
		assert.equal(closed.result.status, 0, closed.result.stdout + closed.result.stderr);
		assert.match(closed.trace, /issue comment 42 --body green again at 0123456789abcdef/);
		assert.match(closed.trace, /issue close 42/);

		const skipped = run({
			gate: 'success',
			android: 'skipped',
			ios: 'skipped',
			issues: '[{"number":42}]',
		});
		assert.equal(skipped.result.status, 0, skipped.result.stdout + skipped.result.stderr);
		assert.doesNotMatch(skipped.trace, /issue (create|comment|close)|label create/);
		assert.match(skipped.result.stdout, /devices did not both succeed/i);

		// Main moved while the devices ran (the ~45 min norm): a first-attempt RED
		// on the older commit is still recorded — run 33854536075's iPad red was
		// lost when this was "not the tip → unchanged".
		const behindRed = run({ gate: 'failure', issues: '[]', mainSha: 'fedcba9876543210' });
		assert.equal(behindRed.result.status, 0, behindRed.result.stdout + behindRed.result.stderr);
		assert.match(behindRed.trace, /issue create/);
		const behindRedRefresh = run({
			gate: 'failure',
			issues: '[{"number":42}]',
			mainSha: 'fedcba9876543210',
		});
		assert.match(behindRedRefresh.trace, /issue comment 42/);
		// ...but an old GREEN never closes the issue for a newer tip.
		const behindGreen = run({
			gate: 'success',
			issues: '[{"number":42}]',
			mainSha: 'fedcba9876543210',
		});
		assert.equal(
			behindGreen.result.status,
			0,
			behindGreen.result.stdout + behindGreen.result.stderr
		);
		assert.doesNotMatch(behindGreen.trace, /issue (create|comment|close)|label create/);
		assert.match(behindGreen.result.stdout, /only the tip closes/i);
		// A RERUN of an older push (attempt > 1, SHA no longer the tip) must never
		// move the ledger in either direction.
		for (const gate of ['success', 'failure']) {
			const stale = run({
				gate,
				issues: '[{"number":42}]',
				mainSha: 'fedcba9876543210',
				attempt: '2',
			});
			assert.equal(stale.result.status, 0, stale.result.stdout + stale.result.stderr);
			assert.doesNotMatch(stale.trace, /issue (create|comment|close)|label create/);
			assert.match(stale.result.stdout, /stale rerun/i);
		}

		for (const cancelled of ['gate', 'android', 'ios']) {
			const superseded = run({
				gate: cancelled === 'gate' ? 'cancelled' : 'failure',
				android: cancelled === 'android' ? 'cancelled' : 'failure',
				ios: cancelled === 'ios' ? 'cancelled' : 'success',
				issues: '[{"number":42}]',
			});
			assert.equal(
				superseded.result.status,
				0,
				superseded.result.stdout + superseded.result.stderr
			);
			assert.equal(superseded.trace, '', `${cancelled} cancellation must make no gh calls`);
			assert.match(superseded.result.stdout, /superseded/i);
		}
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('release workflows require green main with an explicit typed override', () => {
	const build = readWorkflow('build.yml');
	const publish = readWorkflow('publish-web-bundle.yml');
	for (const workflow of [build, publish]) {
		assert.equal(workflow.on.workflow_dispatch.inputs.override_release_gate.default, '');
		assert.match(
			workflow.on.workflow_dispatch.inputs.override_release_gate.description,
			/I accept a red main/
		);
	}

	const buildGate = findStep(build, 'main', '🟢 Require green main verification');
	assert.equal(buildGate.uses, './.github/actions/require-green-main');
	assert.equal(buildGate.with.sha, '${{ inputs.sha || github.sha }}');
	assert.equal(buildGate.with.override, '${{ inputs.override_release_gate }}');
	assert.match(buildGate.if, /profile == 'production'/);
	assert.match(buildGate.if, /profile == 'adhoc'/);
	// `!` and never `!= false`: a direct dispatch has no such input (null), and
	// `null != false` is false in GitHub expressions, which would hide the phrase.
	const overrideField = '${{ !inputs.no_override_field }}';
	assert.equal(buildGate.with.override_field, overrideField);
	const mobile = readWorkflow('publish-mobile-update.yml');
	const mobileGate = findStep(mobile, 'publish', '🟢 Require green main verification');
	assert.equal(mobileGate.with.override_field, overrideField);
	for (const workflow of [build, mobile]) {
		assert.deepEqual(workflow.on.workflow_call.inputs.no_override_field, {
			type: 'boolean',
			default: false,
		});
	}

	const publishGate = findStep(publish, 'publish', '🟢 Require green main verification');
	const resolveSha = findStep(publish, 'publish', '🔎 Resolve the requested monorepo SHA');
	assert.equal(publishGate.uses, './.github/actions/require-green-main');
	assert.equal(publishGate.with.override, '${{ github.event.inputs.override_release_gate }}');
	assert.match(publishGate.with.sha, /steps\..+\.outputs\.sha/);
	// The target SHA is resolved through the API, not from a checkout of the
	// target: the gate must run from THIS workflow revision's tree, because an
	// older monorepo_ref would not contain the local action at all.
	assert.match(resolveSha.run, /gh api .*commits\/\$\{MONOREPO_REF\}/);
	const steps = publish.jobs.publish.steps.map(({ name }) => name);
	assert.ok(
		steps.indexOf('🟢 Require green main verification') < steps.indexOf('📥 Check out monorepo'),
		'the release gate must run before monorepo_ref replaces the workspace'
	);
});

test('release-native acts only on published non-prerelease v2 tags', () => {
	const workflow = readWorkflow('release-native.yml');
	assert.deepEqual(workflow.on.release.types, ['published']);
	for (const [event, tag, prerelease, allowed] of [
		['release', 'v2.0.5', false, true],
		['workflow_dispatch', '', null, true],
		['release', 'v2.0.6', true, false],
		['release', 'v1.11.12', false, false],
		['release', 'v3.0.0', false, false],
	]) {
		const actual = evaluateExpression(workflow.jobs.preflight.if, {
			'github.event_name': event,
			'github.event.release.prerelease': prerelease,
			'github.event.release.tag_name': tag,
		});
		assert.equal(actual, allowed, `${event} ${tag}`);
	}
});

test('release-native refuses a malformed tag and is a dry run unless told otherwise', (t) => {
	const workflow = readWorkflow('release-native.yml');
	const gate = findStep(workflow, 'preflight', '🔒 Check the tag and the dry run');
	assert.equal(workflow.on.workflow_dispatch.inputs.dry_run.default, true);
	const dir = mkdtempSync(path.join(tmpdir(), 'wcpos-release-native-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const output = path.join(dir, 'output');
	const run = (TAG, EVENT_NAME, DRY_RUN_INPUT) =>
		runShell(gate.run, { env: { TAG, EVENT_NAME, DRY_RUN_INPUT, GITHUB_OUTPUT: output } });
	for (const tag of ['v2.0.5-beta.1', 'v1.11.12', 'v3.0.0', '2.0.5']) {
		const result = run(tag, 'release', 'false');
		assert.notEqual(result.status, 0, tag);
		assert.match(result.stdout, /::error::/);
	}
	for (const [event, input, expected] of [
		['workflow_dispatch', '', true],
		['workflow_dispatch', 'true', true],
		['workflow_dispatch', 'nonsense', true],
		['unknown', 'false', true],
		['workflow_dispatch', 'false', false],
		['release', '', false],
	]) {
		writeFileSync(output, '');
		const result = run('v2.0.5', event, input);
		assert.equal(result.status, 0, result.stderr);
		const lines = readFileSync(output, 'utf8').trim().split('\n').sort();
		assert.deepEqual(lines, [`dry_run=${expected}`, 'tag=v2.0.5', 'version=2.0.5']);
	}
});

test('a release-native dry run cannot publish, build, submit or dispatch', () => {
	const jobs = Object.entries(readWorkflow('release-native.yml').jobs);
	const guard = "needs.preflight.outputs.dry_run == 'false'";
	const gated = jobs.filter(([, job]) => job.if?.includes(guard));
	const publishing = jobs.filter(
		([, job]) =>
			/\/(build|publish-mobile-update)\.yml$/.test(job.uses) ||
			/dispatches|gh workflow run/.test(JSON.stringify(job.steps))
	);
	for (const entries of [gated, publishing]) {
		assert.deepEqual(entries.map(([id]) => id).sort(), ['desktop', 'ota', 'store', 'web']);
	}
	for (const [, job] of gated) assert.doesNotMatch(job.if, /\|\|/);
	const write = /eas (update|submit)|eas build(?!:)|--auto-submit/;
	for (const [, job] of jobs) {
		for (const step of job.steps ?? []) assert.doesNotMatch(step.run ?? '', write);
	}
});

test('release-native publishes production web at the tag and fails the release if the dispatch fails', () => {
	const { web } = readWorkflow('release-native.yml').jobs;
	assert.ok(web, 'missing web job');
	assert.equal(web.needs, 'preflight');
	assert.equal(web.if, "${{ needs.preflight.outputs.dry_run == 'false' }}");
	assert.equal(web.permissions?.actions, 'write');
	assert.equal(web['continue-on-error'], undefined);
	const step = web.steps.find(({ run }) => /gh workflow run deploy\.yml/.test(run ?? ''));
	assert.ok(step, 'missing deploy.yml dispatch step');
	assert.equal(step['continue-on-error'], undefined);
	assert.match(step.run, /set -euo pipefail/);
	assert.match(
		step.run,
		/gh workflow run deploy\.yml [^\n]*--ref "\$TAG"[^\n]*-f target=production/
	);
	assert.doesNotMatch(step.run, /\|\|\s*true/);
	assert.equal(step.env.TAG, '${{ needs.preflight.outputs.tag }}');
});

test('release-native routes with native-route.mjs and fails closed', () => {
	const workflow = readWorkflow('release-native.yml');
	const { run } = findStep(workflow, 'route', '🧭 Route each platform');
	assert.match(run, /set -euo pipefail/);
	assert.match(run, /native-route\.mjs" route/);
	assert.doesNotMatch(run, /\|\|\s*true/);
	for (const job of ['ota', 'store']) assert.ok(workflow.jobs[job].needs.includes('route'));
	const tag = '${{ github.event.release.tag_name || inputs.tag }}';
	assert.equal(workflow.concurrency.group, `release-native-${tag}`);
	assert.equal(workflow.concurrency['cancel-in-progress'], false);
});

test('release-native checks the web lane before routing', () => {
	const workflow = readWorkflow('release-native.yml');
	const { run } = findStep(workflow, 'preflight', '🌐 Require the web lane to serve this version');
	assert.match(run, /source scripts\/release\/tag-web-bundle\.sh/);
	assert.match(run, /highest_patch_on_lane/);
	assert.match(run, /monorepo_sha_from_message/);
	assert.equal(workflow.jobs.route.needs, 'preflight');
});

test('release-native calls build.yml and publish-mobile-update.yml with the release SHA', () => {
	const workflow = readWorkflow('release-native.yml');
	const { ota, store } = workflow.jobs;
	const sha = '${{ needs.preflight.outputs.sha }}';
	assert.equal(ota.uses, './.github/workflows/publish-mobile-update.yml');
	const otaPlatform = '${{ needs.route.outputs.ota_platform }}';
	assert.deepEqual(ota.with, {
		monorepo_ref: sha,
		channel: 'production',
		platform: otaPlatform,
		no_override_field: true,
	});
	assert.equal(store.uses, './.github/workflows/build.yml');
	const platform = '${{ needs.route.outputs.store_platform }}';
	assert.deepEqual(store.with, {
		sha,
		profile: 'production',
		submit: true,
		platform,
		no_override_field: true,
	});
	assert.equal(ota.secrets, 'inherit');
	assert.equal(store.secrets, 'inherit');
	for (const [file, keys] of [
		['build.yml', ['no_override_field', 'platform', 'profile', 'sha', 'submit']],
		['publish-mobile-update.yml', ['channel', 'monorepo_ref', 'no_override_field', 'platform']],
	]) {
		assert.deepEqual(Object.keys(readWorkflow(file).on.workflow_call.inputs).sort(), keys);
		const raw = readFileSync(path.join(ROOT, '.github/workflows', file), 'utf8');
		assert.doesNotMatch(raw, /github\.event\.inputs/);
	}
	const mobile = readWorkflow('publish-mobile-update.yml');
	const publish = findStep(mobile, 'publish', '🚀 Publish mobile update');
	assert.match(publish.run, /--platform "\$PLATFORM"/);
	const checkout = findStep(readWorkflow('build.yml'), 'main', '🏗 Setup repository');
	assert.equal(checkout.with.ref, '${{ inputs.sha || github.sha }}');
	// release-native has no field for the override phrase, and gets none.
	const dispatchInputs = Object.keys(workflow.on.workflow_dispatch.inputs);
	assert.deepEqual(
		dispatchInputs.filter((key) => /override/.test(key)),
		[]
	);
});

test('release-native writes how it starts before it checks the tag', (t) => {
	const workflow = readWorkflow('release-native.yml');
	const steps = workflow.jobs.preflight.steps.map(({ name }) => name);
	const step = findStep(workflow, 'preflight', '📝 How this run starts');
	assert.equal(
		steps.indexOf('📝 How this run starts'),
		steps.indexOf('🔒 Check the tag and the dry run') - 1
	);
	assert.equal(step.if, undefined);
	const dir = mkdtempSync(path.join(tmpdir(), 'wcpos-release-native-starts-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const summary = path.join(dir, 'summary');
	const result = runShell(step.run, { env: { GITHUB_STEP_SUMMARY: summary } });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, '');
	assert.equal(
		readFileSync(summary, 'utf8'),
		"release-native starts only from a release published by a person or by a GitHub App token; a release published with a workflow's GITHUB_TOKEN does not start it.\n" +
			'A tag older than this workflow starts nothing when its release is published; dispatch release-native from main with that tag instead.\n'
	);
});

test("release-native's route table has a desktop row and desktop still needs only preflight", () => {
	const workflow = readWorkflow('release-native.yml');
	const step = findStep(workflow, 'route', '🧭 Route each platform');
	const header = step.run.indexOf('| platform | route | runtime | build |');
	const desktop = step.run.indexOf('| desktop |');
	const loop = step.run.indexOf('for p in android ios');
	assert.ok(
		header >= 0 && header < desktop && desktop < loop,
		'desktop row between header and loop'
	);
	assert.equal(step.env.DRY_RUN, '${{ needs.preflight.outputs.dry_run }}');
	assert.equal(workflow.jobs.desktop.needs, 'preflight');
});

test('release-native holds a platform whose runtime is still building and ships the other', (t) => {
	const workflow = readWorkflow('release-native.yml');
	const { run } = findStep(workflow, 'route', '🧭 Route each platform');
	// The real path: the script runs main() only when argv[1] is its own resolved
	// path, and macOS tmpdir() sits behind the /var symlink.
	const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'wcpos-release-native-wait-')));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const [bin, fake, runnerTemp] = ['bin', 'fake', 'runner'].map((name) => path.join(dir, name));
	for (const folder of [bin, fake, runnerTemp]) mkdirSync(folder);
	const command = (name, body) => {
		writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
		chmodSync(path.join(bin, name), 0o755);
	};
	command('git', 'cat "$REAL_ROUTE"');
	command(
		'eas',
		[
			'case "$1" in',
			'  fingerprint:generate) cat "$FAKE/fp.json" ;;',
			'  build:list) while [[ $# -gt 0 && "$1" != --platform ]]; do shift; done; cat "$FAKE/builds-$2.json" ;;',
			'  *) exit 1 ;;',
			'esac',
		].join('\n')
	);
	const sha = 'a'.repeat(40);
	const hash = 'b'.repeat(40);
	const output = path.join(dir, 'output');
	const summaryPath = path.join(dir, 'summary');
	const env = {
		PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH}`,
		REAL_ROUTE: path.join(ROOT, 'scripts', 'release', 'native-route.mjs'),
		FAKE: fake,
		GITHUB_SHA: sha,
		SHA: sha,
		DRY_RUN: 'false',
		RUNNER_TEMP: runnerTemp,
		GITHUB_OUTPUT: output,
		GITHUB_STEP_SUMMARY: summaryPath,
	};
	const finished = (fingerprint) => ({
		id: 'base',
		status: 'FINISHED',
		createdAt: '2026-01-01T00:00:00Z',
		fingerprint: { hash: fingerprint },
	});
	const routeWith = (builds) => {
		writeFileSync(path.join(fake, 'fp.json'), JSON.stringify({ hash }));
		for (const [platform, list] of Object.entries(builds)) {
			writeFileSync(path.join(fake, `builds-${platform}.json`), JSON.stringify(list));
		}
		writeFileSync(output, '');
		writeFileSync(summaryPath, '');
		const result = runShell(run, { cwd: dir, env });
		assert.equal(result.status, 0, result.stderr);
		const lines = readFileSync(output, 'utf8').split('\n');
		return { stdout: result.stdout, lines, summary: readFileSync(summaryPath, 'utf8') };
	};

	const buildSha = 'd'.repeat(40);
	const pending = {
		id: 'pending',
		status: 'IN_PROGRESS',
		createdAt: '2026-02-01T00:00:00Z',
		gitCommitHash: buildSha,
		fingerprint: { hash },
	};
	const held = routeWith({
		android: [finished('c'.repeat(40)), pending],
		ios: [finished('c'.repeat(40))],
	});
	for (const line of [
		'android_route=wait',
		`android_build_sha=${buildSha}`,
		'ios_route=store',
		'ota_platform=',
		'store_platform=ios',
		'waiting=android',
	]) {
		assert.ok(held.lines.includes(line), `${line} in GITHUB_OUTPUT:\n${held.lines.join('\n')}`);
	}
	assert.match(held.summary, /^\| android \| wait \|/m);
	const message = `android: a production build pending with this runtime is still building at ${buildSha}; when it finishes, re-run the failed jobs of this run and the release goes out as an update`;
	assert.ok(held.summary.split('\n').includes(message), held.summary);
	assert.ok(held.stdout.includes(`::error::${message}`), held.stdout);

	const ready = routeWith({ android: [finished(hash)], ios: [finished(hash)] });
	for (const line of ['ota_platform=all', 'store_platform=', 'waiting=']) {
		assert.ok(ready.lines.includes(line), `${line} in GITHUB_OUTPUT:\n${ready.lines.join('\n')}`);
	}
	assert.doesNotMatch(ready.stdout, /::error::/);
});

test('release-native fails the route job on a hold and still ships the ready platform', () => {
	const workflow = readWorkflow('release-native.yml');
	const steps = workflow.jobs.route.steps.map(({ name }) => name);
	const holdName = '⏳ Hold a platform whose runtime is still building';
	assert.equal(steps[steps.indexOf('🧭 Route each platform') + 1], holdName);
	const hold = findStep(workflow, 'route', holdName);
	assert.equal(hold.if, "${{ steps.route.outputs.waiting != '' }}");
	const result = runShell(hold.run, { env: { WAITING: 'android' } });
	assert.notEqual(result.status, 0);
	assert.match(result.stdout, /re-run the failed jobs of this run/);
	// A hold leaves route red; the other platform's job must still run.
	for (const job of ['ota', 'store']) {
		assert.ok(workflow.jobs[job].if.startsWith('${{ !cancelled() && '), job);
		assert.doesNotMatch(workflow.jobs[job].if, /\|\|/);
	}
});

test('the web-bundle retention keeps the previous build inventory; a root file the build does not carry is dropped', () => {
	const publish = readWorkflow('publish-web-bundle.yml');
	const step = publish.jobs.publish.steps.find(({ name }) =>
		String(name).startsWith('🚀 Publish to web-bundle')
	);
	assert.ok(step, 'publish step');
	// Both lanes publish to the same branch. Hashed _expo/ files the previous
	// build emitted (its publish-inventory.txt) stay for edges still serving its
	// metadata.json; a root file the new build does not carry (another lane's
	// worker or wasm) must go at once, or the lane tag script refuses the bundle
	// (1.11.11, 2026-11-06).
	const run = step.run;
	const readInventory = run.indexOf('git show "HEAD:$INVENTORY"');
	assert.match(run, /INVENTORY=build\/publish-inventory\.txt/);
	const loopStart = run.indexOf('git ls-files build | while read');
	assert.ok(
		readInventory > 0 && readInventory < loopStart,
		'the previous inventory is read before the loop'
	);
	const loop = run.slice(loopStart, run.indexOf('\ndone', loopStart));
	const drop = loop.indexOf(
		'*) echo "dropping $path (a root file this build does not carry)"; git rm -q "$path"; continue ;;'
	);
	const listed = loop.indexOf('grep -Fxq -- "${path#build/}" <<< "$previous_inventory"');
	assert.ok(drop > 0, 'root files this build does not carry are dropped');
	assert.ok(
		loop.indexOf('*/*) ;;') > 0 && loop.indexOf('*/*) ;;') < drop,
		'hashed _expo/ files fall through to the inventory check'
	);
	assert.ok(listed > drop, 'the drop runs before the inventory check; listed files are kept');
	// The new inventory comes from the fresh build, after the loop, never into
	// $BUILD_DIR (the CDN job uploads it), and before git add -A publishes it.
	const write = run.indexOf(
		'(cd "$BUILD_DIR" && find _expo -type f | LC_ALL=C sort) > "$INVENTORY"'
	);
	assert.ok(write > loopStart + loop.length, 'the inventory is written after the retention loop');
	assert.ok(write < run.indexOf('git add -A'), 'the inventory is written before git add -A');
});

test('a main-branch web bundle is gated on its worker RXDB_VERSION against its lane', () => {
	const publish = readWorkflow('publish-web-bundle.yml');
	const steps = publish.jobs.publish.steps.map(({ name }) => name);
	const stage = findStep(
		publish,
		'publish',
		'📌 Stage the worker/lane gate from the workflow revision'
	);
	const gate = findStep(
		publish,
		'publish',
		"🧬 Gate the worker's RXDB_VERSION against its bundle lane"
	);
	for (const step of [stage, gate]) assert.match(step.if, /bundle_branch != 'next'/);
	// Staged from THIS workflow revision: an older monorepo_ref has no gate script.
	assert.ok(steps.indexOf(stage.name) < steps.indexOf('📥 Check out monorepo'));
	assert.ok(steps.indexOf('🔨 Build web bundle') < steps.indexOf(gate.name));
	assert.ok(steps.indexOf(gate.name) < steps.findIndex((name) => name.startsWith('🚀 Publish')));
	// The whole build directory: every worker the plugin vendors (sqlite, indexeddb, opfs).
	assert.match(gate.run, /check-worker-rxdb-lane\.sh" apps\/web\/build "\$APP_VERSION"/);
	assert.match(gate.run, /args=\(--bundle-rxdb "\$BUNDLE_RXDB"\)/);
	// A bundle with no worker at all is a broken build, not a vacuous pass.
	assert.doesNotMatch(gate.run, /--worker-optional/);
	// The frozen-lane override is opt-in per dispatch, never the default.
	assert.equal(publish.on.workflow_dispatch.inputs.allow_frozen_lane.default, false);
	// tag-web-bundle.sh reads the app version at the SHA in the commit message.
	const checkout = findStep(publish, 'publish', '📥 Check out monorepo');
	assert.match(checkout.with.ref, /steps\.monorepo-sha\.outputs\.sha/);
});

test('main push E2E proof: wiring', () => {
	const workflow = readWorkflow('deploy.yml');
	const changes = workflow.jobs.changes;
	assert.equal(changes.outputs.e2e_proof, '${{ steps.proof.outputs.e2e_proof }}');
	assert.deepEqual(changes.permissions, {
		contents: 'read',
		actions: 'read',
		'pull-requests': 'read',
	});
	const step = findStep(workflow, 'changes', '🪞 Find a PR run that already passed this tree');
	assert.equal(step.id, 'proof');
	assert.equal(step.if, "github.event_name == 'push' && github.ref == 'refs/heads/main'");
	assert.deepEqual(step.env, { GH_TOKEN: '${{ github.token }}', SHA: '${{ github.sha }}' });
	assert.equal(step.run, '.github/scripts/main-push-e2e-proof.sh');
	assert.equal(changes.steps[changes.steps.indexOf(step) - 1].name, '🛤 Resolve E2E lane');
	for (const job of ['e2e', 'e2e-setup']) {
		assert.ok(workflow.jobs[job].if.includes("needs.changes.outputs.e2e_proof == ''"));
	}
	assert.equal(
		findStep(workflow, 'e2e-gate', 'Check shard results').env.E2E_PROOF,
		'${{ needs.changes.outputs.e2e_proof }}'
	);
});

test('main push E2E proof: script', () => {
	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-main-push-proof-'));
	const binDir = path.join(workspace, 'bin');
	const output = path.join(workspace, 'output');
	const summary = path.join(workspace, 'summary');
	mkdirSync(binDir);
	writeFileSync(
		path.join(binDir, 'gh'),
		`#!/usr/bin/env bash
[ "$#" = 2 ] && [ "$1" = api ] || exit 1
case "$2" in
  repos/wcpos/monorepo/git/commits/pushed) printf '%s' "$GH_PUSH" ;;
  repos/wcpos/monorepo/commits/pushed/pulls) [ "$GH_PULLS_FAIL" != 1 ] || exit 1; printf '%s' "$GH_PULLS" ;;
  repos/wcpos/monorepo/git/commits/pr-head) printf '%s' "$GH_HEAD" ;;
  'repos/wcpos/monorepo/actions/workflows/deploy.yml/runs?head_sha=pr-head&event=pull_request&status=completed&per_page=10') printf '%s' "$GH_RUNS" ;;
  'repos/wcpos/monorepo/actions/runs/2/jobs?per_page=100') printf '%s' "$GH_NEW_JOBS" ;;
  'repos/wcpos/monorepo/actions/runs/1/jobs?per_page=100') printf '%s' "$GH_OLD_JOBS" ;;
  *) exit 1 ;;
esac
`,
		{ mode: 0o755 }
	);
	const pr = {
		number: 42,
		merged_at: '2026-11-20T12:00:00Z',
		base: { ref: 'main' },
		head: { sha: 'pr-head' },
	};
	const older = {
		id: 1,
		created_at: '2026-11-19T12:00:00Z',
		html_url: 'https://github.test/runs/1',
	};
	const newer = {
		id: 2,
		created_at: '2026-11-20T12:00:00Z',
		html_url: 'https://github.test/runs/2',
	};
	const gate = { name: '🎭 E2E Tests', conclusion: 'success' };
	const shards = Array.from({ length: 6 }, (_, index) => ({
		name: `🎭 E2E Tests (${index + 1}/6)`,
		conclusion: 'success',
	}));
	const green = { jobs: [gate, ...shards] };
	const failed = { jobs: [gate, ...shards.slice(0, 5), { ...shards[5], conclusion: 'failure' }] };
	const run = (overrides = {}, expected = '') => {
		writeFileSync(output, '');
		writeFileSync(summary, '');
		const result = runShell('.github/scripts/main-push-e2e-proof.sh', {
			env: {
				PATH: `${binDir}:${process.env.PATH}`,
				GITHUB_REPOSITORY: 'wcpos/monorepo',
				SHA: 'pushed',
				GITHUB_OUTPUT: output,
				GITHUB_STEP_SUMMARY: summary,
				GH_PUSH: JSON.stringify({ tree: { sha: 'same-tree' } }),
				GH_PULLS: JSON.stringify([pr]),
				GH_PULLS_FAIL: '',
				GH_HEAD: JSON.stringify({ tree: { sha: 'same-tree' } }),
				GH_RUNS: JSON.stringify({ workflow_runs: [newer] }),
				GH_NEW_JOBS: JSON.stringify(green),
				GH_OLD_JOBS: JSON.stringify(green),
				...overrides,
			},
		});
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.equal(readFileSync(output, 'utf8'), `e2e_proof=${expected}\n`);
		const summaryText = readFileSync(summary, 'utf8');
		if (expected) {
			const message = `Web E2E skipped on this main push: tree same-tree equals PR #42 head pr-head, which passed all 6 web E2E shards in ${expected}\n`;
			assert.equal(result.stdout, message);
			assert.equal(summaryText, message);
		} else {
			assert.match(result.stdout, /^No web E2E proof: [^\n]+\n$/);
			assert.equal(summaryText, '');
		}
	};
	try {
		run({}, newer.html_url);
		run({ GH_HEAD: JSON.stringify({ tree: { sha: 'different-tree' } }) });
		run({ GH_NEW_JOBS: JSON.stringify(failed) });
		run({ GH_NEW_JOBS: JSON.stringify({ jobs: [gate, ...shards.slice(0, 5)] }) });
		run({
			GH_NEW_JOBS: JSON.stringify({
				jobs: [gate, { name: '🎭 E2E Tests (1/1)', conclusion: 'success' }],
			}),
		});
		run({ GH_PULLS: JSON.stringify([{ ...pr, merged_at: null }]) });
		run({ GH_PULLS: JSON.stringify([{ ...pr, base: { ref: 'next' } }]) });
		run(
			{
				GH_RUNS: JSON.stringify({ workflow_runs: [older, newer] }),
				GH_NEW_JOBS: JSON.stringify(failed),
			},
			older.html_url
		);
		run({ GH_RUNS: JSON.stringify({ workflow_runs: [older, newer] }) }, newer.html_url);
		run({ GH_PULLS_FAIL: '1' });
		run({ GH_NEW_JOBS: JSON.stringify({ jobs: shards }) });
		run({ GH_NEW_JOBS: JSON.stringify({ jobs: [{ ...gate, conclusion: 'failure' }, ...shards] }) });
		for (const key of ['GH_PUSH', 'GH_PULLS', 'GH_HEAD', 'GH_RUNS', 'GH_NEW_JOBS']) {
			for (const reply of ['', 'not-json', '{}']) run({ [key]: reply });
		}
		run({ GH_PULLS: JSON.stringify([{ ...pr, head: {} }]) });
		run({ GH_RUNS: JSON.stringify({ workflow_runs: [{ ...newer, html_url: null }] }) });
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('main push E2E proof: gate', () => {
	const step = findStep(readWorkflow('deploy.yml'), 'e2e-gate', 'Check shard results');
	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-main-push-gate-'));
	const summary = path.join(workspace, 'summary');
	const env = {
		CHANGES_RESULT: 'success',
		DEPLOY_RESULT: 'success',
		DEPLOY_URL: 'https://production.test',
		COLD_START_RESULT: 'success',
		E2E_RESULT: 'skipped',
		EVENT_NAME: 'push',
		E2E_PROOF: 'https://github.test/runs/2',
		BASE_REF: 'main',
		SKIP_E2E_INPUT: '',
		GITHUB_STEP_SUMMARY: summary,
	};
	try {
		const proved = runShell(step.run, { env });
		assert.equal(proved.status, 0, proved.stdout + proved.stderr);
		assert.ok(proved.stdout.includes(env.E2E_PROOF));
		assert.equal(
			readFileSync(summary, 'utf8'),
			`⏭️ Web E2E skipped: this tree already passed all 6 web E2E shards in ${env.E2E_PROOF}\n`
		);
		const unproved = runShell(step.run, { env: { ...env, E2E_PROOF: '' } });
		assert.notEqual(unproved.status, 0);
		assert.match(unproved.stdout, /A deployment URL was published/);
		const coldFailure = runShell(step.run, { env: { ...env, COLD_START_RESULT: 'failure' } });
		assert.notEqual(coldFailure.status, 0);
		assert.match(coldFailure.stdout, /Cold-start verification did not pass/);
		const pullRequest = runShell(step.run, {
			env: { ...env, EVENT_NAME: 'pull_request', COLD_START_RESULT: 'skipped' },
		});
		assert.notEqual(pullRequest.status, 0);
		assert.match(pullRequest.stdout, /A deployment URL was published/);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('the release gate requires the push verification of the SHA and fails closed', () => {
	const action = readAction('require-green-main/action.yml');
	assert.equal(action.runs.using, 'composite');
	const step = action.runs.steps.find(({ run }) => run);
	assert.ok(step, 'release gate is missing its shell step');
	// Only the `push` Deploy run on main counts — a PR/preview run of the same
	// SHA verified a preview, not the artifact that ships.
	assert.match(
		step.run,
		/workflows\/deploy\.yml\/runs\?head_sha=\$\{RELEASE_SHA\}&event=push&branch=main/
	);

	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-release-gate-'));
	const binDir = path.join(workspace, 'bin');
	mkdirSync(binDir);
	// The fake gh answers the runs query and the jobs query from two env vars.
	writeFileSync(
		path.join(binDir, 'gh'),
		'#!/usr/bin/env bash\ncase "$*" in *"/runs?"*) printf \'%s\' "$GH_RUNS" ;; *"/jobs"*) printf \'%s\' "$GH_JOBS" ;; *) exit 1 ;; esac\n',
		{ mode: 0o755 }
	);
	const gate = (conclusion) => ({ jobs: [{ name: '🎭 E2E Tests', conclusion }] });
	const summary = path.join(workspace, 'summary');
	const run = ({ runs = [], jobs = gate('success'), override = '', overrideField }) => {
		writeFileSync(summary, '');
		return runShell(step.run, {
			env: {
				PATH: `${binDir}:${process.env.PATH}`,
				GITHUB_REPOSITORY: 'wcpos/monorepo',
				GITHUB_STEP_SUMMARY: summary,
				RELEASE_SHA: '0123456789abcdef',
				RELEASE_OVERRIDE: override,
				GH_RUNS: JSON.stringify({ workflow_runs: runs }),
				GH_JOBS: JSON.stringify(jobs),
				...(overrideField === undefined ? {} : { OVERRIDE_FIELD: overrideField }),
			},
			unsetEnv: overrideField === undefined ? ['OVERRIDE_FIELD'] : [],
		});
	};
	const completed = (id, created_at) => ({ id, status: 'completed', created_at });

	try {
		// The NEWEST push run decides, even when an older one failed.
		const success = run({
			runs: [completed(1, '2026-08-28T10:00:00Z'), completed(2, '2026-08-29T10:00:00Z')],
		});
		assert.equal(success.status, 0, success.stdout + success.stderr);
		assert.match(success.stdout, /run 2\)/);

		const failure = run({ runs: [completed(3, '2026-08-29T10:00:00Z')], jobs: gate('failure') });
		assert.notEqual(failure.status, 0);
		assert.match(failure.stdout + failure.stderr, /0123456789abcdef: failure \(run 3\)/);
		assert.match(failure.stdout + failure.stderr, /I accept a red main/);
		// The refusal reaches the step summary whether or not there is a field.
		assert.match(readFileSync(summary, 'utf8'), /I accept a red main/);

		const inProgress = run({
			runs: [{ id: 4, status: 'in_progress', created_at: '2026-08-29T11:00:00Z' }],
		});
		assert.notEqual(inProgress.status, 0);
		assert.match(inProgress.stdout + inProgress.stderr, /still in_progress \(run 4\)/);

		const missing = run({});
		assert.notEqual(missing.status, 0);
		assert.match(missing.stdout + missing.stderr, /no main verification found/);

		const overridden = run({ override: 'I accept a red main' });
		assert.equal(overridden.status, 0, overridden.stdout + overridden.stderr);
		assert.match(overridden.stdout, /::warning::release gate overridden/);

		// Called from release-native there is no field to type the phrase into,
		// so each refusal says what to do instead and never names the phrase.
		assert.equal(action.inputs.override_field.default, 'true');
		const noField = { overrideField: 'false' };
		const redShard =
			/Re-run the failed E2E shard of Deploy run 3 for 0123456789abcdef, then re-run the failed jobs of this run\./;
		const red = run({
			...noField,
			runs: [completed(3, '2026-08-29T10:00:00Z')],
			jobs: gate('failure'),
		});
		assert.notEqual(red.status, 0);
		assert.match(red.stdout + red.stderr, redShard);
		assert.doesNotMatch(red.stdout + red.stderr, /I accept a red main/);
		assert.match(readFileSync(summary, 'utf8'), redShard);

		const waiting = run({
			...noField,
			runs: [{ id: 4, status: 'in_progress', created_at: '2026-08-29T11:00:00Z' }],
		});
		assert.notEqual(waiting.status, 0);
		assert.match(
			waiting.stdout + waiting.stderr,
			/Wait for Deploy run 4 to finish, then re-run the failed jobs of this run\./
		);
		assert.doesNotMatch(waiting.stdout + waiting.stderr, /I accept a red main/);

		const absent = run(noField);
		assert.notEqual(absent.status, 0);
		assert.match(
			absent.stdout + absent.stderr,
			/Release a SHA that main's push Deploy run verified\./
		);
		assert.doesNotMatch(absent.stdout + absent.stderr, /I accept a red main/);

		const green = run({ ...noField, runs: [completed(2, '2026-08-29T10:00:00Z')] });
		assert.equal(green.status, 0, green.stdout + green.stderr);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('native E2E pull requests are planned and restricted to trusted non-draft changes', () => {
	const workflow = readWorkflow('e2e-native.yml');
	const planner = workflow.jobs.changes.steps.find(
		(step) => step.uses === './.github/actions/ci-plan'
	);

	assert.deepEqual(workflow.on.pull_request.types, [
		'opened',
		'synchronize',
		'reopened',
		'ready_for_review',
	]);
	assert.ok(planner, 'e2e-native.yml changes job does not use the shared planner');
	assert.equal(planner.with['base-sha'], '${{ github.event.pull_request.base.sha }}');
	assert.match(workflow.jobs.build.if, /needs\.changes\.outputs\.native != 'none'/);
	assert.match(workflow.jobs.build.if, /github\.actor != 'dependabot\[bot\]'/);
	assert.match(
		workflow.jobs.build.if,
		/github\.event\.pull_request\.head\.repo\.full_name == github\.repository/
	);
});

test('PRs targeting next skip both E2E suites and their gates accept the skip', () => {
	// Owner ruling 2026-09-03: the dev trunk is explored by hand on dev-next;
	// the store cannot serve several PR runs at once. Both suites skip on a
	// next-target PR and both aggregators report that as a legitimate skip
	// (an unexplained skip is still a gate failure).
	const deploy = readWorkflow('deploy.yml');
	assert.match(deploy.jobs.e2e.if, /github\.base_ref != 'next'/);
	const e2eGate = findStep(deploy, 'e2e-gate', 'Check shard results');
	assert.equal(e2eGate.env.BASE_REF, '${{ github.base_ref }}');
	assert.match(e2eGate.run, /"\$\{BASE_REF:-\}" = "next"/);

	const native = readWorkflow('e2e-native.yml');
	assert.match(native.jobs.build.if, /github\.base_ref != 'next'/);
	const nativeGate = findStep(native, 'native-gate', 'Check native results');
	assert.equal(nativeGate.env.BASE_REF, '${{ github.base_ref }}');
	assert.match(nativeGate.run, /"\$\{BASE_REF:-\}" = "next"/);
	// The exemption must be evaluated BEFORE the build-result check, or a
	// skipped build reads as a failed dev-client resolution.
	assert.ok(
		nativeGate.run.indexOf('"${BASE_REF:-}" = "next"') <
			nativeGate.run.indexOf('Native dev-client resolution did not succeed')
	);

	// Execute the web gate: a next-target PR whose deploy succeeded but whose
	// shards were skipped passes; the same shape against main still fails
	// closed (a published preview with no shards is the silent-no-run trap).
	const webEnv = {
		CHANGES_RESULT: 'success',
		COLD_START_RESULT: 'skipped',
		DEPLOY_RESULT: 'success',
		DEPLOY_URL: 'https://preview.test',
		E2E_RESULT: 'skipped',
		EVENT_NAME: 'pull_request',
		SKIP_E2E_INPUT: '',
	};
	const nextTarget = runShell(e2eGate.run, { env: { ...webEnv, BASE_REF: 'next' } });
	assert.equal(nextTarget.status, 0, nextTarget.stdout + nextTarget.stderr);
	assert.match(nextTarget.stdout, /targeting next/);
	const nextDeployFailed = runShell(e2eGate.run, {
		env: { ...webEnv, BASE_REF: 'next', DEPLOY_RESULT: 'failure', DEPLOY_URL: '' },
	});
	assert.notEqual(nextDeployFailed.status, 0, nextDeployFailed.stdout + nextDeployFailed.stderr);
	const nextDeployUrlMissing = runShell(e2eGate.run, {
		env: { ...webEnv, BASE_REF: 'next', DEPLOY_URL: '' },
	});
	assert.notEqual(
		nextDeployUrlMissing.status,
		0,
		nextDeployUrlMissing.stdout + nextDeployUrlMissing.stderr
	);
	const mainTarget = runShell(e2eGate.run, { env: { ...webEnv, BASE_REF: 'main' } });
	assert.notEqual(mainTarget.status, 0, mainTarget.stdout + mainTarget.stderr);
	// A push to main has no base_ref; the exemption must not fire there.
	const mainPush = runShell(e2eGate.run, {
		env: { ...webEnv, EVENT_NAME: 'push', BASE_REF: '' },
	});
	assert.notEqual(mainPush.status, 0, mainPush.stdout + mainPush.stderr);
});

test('native E2E routes next-target PRs to the next store', () => {
	const workflow = readWorkflow('e2e-native.yml');

	// A PR is routed by its base, a push by its ref, a manual dispatch by the
	// `ref` INPUT (what the build job checks out — github.ref_name on a
	// dispatch is only where the workflow file came from), and a run that
	// belongs to neither trunk gets NO store (the seed refuses an empty one)
	// rather than the old default of dev-pro — see the deploy.yml lane test.
	assert.equal(
		workflow.env.E2E_STORE_URL,
		"${{ (github.base_ref == 'next' || (github.event_name == 'push' && github.ref_name == 'next') || (github.event_name == 'workflow_dispatch' && inputs.ref == 'next')) && 'https://dev-next.wcpos.com' || (github.base_ref == 'main' || (github.event_name == 'push' && github.ref_name == 'main') || (github.event_name == 'workflow_dispatch' && inputs.ref == 'main')) && 'https://dev-pro.wcpos.com' || '' }}"
	);
	const checkout = workflow.jobs.build.steps.find((step) => step.with && 'ref' in step.with);
	assert.equal(
		checkout && checkout.with.ref,
		'${{ github.event.inputs.ref || github.sha }}',
		'the dispatch checkout ref changed; the store expression above must route by the same input'
	);
	const emptyStore = spawnSync(
		process.execPath,
		['--input-type=module', '--eval', "await import('./scripts/e2e-native-seed.mjs');"],
		{
			cwd: ROOT,
			encoding: 'utf8',
			env: {
				...process.env,
				E2E_STORE_URL: '',
				E2E_PRODUCT_WRITER_USER: 'writer',
				E2E_PRODUCT_WRITER_PASS: 'password',
			},
		}
	);
	assert.notEqual(emptyStore.status, 0, 'the native seed accepted an EMPTY store URL');
	assert.match(emptyStore.stderr, /E2E_STORE_URL is empty/);

	// A 404, not a 503: the seed retries transient statuses for a minute
	// (store-transient-retry.mjs), and this test is about routing, not retries.
	// A permanent 503 here would cost five real ten-second sleeps per run.
	const seed = spawnSync(
		process.execPath,
		[
			'--input-type=module',
			'--eval',
			"globalThis.fetch = async () => new Response(null, { status: 404 }); await import('./scripts/e2e-native-seed.mjs');",
		],
		{
			cwd: ROOT,
			encoding: 'utf8',
			env: {
				...process.env,
				E2E_STORE_URL: 'https://dev-next.wcpos.com',
				E2E_PRODUCT_WRITER_USER: 'writer',
				E2E_PRODUCT_WRITER_PASS: 'password',
			},
		}
	);

	assert.notEqual(seed.status, 0);
	assert.match(seed.stderr, /Store unreachable: https:\/\/dev-next\.wcpos\.com → HTTP 404/);
});

test('native E2E does not retry a login-page 404', () => {
	const seed = spawnSync(
		process.execPath,
		[
			'--input-type=module',
			'--eval',
			`let loginCalls = 0;
globalThis.setTimeout = (fn) => { fn(); return 0; };
globalThis.fetch = async (url) => {
	if (String(url).endsWith('/wp-json')) return new Response(null, { status: 200 });
	loginCalls += 1;
	return new Response(\`<title>login attempt \${loginCalls}</title>\`, { status: 404 });
};
await import('./scripts/e2e-native-seed.mjs');`,
		],
		{
			cwd: ROOT,
			encoding: 'utf8',
			env: {
				...process.env,
				E2E_PRODUCT_WRITER_USER: 'writer',
				E2E_PRODUCT_WRITER_PASS: 'password',
			},
		}
	);

	assert.notEqual(seed.status, 0);
	assert.match(seed.stderr, /login page unusable: HTTP 404 \(not OK\) title="login attempt 1"/);
	assert.doesNotMatch(seed.stderr, /retrying/);
});

test('native E2E concurrency isolates pull requests and supersedes stale main pushes', () => {
	const { concurrency } = readWorkflow('e2e-native.yml');

	// PRs keep per-PR groups (newest head supersedes within one PR only).
	assert.match(concurrency.group, /github\.event\.pull_request\.number/);
	// Main PUSHES share one group so the newest main head cancels queued AND
	// running older-head runs (owner ruling 2026-09-01: latest head wins —
	// ~10 queued 1-2h runs blocked the 1.10.5 release). Attempt>1 re-runs
	// stay run-unique so a deliberate re-run is never killed by the next merge.
	assert.match(
		concurrency.group,
		/github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/
	);
	assert.match(
		concurrency.group,
		/native-main-\{0\}', github\.run_attempt != '1' && github\.run_id \|\| 'push'/
	);
	// Supersession on a PR is inert without cancellation.
	// Only a PR's newest head cancels a running run. A main push run must
	// complete: since 2026-09-03 it is the only device coverage for app JS,
	// and merges land minutes apart (run 33740497846 lost both iOS jobs to
	// the next merge four minutes in).
	assert.equal(concurrency['cancel-in-progress'], "${{ github.event_name == 'pull_request' }}");
	assert.notEqual(concurrency.group, '${{ github.workflow }}');
});

test('native E2E Metro serves a non-lazy bundle on both platforms', () => {
	const workflow = readWorkflow('e2e-native.yml');
	// A production-mode lazy bundle throws on native when import() fetches a chunk.
	const metroSteps = Object.values(workflow.jobs)
		.flatMap((job) => job.steps ?? [])
		.filter((step) => typeof step.run === 'string' && step.run.includes('expo start'));

	assert.equal(metroSteps.length, 2);
	for (const step of metroSteps) {
		assert.equal(step.env?.EXPO_NO_METRO_LAZY, '1', step.name);
	}
});

test('native E2E switches the storage probe on for dispatched Android runs only', () => {
	const workflow = readWorkflow('e2e-native.yml');
	// Push and PR runs test the bundle as shipped; only a dispatch carries the probe (#3340).
	const metroSteps = Object.values(workflow.jobs)
		.flatMap((job) => job.steps ?? [])
		.filter((step) => typeof step.run === 'string' && step.run.includes('expo start'));
	const isAndroid = (step) => step.run.includes('runtimeversion:resolve --platform android');
	const android = metroSteps.filter(isAndroid);
	const ios = metroSteps.filter((step) => !isAndroid(step));

	assert.equal(android.length, 1);
	assert.equal(ios.length, 1);
	assert.equal(
		android[0].env?.EXPO_PUBLIC_WCPOS_STORAGE_PROBE,
		"${{ github.event_name == 'workflow_dispatch' && '1' || '' }}"
	);
	assert.equal(Object.hasOwn(ios[0].env ?? {}, 'EXPO_PUBLIC_WCPOS_STORAGE_PROBE'), false);
});

test("native E2E pre-warm requests the device's bundle URL on both platforms", () => {
	const workflow = readWorkflow('e2e-native.yml');
	// The bundle cache keys on the URL's host: warm the one the dev client asks for (#3345).
	const runs = Object.values(workflow.jobs)
		.flatMap((job) => (job.steps ?? []).map((step) => step.run ?? ''))
		.join('\n');

	for (const platform of ['android', 'ios']) {
		assert.ok(
			runs.includes(
				`BUNDLE_URL=$(curl -sf -H "expo-platform: ${platform}" -H 'Forwarded: host="localhost:8081";proto=http' http://localhost:8081/ | jq -r '.launchAsset.url')`
			),
			platform
		);
	}
	const relativeUrl =
		'case "$BUNDLE_URL" in http*) ;; *) BUNDLE_URL="http://localhost:8081/$BUNDLE_URL" ;; esac';
	assert.equal(runs.split(relativeUrl).length - 1, 2);
});

test('native E2E connects to the store the workflow seeds, dev-pro when none is passed', () => {
	// The workflow passes the store with `-e`. A flow's own env entry would shadow it,
	// leaving the seeded product in another store.
	const workflow = readWorkflow('e2e-native.yml');
	assert.match(workflow.env.E2E_STORE_URL, /'https:\/\/dev-pro\.wcpos\.com'/);
	for (const filename of ['01-clean-launch-connect.yml', '02-auth-setup.yml']) {
		const documents = parseAllDocuments(
			readFileSync(path.join(ROOT, 'apps', 'main', '.maestro', 'flows', filename), 'utf8')
		);
		const { env } = documents[0].toJS();
		assert.equal(env.STORE_URL, undefined, filename);
	}
	const runs = JSON.stringify(workflow).match(/maestro (--udid \S+ )?test (-e STORE_URL=\S+)?/g);
	assert.deepEqual(runs.map((run) => run.endsWith('{E2E_STORE_URL}\\"')), Array(5).fill(true));
	const fallback = "typeof STORE_URL === 'undefined' ? 'https://dev-pro.wcpos.com' : STORE_URL";
	assert.equal(JSON.stringify(readMaestroFlow('02-auth-setup.yml')).split(fallback).length, 5);
});

test('native E2E probes the store before the flows and after a failure on both platforms', () => {
	// A cart add is a local write that queues behind the engine's catalogue applies, which
	// stretch with the store's response times: on 2026-11-08 flow 04 waited 30 s for
	// `cart-subtotal` on both phones while dev-pro answered in 4–8 s, and the red read as an
	// app regression for a day. deploy.yml has carried this probe since August; the native
	// lane says the same thing in the same voice, and never gates on it (#3206).
	const workflow = readWorkflow('e2e-native.yml');
	for (const jobName of ['android', 'ios']) {
		const steps = workflow.jobs[jobName].steps;
		const before = steps.find(({ name }) => name === '🩺 Probe store health before the flows');
		const after = steps.find(({ name }) => name === '🩺 Probe store health after a failure');
		assert.ok(before, `${jobName}: no pre-flow probe`);
		assert.ok(after, `${jobName}: no post-failure probe`);
		assert.match(
			before.run,
			/probe-store-health\.mjs --wait-until-healthy "\$E2E_STORE_URL"/,
			jobName
		);
		const timeout = before['timeout-minutes'];
		assert.ok(typeof timeout === 'number' && timeout > 10 && timeout <= 15, jobName);
		assert.match(after.run, /probe-store-health\.mjs "\$E2E_STORE_URL"/, jobName);
		for (const step of [before, after]) {
			assert.equal(step['continue-on-error'], true, `${jobName}: the probe reports, never gates`);
		}
		assert.equal(after.if, 'failure()', jobName);
		const maestro = steps.findIndex(({ name }) => /Run Maestro suite/.test(name ?? ''));
		assert.ok(steps.indexOf(before) < maestro && maestro < steps.indexOf(after), jobName);
	}
});

test('native E2E reports logger and direct console errors on both platforms', () => {
	const workflow = readWorkflow('e2e-native.yml');
	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-native-errors-'));
	const loggerError =
		'08-29 00:38:12.282 E unknown:ReactNative: console.error: 12:38:11 AM | ERROR : Error | Context: {"errorCode":"SYNC321"}, stack:';
	// `console.error:` is the real Android wire prefix captured in run 33222749557.
	const directError =
		'08-29 00:38:13.282 E unknown:ReactNative: console.error: WebView error: transport failed, stack:';

	try {
		for (const [jobName, logName] of [
			['android', 'logcat.txt'],
			['ios', 'app-console.log'],
		]) {
			const maestroDir = path.join(workspace, jobName, '.maestro', 'tests');
			const summaryPath = path.join(workspace, `${jobName}-summary.md`);
			mkdirSync(maestroDir, { recursive: true });
			writeFileSync(path.join(maestroDir, logName), `${loggerError}\n${directError}\n`);

			const step = findStep(workflow, jobName, '🔴 Surface app errors');
			const script = step.run
				.replaceAll('${{ matrix.device.name }}', 'phone')
				.replaceAll('/tmp/apperr', path.join(workspace, `${jobName}-apperr`))
				.replaceAll('/tmp/app-errors', path.join(workspace, `${jobName}-app-errors`));
			const result = runShell(script, {
				env: {
					GITHUB_STEP_SUMMARY: summaryPath,
					HOME: path.join(workspace, jobName),
					RUNNER_OS: jobName === 'android' ? 'Linux' : 'macOS',
				},
			});

			assert.equal(result.status, 0, result.stdout + result.stderr);
			assert.match(result.stdout, /ERROR : Error/);
			assert.match(result.stdout, /console\.error: WebView error: transport failed/);
			assert.match(readFileSync(summaryPath, 'utf8'), /App errors logged during this run \(2\)/);
		}
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

// A PASS with an absurd duration is a FAILURE. Run 33243418607 reported
// `[Passed] 03-authenticated-relaunch (45m 53s)` — a flow whose healthy time is
// 14-45 SECONDS — as green, beside a ::warning:: nobody read. The verdict and
// the duration are two independent pieces of evidence, and a tool's verdict is
// not the truth about the system.
function runTimingTriage(workflow, jobName, suiteLogContents) {
	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-native-timing-'));
	try {
		const maestroDir = path.join(workspace, '.maestro', 'tests');
		mkdirSync(maestroDir, { recursive: true });
		writeFileSync(path.join(maestroDir, 'suite.log'), suiteLogContents);
		const summaryPath = path.join(workspace, 'summary.md');
		writeFileSync(summaryPath, '');

		const step = findStep(workflow, jobName, '🕒 Flow timing triage');
		const script = step.run.replaceAll('${{ matrix.device.name }}', 'phone');
		const result = runShell(script, {
			env: { GITHUB_STEP_SUMMARY: summaryPath, HOME: workspace },
		});
		return { result, summary: readFileSync(summaryPath, 'utf8') };
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
}

test('a flow that passes absurdly slowly FAILS the job', () => {
	const workflow = readWorkflow('e2e-native.yml');

	for (const jobName of ['android', 'ios']) {
		// Verbatim from run 33243418607 — green, and 60x its healthy duration.
		const { result, summary } = runTimingTriage(
			workflow,
			jobName,
			'[Passed] 01-clean-launch-connect (1m 10s)\n' +
				'[Passed] 03-authenticated-relaunch (45m 53s)\n'
		);

		assert.notEqual(
			result.status,
			0,
			`${jobName}: a 45m "pass" must fail the job — green is not healthy`
		);
		assert.match(result.stdout, /::error title=absurd flow duration::/);
		assert.match(result.stdout, /03-authenticated-relaunch took 45m 53s/);
		// The healthy flow is not implicated.
		assert.doesNotMatch(result.stdout, /01-clean-launch-connect took/);
		assert.match(summary, /A pass with an absurd duration is a failure/);
	}
});

test('a suite that died before any flow does NOT fail the timing gate', () => {
	// The gate must fail on absurd durations and on NOTHING else. `grep`
	// finding no timing lines exits 1, so adding `set -o pipefail` here — the
	// reflex, and the right call elsewhere in this workflow (#1662) — would
	// turn "the job died before Maestro finished a flow" into a bogus timing
	// failure that masks the real cause. It is omitted on purpose: awk is the
	// last command in the pipeline, so the gate's exit 1 propagates anyway.
	const workflow = readWorkflow('e2e-native.yml');

	for (const jobName of ['android', 'ios']) {
		const { result } = runTimingTriage(
			workflow,
			jobName,
			'maestro exploded before running anything\n'
		);

		assert.equal(
			result.status,
			0,
			`${jobName}: an unparseable suite log must not fail the timing gate`
		);
		// Anchored to a COMMAND line: the step's comment explains why pipefail
		// is absent, so a bare /set -o pipefail/ matches the explanation.
		const step = findStep(workflow, jobName, '🕒 Flow timing triage');
		assert.doesNotMatch(
			step.run,
			/^[ \t]*set -[a-z]*o[a-z]* pipefail[ \t]*$/m,
			`${jobName}: pipefail turns an empty suite log into a bogus timing failure`
		);
	}
});

test('a healthy suite passes the timing gate', () => {
	// The gate must not fire on ordinary timings, including a legitimately
	// slow-but-sane flow between the warn (600s) and fail (1200s) thresholds.
	const workflow = readWorkflow('e2e-native.yml');

	for (const jobName of ['android', 'ios']) {
		const { result } = runTimingTriage(
			workflow,
			jobName,
			'[Passed] 01-clean-launch-connect (1m 10s)\n' +
				'[Passed] 04-cash-sale (2m 30s)\n' +
				'[Failed] 05-drawer-navigation (11m 00s)\n'
		);

		assert.equal(result.status, 0, `${jobName}: ${result.stdout}${result.stderr}`);
		assert.doesNotMatch(result.stdout, /::error/);
		// 11m is past the starvation threshold but under the gate: warn, not fail.
		assert.match(result.stdout, /::warning title=starvation-shaped::/);
	}
});

test('native E2E extracts app errors WITHOUT a length bound', () => {
	// Two silent-failure scars live in this one expression, and both produced a
	// report that looked like it worked:
	//
	//  * `grep -oE 'ERROR : .{0,300}'` — BSD grep (the macOS runners the iOS
	//    job uses) refuses a repetition count over 255 and the step then reports
	//    NOTHING while exiting 0. GNU grep on the Android runner accepts it, so
	//    it failed on exactly one platform.
	//
	//  * `grep -oE 'ERROR : .{0,200}'` — portable, but it TRUNCATED the answer
	//    mid-word: run 33241496921 captured the root cause of a full night's
	//    diagnosis as `"errorDetail":"Persisted scheduler runner ab` (#1677).
	//
	// So a bounded repetition against the log is banned outright. Capture from
	// the marker to end-of-line instead — no count, portable and complete.
	const workflow = readWorkflow('e2e-native.yml');

	for (const jobName of ['android', 'ios']) {
		const step = findStep(workflow, jobName, '🔴 Surface app errors');

		assert.doesNotMatch(
			step.run,
			/grep[^\n]*-o[^\n]*\{0,\d+\}/,
			`${jobName}: bounded-repetition grep truncates app errors — capture to end-of-line`
		);
		assert.match(step.run, /sed -n 's\/\.\*\\\(ERROR : \.\*\\\)\/\\1\/p'/);
	}
});

test('native E2E keeps the whole error line, not a prefix of it', () => {
	// Behavioural, not textual: feed the step the exact line that was truncated
	// in run 33241496921 and assert the decisive word survives. The literal
	// below is 268 characters from `ERROR : `, past both the 200 bound that
	// truncated it and the 255 BSD ceiling.
	const workflow = readWorkflow('e2e-native.yml');
	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-native-untruncated-'));
	const longError =
		'08-29 08:16:38.100 E unknown:ReactNative: console.error: 8:16:38 AM | ERROR : Error | Context: ' +
		'{"category":"wcpos.sync.engine","requirementId":"_r_12_:parent:products-browse-window",' +
		'"kind":"query","durationMs":561,"errorName":"Error",' +
		'"errorDetail":"Persisted scheduler runner aborted",' +
		'"type":"coverage.require.error","collection":"products","errorCode":"SYNC321"}';

	try {
		for (const [jobName, logName] of [
			['android', 'logcat.txt'],
			['ios', 'app-console.log'],
		]) {
			const maestroDir = path.join(workspace, jobName, '.maestro', 'tests');
			const summaryPath = path.join(workspace, `${jobName}-summary.md`);
			mkdirSync(maestroDir, { recursive: true });
			writeFileSync(path.join(maestroDir, logName), `${longError}\n`);

			const step = findStep(workflow, jobName, '🔴 Surface app errors');
			const script = step.run
				.replaceAll('${{ matrix.device.name }}', 'phone')
				.replaceAll('/tmp/apperr', path.join(workspace, `${jobName}-apperr`))
				.replaceAll('/tmp/app-errors', path.join(workspace, `${jobName}-app-errors`));
			const result = runShell(script, {
				env: {
					GITHUB_STEP_SUMMARY: summaryPath,
					HOME: path.join(workspace, jobName),
					RUNNER_OS: jobName === 'android' ? 'Linux' : 'macOS',
				},
			});

			assert.equal(result.status, 0, result.stdout + result.stderr);
			// The word the 200-char bound sliced off, and the tail after it.
			const summary = readFileSync(summaryPath, 'utf8');
			assert.match(summary, /Persisted scheduler runner aborted/, `${jobName}: truncated`);
			assert.match(summary, /SYNC321/, `${jobName}: lost the trailing error code`);
		}
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('the local native runner gives same-second runs separate artifact directories', () => {
	const timestamp = '20260829T120000Z';
	const first = runLocalNative({ platform: 'ios', timestamp });
	const second = runLocalNative({ platform: 'ios', timestamp });

	try {
		assert.equal(first.result.status, 0, first.result.stdout + first.result.stderr);
		assert.equal(second.result.status, 0, second.result.stdout + second.result.stderr);
		assert.ok(first.consolePath);
		assert.ok(second.consolePath);
		assert.notEqual(first.consolePath, second.consolePath);
		assert.match(first.consolePath, new RegExp(`${timestamp}-\\d+/app-console\\.log$`));
		assert.match(second.consolePath, new RegExp(`${timestamp}-\\d+/app-console\\.log$`));
	} finally {
		first.cleanup();
		second.cleanup();
	}
});

test('the local iOS runner selects a simulator matching the declared device class', () => {
	const run = runLocalNative({ platform: 'ios', device: 'tablet' });

	try {
		assert.equal(run.result.status, 0, run.result.stdout + run.result.stderr);
		assert.match(run.result.stdout, /22222222-2222-2222-2222-222222222222 \(tablet\)/);
		assert.match(run.trace, /maestro --udid 22222222-2222-2222-2222-222222222222/);
	} finally {
		run.cleanup();
	}
});

test('the local Android runner clears retained logcat entries before capture', () => {
	const run = runLocalNative({ platform: 'android' });

	try {
		assert.equal(run.result.status, 0, run.result.stdout + run.result.stderr);
		const commands = run.trace.split('\n');
		const clear = commands.indexOf('adb -s emulator-5554 logcat -c');
		const capture = commands.indexOf('adb -s emulator-5554 logcat -v threadtime');
		assert.notEqual(clear, -1, run.trace);
		assert.notEqual(capture, -1, run.trace);
		assert.ok(clear < capture, run.trace);
	} finally {
		run.cleanup();
	}
});

test('both native platforms record the screen for the whole run', () => {
	// Maestro saves ONE screenshot, at the moment of failure. Every CI
	// diagnosis is therefore backwards inference from an end state, and a still
	// is easy to misread — the same frame was read as a dev-launcher home
	// screen and as a slow product search before it turned out to be a red box
	// over a fully loaded POS (#1677). A recording is a background process and
	// ~50MB of artifact; it is the cheapest diagnostic in the suite.
	const workflow = readWorkflow('e2e-native.yml');

	const iosCapture = findStep(workflow, 'ios', '📱 Boot simulator and install app');
	assert.match(iosCapture.run, /simctl io "\$UDID" recordVideo/);
	assert.match(iosCapture.run, /--force/);

	// SIGINT, not SIGKILL: simctl finalizes the container on interrupt and a
	// killed recording uploads as an unplayable file, which is indistinguishable
	// from a recording that never ran.
	const finalize = findStep(workflow, 'ios', '🎬 Finalize screen recording');
	assert.match(finalize.run, /pkill -INT -f 'simctl io \.\* recordVideo'/);
	assert.equal(finalize.if, 'always()');

	// The Android emulator step carries its shell in `with.script`, and the
	// emulator-runner action executes that script LINE BY LINE, each line its
	// own `sh -c`. A continuation backslash there becomes a literal maestro
	// argument (run 33153806439), so the recorder must be a single line.
	const androidCapture = findStep(workflow, 'android', '📱 Run Maestro suite on emulator');
	const androidScript = androidCapture.with.script;
	assert.match(androidScript, /screenrecord/);
	const recorderLine = androidScript
		.split('\n')
		.find((line) => line.trimStart().startsWith('nohup sh -c') && line.includes('screenrecord'));
	assert.ok(recorderLine, 'missing executable Android screenrecord command');
	assert.doesNotMatch(
		recorderLine,
		/\\$/,
		'the screen recorder must be ONE line — a trailing backslash becomes a maestro argument'
	);
	assert.match(recorderLine, /screenrecord-loop\.pid/);
	assert.match(recorderLine, /stop-screenrecord/);

	// The emulator action stops the device as soon as its script returns, so the
	// active segment must be interrupted and its wrapper allowed to pull the file
	// before the script's final exit line.
	const androidLines = androidScript.split('\n');
	const finalizeIndex = androidLines.findIndex(
		(line) => line.includes('stop-screenrecord') && line.includes('pidof screenrecord')
	);
	const exitIndex = androidLines.findIndex((line) => line.includes('exit "$(cat'));
	assert.notEqual(finalizeIndex, -1, 'missing Android screenrecord finalization command');
	assert.ok(
		finalizeIndex < exitIndex,
		'Android screenrecord must finalize before the action exits'
	);
	assert.match(androidLines[finalizeIndex], /kill -2/);
	assert.match(androidLines[finalizeIndex], /kill -0/);
	assert.match(androidLines[finalizeIndex], /SCREENRECORD_SIGNALLED/);
});

test('native E2E searches every issue-comment page for its sticky report', () => {
	const workflow = readWorkflow('e2e-native.yml');
	const step = findStep(workflow, 'app-errors', '💬 Comment when the app logged errors');

	assert.match(
		step.with.script,
		/await github\.paginate\(\s*github\.rest\.issues\.listComments,\s*\{[^}]*per_page: 100[^}]*\}\s*\)/s
	);
});

test('web E2E bounds and deduplicates app errors when they arrive', () => {
	const watcher = readFileSync(path.join(ROOT, 'apps', 'main', 'e2e', 'test.ts'), 'utf8');

	assert.match(watcher, /const errors = new Set<string>\(\)/);
	assert.match(watcher, /errors\.size < MAX_REPORTED/);
	assert.match(watcher, /errors\.add\(/);
	assert.match(watcher, /additional distinct error\(s\) omitted/);
	assert.doesNotMatch(watcher, /errors\.push\(/);
});

test('the native E2E aggregator fails closed except for legitimate skips', () => {
	const gate = readWorkflow('e2e-native.yml').jobs['native-gate'];
	const baseEnv = {
		CHANGES_RESULT: 'success',
		BUILD_RESULT: 'success',
		ANDROID_RESULT: 'success',
		IOS_RESULT: 'success',
		NATIVE_PLAN: 'cachehit',
		EVENT_NAME: 'pull_request',
		IS_FORK: 'false',
		IS_DRAFT: 'false',
		IS_DEPENDABOT: 'false',
	};
	const runGate = (env) => runShell(gate.steps[0].run, { env: { ...baseEnv, ...env } });

	assert.equal(gate.if, 'always()');
	assert.deepEqual([...gate.needs].sort(), ['android', 'build', 'changes', 'ios']);

	const changesFailed = runGate({ CHANGES_RESULT: 'failure' });
	assert.notEqual(changesFailed.status, 0, changesFailed.stdout + changesFailed.stderr);

	const noNativeTier = runGate({ NATIVE_PLAN: 'none' });
	assert.equal(noNativeTier.status, 0, noNativeTier.stdout + noNativeTier.stderr);
	assert.match(noNativeTier.stdout + noNativeTier.stderr, /skipped/i);

	const fork = runGate({ IS_FORK: 'true' });
	assert.equal(fork.status, 0, fork.stdout + fork.stderr);

	// Dependabot PRs get no repository secrets, so `build` is excluded for them
	// (as in deploy.yml) and the gate must read that as a legitimate skip.
	const dependabot = runGate({ IS_DEPENDABOT: 'true', BUILD_RESULT: 'skipped' });
	assert.equal(dependabot.status, 0, dependabot.stdout + dependabot.stderr);
	assert.match(dependabot.stdout + dependabot.stderr, /skipped/i);

	const buildFailed = runGate({ BUILD_RESULT: 'failure' });
	assert.notEqual(buildFailed.status, 0, buildFailed.stdout + buildFailed.stderr);

	const androidSkipped = runGate({ ANDROID_RESULT: 'skipped' });
	assert.notEqual(androidSkipped.status, 0, androidSkipped.stdout + androidSkipped.stderr);

	// A PR targeting next skips the device suites entirely (owner ruling
	// 2026-09-03): build/android/ios all skipped is a legitimate pass there,
	// and the same shape against main is still a failed resolution.
	const nextTarget = runGate({
		BASE_REF: 'next',
		BUILD_RESULT: 'skipped',
		ANDROID_RESULT: 'skipped',
		IOS_RESULT: 'skipped',
	});
	assert.equal(nextTarget.status, 0, nextTarget.stdout + nextTarget.stderr);
	assert.match(nextTarget.stdout + nextTarget.stderr, /targeting next/);
	const mainTargetSkipped = runGate({
		BASE_REF: 'main',
		BUILD_RESULT: 'skipped',
		ANDROID_RESULT: 'skipped',
		IOS_RESULT: 'skipped',
	});
	assert.notEqual(mainTargetSkipped.status, 0, mainTargetSkipped.stdout + mainTargetSkipped.stderr);

	const allSucceeded = runGate({});
	assert.equal(allSucceeded.status, 0, allSucceeded.stdout + allSucceeded.stderr);
});

test('the dev-client resolve recovers the build from a main artifact before anyone spends', () => {
	// The cache is an LRU under a 10 GB repo quota; the dev client is read once
	// per main run, so it is evicted first (2026-09-03: gone within 40 minutes
	// of a hit, a PR lost its devices and main bought a $3 rebuild). The last
	// main artifact is the same bytes on a separate quota.
	const workflow = readWorkflow('e2e-native.yml');
	const names = workflow.jobs.build.steps.map((step) => step.name);
	const at = (name) => names.indexOf(name);
	assert.ok(
		at('♻️ Restore cached builds') < at("♻️ Recover builds from the last main run's artifact")
	);
	assert.ok(
		at("♻️ Recover builds from the last main run's artifact") <
			at('💸 Refuse an unrequested EAS build')
	);
	assert.ok(at('🏷 Stamp the builds with their cache key') < at('⬆️ Share builds with test jobs'));
	const refuse = findStep(workflow, 'build', '💸 Refuse an unrequested EAS build');
	assert.match(refuse.if, /steps\.recover\.outputs\.hit != 'true'/);
	const build = findStep(
		workflow,
		'build',
		'🛠 Build dev client on EAS (native fingerprint changed)'
	);
	assert.match(build.if, /steps\.recover\.outputs\.hit != 'true'/);
	const stamp = findStep(workflow, 'build', '🏷 Stamp the builds with their cache key');
	assert.match(stamp.run, /echo "\$CACHE_KEY" > e2e-builds\/cache-key/);

	// Money-bearing shell: a fake `gh` serves MOCK_ARTIFACTS as "<run>:<stamp>"
	// pairs, newest first; a run absent from the list has no artifact.
	const recover = findStep(
		workflow,
		'build',
		"♻️ Recover builds from the last main run's artifact"
	);
	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-devclient-recover-'));
	const binDir = path.join(workspace, 'bin');
	mkdirSync(binDir);
	writeFileSync(
		path.join(binDir, 'gh'),
		[
			'#!/usr/bin/env bash',
			'if [ "$1 $2" = "run list" ]; then printf "%s\n" $MOCK_RUNS; exit 0; fi',
			'if [ "$1 $2" = "run download" ]; then',
			'  shift 2; run=""; dir=""; while [ $# -gt 0 ]; do case "$1" in -R) shift;; -n) shift;; -D) dir="$2"; shift;; *) [ -z "$run" ] && run="$1";; esac; shift; done',
			'  for pair in $MOCK_ARTIFACTS; do if [ "${pair%%:*}" = "$run" ]; then echo "${pair#*:}" > "$dir/cache-key"; echo apk > "$dir/wcpos-e2e-android.apk"; echo ipa > "$dir/wcpos-e2e-ios.tar.gz"; exit 0; fi; done',
			'  exit 1',
			'fi',
			'exit 2',
		].join('\n') + '\n',
		{ mode: 0o755 }
	);
	const run = (env) => {
		const cwd = mkdtempSync(path.join(workspace, 'job-'));
		const temp = path.join(cwd, 'tmp');
		mkdirSync(temp);
		const outputs = path.join(cwd, 'outputs');
		writeFileSync(outputs, '');
		const result = runShell(recover.run, {
			cwd,
			env: {
				PATH: `${binDir}:${process.env.PATH}`,
				RUNNER_TEMP: temp,
				GITHUB_OUTPUT: outputs,
				GH_REPO: 'wcpos/monorepo',
				CACHE_KEY: 'e2e-native-devclient-fp1',
				FINGERPRINT: 'fp1',
				MOCK_RUNS: '333 222 111',
				MOCK_ARTIFACTS: '333:e2e-native-devclient-other 222:e2e-native-devclient-fp1',
				...env,
			},
		});
		return { ...result, outputs: readFileSync(outputs, 'utf8'), cwd };
	};

	try {
		// The newest artifact is another fingerprint's; the next one matches.
		const recovered = run({});
		assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
		assert.match(recovered.outputs, /^hit=true$/m);
		assert.match(
			recovered.stdout,
			/Recovered the dev client \(e2e-native-devclient-fp1\) from main run 222/
		);
		assert.equal(
			readFileSync(path.join(recovered.cwd, 'e2e-builds', 'wcpos-e2e-android.apk'), 'utf8'),
			'apk\n'
		);

		// A single-platform key is satisfied by main's platform=all artifact.
		const ios = run({ CACHE_KEY: 'e2e-native-devclient-fp1-ios' });
		assert.match(ios.outputs, /^hit=true$/m);

		// No artifact for this fingerprint: report, no files, and let the next step decide.
		const miss = run({ FINGERPRINT: 'fp9', CACHE_KEY: 'e2e-native-devclient-fp9' });
		assert.equal(miss.status, 0, miss.stdout + miss.stderr);
		assert.match(miss.outputs, /^hit=false$/m);
		assert.equal(existsSync(path.join(miss.cwd, 'e2e-builds')), false);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('the shared setup action saves one turbo cache entry per OS per day, from main only', () => {
	// Per-commit keys filled the 10 GB quota within hours and evicted the dev
	// client (see the recovery test above). Caches are branch-scoped and an
	// exact hit never re-saves, so PRs restore read-only and only a main job
	// that runs the full turbo graph saves.
	const setup = readAction('setup-monorepo/action.yml');
	const readOnly = setup.runs.steps.find((step) => step.name === '♻️ Restore cache');
	const saving = setup.runs.steps.find(
		(step) => step.name === '♻️ Restore cache (saved at job end)'
	);
	assert.equal(readOnly.uses, 'actions/cache/restore@v4');
	assert.equal(readOnly.if, "inputs.cache-save != 'true'");
	assert.equal(saving.uses, 'actions/cache@v4');
	assert.equal(saving.if, "inputs.cache-save == 'true'");
	assert.equal(setup.inputs['cache-save'].default, 'false');
	for (const cache of [readOnly, saving]) {
		assert.doesNotMatch(cache.with.key, /github\.sha/);
		assert.match(cache.with.key, /steps\.cache-day\.outputs\.day/);
		assert.equal(cache.with.path, readOnly.with.path);
	}
	const day = setup.runs.steps.find((step) => step.id === 'cache-day');
	assert.match(day.run, /date -u \+%Y-%m-%d/);
	assert.ok(
		setup.runs.steps.indexOf(day) < setup.runs.steps.indexOf(readOnly),
		'the day must be computed before the cache key uses it'
	);

	// Exactly one caller saves: deploy's build job on main. test.yml's unit-tests
	// runs jest/vitest directly, not the turbo graph — a save from it would freeze
	// the day's immutable entry without turbo outputs (review, #1830).
	const savers = [];
	for (const file of ['deploy.yml', 'test.yml', 'e2e-native.yml', 'build.yml']) {
		const workflow = readWorkflow(file);
		for (const [jobName, job] of Object.entries(workflow.jobs)) {
			for (const step of job.steps ?? []) {
				if (step.uses !== './.github/actions/setup-monorepo') continue;
				if (step.with?.['cache-save']) savers.push(`${file}:${jobName}=${step.with['cache-save']}`);
			}
		}
	}
	assert.deepEqual(savers, [
		"deploy.yml:deploy=${{ github.ref == 'refs/heads/main' && github.event_name != 'schedule' }}",
	]);
});

test('the native spend guard charges the builds a run will queue and fails closed on bad data', () => {
	// Money-bearing shell: a fake `eas` on PATH returns EAS_MOCK_BUILDS as the
	// month's build list; the guard decides from the count, the platform's slot
	// cost, and the plan. The ceiling is 20 development builds (10 pairs).
	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-native-spend-'));
	const binDir = path.join(workspace, 'bin');
	mkdirSync(binDir);
	writeFileSync(
		path.join(binDir, 'eas'),
		'#!/usr/bin/env bash\n[ "${EAS_MOCK_FAIL:-}" = "1" ] && exit 1\nprintf "%s" "$EAS_MOCK_BUILDS"\n',
		{ mode: 0o755 }
	);
	const step = findStep(
		readWorkflow('e2e-native.yml'),
		'build',
		'💸 Refuse an unrequested EAS build'
	);
	const now = new Date();
	const periodStart = Date.UTC(
		now.getUTCFullYear(),
		now.getUTCMonth() - (now.getUTCDate() < 22 ? 1 : 0),
		22
	);
	const builds = (n) =>
		JSON.stringify(
			Array.from({ length: n }, () => ({
				createdAt: new Date(periodStart + 60 * 60 * 1000).toISOString(),
			}))
		);
	const run = (env) =>
		runShell(step.run, {
			cwd: workspace,
			env: {
				PATH: `${binDir}:${process.env.PATH}`,
				GITHUB_STEP_SUMMARY: path.join(workspace, 'summary.md'),
				GITHUB_OUTPUT: path.join(workspace, 'output'),
				PLATFORM: 'all',
				CACHE_KEY: 'e2e-native-devclient-test',
				NATIVE_PLAN: 'rebuild',
				EVENT_NAME: 'pull_request',
				BUILD_CEILING: '20',
				EAS_MOCK_BUILDS: builds(0),
				...env,
			},
		});

	try {
		const dispatch = run({ EVENT_NAME: 'workflow_dispatch' });
		assert.notEqual(dispatch.status, 0, 'a dispatch without build=true must refuse');

		const roomForTwo = run({ EAS_MOCK_BUILDS: builds(18) });
		assert.equal(roomForTwo.status, 0, roomForTwo.stdout + roomForTwo.stderr);

		// 19 + the 2 builds platform=all queues = 21 > 20.
		const oneSlotShort = run({ EAS_MOCK_BUILDS: builds(19) });
		assert.notEqual(oneSlotShort.status, 0, 'platform=all must charge two slots');
		const singlePlatform = run({ EAS_MOCK_BUILDS: builds(19), PLATFORM: 'ios' });
		assert.equal(singlePlatform.status, 0, singlePlatform.stdout + singlePlatform.stderr);

		// A cachehit plan spends under the ceiling (eviction is the common cause) but warns.
		const evicted = run({ NATIVE_PLAN: 'cachehit', EAS_MOCK_BUILDS: builds(3) });
		assert.equal(evicted.status, 0, evicted.stdout + evicted.stderr);
		assert.match(evicted.stdout, /::warning::.*evicted/);

		const refused = run({ NATIVE_PLAN: 'cachehit', EAS_MOCK_BUILDS: builds(19) });
		assert.equal(refused.status, 0, refused.stdout + refused.stderr);
		assert.match(readFileSync(path.join(workspace, 'output'), 'utf8'), /^refused=true$/m);
		assert.match(
			refused.stdout,
			/::warning::.*this EAS billing period \(since .*\).*skipped, not failed/
		);

		const beforePeriod = run({
			EAS_MOCK_BUILDS: JSON.stringify(
				Array.from({ length: 30 }, () => ({
					createdAt: new Date(periodStart - 60 * 60 * 1000).toISOString(),
				}))
			),
		});
		assert.equal(beforePeriod.status, 0, beforePeriod.stdout + beforePeriod.stderr);

		// Fail closed: eas unavailable, or a build without createdAt.
		assert.notEqual(run({ EAS_MOCK_FAIL: '1' }).status, 0);
		assert.notEqual(run({ EAS_MOCK_BUILDS: '[{"id":"x"}]' }).status, 0);

		// Builds from an earlier month do not count.
		const lastMonth = run({
			EAS_MOCK_BUILDS: JSON.stringify(
				Array.from({ length: 30 }, () => ({ createdAt: '2000-01-01T00:00:00Z' }))
			),
		});
		assert.equal(lastMonth.status, 0, lastMonth.stdout + lastMonth.stderr);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('native budget refusal skips build work and devices and passes the gate', () => {
	const workflow = readWorkflow('e2e-native.yml');
	const build = workflow.jobs.build;
	assert.equal(build.outputs.refused, '${{ steps.refuse.outputs.refused }}');
	const refuse = build.steps.find(({ id }) => id === 'refuse');
	assert.ok(refuse, 'missing refuse step');
	for (const name of [
		'🌱 Seed test store',
		'🛠 Build dev client on EAS (native fingerprint changed)',
		'🏷 Stamp the builds with their cache key',
		'⬆️ Share builds with test jobs',
	]) {
		assert.match(findStep(workflow, 'build', name).if, /steps\.refuse\.outputs\.refused != 'true'/);
	}
	for (const platform of ['android', 'ios']) {
		assert.match(workflow.jobs[platform].if, /needs\.build\.outputs\.refused != 'true'/);
	}
	// The queue step keeps its bare condition (the test jobs' refuse step mirrors it) and
	// skips inside the script instead, so a refused build never holds dev-next.
	const queue = findStep(workflow, 'build', QUEUE_STEP_NAME);
	assert.equal(queue.env.REFUSED, '${{ steps.refuse.outputs.refused }}');
	const skipped = spawnSync(process.execPath, [path.join(ROOT, 'scripts/wait-devnext-free.mjs')], {
		env: {
			...process.env,
			REFUSED: 'true',
			GH_TOKEN: '',
			GITHUB_RUN_ID: '',
			GITHUB_REPOSITORY: '',
		},
		encoding: 'utf8',
	});
	assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
	assert.match(skipped.stdout, /queue is skipped/);
	const gate = workflow.jobs['native-gate'].steps[0];
	assert.equal(gate.env.REFUSED, '${{ needs.build.outputs.refused }}');
	assert.match(
		gate.run,
		/if \[ "\$BUILD_RESULT" = "success" \] && \[ "\$\{REFUSED:-\}" = "true" \]; then\n\s+echo "::notice::[^\n]+\n\s+exit 0\n\s*fi/
	);
	assert.match(gate.run, /Native dev-client resolution did not succeed/);
	assert.match(refuse.run, /-22T00:00:00Z/);
	assert.doesNotMatch(refuse.run, /%Y-%m-01T00:00:00Z/);
	assert.match(
		refuse.run,
		/if \[ "\$NATIVE_PLAN" != "rebuild" \]; then\n[^]*?exit 0\n\s+fi\n\s+echo "::error::[^\n]+\n\s+exit 1/
	);
	assert.match(refuse.run, /Could not read[^\n]+\n\s+exit 1/);
	assert.match(refuse.run, /Could not parse[^\n]+\n\s+exit 1/);
});

test('the native E2E aggregator exists under the name the merge gate will require', () => {
	// The check name is the contract: when the five-consecutive-greens bar is
	// met, adding it to MERGE_GATE_REQUIRED_CHECKS is a one-line change and
	// must not need a rename. Until then it is deliberately NOT required —
	// main is red on it today (#1661) and a required red would block every PR.
	const native = readWorkflow('e2e-native.yml').jobs['native-gate'];
	assert.equal(native.name, '📱 Native E2E');

	const workflow = readWorkflow('merge-gate.yml');
	const gateStep = workflow.jobs['merge-gate'].steps.find(
		({ name }) => name === 'Evaluate merge policy'
	);
	// 'Gallery' is test.yml's aggregator over the read-only shoot and the label-driven
	// baseline update (roadmap#355): SKIPPED when the gallery path filter did not fire.
	// The 1.11.x lane has no gallery job, and pull_request_target evaluates main's copy
	// of this file for a PR based on 1.11.x (#3281 timed out on it), so the list is
	// chosen by the PR's base.
	const requiredFor = (baseRef) =>
		evaluateExpression(gateStep.env.MERGE_GATE_REQUIRED_CHECKS, {
			'github.event.pull_request.base.ref': baseRef,
		}).split('|');
	assert.deepEqual(requiredFor('main'), ['🧹 Lint', '🧪 Unit Tests', '🎭 E2E Tests', 'Gallery']);
	assert.deepEqual(requiredFor('1.11.x'), ['🧹 Lint', '🧪 Unit Tests', '🎭 E2E Tests']);
	assert.equal(readWorkflow('test.yml').jobs.gallery.name, 'Gallery');
});

test('the Maestro testID lint runs in Lint, including on a PR that only touches flows', () => {
	const steps = readWorkflow('test.yml').jobs.lint.steps.map(({ run }) => run);
	assert.ok(steps.includes('pnpm test:scripts'));
	const manifest = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
	assert.ok(
		manifest.scripts['test:scripts']
			.split(' && ')
			.includes('node scripts/check-maestro-testids.mjs')
	);
	assert.equal(planFor(['apps/main/.maestro/subflows/open-drawer.yml']).lint, true);
});

test('the web E2E test step stops before the job limit so the reports still upload', () => {
	const job = readWorkflow('deploy.yml').jobs.e2e;
	const step = job.steps.find(({ name }) => name?.startsWith('🧪 Run E2E tests'));
	assert.equal(typeof step['timeout-minutes'], 'number');
	assert.equal(job['timeout-minutes'], 60);
	assert.ok(step['timeout-minutes'] < job['timeout-minutes']);
});

test('the native iOS job allows 90 minutes, so a slow runner that passes every flow is not cancelled', () => {
	assert.equal(readWorkflow('e2e-native.yml').jobs.ios['timeout-minutes'], 90);
});

test('the shared-store queue stays removed', () => {
	// A queue JOB that held the whole store for a run stays removed: the
	// 2026-08-12 → 2026-08-18 one starved every merge gate under a 40-, then
	// 70-minute poll (#1265). Since 2026-11-13 the shards queue instead: dev-pro
	// hit pm.max_children=32 58 times in one day whenever two or more web E2E
	// runs overlapped, so each shard now queues per lane and shard index
	// through `concurrency.queue: max` (pinned in the main-lane test below).
	// These pins are the tripwire that keeps a whole-run queue job out.
	const workflow = readWorkflow('deploy.yml');

	assert.ok(!('queue' in workflow.jobs), 'deploy.yml grew a queue job again');
	// e2e may depend on `changes` (scope narrowing) and `deploy`, never on a queue.
	const e2eNeeds = [workflow.jobs.e2e.needs].flat();
	assert.ok(e2eNeeds.includes('deploy'), 'e2e no longer waits for the deployment');
	assert.ok(
		!e2eNeeds.some((need) => /queue/i.test(need)),
		'e2e depends on a queue job again — see the ruling above'
	);

	const gate = workflow.jobs['e2e-gate'];
	assert.ok(!('QUEUE_RESULT' in gate.steps[0].env), 'e2e-gate re-grew QUEUE_RESULT');
	assert.doesNotMatch(gate.steps[0].run, /QUEUE_RESULT/);

	// Queued runs pipeline shard by shard instead of holding the store whole,
	// so the merge gate must out-wait the runs ahead of it: 480 × 30s = 240 min,
	// sized for four queued runs. A gate must wait, not go red and need a rerun.
	const mergeGate = readWorkflow('merge-gate.yml');
	const gateStep = mergeGate.jobs['merge-gate'].steps.find(
		({ name }) => name === 'Evaluate merge policy'
	);
	assert.equal(gateStep.env.MERGE_GATE_MAX_ATTEMPTS, '480');
});

test('main-lane web E2E shards queue across runs per dev store', () => {
	const { concurrency } = readWorkflow('deploy.yml').jobs.e2e;
	assert.equal(concurrency.queue, 'max');
	assert.equal(concurrency['cancel-in-progress'], false);
	assert.ok(
		concurrency.group.includes(
			"format('e2e-store-{0}-slot-{1}', needs.changes.outputs.lane, fromJSON('[0,1,2,3,3,2,1]')[matrix.shardIndex])"
		)
	);
	assert.match(concurrency.group, /github\.event_name == 'schedule'/);
	assert.match(concurrency.group, /inputs\.quarantine_only/);
	assert.match(concurrency.group, /needs\.changes\.outputs\.lane == ''/);
});

test('main-lane web E2E shards queue in three store slots, paired 1+6, 2+5, 3+4', () => {
	// Desk ruling 2026-11-18: at most 3 shards per dev store across all runs.
	// The slot comes from an index into a literal array, never a matrix
	// `include`, which would add stray jobs to a one-shard narrowed run.
	const { concurrency, strategy } = readWorkflow('deploy.yml').jobs.e2e;
	assert.ok(concurrency.group.includes('e2e-store-{0}-slot-{1}'));
	assert.ok(!concurrency.group.includes('e2e-store-{0}-shard-{1}'));
	const slotsLiteral = concurrency.group.match(/fromJSON\('(\[[^']*\])'\)\[matrix\.shardIndex\]/);
	assert.ok(slotsLiteral, 'the slot index into a literal array is gone');
	const slots = JSON.parse(slotsLiteral[1]);
	const slotOf = Object.fromEntries([1, 2, 3, 4, 5, 6].map((shard) => [shard, slots[shard]]));
	assert.deepEqual(slotOf, { 1: 1, 6: 1, 2: 2, 5: 2, 3: 3, 4: 3 });
	assert.ok(!('include' in strategy.matrix), 'a matrix include adds stray jobs to narrowed runs');
	assert.equal(concurrency['cancel-in-progress'], false);
	assert.equal(concurrency.queue, 'max');

	const gateStep = readWorkflow('merge-gate.yml').jobs['merge-gate'].steps.find(
		({ name }) => name === 'Evaluate merge policy'
	);
	assert.equal(gateStep.env.MERGE_GATE_MAX_ATTEMPTS, '480');
});

test('main web E2E tests its own production deploy, never the alias', () => {
	const workflow = readWorkflow('deploy.yml');
	assert.match(
		findStep(workflow, 'deploy', '🚀 Deploy production').run,
		/DEPLOY_JSON=\$\(eas deploy --export-dir \.\/build --production --json\)\n[\s\S]*deploy_url=\$\(echo "\$DEPLOY_JSON" \| jq -r '\.url \/\/ empty'/
	);
	assert.match(
		findStep(workflow, 'deploy', '📝 Get deployment URL').run,
		/else\n\s+echo "url=\$\{\{ steps\.deploy-production\.outputs\.deploy_url \}\}"/
	);
	assert.match(
		findStep(workflow, 'e2e-gate', 'Check shard results').run,
		/\[ -n "\$DEPLOY_URL" \] \|\| \{ echo "::error::The main preview deployed, but its own URL was not captured from 'eas deploy --json' \(see 🚀 Deploy preview\)/
	);
});

test('a push to main deploys a preview and can never reach Deploy production', () => {
	const workflow = readWorkflow('deploy.yml');
	const production = findStep(workflow, 'deploy', '🚀 Deploy production').if;
	const preview = findStep(workflow, 'deploy', '🚀 Deploy preview').if;
	assert.doesNotMatch(production, /push/);
	for (const [event, target, expectedProduction, expectedPreview] of [
		['push', '', false, true],
		// A push never carries a target; this proves the guard does not read target alone.
		['push', 'production', false, true],
		['pull_request', '', false, true],
		['schedule', '', false, true],
		['workflow_dispatch', 'production', true, false],
		['workflow_dispatch', 'preview', false, true],
	]) {
		const context = {
			'github.event_name': event,
			'github.ref_name': 'main',
			'github.event.inputs.target': target,
		};
		const label = `${event} target=${target || '(none)'}`;
		assert.equal(
			evaluateExpression(production, context),
			expectedProduction,
			`production: ${label}`
		);
		assert.equal(evaluateExpression(preview, context), expectedPreview, `preview: ${label}`);
	}
});

test('the push export carries the E2E hook and get-url treats a push as a preview', (t) => {
	const workflow = readWorkflow('deploy.yml');
	const hook = findStep(workflow, 'deploy', '🌐 Export apps/main for web').env
		.EXPO_PUBLIC_WCPOS_E2E;
	for (const [event, target, expected] of [
		['push', '', '1'],
		['workflow_dispatch', 'production', ''],
	]) {
		const context = { 'github.event_name': event, 'github.event.inputs.target': target };
		assert.equal(evaluateExpression(hook, context), expected, `${event} target=${target}`);
	}
	const { run } = findStep(workflow, 'deploy', '📝 Get deployment URL');
	const previewBranch = run.split('\n').find((line) => line.trim().startsWith('if ['));
	assert.match(previewBranch, /\[ "\$\{\{ github\.event_name \}\}" = "push" \]/);
	const dir = mkdtempSync(path.join(tmpdir(), 'wcpos-get-url-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const output = path.join(dir, 'output');
	for (const [event, target, url, isProduction] of [
		['push', '', 'https://preview.example', 'false'],
		['workflow_dispatch', 'production', 'https://production.example', 'true'],
	]) {
		writeFileSync(output, '');
		const script = run
			.replaceAll('${{ github.event_name }}', event)
			.replaceAll('${{ github.event.inputs.target }}', target)
			.replaceAll('${{ steps.deploy-preview.outputs.preview_url }}', 'https://preview.example')
			.replaceAll(
				'${{ steps.deploy-production.outputs.deploy_url }}',
				'https://production.example'
			);
		assert.doesNotMatch(script, /\$\{\{/);
		const result = runShell(script, { env: { GITHUB_OUTPUT: output } });
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(readFileSync(output, 'utf8').trim().split('\n'), [
			`url=${url}`,
			`is_production=${isProduction}`,
		]);
	}
});

test('a failed shared login fails e2e-setup and the shards refuse to start', () => {
	const workflow = readWorkflow('deploy.yml');
	const setup = workflow.jobs['e2e-setup'];
	assert.equal(setup.outputs.login, '${{ steps.setup.outcome }}');
	const login = setup.steps.find(({ id }) => id === 'setup');
	assert.equal(login['continue-on-error'], true);
	assert.equal(
		login.if,
		"steps.key.outputs.present == 'true' && steps.head.outputs.superseded != 'true'"
	);

	const fail = findStep(workflow, 'e2e-setup', '🛑 Fail when the shared login failed');
	assert.equal(fail.if, "steps.setup.outcome == 'failure'");
	for (const name of ['🔐 Encrypt the shared auth state', '📤 Upload the encrypted auth state']) {
		assert.ok(
			setup.steps.indexOf(fail) > setup.steps.indexOf(findStep(workflow, 'e2e-setup', name))
		);
	}

	const refuse = findStep(workflow, 'e2e', '🛑 Refuse without the shared login');
	assert.equal(refuse.if, "needs.e2e-setup.outputs.login == 'failure'");
	const shardSteps = workflow.jobs.e2e.steps;
	assert.ok(
		shardSteps.indexOf(refuse) < shardSteps.indexOf(findStep(workflow, 'e2e', '🏗 Setup repository'))
	);
	for (const step of [fail, refuse]) {
		const result = runShell(step.run);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stdout, /^::error/m);
	}
});

test('both lanes run six E2E shards', () => {
	// The two-shard main cap (2026-08-18) guarded dev-pro write capacity, but
	// the feared load was the per-test catalogue re-sync removed in #1288.
	// Shard count divides the same test list — it can never change coverage.
	const matrix = readWorkflow('deploy.yml').jobs.e2e.strategy.matrix;

	// The DEFAULT arm — what an ordinary PR runs. (A spec-only PR deliberately
	// narrows to one shard; that arm is pinned in the scope-narrowing test.)
	assert.match(matrix.shardIndex, /\|\| '\[1, 2, 3, 4, 5, 6\]'/);
	assert.match(matrix.shardTotal, /\|\| '\[6\]'/);
});

test('lane next runs web E2E on dev-next for the pro variant only, with no tailnet or mini store', () => {
	// Owner ruling 2026-10-19: three dev stores and no fourth. The Mac mini
	// store (ops/e2e-store, reached over Tailscale) is gone. Same day: lane next
	// runs pro only on dev-next; free runs on dev-free once work reaches main.
	const workflow = readWorkflow('deploy.yml');
	const text = readFileSync(path.join(ROOT, '.github', 'workflows', 'deploy.yml'), 'utf8');
	assert.doesNotMatch(
		text,
		/claudes-mac-mini|tailscale|TS_OAUTH|E2E_MINI_|E2E_ALLOW_LOCAL_NETWORK|wait-mini-store-reset/i
	);
	assert.equal(workflow.jobs['e2e-web-mini'], undefined);
	assert.equal(existsSync(path.join(ROOT, 'scripts', 'wait-mini-store-reset.mjs')), false);
	assert.equal(existsSync(path.join(ROOT, 'ops', 'e2e-store')), false);
	assert.equal(existsSync(path.join(ROOT, 'apps', 'main', 'e2e', 'local-network.ts')), false);

	const lane = 'needs.changes.outputs.lane';
	let storeSteps = 0;
	for (const jobName of ['e2e-setup', 'e2e']) {
		for (const step of workflow.jobs[jobName].steps) {
			assert.ok(!step.uses?.startsWith('tailscale/'), `${jobName}: ${step.name}`);
			if (step.env?.E2E_STORE_URL_PRO === undefined) continue;
			storeSteps += 1;
			assert.equal(
				step.env.E2E_STORE_URL_PRO,
				`\${{ ${lane} == 'next' && 'https://dev-next.wcpos.com' || ${lane} == 'main' && 'https://dev-pro.wcpos.com' || '' }}`,
				`${jobName}: ${step.name}`
			);
			assert.equal(
				step.env.E2E_STORE_URL_FREE,
				`\${{ ${lane} == 'main' && 'https://dev-free.wcpos.com' || '' }}`,
				`${jobName}: ${step.name}`
			);
		}
	}
	// e2e-setup's login, the pre-flight probe, the test run and the post-failure probe.
	assert.equal(storeSteps, 4);

	// One credential set on every lane: the dev stores share it.
	const setup = workflow.jobs['e2e-setup'].steps.find((step) => step.id === 'setup');
	const run = workflow.jobs.e2e.steps.find((step) => step.id === 'e2e-tests');
	for (const step of [setup, run]) {
		assert.equal(step.env.E2E_CASHIER_PASS, '${{ secrets.E2E_CASHIER_PASS }}');
	}
	assert.equal(run.env.E2E_PRODUCT_WRITER_USER, '${{ secrets.E2E_PRODUCT_WRITER_USER }}');
	assert.equal(run.env.E2E_PRODUCT_WRITER_PASS, '${{ secrets.E2E_PRODUCT_WRITER_PASS }}');
});

test('cold-start verifies the deployed main artifact and participates in the gate', () => {
	const workflow = readWorkflow('deploy.yml');
	const coldStart = workflow.jobs['cold-start'];
	const runStep = findStep(workflow, 'cold-start', '🥶 Run cold-start E2E');
	const gate = workflow.jobs['e2e-gate'];

	assert.ok(coldStart, 'deploy.yml is missing the cold-start job');
	assert.match(coldStart.if, /github\.event_name == 'push'/);
	assert.match(coldStart.if, /github\.ref == 'refs\/heads\/main'/);
	assert.equal(runStep.env.E2E_COLD_START, '1');
	assert.equal(runStep.env.BASE_URL, '${{ needs.deploy.outputs.deployment_url }}');
	assert.equal(runStep.env.E2E_STORE_URL_PRO, 'https://dev-pro.wcpos.com');
	assert.ok(gate.needs.includes('cold-start'));
	assert.equal(gate.steps[0].env.COLD_START_RESULT, '${{ needs.cold-start.result }}');
	assert.equal(
		existsSync(path.join(ROOT, '.github', 'workflows', 'e2e-cold-start.yml')),
		false,
		'the scheduled cold-start workflow still exists'
	);

	const baseEnv = {
		CHANGES_RESULT: 'success',
		DEPLOY_RESULT: 'success',
		DEPLOY_URL: 'https://wcpos.expo.app',
		E2E_RESULT: 'success',
		SKIP_E2E_INPUT: 'false',
	};
	const failedMain = runShell(gate.steps[0].run, {
		env: {
			...baseEnv,
			COLD_START_RESULT: 'failure',
			EVENT_NAME: 'push',
		},
	});
	assert.notEqual(failedMain.status, 0, failedMain.stdout + failedMain.stderr);

	for (const [name, results] of [
		['E2E', { COLD_START_RESULT: 'success', E2E_RESULT: 'cancelled' }],
		['Cold-start', { COLD_START_RESULT: 'cancelled', E2E_RESULT: 'success' }],
	]) {
		const cancelledMain = runShell(gate.steps[0].run, {
			env: { ...baseEnv, ...results, EVENT_NAME: 'push' },
		});
		assert.notEqual(cancelledMain.status, 0, cancelledMain.stdout + cancelledMain.stderr);
		assert.match(cancelledMain.stdout + cancelledMain.stderr, new RegExp(`${name}.*superseded`));
	}

	const skippedPr = runShell(gate.steps[0].run, {
		env: {
			...baseEnv,
			COLD_START_RESULT: 'skipped',
			EVENT_NAME: 'pull_request',
		},
	});
	assert.equal(skippedPr.status, 0, skippedPr.stdout + skippedPr.stderr);

	// A main push whose deploy was legitimately skipped (dependabot actor)
	// deploys nothing, so cold-start is not owed either.
	const skippedDeployOnMain = runShell(gate.steps[0].run, {
		env: {
			...baseEnv,
			DEPLOY_RESULT: 'skipped',
			DEPLOY_URL: '',
			E2E_RESULT: 'skipped',
			COLD_START_RESULT: 'skipped',
			EVENT_NAME: 'push',
		},
	});
	assert.equal(
		skippedDeployOnMain.status,
		0,
		skippedDeployOnMain.stdout + skippedDeployOnMain.stderr
	);
});

test('one e2e-setup job logs in for the whole run and hands shards only ciphertext', () => {
	// Six shards each logging in and syncing saturated dev-next (#2321), so the
	// setup runs ONCE. Its state embeds cashier tokens and the repo is public.
	const { jobs } = readWorkflow('deploy.yml');
	const setup = jobs['e2e-setup'];
	assert.ok(setup, 'deploy.yml lost the e2e-setup job');
	assert.equal(setup.strategy, undefined, 'e2e-setup must run once, not as a matrix');
	assert.ok([jobs.e2e.needs].flat().includes('e2e-setup'), 'e2e no longer waits for e2e-setup');
	assert.ok(
		jobs.e2e.if
			.slice(4, -3)
			.startsWith(
				"!cancelled() && needs.changes.result == 'success' && needs.deploy.result == 'success' && "
			)
	);
	const run = setup.steps.find(({ id }) => id === 'setup');
	assert.equal(run['timeout-minutes'], 20);
	assert.ok(run['timeout-minutes'] < 30);
	assert.match(setup['timeout-minutes'], /\|\| 30 \}\}$/);
	assert.match(run.env.E2E_SHARED_SETUP_SHARDS, /only_specs != ''.*'1' \|\| '6'/);

	// ONLY ciphertext may leave a runner: no cache or artifact step names the plaintext.
	const steps = [...setup.steps, ...jobs.e2e.steps];
	assert.ok(
		!steps.some(
			(candidate) => candidate.with && String(candidate.with.path ?? '').includes('.auth-state')
		),
		'a cache or artifact step points at the PLAINTEXT auth state — credentials would leave the runner'
	);
	const upload = setup.steps.find(({ uses }) => uses?.startsWith('actions/upload-artifact@'));
	assert.equal(upload['continue-on-error'], true);
	assert.equal(upload.with.path, 'apps/main/e2e/auth-state.enc');
	const encrypt = setup.steps.find(({ name }) => /Encrypt the shared auth state/.test(name ?? ''));
	assert.match(encrypt.run, /openssl enc -aes-256-cbc -pbkdf2 -k "\$E2E_AUTH_CACHE_KEY"/);
	assert.match(encrypt.run, /rm -rf e2e\/\.auth-state/);
	// The per-day cache is gone, not left as a second mechanism that disagrees.
	assert.ok(!steps.some((candidate) => candidate.with?.key?.includes('e2e-auth')));

	// Without the key (forks) nothing logs in here and the shards set up alone.
	assert.equal(
		run.if,
		"steps.key.outputs.present == 'true' && steps.head.outputs.superseded != 'true'"
	);
	assert.equal(upload.if, "steps.setup.outcome == 'success'");
	assert.equal(setup.outputs.state, "${{ steps.upload.outcome == 'success' && 'ready' || '' }}");
	const shardSteps = jobs.e2e.steps.filter(({ name }) => /shared auth state/.test(name ?? ''));
	assert.equal(shardSteps.length, 2);
	for (const step of shardSteps) {
		assert.match(step.if, /^needs\.e2e-setup\.outputs\.state == 'ready'/);
	}
});

test('lane-next web setup waits in the dev-next queue before every store request', () => {
	// Ruling B (2026-10-01), restored 2026-10-19 when lane next came back to
	// dev-next: web and native E2E share one queue for the store.
	const workflow = readWorkflow('deploy.yml');
	const setup = workflow.jobs['e2e-setup'];
	const queue = findStep(workflow, 'e2e-setup', QUEUE_STEP_NAME);
	assert.equal(queue.id, 'queue');
	assert.equal(queue.if, "needs.changes.outputs.lane == 'next'");
	assert.equal(queue.run, 'node scripts/wait-devnext-free.mjs');
	assert.equal(queue.env.GH_TOKEN, '${{ github.token }}');
	assert.equal(typeof queue['timeout-minutes'], 'number');
	const queueIndex = setup.steps.indexOf(queue);
	assert.ok(queueIndex < setup.steps.findIndex(({ id }) => id === 'setup'));
	for (const [index, step] of setup.steps.entries()) {
		if (step.env?.E2E_STORE_URL_PRO !== undefined) assert.ok(queueIndex < index);
	}
	assert.equal(setup.permissions.actions, 'read');
	// Main now queues too (#3848).
	assert.equal(
		setup.outputs.queue,
		"${{ needs.changes.outputs.lane == 'main' && steps.queue_main.outcome || steps.queue.outcome }}"
	);
	assert.equal(
		setup.outputs.queue_attempt,
		"${{ (needs.changes.outputs.lane == 'main' && steps.queue_main.outcome || steps.queue.outcome) == 'success' && github.run_attempt || '' }}"
	);
	assert.match(
		setup['timeout-minutes'],
		/lane == 'next' && 290 \|\| needs\.changes\.outputs\.lane == 'main' && 270 \|\| 30/
	);
	assert.ok(queue['timeout-minutes'] < 290);
});

test('lane-next web shards refuse dev-next without queue admission as their second step', () => {
	const workflow = readWorkflow('deploy.yml');
	const steps = workflow.jobs.e2e.steps;
	const refuse = findStep(workflow, 'e2e', '🚦 Refuse dev-next without the queue');
	assert.equal(steps.indexOf(refuse), 1);
	assert.equal(
		refuse.if,
		"(needs.changes.outputs.lane == 'next' && (needs.e2e-setup.outputs.queue != 'success' || needs.e2e-setup.outputs.queue_attempt != format('{0}', github.run_attempt))) || (needs.changes.outputs.lane == 'main' && needs.e2e-setup.outputs.queue != 'success')"
	);
	assert.equal(refuse.env.QUEUE_ATTEMPT, '${{ needs.e2e-setup.outputs.queue_attempt }}');
	assert.equal(refuse.env.RUN_ATTEMPT, '${{ github.run_attempt }}');
	assert.match(refuse.run, /Re-run all jobs/);
	assert.match(refuse.run, /exit 1/);
	for (const [index, step] of steps.entries()) {
		if (step.env?.E2E_STORE_URL_PRO !== undefined) assert.ok(steps.indexOf(refuse) < index);
	}
	// The shards themselves never poll: one queue step per run holds the store.
	for (const step of steps) assert.doesNotMatch(step.run ?? '', /wait-devnext-free/);
});

for (const [runAttempt, queueAttempt, expected] of [
	[1, '1', false],
	[2, '1', true],
	[2, '2', false],
]) {
	test(`deploy.yml queue admission for attempt ${runAttempt} with admitted attempt ${queueAttempt}`, () => {
		const refuse = findStep(
			readWorkflow('deploy.yml'),
			'e2e',
			'🚦 Refuse dev-next without the queue'
		);
		const expression = refuse.if
			.replace(/needs\.changes\.outputs\.lane/g, "'next'")
			.replace(/needs\.e2e-setup\.outputs\.queue_attempt/g, JSON.stringify(queueAttempt))
			.replace(/needs\.e2e-setup\.outputs\.queue/g, "'success'")
			.replace(/format\('\{0\}', github\.run_attempt\)/g, JSON.stringify(String(runAttempt)));
		assert.equal(evaluateGuard(expression, {}), expected);
	});
}

test('the main lane is not queued for dev-next', () => {
	const deploy = readWorkflow('deploy.yml');
	const queue = findStep(deploy, 'e2e-setup', QUEUE_STEP_NAME);
	assert.equal(queue.if, "needs.changes.outputs.lane == 'next'");
	assert.doesNotMatch(queue.if, /\|\|/);
	const native = readWorkflow('e2e-native.yml');
	assert.equal(
		findStep(native, 'build', QUEUE_STEP_NAME).if,
		"env.E2E_STORE_URL == 'https://dev-next.wcpos.com'"
	);
	assert.match(
		native.env.E2E_STORE_URL,
		/github\.base_ref == 'main'.*github\.ref_name == 'main'.*inputs\.ref == 'main'\)\) && 'https:\/\/dev-pro\.wcpos\.com'/
	);
});

test('e2e-native.yml queues immediately before seeding the store', () => {
	const workflow = readWorkflow('e2e-native.yml');
	const build = workflow.jobs.build;
	const queue = findStep(workflow, 'build', QUEUE_STEP_NAME);
	assert.equal(queue.id, 'queue');
	assert.equal(queue.run, 'node scripts/wait-devnext-free.mjs');
	assert.equal(queue.env.GH_TOKEN, '${{ github.token }}');
	assert.equal(typeof queue['timeout-minutes'], 'number');
	assert.equal(
		build.steps.indexOf(queue) + 1,
		build.steps.indexOf(findStep(workflow, 'build', '🌱 Seed test store'))
	);
	assert.equal(build.permissions.actions, 'read');
	assert.equal(
		build.outputs.queue_attempt,
		"${{ steps.queue.outcome == 'success' && github.run_attempt || '' }}"
	);
});

for (const jobName of ['android', 'ios']) {
	test(`e2e-native.yml ${jobName} refuses stale queue admission before checkout`, () => {
		const workflow = readWorkflow('e2e-native.yml');
		const refuse = findStep(workflow, jobName, '🚦 Refuse dev-next without the queue');
		assert.equal(workflow.jobs[jobName].steps.indexOf(refuse), 0);
		assert.equal(
			refuse.if,
			`${findStep(workflow, 'build', QUEUE_STEP_NAME).if} && needs.build.outputs.queue_attempt != format('{0}', github.run_attempt)`
		);
		assert.equal(refuse.env.QUEUE_ATTEMPT, '${{ needs.build.outputs.queue_attempt }}');
		assert.equal(refuse.env.RUN_ATTEMPT, '${{ github.run_attempt }}');
		assert.match(refuse.run, /Re-run all jobs/);
		assert.match(refuse.run, /exit 1/);
	});
}

test('both workflows push only on main, so the queue scan may skip push runs', () => {
	assert.deepEqual(readWorkflow('deploy.yml').on.push.branches, ['main']);
	assert.deepEqual(readWorkflow('e2e-native.yml').on.push.branches, ['main']);
});

test('the dev-next queue never uses concurrency groups or serialises web shards', () => {
	const deploy = readWorkflow('deploy.yml');
	assert.match(deploy.jobs.e2e.concurrency.group, /matrix\.shardIndex/);
	assert.match(deploy.jobs.e2e.concurrency.group, /github\.run_id/);
	for (const workflow of [deploy, readWorkflow('e2e-native.yml')]) {
		for (const { concurrency } of [workflow, ...Object.values(workflow.jobs)]) {
			if (concurrency) assert.doesNotMatch(concurrency.group, /dev-next|devnext|next-store|queue/i);
		}
	}
});

test('no cancelling concurrency group spans the web and native workflows', () => {
	for (const filename of QUEUE_WORKFLOWS) {
		const workflow = readWorkflow(filename);
		const prefix = filename === 'deploy.yml' ? 'deploy-' : 'native-';
		for (const { concurrency } of [workflow, ...Object.values(workflow.jobs)]) {
			if (!concurrency) continue;
			const { group } = concurrency;
			const literals = group.includes('${{')
				? [...group.matchAll(/'((?:deploy|native)[-\w{}]*)'/g)].map((match) => match[1])
				: [group];
			assert.ok(literals.length > 0, `${filename}: no group-name literal in ${group}`);
			assert.ok(
				literals.every((literal) => literal.startsWith(prefix)),
				`${filename}: ${group}`
			);
		}
	}
});

test('both workflows share the queue step name and workflow list', () => {
	assert.deepEqual(QUEUE_WORKFLOWS, ['deploy.yml', 'e2e-native.yml']);
	assert.equal(
		findStep(readWorkflow('deploy.yml'), 'e2e-setup', QUEUE_STEP_NAME).name,
		QUEUE_STEP_NAME
	);
	assert.equal(
		findStep(readWorkflow('e2e-native.yml'), 'build', QUEUE_STEP_NAME).name,
		QUEUE_STEP_NAME
	);
});

test('shards stagger their first store request by 30s in CI', () => {
	// 10s apart (#2303) still saturated dev-next; the #2321 ruling is 30s.
	const source = readFileSync(path.join(ROOT, 'apps/main/e2e/store-login-retry.ts'), 'utf8');
	assert.match(source, /return ci \? normalizedShardIndex \* 30_000 : 0;/);
});

test('the shared CI planner controls both change jobs without workflow path filters', () => {
	// Narrowing is a wall-clock optimisation; it must never be able to turn a
	// real regression into a green run.
	for (const filename of ['deploy.yml', 'test.yml']) {
		const raw = readFileSync(path.join(ROOT, '.github', 'workflows', filename), 'utf8');
		const workflow = readWorkflow(filename);
		const planner = workflow.jobs.changes.steps.find(
			(step) => step.uses === './.github/actions/ci-plan'
		);
		assert.ok(planner, `${filename} changes job does not use the shared planner`);
		assert.equal(planner.with['base-sha'], '${{ github.event.pull_request.base.sha }}');
		assert.doesNotMatch(raw, /dorny\/paths-filter/);
		assert.equal(workflow.on.pull_request.paths, undefined, `${filename} has workflow-level paths`);
	}

	const workflow = readWorkflow('deploy.yml');
	assert.match(workflow.jobs.deploy.if, /needs\.changes\.outputs\.web != 'none'/);
	assert.equal(workflow.jobs.changes.outputs.only_specs, '${{ steps.plan.outputs.only_specs }}');

	// A narrowed run uses ONE shard: spreading two specs over four shards leaves
	// shards with zero tests, and a shard that runs zero tests still exits 0.
	const matrix = workflow.jobs.e2e.strategy.matrix;
	assert.match(matrix.shardIndex, /only_specs != '' && '\[1\]'/);
	assert.match(matrix.shardTotal, /only_specs != '' && '\[1\]'/);
	assert.deepEqual([...workflow.jobs.e2e.needs].sort(), ['changes', 'deploy', 'e2e-setup']);
});

test('every direct script path has an explicit planner rule', () => {
	const scripts = path.join(ROOT, 'scripts');
	for (const filename of readdirSync(scripts, { withFileTypes: true })) {
		if (!filename.isFile()) continue;
		assert.notEqual(classify(`scripts/${filename.name}`), 'fallback', filename.name);
	}
});

test('E2E declares store-health probes and a bounded worker count', () => {
	// 2026-08-19: concurrent runs saturated the shared dev store's PHP pool and
	// every gate went red at global-setup. The stores are deliberately sized like
	// a normal shop, so CI is what gives — and when it still saturates, the run
	// must SAY so rather than let environmental reds read as broken diffs.
	const steps = readWorkflow('deploy.yml').jobs.e2e.steps;
	const probes = steps.filter((step) => /Probe store health/.test(step.name ?? ''));

	assert.equal(probes.length, 2, 'expected a pre-flight and a post-failure store probe');
	for (const probe of probes) {
		assert.match(probe.run, /probe-store-health\.mjs/);
		// Reporting must never gate the run.
		assert.equal(probe['continue-on-error'], true);
	}
	assert.ok(
		probes.some((probe) => probe.if === "failure() && steps.head.outputs.superseded != 'true'"),
		'no post-failure store probe — a store that saturates mid-run would go unrecorded'
	);
	const preFlight = probes.find(
		(probe) => probe.if !== "failure() && steps.head.outputs.superseded != 'true'"
	);
	const postFailure = probes.find(
		(probe) => probe.if === "failure() && steps.head.outputs.superseded != 'true'"
	);
	assert.ok(preFlight && postFailure, 'expected both probe phases');
	assert.equal(postFailure.env.E2E_STORE_URL_FREE, preFlight.env.E2E_STORE_URL_FREE);
	assert.match(postFailure.run, /probe-store-health\.mjs.*E2E_STORE_URL_FREE/);
	assert.match(preFlight.run, /before the tests started/);
	assert.match(postFailure.run, /after the tests failed/);

	// Workers per shard multiply against shard count and concurrent runs.
	const config = readFileSync(
		new URL('../apps/main/playwright.config.ts', import.meta.url),
		'utf8'
	);
	const workers = /workers:[\s\S]{0,200}?process\.env\.CI\s*\n?\s*\?\s*(\d+)/.exec(config);
	assert.ok(workers, 'could not read the CI worker count from playwright.config.ts');
	assert.ok(
		Number(workers[1]) <= 2,
		`CI workers per shard is ${workers[1]}; >2 saturated the shared store on 2026-08-19`
	);
});

test('the deploy concurrency contract isolates stale rerun attempts', () => {
	const workflow = readWorkflow('deploy.yml');

	// GitHub evaluates workflow concurrency and REST pagination; locally this
	// test pins the declarative contract while hosted Actions exercises it.
	assert.match(workflow.concurrency.group, /deploy-pr-\{0\}-\{1\}/);
	assert.match(workflow.concurrency.group, /github\.event\.pull_request\.number/);
	assert.match(workflow.concurrency.group, /github\.run_attempt != '1'/);
	assert.match(workflow.concurrency.group, /github\.run_id/);
	assert.match(workflow.concurrency['cancel-in-progress'], /github\.ref != 'refs\/heads\/main'/);
	// main runs must be able to overlap, or the job-level coalescing below can
	// never fire (review on #1687): the workflow group is run-unique on main.
	assert.match(workflow.concurrency.group, /deploy-main-run-\{0\}', github\.run_id/);

	for (const jobName of ['e2e-report', 'cold-start']) {
		const concurrency = workflow.jobs[jobName].concurrency;
		assert.ok(concurrency, `${jobName} is missing job-level concurrency`);
		assert.match(concurrency.group, /github\.ref == 'refs\/heads\/main'/);
		assert.equal(concurrency['cancel-in-progress'], true);
	}
	assert.match(workflow.jobs.e2e.concurrency.group, /matrix\.shardIndex/);
	// The deploy job serialises on main and is never cancelled in flight.
	const deployConcurrency = workflow.jobs.deploy.concurrency;
	assert.ok(deployConcurrency, 'deploy must serialise on main');
	assert.match(deployConcurrency.group, /'deploy-main-deploy'/);
	assert.equal(deployConcurrency['cancel-in-progress'], false);
});

test('lane-next E2E runs never share or cancel a workflow concurrency group', () => {
	// Two dispatches from `next` once shared `deploy-refs/heads/next` with
	// cancel-in-progress, so the newer one killed the run holding the dev-next
	// queue (Codex P1 on #2761). The queue alone must order lane-next runs.
	const { concurrency } = readWorkflow('deploy.yml');
	const resolve = (overrides) => {
		const context = {
			'github.event_name': 'workflow_dispatch',
			'github.ref': 'refs/heads/next',
			'github.ref_name': 'next',
			'github.run_id': 101,
			'github.run_attempt': '1',
			'github.event.pull_request.number': null,
			'inputs.skip_e2e': false,
			'inputs.quarantine_only': false,
			'inputs.lane': 'next',
			...overrides,
		};
		return {
			group: evaluateExpression(concurrency.group, context),
			cancel: evaluateExpression(concurrency['cancel-in-progress'], context),
		};
	};

	for (const [caseName, overrides] of [
		['lane next dispatch from next', {}],
		['auto-lane dispatch from next', { 'inputs.lane': '' }],
		['lane next dispatch from a branch', { 'github.ref': 'refs/heads/x', 'github.ref_name': 'x' }],
		['quarantine-only dispatch', { 'inputs.quarantine_only': true, 'inputs.lane': '' }],
		[
			'schedule',
			{
				'github.event_name': 'schedule',
				'github.ref': 'refs/heads/main',
				'github.ref_name': 'main',
				'inputs.skip_e2e': null,
				'inputs.quarantine_only': null,
				'inputs.lane': null,
			},
		],
	]) {
		const first = resolve(overrides);
		const second = resolve({ ...overrides, 'github.run_id': 102 });
		assert.equal(first.group, 'deploy-next-dispatch-101', caseName);
		assert.notEqual(first.group, second.group, caseName);
		assert.equal(first.cancel, false, caseName);
		assert.equal(second.cancel, false, caseName);
	}

	// Every other run keeps the pre-mini groups.
	assert.deepEqual(resolve({ 'inputs.skip_e2e': true }), {
		group: 'deploy-refs/heads/next',
		cancel: true,
	});
	assert.deepEqual(
		resolve({
			'inputs.lane': 'main',
			'github.ref': 'refs/heads/main',
			'github.ref_name': 'main',
		}),
		{ group: 'deploy-main-run-101', cancel: false }
	);
	assert.deepEqual(
		resolve({
			'github.event_name': 'pull_request',
			'github.ref': 'refs/pull/7/merge',
			'github.ref_name': '7/merge',
			'github.event.pull_request.number': 7,
			'inputs.lane': null,
		}),
		{ group: 'deploy-pr-7-current', cancel: true }
	);
	assert.deepEqual(
		resolve({
			'github.event_name': 'push',
			'github.ref': 'refs/heads/main',
			'github.ref_name': 'main',
			'inputs.lane': null,
		}),
		{ group: 'deploy-main-run-101', cancel: false }
	);
});

test('deploy emits the required E2E check whenever the merge gate runs', () => {
	const deployTypes = readWorkflow('deploy.yml').on.pull_request.types;
	const mergeGateTypes = readWorkflow('merge-gate.yml').on.pull_request_target.types;

	for (const activity of mergeGateTypes) {
		assert.ok(deployTypes.includes(activity), `deploy.yml does not handle ${activity}`);
	}
});

test('apps/main failures are preserved in result files and the PR summary', () => {
	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-ci-workflows-'));
	const binDir = path.join(workspace, 'bin');
	const summaryPath = path.join(workspace, 'step-summary.md');
	mkdirSync(path.join(workspace, 'apps', 'main'), { recursive: true });
	mkdirSync(binDir);

	const mockPnpm = path.join(binDir, 'pnpm');
	writeFileSync(
		mockPnpm,
		`#!/usr/bin/env bash
set -u
args="$*"
if [[ "$args" == *"exec jest"* ]]; then
  output=""
  for arg in "$@"; do
    [[ "$arg" == --outputFile=* ]] && output="\${arg#--outputFile=}"
  done
  if [[ -n "$output" ]]; then
    mkdir -p "$MOCK_WORKSPACE/apps/main"
    printf '%s' '{"testResults":[{"status":"failed","assertionResults":[{"status":"failed","ancestorTitles":["Main"],"title":"reports a Jest failure","failureMessages":["jest boom"]}]}]}' > "$MOCK_WORKSPACE/apps/main/$output"
  fi
  exit 1
fi
if [[ "$args" == *"test:plugins"* ]]; then
  printf '%s\n' 'TAP version 13' 'not ok 1 - reports a plugin failure' '  error: plugin boom' '1..1'
  exit 1
fi
exit 64
`,
		{ mode: 0o755 }
	);

	try {
		const workflow = readWorkflow('test.yml');
		const appStep = findStep(workflow, 'unit-tests', '🧪 Run apps/main tests');
		const env = {
			GITHUB_STEP_SUMMARY: summaryPath,
			MOCK_WORKSPACE: workspace,
			PATH: `${binDir}:${process.env.PATH}`,
			RUNNER_TEMP: workspace,
			UNIT_PACKAGES: 'all',
		};

		const appResult = runShell(appStep.run, { cwd: workspace, env });
		assert.notEqual(
			appResult.status,
			0,
			`failing app tests must fail the step\n${appResult.stdout}${appResult.stderr}`
		);
		assert.ok(readFileSync(path.join(workspace, 'apps/main/test-results.json'), 'utf8'));
		assert.match(
			readFileSync(path.join(workspace, 'apps/main/plugin-test-results.tap'), 'utf8'),
			/plugin boom/
		);

		const summaryStep = findStep(workflow, 'unit-tests', '📊 Generate test failure summary');
		const isolatedSummaryScript = summaryStep.run.replaceAll(
			'/tmp/test-summary',
			path.join(workspace, 'test-summary')
		);
		const summaryResult = runShell(isolatedSummaryScript, { cwd: workspace, env });
		assert.equal(summaryResult.status, 0, summaryResult.stdout + summaryResult.stderr);

		const summary = readFileSync(summaryPath, 'utf8');
		assert.match(summary, /@wcpos\/main.*reports a Jest failure/s);
		assert.match(summary, /@wcpos\/main plugins.*plugin boom/s);

		const commentSummary = readFileSync(
			path.join(workspace, 'test-summary', 'failures.md'),
			'utf8'
		);
		assert.match(commentSummary, /reports a Jest failure/);
		assert.match(commentSummary, /plugin boom/);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('coverage baseline metadata uses the measured commit date', () => {
	const baseline = JSON.parse(readFileSync(path.join(ROOT, 'coverage-baseline.json'), 'utf8'));
	const measuredCommit = 'd62440926';
	const commitDate = spawnSync('git', ['show', '-s', '--format=%as', measuredCommit], {
		cwd: ROOT,
		encoding: 'utf8',
	}).stdout.trim();

	assert.equal(baseline._updated, commitDate);
	for (const packageName of ['order-math', 'sync-core', 'sync-engine']) {
		assert.match(
			baseline.packages[packageName]._measured,
			new RegExp(`^${commitDate} on next @ ${measuredCommit} —`)
		);
	}
});

test('order-math coverage includes an unimported source module', () => {
	const packageDir = path.join(ROOT, 'packages', 'order-math');
	const probe = path.join(packageDir, 'src', '__coverage-probe__.ts');
	const coverageDir = mkdtempSync(path.join(tmpdir(), 'wcpos-order-math-coverage-'));
	writeFileSync(probe, 'export const coverageProbe = () => 1;\n');

	try {
		const result = spawnSync(
			'pnpm',
			[
				'exec',
				'jest',
				'--ci',
				'--runInBand',
				'--runTestsByPath',
				'src/config.test.ts',
				'--coverage',
				'--coverageReporters=json-summary',
				`--coverageDirectory=${coverageDir}`,
			],
			{ cwd: packageDir, encoding: 'utf8' }
		);
		assert.equal(result.status, 0, result.stdout + result.stderr);

		const summary = JSON.parse(
			readFileSync(path.join(coverageDir, 'coverage-summary.json'), 'utf8')
		);
		const entry = Object.entries(summary).find(([filename]) => filename.endsWith(probe));
		assert.ok(entry, 'the unimported source module is missing from coverage');
		assert.ok(entry[1].statements.total > 0);
		assert.equal(entry[1].statements.covered, 0);
	} finally {
		rmSync(probe, { force: true });
		rmSync(coverageDir, { recursive: true, force: true });
	}
});

test('deploy.yml names both stores on lane main and only the pro store on lane next', () => {
	// The free matrix is opt-in: playwright.config enables it only when a free
	// store is named (it cannot ask which projects `--project=` selected —
	// FullConfig.projects is the full configured list either way). That keeps a
	// pro-only run, like nightly cold-start, from demanding a store it never
	// opens — but it also means a lane that forgets E2E_STORE_URL_FREE loses its
	// free coverage in silence. That is exactly how dev-free coverage vanished
	// for weeks. This pin is where that risk is closed: lane main names both
	// stores; lane next names pro only (owner ruling 2026-10-19 — both variants
	// on six shards saturated dev-next, run 39248125270). The empty free store on
	// lane next is the explicit switch, pinned here, not an accident.
	const workflow = readWorkflow('deploy.yml');
	const runStep = workflow.jobs.e2e.steps.find(
		(step) => step.env && 'E2E_STORE_URL_PRO' in step.env
	);

	assert.ok(runStep, 'deploy.yml e2e job no longer names a pro store');

	// The free matrix went dark for weeks because this env var silently
	// disappeared (#1277). It is now REQUIRED: a deploy.yml that stops naming
	// the free store fails this test instead of quietly dropping free coverage.
	assert.ok(
		'E2E_STORE_URL_FREE' in runStep.env,
		'deploy.yml e2e job no longer names a free store — the free matrix vanished silently'
	);

	// Each lane maps to its own allowed stores (owner ruling 2026-08-18): main
	// may use dev-free + dev-pro and nothing else; next has only dev-next (owner
	// ruling 2026-10-19: no fourth store) and runs only the pro matrix there.
	// Pin the EXACT expressions, arm order included — hostname-presence checks
	// would pass with the lanes swapped, silently gating each lane against the
	// other's store (greptile catch on #1289). A third arm, EMPTY, is what a
	// run outside both trunks gets: the config refuses an empty store in CI.
	const lane = 'needs.changes.outputs.lane';
	assert.equal(
		runStep.env.E2E_STORE_URL_PRO,
		`\${{ ${lane} == 'next' && 'https://dev-next.wcpos.com' || ${lane} == 'main' && 'https://dev-pro.wcpos.com' || '' }}`
	);
	assert.equal(
		runStep.env.E2E_STORE_URL_FREE,
		`\${{ ${lane} == 'main' && 'https://dev-free.wcpos.com' || '' }}`
	);

	// The shared-setup login and both store probes must name the SAME free store
	// as the run step, or setup would bootstrap (and the probes would load) a
	// store the shards never test — or skip one they do.
	const setup = workflow.jobs['e2e-setup'].steps.find((step) => step.id === 'setup');
	const probes = workflow.jobs.e2e.steps.filter((step) =>
		/Probe store health/.test(step.name ?? '')
	);
	assert.equal(probes.length, 2);
	for (const step of [setup, ...probes]) {
		assert.equal(step.env.E2E_STORE_URL_FREE, runStep.env.E2E_STORE_URL_FREE, step.name);
		assert.equal(step.env.E2E_STORE_URL_PRO, runStep.env.E2E_STORE_URL_PRO, step.name);
	}
});

test('the E2E test step tells playwright.config its lane (next retries once)', () => {
	const runStep = findStep(
		readWorkflow('deploy.yml'),
		'e2e',
		'🧪 Run E2E tests (shard ${{ matrix.shardIndex }}/${{ matrix.shardTotal }})'
	);
	assert.equal(runStep.env.E2E_LANE, '${{ needs.changes.outputs.lane }}');
});

test('a quarantine-only dispatch refuses off main or not preview', () => {
	const workflow = readWorkflow('deploy.yml');
	const refuse = workflow.jobs.changes.steps[0];
	assert.equal(refuse.name, '🛑 Refuse a quarantine-only dispatch off main or not preview');
	for (const [caseName, values, expected] of [
		[
			'wrong target',
			{
				event_name: 'workflow_dispatch',
				ref_name: 'main',
				quarantine_only: true,
				target: 'production',
			},
			true,
		],
		[
			'wrong ref',
			{
				event_name: 'workflow_dispatch',
				ref_name: 'next',
				quarantine_only: true,
				target: 'preview',
			},
			true,
		],
		[
			'both wrong',
			{
				event_name: 'workflow_dispatch',
				ref_name: 'next',
				quarantine_only: true,
				target: 'production',
			},
			true,
		],
		[
			'allowed',
			{
				event_name: 'workflow_dispatch',
				ref_name: 'main',
				quarantine_only: true,
				target: 'preview',
			},
			false,
		],
		[
			'not quarantine',
			{
				event_name: 'workflow_dispatch',
				ref_name: 'main',
				quarantine_only: false,
				target: 'production',
			},
			false,
		],
		[
			'schedule',
			{ event_name: 'schedule', ref_name: 'main', quarantine_only: null, target: null },
			false,
		],
		['push', { event_name: 'push', ref_name: 'main', quarantine_only: null, target: null }, false],
	]) {
		assert.equal(evaluateGuard(refuse.if, values), expected, caseName);
	}
	assert.ok(refuse.run.includes('exit 1'));
	assert.ok([workflow.jobs.deploy.needs].flat().includes('changes'));
});

test('the weekly quarantine-only run (#2284) tests main in one shard and reports to the issue', () => {
	const workflow = readWorkflow('deploy.yml');
	const quarantine = "(github.event_name == 'schedule' || inputs.quarantine_only)";
	assert.deepEqual(workflow.on.schedule, [{ cron: '17 22 * * 0' }]);
	assert.equal(workflow.on.workflow_dispatch.inputs.quarantine_only.type, 'boolean');
	const lane = findStep(workflow, 'changes', '🛤 Resolve E2E lane').env.INPUT_LANE;
	assert.equal(lane, `\${{ ${quarantine} && 'main' || inputs.lane }}`);
	const { env } = workflow.jobs.e2e.steps.find(({ name }) => name?.startsWith('🧪 Run E2E'));
	assert.equal(env.E2E_QUARANTINE, `\${{ ${quarantine} && 'only' || '' }}`);
	for (const axis of Object.values(workflow.jobs.e2e.strategy.matrix)) {
		assert.ok(axis.includes(`|| ${quarantine} && '[1]' ||`), axis);
	}
	// Schedules run from the default branch and test it: no checkout pin (until #3192 they pinned
	// `next`; #3218 deleted it until the GA re-cut), a preview deploy, and none of main's groups,
	// for the schedule AND a quarantine-only dispatch, which now also runs on main (e2e's own queue guards: the main-lane queue test).
	for (const job of ['deploy', 'e2e', 'quarantine-report']) {
		const checkout = workflow.jobs[job].steps.find(({ uses }) => uses?.includes('checkout@'));
		assert.equal(checkout.with?.ref, undefined, job);
	}
	for (const job of ['deploy', 'e2e-report']) {
		assert.match(
			workflow.jobs[job].concurrency.group,
			/main' && github\.event_name != 'schedule' && !inputs\.quarantine_only &&/,
			job
		);
	}
	assert.match(findStep(workflow, 'deploy', '🚀 Deploy preview').if, /event_name == 'schedule'/);
	// Only the commenting job may write issues.
	const report = workflow.jobs['quarantine-report'];
	assert.deepEqual(report.permissions, { contents: 'read', issues: 'write' });
	assert.equal(report.if, `always() && needs.e2e-report.result == 'success' && ${quarantine}`);
});

test('the E2E lane is resolved once and a run outside both trunks gets no store', () => {
	// The old inline expression defaulted every run it did not recognise to the
	// main-lane stores. A PR whose base was a feature branch stacked on `next`
	// (#1997 on `codex/tender-pane-surface`) therefore ran a 1.11 app against
	// the 1.10 plugin on dev-free/dev-pro: 126 cases passed against the wrong
	// store and the one 1.11-only server feature it hit was filed as a plugin
	// bug (roadmap#277). The lane is now one output of the `changes` job, and
	// an unresolved lane fails the e2e job before it spends a runner.
	const workflow = readWorkflow('deploy.yml');
	assert.equal(workflow.jobs.changes.outputs.lane, '${{ steps.lane.outputs.lane }}');
	const resolve = findStep(workflow, 'changes', '🛤 Resolve E2E lane');
	assert.ok(resolve, 'deploy.yml changes job no longer resolves the lane');

	const laneFor = (env) => {
		const out = mkdtempSync(path.join(tmpdir(), 'wcpos-lane-'));
		const outputFile = path.join(out, 'output');
		const result = runShell(resolve.run, {
			env: {
				INPUT_LANE: '',
				EVENT_NAME: '',
				BASE_REF: '',
				REF_NAME: '',
				...env,
				GITHUB_OUTPUT: outputFile,
			},
		});
		assert.equal(result.status, 0, result.stdout + result.stderr);
		const written = readFileSync(outputFile, 'utf8').trim();
		rmSync(out, { recursive: true, force: true });
		return written.replace(/^lane=/, '');
	};
	// A PR is routed by its base…
	assert.equal(
		laneFor({ EVENT_NAME: 'pull_request', BASE_REF: 'main', REF_NAME: '12/merge' }),
		'main'
	);
	assert.equal(
		laneFor({ EVENT_NAME: 'pull_request', BASE_REF: 'next', REF_NAME: '12/merge' }),
		'next'
	);
	// …a push or dispatch by its ref…
	assert.equal(laneFor({ EVENT_NAME: 'push', REF_NAME: 'main' }), 'main');
	assert.equal(laneFor({ EVENT_NAME: 'workflow_dispatch', REF_NAME: 'next' }), 'next');
	// …an explicit dispatch input wins over both…
	assert.equal(
		laneFor({ EVENT_NAME: 'workflow_dispatch', REF_NAME: 'feat/anything', INPUT_LANE: 'next' }),
		'next'
	);
	// …and anything else resolves to NOTHING: no guessing a trunk.
	assert.equal(
		laneFor({
			EVENT_NAME: 'pull_request',
			BASE_REF: 'codex/tender-pane-surface',
			REF_NAME: '12/merge',
		}),
		''
	);
	assert.equal(laneFor({ EVENT_NAME: 'workflow_dispatch', REF_NAME: 'feat/anything' }), '');
	assert.equal(
		laneFor({ EVENT_NAME: 'workflow_dispatch', REF_NAME: 'feat/anything', INPUT_LANE: 'auto' }),
		''
	);

	// The refusal is the e2e job's FIRST step, before checkout or setup.
	const refuse = workflow.jobs.e2e.steps[0];
	assert.equal(refuse.name, '🛤 Refuse an unresolved lane');
	assert.equal(refuse.if, "needs.changes.outputs.lane == ''");
	const refused = runShell(refuse.run, {
		env: {
			EVENT_NAME: 'pull_request',
			BASE_REF: 'codex/tender-pane-surface',
			REF_NAME: '12/merge',
		},
	});
	assert.notEqual(refused.status, 0);
	assert.match(refused.stdout, /::error::No E2E lane/);

	// Nothing else in the workflow may pick a store from base_ref / ref_name:
	// every store expression reads the one resolved lane.
	const raw = readFileSync(path.join(ROOT, '.github', 'workflows', 'deploy.yml'), 'utf8');
	const storeLines = raw.split('\n').filter((line) => /^\s*E2E_STORE_URL_(PRO|FREE):/.test(line));
	assert.ok(
		storeLines.length >= 6,
		`expected the six routed store lines, found ${storeLines.length}`
	);
	for (const line of storeLines) {
		if (line.includes('${{')) {
			assert.match(line, /needs\.changes\.outputs\.lane/, line);
			assert.doesNotMatch(line, /base_ref|ref_name|inputs\.lane/, line);
		}
	}
});

test('a failing Maestro flow fails the iOS job', () => {
	// The iOS step pipes `maestro … | tee "$log"` so the driver-startup flake
	// can be grepped out of the output. A pipeline's exit status is the LAST
	// command's — `tee` — so without pipefail every flow failure reported
	// success. GitHub's default shell for a `run:` with no `shell:` key is
	// `bash -e {0}`: -e, but NOT -o pipefail. Run 33210992908's iOS phone job
	// failed the first assertion of all seven flows — the app never rendered —
	// and reported SUCCESS.
	//
	// This runs the workflow's REAL script against a maestro that always
	// fails, so the guard cannot drift away from the step it protects.
	const step = findStep(readWorkflow('e2e-native.yml'), 'ios', '📱 Run Maestro suite on simulator');

	const dir = mkdtempSync(path.join(tmpdir(), 'maestro-exit-'));
	try {
		mkdirSync(path.join(dir, 'apps/main/.maestro/flows'), { recursive: true });
		writeFileSync(path.join(dir, 'apps/main/.maestro/flows/01-fake.yml'), '');
		mkdirSync(path.join(dir, 'bin'));
		// Not the "driver not ready in time" text — that is the one failure the
		// step is allowed to retry, and it would mask what this test asserts.
		writeFileSync(path.join(dir, 'bin/maestro'), '#!/bin/sh\necho "Assertion is false"\nexit 1\n');
		spawnSync('chmod', ['+x', path.join(dir, 'bin/maestro')]);

		const result = runShell(step.run, {
			cwd: dir,
			env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, MAESTRO_UDID: 'fake' },
		});

		assert.notEqual(
			result.status,
			0,
			'the iOS Maestro step exited 0 with a failing flow — tee is swallowing maestro exit status'
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('the iOS step still retries the driver-startup flake', () => {
	// The pipefail fix must not turn the ONE retryable failure into a hard
	// one. A maestro that fails the first call with the driver-startup text
	// and succeeds on the second must leave the step green.
	const step = findStep(readWorkflow('e2e-native.yml'), 'ios', '📱 Run Maestro suite on simulator');

	const dir = mkdtempSync(path.join(tmpdir(), 'maestro-retry-'));
	try {
		mkdirSync(path.join(dir, 'apps/main/.maestro/flows'), { recursive: true });
		writeFileSync(path.join(dir, 'apps/main/.maestro/flows/01-fake.yml'), '');
		mkdirSync(path.join(dir, 'bin'));
		writeFileSync(
			path.join(dir, 'bin/maestro'),
			[
				'#!/bin/sh',
				'C="$TMPDIR_COUNTER"',
				'if [ -f "$C" ]; then exit 0; fi',
				'touch "$C"',
				'echo "iOS driver not ready in time"',
				'exit 1',
				'',
			].join('\n')
		);
		spawnSync('chmod', ['+x', path.join(dir, 'bin/maestro')]);

		const result = runShell(step.run, {
			cwd: dir,
			env: {
				PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
				MAESTRO_UDID: 'fake',
				TMPDIR_COUNTER: path.join(dir, 'called-once'),
			},
		});

		assert.equal(
			result.status,
			0,
			`the driver-startup retry stopped working: ${result.stdout}${result.stderr}`
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('the driver-startup retry reaps only the xcodebuild whose destination is this simulator', () => {
	const step = findStep(readWorkflow('e2e-native.yml'), 'ios', '📱 Run Maestro suite on simulator');

	const dir = mkdtempSync(path.join(tmpdir(), 'maestro-reap-'));
	try {
		mkdirSync(path.join(dir, 'apps/main/.maestro/flows'), { recursive: true });
		writeFileSync(path.join(dir, 'apps/main/.maestro/flows/01-fake.yml'), '');
		mkdirSync(path.join(dir, 'bin'));
		const killLog = path.join(dir, 'kill.log');
		const stubs = {
			maestro: [
				'if [ -f "$TMPDIR_COUNTER" ]; then exit 0; fi',
				'touch "$TMPDIR_COUNTER"',
				'echo "iOS driver not ready in time"',
				'exit 1',
			],
			pgrep: ["printf '11111\\n22222\\n33333\\n'"],
			ps: [
				'while [ "$1" != "-p" ]; do shift; done',
				'case "$2" in',
				'11111) echo "xcodebuild test-without-building -xctestrun /tmp/x.xctestrun -destination id=fake" ;;',
				'22222) echo "xcodebuild test-without-building -destination id=REAL-UDID -xctestrun /tmp/id=fake/tests.xctestrun" ;;',
				'33333) echo "xcodebuild build -destination id=fake" ;;',
				'esac',
			],
			// The step's own watchdog still needs a real kill; the fake pids never get one.
			kill: [
				'echo "$@" >> "$KILL_LOG"',
				'case "$2" in 11111|22222|33333) exit 0 ;; esac',
				'exec /bin/kill "$@"',
			],
			xcrun: ['exit 0'],
		};
		for (const [name, lines] of Object.entries(stubs)) {
			writeFileSync(path.join(dir, 'bin', name), ['#!/bin/sh', ...lines, ''].join('\n'));
			spawnSync('chmod', ['+x', path.join(dir, 'bin', name)]);
		}

		// `kill` is a bash builtin, which PATH cannot shadow until it is disabled.
		const result = runShell(`enable -n kill\n${step.run}`, {
			cwd: dir,
			env: {
				PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
				MAESTRO_UDID: 'fake',
				TMPDIR_COUNTER: path.join(dir, 'called-once'),
				KILL_LOG: killLog,
			},
		});

		assert.equal(result.status, 0, `the retry failed: ${result.stdout}${result.stderr}`);
		const killed = readFileSync(killLog, 'utf8');
		assert.equal(killed.match(/\b11111\b/g)?.length, 1, `this simulator's driver: ${killed}`);
		assert.doesNotMatch(killed, /\b(22222|33333)\b/, 'an unrelated xcodebuild was killed');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('a watchdog kill is never retried, even when the log carries the startup-flake text', () => {
	// `with_deadline` returns 124 after killing a hung maestro. `run_flow`'s
	// only retry greps the captured log for "driver not ready in time" — a hung
	// process that happened to print it must not buy a second deadline's worth
	// of wall clock (CodeRabbit on #1686). This runs the REAL step script against
	// a maestro that prints the retryable text and then hangs.
	const step = findStep(readWorkflow('e2e-native.yml'), 'ios', '📱 Run Maestro suite on simulator');
	// The workflow keeps a plain constant; the test shortens it in the script
	// text and says so, rather than teaching the workflow an env var.
	assert.ok(
		step.run.includes('FLOW_DEADLINE_SECONDS=1200'),
		'the per-flow deadline constant moved — update this substitution'
	);
	const script = step.run.replace('FLOW_DEADLINE_SECONDS=1200', 'FLOW_DEADLINE_SECONDS=2');

	const dir = mkdtempSync(path.join(tmpdir(), 'maestro-watchdog-'));
	try {
		mkdirSync(path.join(dir, 'apps/main/.maestro/flows'), { recursive: true });
		writeFileSync(path.join(dir, 'apps/main/.maestro/flows/01-fake.yml'), '');
		mkdirSync(path.join(dir, 'bin'));
		const counter = path.join(dir, 'calls');
		writeFileSync(
			path.join(dir, 'bin/maestro'),
			[
				'#!/bin/sh',
				'echo "$$" >> "$TMPDIR_COUNTER"',
				'echo "iOS driver not ready in time"',
				'sleep 60',
				'exit 1',
				'',
			].join('\n')
		);
		spawnSync('chmod', ['+x', path.join(dir, 'bin/maestro')]);

		const started = Date.now();
		const result = runShell(script, {
			cwd: dir,
			env: {
				PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
				MAESTRO_UDID: 'fake',
				TMPDIR_COUNTER: counter,
			},
		});
		const elapsed = (Date.now() - started) / 1000;
		const output = `${result.stdout}${result.stderr}`;

		assert.notEqual(result.status, 0, `a killed flow reported success: ${output}`);
		const calls = readFileSync(counter, 'utf8').split('\n').filter(Boolean).length;
		assert.equal(calls, 1, `a killed flow was retried (${calls} maestro invocations): ${output}`);
		assert.match(output, /flow exceeded 2s/, `the watchdog did not report the kill: ${output}`);
		// 2 s deadline + 5 s grace; anything near a minute means the hang leaked
		// through (a `sleep` holding the tee pipe, or a retry).
		assert.ok(elapsed < 30, `the step did not end promptly after the kill (${elapsed}s)`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('both native platforms upload Maestro artifacts unconditionally', () => {
	// iOS uploaded on failure() while Android uploaded on always(). Combined
	// with the pipe bug above — a job that could not report failure —
	// failure() never fired, so every iOS run collected no screenshots and no
	// UI hierarchy. That is why iOS could fail every assertion of every flow
	// for weeks without leaving a trace. Artifacts are also the only thing
	// that separates "an assertion failed" from "the app never rendered" on a
	// green-but-suspicious run, so both platforms collect them either way.
	const workflow = readWorkflow('e2e-native.yml');

	for (const job of ['android', 'ios']) {
		const upload = workflow.jobs[job].steps.find(
			(step) =>
				step.uses?.startsWith('actions/upload-artifact') && step.with?.name?.includes('maestro')
		);
		assert.ok(upload, `${job} no longer uploads Maestro artifacts`);
		assert.equal(upload.if, 'always()', `${job} collects Maestro artifacts conditionally`);
	}
});

test('both native warm-manifest probes have a finite transfer timeout', () => {
	const workflow = readWorkflow('e2e-native.yml');
	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-native-manifest-probe-'));

	try {
		const bin = path.join(workspace, 'bin');
		const trace = path.join(workspace, 'curl-args');
		mkdirSync(bin);
		writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$CURL_TRACE"\n');
		chmodSync(path.join(bin, 'curl'), 0o755);

		for (const jobName of ['android', 'ios']) {
			const step = findStep(workflow, jobName, '📦 Start Metro and pre-compile the bundle');
			const loopStart = step.run.indexOf('for _ in 1 2; do');
			const loopEnd = step.run.indexOf('\ndone', loopStart);
			assert.notEqual(loopStart, -1, `${jobName}: missing warm-manifest probe loop`);
			assert.notEqual(loopEnd, -1, `${jobName}: unterminated warm-manifest probe loop`);

			const result = runShell(step.run.slice(loopStart, loopEnd + '\ndone'.length), {
				env: {
					CURL_TRACE: trace,
					PATH: `${bin}:${process.env.PATH}`,
				},
			});
			assert.equal(result.status, 0, result.stdout + result.stderr);
		}

		const invocations = readFileSync(trace, 'utf8').trim().split('\n');
		assert.equal(invocations.length, 4);
		for (const invocation of invocations) {
			assert.match(invocation, /--max-time [1-9][0-9]*/);
		}
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('iOS resolves and exports its runtime before Metro starts, stopping on resolution failure', () => {
	const step = findStep(
		readWorkflow('e2e-native.yml'),
		'ios',
		'📦 Start Metro and pre-compile the bundle'
	);
	const prefix = step.run.slice(0, step.run.indexOf('nohup'));
	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-native-runtime-'));
	try {
		writeFileSync(
			path.join(workspace, 'node'),
			`#!/bin/sh
if [ "$1" = '-p' ]; then echo '/expo-updates-cli'; exit 0; fi
[ "$*" = '/expo-updates-cli runtimeversion:resolve --platform ios' ] || exit 2
[ "$RESOLVER_FAIL" != 1 ] || exit 1
echo '{"runtimeVersion":"resolved-native-fingerprint"}'
`
		);
		chmodSync(path.join(workspace, 'node'), 0o755);
		for (const fail of ['0', '1']) {
			const result = runShell(`set -e\n${prefix}\nprintenv WCPOS_E2E_RUNTIME_VERSION`, {
				env: { PATH: `${workspace}:${process.env.PATH}`, RESOLVER_FAIL: fail },
				unsetEnv: ['WCPOS_E2E_RUNTIME_VERSION'],
			});
			if (fail === '0') {
				assert.equal(result.status, 0, result.stderr);
				assert.equal(result.stdout.trim(), 'resolved-native-fingerprint');
			} else {
				assert.notEqual(result.status, 0);
				assert.equal(result.stdout.trim(), '');
			}
		}
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('both native Metro steps enable the E2E engine ledger', () => {
	const workflow = readWorkflow('e2e-native.yml');

	for (const jobName of ['android', 'ios']) {
		const step = findStep(workflow, jobName, '📦 Start Metro and pre-compile the bundle');
		assert.equal(step.env?.EXPO_PUBLIC_WCPOS_E2E, '1');
	}
});

test('both native Metro-log collectors create their artifact directory', () => {
	const workflow = readWorkflow('e2e-native.yml');
	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-native-metro-log-'));

	try {
		const source = path.join(workspace, 'metro.log');
		writeFileSync(source, 'metro diagnostics\n');

		for (const jobName of ['android', 'ios']) {
			const home = path.join(workspace, jobName);
			const step = findStep(workflow, jobName, '📜 Collect Metro log');
			const result = runShell(step.run.replace('/tmp/metro.log', source), {
				env: { HOME: home },
			});

			assert.equal(result.status, 0, result.stdout + result.stderr);
			assert.equal(
				readFileSync(path.join(home, '.maestro', 'tests', 'metro.log'), 'utf8'),
				'metro diagnostics\n'
			);
		}
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('Android tombstone collection runs only after a fatal signal and reports every outcome', () => {
	const step = findStep(readWorkflow('e2e-native.yml'), 'android', '🪦 Collect tombstones');
	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-native-tombstones-'));
	const bin = path.join(workspace, 'bin');
	const trace = path.join(workspace, 'commands.log');
	const tests = path.join(workspace, '.maestro', 'tests');
	mkdirSync(bin);
	mkdirSync(tests, { recursive: true });
	// Two bugreport fixtures: one carrying a tombstone, one without.
	const fixtures = path.join(workspace, 'fixtures');
	mkdirSync(path.join(fixtures, 'with', 'FS', 'data', 'tombstones'), { recursive: true });
	mkdirSync(path.join(fixtures, 'without', 'FS', 'data'), { recursive: true });
	writeFileSync(
		path.join(fixtures, 'with', 'FS', 'data', 'tombstones', 'tombstone_00'),
		'signal 11\n'
	);
	writeFileSync(path.join(fixtures, 'without', 'FS', 'data', 'other.txt'), 'x\n');
	for (const name of ['with', 'without']) {
		const zipped = spawnSync('zip', ['-q', '-r', path.join(fixtures, `${name}.zip`), 'FS'], {
			cwd: path.join(fixtures, name),
			encoding: 'utf8',
		});
		assert.equal(zipped.status, 0, zipped.stdout + zipped.stderr);
	}
	writeFileSync(
		path.join(bin, 'timeout'),
		`#!/bin/sh
printf 'timeout %s\\n' "$*" >> "$COMMAND_TRACE"
shift
exec "$@"
`
	);
	writeFileSync(
		path.join(bin, 'adb'),
		`#!/bin/sh
printf 'adb %s\\n' "$*" >> "$COMMAND_TRACE"
if [ "$1" = bugreport ]; then
  if [ "\${BUGREPORT_FAIL:-0}" = 1 ]; then exit 1; fi
  cp "$BUGREPORT_FIXTURE" "$2"
fi
exit 0
`
	);
	for (const command of ['timeout', 'adb']) chmodSync(path.join(bin, command), 0o755);

	const run = (env = {}) =>
		runShell(step.run, {
			env: {
				HOME: workspace,
				PATH: `${bin}:${process.env.PATH}`,
				COMMAND_TRACE: trace,
				BUGREPORT_FIXTURE: path.join(fixtures, 'with.zip'),
				...env,
			},
		});

	try {
		// No fatal signal: nothing is collected and adb is never called.
		writeFileSync(
			path.join(tests, 'logcat.txt'),
			'I ActivityManager: Displayed com.wcpos.main.dev\n'
		);
		const quiet = run();
		assert.equal(quiet.status, 0, quiet.stdout + quiet.stderr);
		assert.match(quiet.stdout, /no fatal signal in logcat/);
		assert.ok(!existsSync(trace), 'adb must not run when logcat shows no fatal signal');

		writeFileSync(
			path.join(tests, 'logcat.txt'),
			'F libc    : Fatal signal 11 (SIGSEGV), code 2 (SEGV_ACCERR) in tid 1 (mqt_v_js)\n'
		);
		const failed = run({ BUGREPORT_FAIL: '1' });
		assert.equal(failed.status, 0, failed.stdout + failed.stderr);
		assert.match(failed.stdout, /adb bugreport failed/);

		const empty = run({ BUGREPORT_FIXTURE: path.join(fixtures, 'without.zip') });
		assert.equal(empty.status, 0, empty.stdout + empty.stderr);
		assert.match(empty.stdout, /had no tombstones/);

		const collected = run();
		assert.equal(collected.status, 0, collected.stdout + collected.stderr);
		assert.match(collected.stdout, /tombstone_00/);
		assert.ok(existsSync(path.join(tests, 'tombstones', 'tombstone_00')));
		assert.ok(
			!existsSync(path.join(tests, 'bugreport.zip')),
			'the bugreport zip is not kept in the artifact'
		);
		assert.match(readFileSync(trace, 'utf8'), /timeout 600 adb bugreport/);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('no Maestro flow declares a default for a variable the runners pass with -e', () => {
	// Maestro 2.6.1 emits a flow's `env:` block as a second `Define variables`
	// command that runs AFTER the CLI's `-e` vars and SHADOWS them, so a flow-level
	// default silently wins over the value CI passes. Run 33297473431 logged
	// `DefineVariablesCommand(env={… DEVICE_CLASS=tablet …})` then
	// `DefineVariablesCommand(env={DEVICE_CLASS=auto})` and skipped the tablet
	// guard; the same run's flow 07 was passed VARIABLE_PRODUCT_ID=107940 and still
	// evaluated `idRegex=variable-product-tile-.*`. A CLI-passed variable therefore
	// must not have a flow-level default anywhere.
	const cliPassed = new Set();
	for (const source of [
		readFileSync(path.join(ROOT, '.github', 'workflows', 'e2e-native.yml'), 'utf8'),
		readFileSync(path.join(ROOT, 'scripts', 'e2e-native-local.sh'), 'utf8'),
	]) {
		for (const [, name] of source.matchAll(/-e\s+([A-Z][A-Z0-9_]*)=/g)) cliPassed.add(name);
	}

	assert.ok(cliPassed.has('DEVICE_CLASS'), 'the runners no longer pass DEVICE_CLASS with -e');

	const maestroDirs = ['flows', 'subflows'].map((dir) =>
		path.join(ROOT, 'apps', 'main', '.maestro', dir)
	);
	const offenders = [];
	for (const maestroDir of maestroDirs) {
		for (const filename of readdirSync(maestroDir).filter((name) => name.endsWith('.yml'))) {
			const documents = parseAllDocuments(readFileSync(path.join(maestroDir, filename), 'utf8'));
			if (documents.length < 2) continue; // no front-matter, so no env block
			const declared = documents[0].toJS()?.env ?? {};
			for (const name of Object.keys(declared)) {
				if (cliPassed.has(name)) offenders.push(`${filename}: ${name}`);
			}
		}
	}

	assert.deepEqual(
		offenders,
		[],
		'a flow-level env default shadows the value the runners pass with -e'
	);
});

test('flow 08 issues the destructive void tap only once', () => {
	const voidTaps = [];
	const visit = (value) => {
		if (Array.isArray(value)) return value.forEach(visit);
		if (!value || typeof value !== 'object') return;
		if (value.tapOn?.id === 'void-button') voidTaps.push(value.tapOn);
		Object.values(value).forEach(visit);
	};

	visit(readMaestroFlow('08-void-order.yml'));
	assert.equal(voidTaps.length, 1, 'a retry can reissue an accepted in-flight server delete');
});

test('flow 08 selects a fresh order before requiring an empty cart', () => {
	const flow = readMaestroFlow('08-void-order.yml');
	const emptyCartAssertion = flow.findIndex(
		(command) => command.assertNotVisible?.id === 'cart-quantity-input'
	);
	const newOrderTap = flow.findIndex((command) => command.tapOn?.id === 'new-order-tab');

	assert.ok(newOrderTap >= 0, 'flow 08 must explicitly select a fresh order');
	assert.ok(
		newOrderTap < emptyCartAssertion,
		'fresh order selection must precede the empty-cart check'
	);
});

test('flow-start cleanup dismisses the keyboard only when it is provably up, on phones', () => {
	const flow = readMaestroFlow('../subflows/ensure-pos-ready.yml');
	// Android hideKeyboard is `input keyevent 4` (Back): unconditional, it
	// leaves the app for the launcher when no keyboard is up (run 33662941896).
	assert.ok(
		!flow.some((command) => command === 'hideKeyboard' || command?.hideKeyboard),
		'hideKeyboard must not run unconditionally at flow start'
	);
	const guard = flow.at(-1).runFlow;
	assert.match(guard.when.true, /DEVICE_CLASS === 'phone'/);
	assert.deepEqual(guard.when.visible, { id: 'search-products' });
	assert.deepEqual(guard.when.notVisible, { id: 'pos-tab-products' });
	assert.ok(guard.commands.some((command) => command === 'hideKeyboard'));
});

test('relaunch recovery retries one launch and preserves each caller readiness target', () => {
	const filename = '../subflows/relaunch-app.yml';
	const documents = parseAllDocuments(
		readFileSync(path.join(ROOT, 'apps', 'main', '.maestro', 'flows', filename), 'utf8')
	).map((document) => document.toJS());
	assert.equal(
		Object.hasOwn(documents[0].env ?? {}, 'READY_ID'),
		false,
		'the subflow must not shadow the READY_ID supplied by each caller'
	);

	const retry = documents.at(-1).find((command) => command.retry)?.retry;
	assert.equal(retry.maxRetries, 1, 'relaunch recovery must remain bounded to one retry');
	assert.ok(
		retry.commands.some(
			(command) =>
				command.runFlow?.when?.platform === 'Android' &&
				command.runFlow.when.visible === '(?i)fetch development servers'
		),
		'relaunch recovery must recheck the development launcher on its retry leg'
	);

	const findRelaunch = (commands) => {
		for (const command of commands) {
			if (command.runFlow?.file === '../subflows/relaunch-app.yml') return command.runFlow;
			const nested = command.runFlow?.commands;
			if (nested) {
				const relaunch = findRelaunch(nested);
				if (relaunch) return relaunch;
			}
		}
	};
	for (const [caller, readyId] of [
		['03-authenticated-relaunch.yml', 'search-products'],
		['08-void-order.yml', 'search-products'],
		['09-pos-panel-resize.yml', 'screen-pos'],
		['../subflows/relaunch-to-pos.yml', 'search-products'],
	]) {
		const relaunch = findRelaunch(readMaestroFlow(caller));
		assert.equal(relaunch?.env?.READY_ID, readyId, `${caller} lost its readiness target`);
	}
});

// The openLink retry wrapper sits at the top level of flow 01 (clearState is
// the point of that flow). Flow 02 continues from flow 01's connect screen and
// keeps the same wrapper as RECOVERY only — inside a runFlow gated on
// store-url-input NOT being visible — so a healthy run never pays a second
// uninstall+reinstall and cold-start deep link (PR #1760). Both shapes must
// carry the identical wrapper; this finds it wherever it lives.
// The leg's launch link sits behind a `notVisible` scheme-prompt gate (run
// 38464219303): this returns that gated link command, or undefined.
const SCHEME_PROMPT = 'Open in .*WCPOS.*';
function gatedLaunchLink(commands = []) {
	return commands.find(
		(command) =>
			command.runFlow?.when?.notVisible === SCHEME_PROMPT &&
			String(command.runFlow.commands?.[0]?.openLink ?? '').startsWith('wcpos-dev://')
	)?.runFlow.commands[0];
}

function coldStartRetry(flow, filename) {
	const issuesLink = (command) => Boolean(gatedLaunchLink(command.retry?.commands));
	const topLevel = flow.find(issuesLink)?.retry;
	if (topLevel) return topLevel;
	const recovery = flow.find(
		(command) => command.runFlow?.when?.notVisible?.id === 'store-url-input'
	)?.runFlow.commands;
	assert.ok(
		recovery,
		`${filename}: no top-level openLink retry and no connect-screen recovery wrapper`
	);
	assert.ok(
		recovery.some((command) => command === 'clearState'),
		`${filename}: the recovery cold start must clearState before re-issuing the link`
	);
	return recovery.find(issuesLink)?.retry;
}

test('Android clean-start flows dismiss a queued system ANR before waiting for Expo', () => {
	for (const filename of ['01-clean-launch-connect.yml', '02-auth-setup.yml']) {
		const launchBlock = coldStartRetry(readMaestroFlow(filename), filename)?.commands;
		assert.ok(launchBlock, `${filename} lost its openLink retry wrapper`);
		const androidLaunch = launchBlock.find(
			(command) => command.runFlow?.when?.platform === 'Android'
		).runFlow.commands;

		assert.deepEqual(
			androidLaunch[0],
			{ tapOn: { text: 'Wait', optional: true } },
			`${filename} must clear an ANR dialog that predates hide_error_dialogs`
		);
	}
});

// clearState on iOS is uninstall+reinstall; on a starved runner the openLink
// issued right after it is dropped (run 33312573162: home screen for 5.5 min)
// or simctl itself times out (run 33348495405: NSPOSIXErrorDomain code=60).
// The remedy is re-issuing the link: openLink through the REQUIRED
// store-url-input wait live inside one retry, so a dead launch runs the link
// again instead of spending the whole budget on the home screen.
test('clean-start flows re-issue a dropped openLink, gated on the connect screen', () => {
	for (const filename of ['01-clean-launch-connect.yml', '02-auth-setup.yml']) {
		const wrapper = coldStartRetry(readMaestroFlow(filename), filename);
		assert.ok(wrapper, `${filename} lost its openLink retry wrapper`);
		assert.equal(wrapper.maxRetries, 1, `${filename}: one re-issue of the link`);
		// A leg starts by answering a still-pending prompt from the previous leg
		// (logged) or, with none up, (re-)issuing the launch link — never both,
		// or SpringBoard delivers two links and the dev launcher loads the app
		// twice (run 38464219303: flow 02 crashed on the discarded instance).
		const [pendingPrompt, gatedLink] = wrapper.commands;
		assert.equal(
			pendingPrompt.runFlow?.when?.visible,
			SCHEME_PROMPT,
			`${filename}: the leg must first check for the previous leg's scheme prompt`
		);
		assert.match(
			String(pendingPrompt.runFlow.commands?.[0]?.evalScript ?? ''),
			/WCPOS_E2E scheme prompt from the previous launch leg/,
			`${filename}: answering a pending prompt instead of re-linking must be logged`
		);
		assert.equal(
			gatedLink.runFlow?.when?.notVisible,
			SCHEME_PROMPT,
			`${filename}: the launch link must be gated on no pending scheme prompt`
		);
		assert.match(
			String(gatedLaunchLink([gatedLink])?.openLink ?? ''),
			/^wcpos-dev:\/\/expo-development-client\//,
			`${filename}: the wrapper must START by (re-)issuing the launch link`
		);
		const iosLaunch = wrapper.commands.find((command) => command.runFlow?.when?.platform === 'iOS')
			.runFlow.commands;
		const optionalConnectWait = iosLaunch.find(
			(command) => command.extendedWaitUntil?.visible?.id === 'store-url-input'
		);
		assert.deepEqual(
			optionalConnectWait,
			{
				extendedWaitUntil: {
					visible: { id: 'store-url-input' },
					timeout: 60000,
					optional: true,
				},
			},
			`${filename}: the optional cold-start probe must leave the full budget to the gate`
		);
		const last = wrapper.commands.at(-1);
		assert.deepEqual(
			last,
			{ extendedWaitUntil: { visible: { id: 'store-url-input' }, timeout: 180000 } },
			`${filename}: the required store-url-input wait must be the retry gate`
		);
	}
});

test('the Android step retries a transient offline ADB transport once', () => {
	const step = findStep(
		readWorkflow('e2e-native.yml'),
		'android',
		'📱 Run Maestro suite on emulator'
	);
	const retry = step.with.script
		.split('\n')
		.find((line) => line.includes("grep -Rqs 'device offline'"));

	assert.ok(retry, 'the Android Maestro step no longer retries a transient offline transport');

	const dir = mkdtempSync(path.join(tmpdir(), 'maestro-android-retry-'));
	try {
		mkdirSync(path.join(dir, '.maestro/tests/first-run'), { recursive: true });
		writeFileSync(path.join(dir, '.maestro/tests/first-run/maestro.log'), 'device offline\n');
		writeFileSync(path.join(dir, '.maestro/tests/exit_code'), '1\n');
		mkdirSync(path.join(dir, 'bin'));
		// The stable-transport retry polls `timeout 10 adb get-state`; a silent
		// fake would spin the full 3-minute bound, so answer "device" like a
		// healthy box. `timeout` is faked pass-through (absent on macOS dev
		// boxes) and `sleep` is a no-op so the consecutive-poll loop costs
		// milliseconds.
		writeFileSync(
			path.join(dir, 'bin/adb'),
			'#!/bin/sh\nif [ "$1" = get-state ]; then echo device; fi\nexit 0\n'
		);
		writeFileSync(path.join(dir, 'bin/timeout'), '#!/bin/sh\nshift\nexec "$@"\n');
		writeFileSync(path.join(dir, 'bin/sleep'), '#!/bin/sh\nexit 0\n');
		spawnSync('chmod', ['+x', path.join(dir, 'bin/timeout')]);
		spawnSync('chmod', ['+x', path.join(dir, 'bin/sleep')]);
		writeFileSync(
			path.join(dir, 'bin/maestro'),
			'#!/bin/sh\necho called >> "$MAESTRO_RETRY_COUNTER"\nexit 0\n'
		);
		spawnSync('chmod', ['+x', path.join(dir, 'bin/adb'), path.join(dir, 'bin/maestro')]);

		const counter = path.join(dir, 'retry-count');
		const result = runShell(retry, {
			env: {
				HOME: dir,
				PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
				MAESTRO_RETRY_COUNTER: counter,
				DEVICE_CLASS: 'phone',
			},
		});

		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.equal(readFileSync(counter, 'utf8'), 'called\n');
		assert.equal(readFileSync(path.join(dir, '.maestro/tests/exit_code'), 'utf8'), '0\n');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('the Android step does not retry a successful run with a stale offline log', () => {
	const step = findStep(
		readWorkflow('e2e-native.yml'),
		'android',
		'📱 Run Maestro suite on emulator'
	);
	const retry = step.with.script
		.split('\n')
		.find((line) => line.includes("grep -Rqs 'device offline'"));

	assert.ok(retry, 'the Android Maestro step no longer has its retry decision');

	const dir = mkdtempSync(path.join(tmpdir(), 'maestro-android-no-retry-'));
	try {
		mkdirSync(path.join(dir, '.maestro/tests/first-run'), { recursive: true });
		writeFileSync(path.join(dir, '.maestro/tests/first-run/maestro.log'), 'device offline\n');
		writeFileSync(path.join(dir, '.maestro/tests/exit_code'), '0\n');
		mkdirSync(path.join(dir, 'bin'));
		// The stable-transport retry polls `timeout 10 adb get-state`; a silent
		// fake would spin the full 3-minute bound, so answer "device" like a
		// healthy box. `timeout` is faked pass-through (absent on macOS dev
		// boxes) and `sleep` is a no-op so the consecutive-poll loop costs
		// milliseconds.
		writeFileSync(
			path.join(dir, 'bin/adb'),
			'#!/bin/sh\nif [ "$1" = get-state ]; then echo device; fi\nexit 0\n'
		);
		writeFileSync(path.join(dir, 'bin/timeout'), '#!/bin/sh\nshift\nexec "$@"\n');
		writeFileSync(path.join(dir, 'bin/sleep'), '#!/bin/sh\nexit 0\n');
		spawnSync('chmod', ['+x', path.join(dir, 'bin/timeout')]);
		spawnSync('chmod', ['+x', path.join(dir, 'bin/sleep')]);
		writeFileSync(
			path.join(dir, 'bin/maestro'),
			'#!/bin/sh\necho called >> "$MAESTRO_RETRY_COUNTER"\nexit 0\n'
		);
		spawnSync('chmod', ['+x', path.join(dir, 'bin/adb'), path.join(dir, 'bin/maestro')]);

		const counter = path.join(dir, 'retry-count');
		const result = runShell(retry, {
			env: {
				HOME: dir,
				PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
				MAESTRO_RETRY_COUNTER: counter,
				DEVICE_CLASS: 'phone',
			},
		});

		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.equal(readFileSync(path.join(dir, '.maestro/tests/exit_code'), 'utf8'), '0\n');
		assert.throws(() => readFileSync(counter, 'utf8'), { code: 'ENOENT' });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('native device jobs never queue behind another run (owner ruling 2026-09-03)', () => {
	const workflow = readWorkflow('e2e-native.yml');
	// The FIFO device turnstile (2026-08-30 → 2026-09-03) serialised every
	// PR's device jobs behind every other run's; a verdict arrived an hour
	// after the head had moved. PRs test at the same time now — store
	// capacity is php-fpm workers, not a queue in CI.
	assert.ok(!existsSync(path.join(ROOT, '.github', 'scripts', 'native-device-turnstile.sh')));
	// PR-controlled setup actions must not inherit Actions API access at the
	// workflow level. The resolve job alone reads other runs' artifacts (the
	// dev-client recovery), so it alone carries actions: read.
	assert.equal(workflow.permissions.actions, undefined);
	assert.deepEqual(workflow.jobs.build.permissions, { contents: 'read', actions: 'read' });
	for (const [jobName, emoji, platform] of [
		['android', '🤖', 'Android'],
		['ios', '🍎', 'iOS'],
	]) {
		const job = workflow.jobs[jobName];
		assert.deepEqual(job.permissions, { contents: 'read' });
		// A job-level group is what cancelled main's pending device jobs on
		// 2026-08-30: GitHub keeps one pending job per group and cancels the
		// older one when a newer arrives, whatever cancel-in-progress says.
		assert.equal(job.concurrency, undefined, `${jobName} must not use a concurrency group`);
		// Both classes of a platform run at once (owner rulings 2026-09-01/02).
		assert.equal(job.strategy['max-parallel'], 2);
		assert.equal(job.name, `${emoji} ${platform} (\${{ matrix.device.name }})`);
		const [queueRefuse, workflowCheckout, targetCheckout] = job.steps;
		assert.equal(queueRefuse.name, '🚦 Refuse dev-next without the queue');
		assert.equal(workflowCheckout.name, '🏗 Setup repository (workflow revision)');
		assert.equal(workflowCheckout.with.ref, '${{ github.sha }}');
		assert.equal(targetCheckout.name, '🏗 Checkout revision under test');
		assert.equal(targetCheckout.if, 'needs.build.outputs.sha != github.sha');
		assert.equal(targetCheckout.with.ref, '${{ needs.build.outputs.sha }}');
		for (const step of job.steps) {
			assert.ok(!/turnstile|device slot/i.test(`${step.name ?? ''}${step.run ?? ''}`), step.name);
		}
	}
	// The wait budget (150 min) left the job timeouts with it. Android: 25 min
	// AVD generation + 15 min Metro + the 90-min suite ceiling + collection.
	// iOS: 90 since 2026-12-07 (a slow runner passed all ten phone flows and hit the 60-minute cap).
	assert.ok(workflow.jobs.ios['timeout-minutes'] <= 90);
	assert.ok(workflow.jobs.android['timeout-minutes'] <= 130);
	assert.ok(workflow.jobs.android['timeout-minutes'] >= 25 + 15 + 90);
});

test('the Android suite keeps adb reverse alive for the life of the run', () => {
	const step = findStep(
		readWorkflow('e2e-native.yml'),
		'android',
		'📱 Run Maestro suite on emulator'
	);
	const lines = (step.with?.script ?? step.run).split('\n');
	const refresher = lines.findIndex(
		(line) => line.startsWith('nohup sh -c') && line.includes('adb reverse tcp:8081 tcp:8081')
	);
	const suite = lines.findIndex((line) => line.startsWith('{ maestro test'));
	assert.ok(refresher >= 0, 'missing the adb reverse refresher loop');
	assert.ok(suite > refresher, 'the refresher must start before the suite');
	// Run 33319233428 (phone) lost the reverse port mid-suite; the launcher's
	// ECONNREFUSED on relaunch is only diagnosable with a log of what adb held.
	assert.match(lines[refresher], /adb reverse --list/);
	assert.match(lines[refresher], /adb-reverse\.log/);
	// It must end with the run — the same sentinel the screen recorder honours.
	assert.match(lines[refresher], /stop-screenrecord/);
	// The emulator-runner action executes the script LINE BY LINE: one line, no
	// continuation backslash.
	assert.doesNotMatch(lines[refresher], /\\$/);
});

test('the Android suite samples emulator load and the app view tree for the life of the run', () => {
	const step = findStep(
		readWorkflow('e2e-native.yml'),
		'android',
		'📱 Run Maestro suite on emulator'
	);
	const lines = (step.with?.script ?? step.run).split('\n');
	const refresher = lines.findIndex(
		(line) => line.startsWith('nohup sh -c') && line.includes('adb reverse tcp:8081 tcp:8081')
	);
	const sampler = lines.findIndex(
		(line) => line.startsWith('nohup sh -c') && line.includes('android-sampler.log')
	);
	const suite = lines.findIndex((line) => line.startsWith('{ maestro test'));
	assert.ok(sampler >= 0, 'missing the Android load sampler loop');
	assert.ok(sampler > refresher, 'the sampler starts after the adb reverse refresher');
	assert.ok(sampler < suite, 'the sampler must start before the suite');
	// FINDINGS e2e-native-red-2026-11-11 §Harness: 5–12 s hierarchy dumps on the
	// POS screen; the log tells tree size (app) from emulator CPU (runner).
	assert.match(lines[sampler], /top -b -n 1 -m 8/);
	assert.match(lines[sampler], /dumpsys activity top/);
	assert.match(lines[sampler], /stop-screenrecord/);
	// Maestro's driver holds the one UiAutomation connection; a second client
	// is refused or disturbs it mid-flow.
	assert.doesNotMatch(lines[sampler], /uiautomator/);
	// ONE line, no continuation backslash (the action runs the script line by line).
	assert.doesNotMatch(lines[sampler], /\\$/);
});

test('flow 10 switches to the cart tab with a retried tap on phones', () => {
	const flow = readMaestroFlow('10-cart-add-burst.yml');
	const tapped = flow.findIndex(
		(step) => typeof step?.evalScript === 'string' && step.evalScript.includes('burstTappedAt')
	);
	assert.ok(tapped >= 0, 'missing the burstTappedAt evalScript');
	// Runs 43074681482 and 43086880258 (iOS phone): all twenty adds landed, but
	// a single `when visible` look SKIPPED the tab switch on the busy screen.
	const { runFlow } = flow[tapped + 1];
	assert.ok(runFlow, 'the step after burstTappedAt must be a runFlow');
	assert.match(runFlow.when.true, /DEVICE_CLASS === 'phone'/);
	assert.equal(runFlow.when.visible, undefined);
	const retryIndex = runFlow.commands.findIndex((step) => step.retry);
	const { retry } = runFlow.commands[retryIndex];
	const badgeWait = runFlow.commands[0].extendedWaitUntil;
	assert.deepEqual(badgeWait.visible, { id: 'pos-tab-cart', text: '20, .*' });
	assert.equal(badgeWait.optional, true);
	assert.equal(badgeWait.timeout, 20000);
	assert.equal(runFlow.commands[1].evalScript, '${output.badgeSeenAt = Date.now()}');
	const badge = runFlow.commands[2].runFlow;
	assert.deepEqual(badge.when.visible, { id: 'pos-tab-cart', text: '20, .*' });
	assert.equal(retryIndex, 4, 'badge wait, timestamp and conditional must precede the retry');
	assert.equal(
		runFlow.commands[3].runFlow.when.true,
		'${output.badgeSeenAt - output.burstTappedAt >= 20000}'
	);
	assert.deepEqual(runFlow.commands[3].runFlow.when.notVisible, {
		id: 'pos-tab-cart',
		text: '[0-9]+, .*',
	});
	assert.deepEqual(runFlow.commands[3].runFlow.commands, [
		{ evalScript: "${output.settleSignal = 'badge-unreadable'}" },
	]);
	const badgeScripts = badge.commands.map((step) => step.evalScript).join(';');
	assert.match(badgeScripts, /output\.burstSettledAt = output\.badgeSeenAt/);
	assert.match(badgeScripts, /output\.settleSignal = 'badge'/);
	assert.doesNotMatch(
		JSON.stringify(runFlow.commands.filter((_, index) => index !== 2)),
		/output\.burstSettledAt\s*=|output\.settleSignal\s*=\s*'badge'/
	);
	assert.equal(retry.maxRetries, 2);
	assert.deepEqual(retry.commands[0], { tapOn: { id: 'pos-tab-cart' } });
	assert.equal(retry.commands[1].extendedWaitUntil?.visible?.id, 'cart-quantity-input');
	// An undeclared DEVICE_CLASS (local run) keeps the layout look (Codex r4544040095).
	const fallback = flow[tapped + 2].runFlow;
	assert.match(fallback.when.true, /typeof DEVICE_CLASS === 'undefined'/);
	assert.equal(fallback.when.visible.id, 'pos-tab-cart');
	assert.deepEqual(fallback.commands, [{ tapOn: { id: 'pos-tab-cart' } }]);
});

test('flow 10 times the phone settle at the cart badge and keeps the 15 s gate', () => {
	const flow = readMaestroFlow('10-cart-add-burst.yml');
	const settled = flow.findLast((step) => step.evalScript?.includes('output.burstSettledAt ='));
	assert.match(settled.evalScript, /output\.burstSettledAt \|\|/);
	const logged = flow.findIndex((step) => step.evalScript?.includes('WCPOS_E2E_CART_BURST'));
	assert.ok(logged >= 0, 'missing the burst timing log');
	assert.match(flow[logged].evalScript, /settleSignal/);
	assert.ok(flow.some((step) => step.assertTrue?.condition?.includes('<= 15000')));
	const afterLog = flow.slice(logged + 1);
	assert.ok(
		afterLog.some(
			(step) => step.assertVisible?.id === 'cart-quantity-input' && step.assertVisible.text === '20'
		)
	);
	assert.ok(afterLog.some((step) => step.assertVisible?.id === 'cart-subtotal'));
	const unreadable = flow.findIndex((step) =>
		step.assertTrue?.condition?.includes('badge-unreadable')
	);
	const quantity = flow.findIndex(
		(step) => step.assertVisible?.id === 'cart-quantity-input' && step.assertVisible.text === '20'
	);
	const gate = flow.findIndex((step) => step.assertTrue?.condition?.includes('<= 15000'));
	assert.ok(unreadable >= 0, 'missing the unreadable badge assertion');
	assert.ok(
		quantity < unreadable && unreadable < gate,
		'check the badge after quantity and before latency'
	);
});

test('the Android emulator resolves DNS through public resolvers and proves connectivity before the suite', () => {
	const step = findStep(
		readWorkflow('e2e-native.yml'),
		'android',
		'📱 Run Maestro suite on emulator'
	);
	// Run 33325931363 (phone): the guest booted with every NetworkMonitor DNS probe
	// refused, and the store-shaped red in flow 02 was the only symptom.
	assert.match(step.with['emulator-options'], /-dns-server 8\.8\.8\.8,1\.1\.1\.1/);
	const lines = step.with.script.split('\n');
	const guard = lines.findIndex((line) =>
		line.startsWith('i=0; until adb shell dumpsys connectivity')
	);
	const reverse = lines.findIndex((line) => line.trim() === 'adb reverse tcp:8081 tcp:8081');
	const suite = lines.findIndex((line) => line.startsWith('{ maestro test'));
	assert.ok(guard >= 0, 'missing the connectivity guard');
	assert.ok(guard < reverse && reverse < suite, 'the guard must run before the suite');
	// It aborts with an explicit reason instead of letting the flows time out.
	assert.match(lines[guard], /::error::emulator has no validated internet/);
	assert.match(lines[guard], /exit 1/);
	// ONE line: the emulator-runner action executes the script line by line.
	assert.doesNotMatch(lines[guard], /\\$/);
});

// Round-1 Android CI performance settings (2026-08-31): reserve one host core,
// 4 GB guest RAM + AVD quickboot snapshot caching + half-resolution
// screenrecord. Each pin guards a measured lever against the starved-runner
// classes in the 2026-08-31 handoff.
test('the Android suite reserves a host core and boots from a cached quickboot snapshot', () => {
	const workflow = readWorkflow('e2e-native.yml');
	const suite = findStep(workflow, 'android', '📱 Run Maestro suite on emulator');

	assert.equal(suite.with.cores, 3, 'Maestro and Metro must retain one host core');
	assert.equal(suite.with['ram-size'], '4096M', 'guest RAM must stay at 4 GB');
	assert.equal(suite.with['heap-size'], '576M');
	assert.equal(
		suite.with['force-avd-creation'],
		false,
		'recreating the AVD would discard the cached snapshot'
	);
	// -no-snapshot-save (restore, never overwrite) - and NOT bare -no-snapshot,
	// which would ignore the cached snapshot entirely.
	assert.match(suite.with['emulator-options'], /-no-snapshot-save/);
	assert.doesNotMatch(suite.with['emulator-options'], /-no-snapshot(?!-save)/);

	// restore/save split: plain actions/cache saves in a post-if: success()
	// step, so a budget-killed suite would discard the snapshot forever.
	const cache = findStep(workflow, 'android', '📦 Restore AVD snapshot');
	assert.equal(cache.id, 'avd-cache');
	assert.match(cache.uses, /actions\/cache\/restore@/);
	for (const input of ['api35', 'google_apis', 'x86_64', 'cores3', 'ram4096', 'heap576']) {
		assert.ok(
			String(cache.with.key).includes(input),
			`AVD cache key must pin ${input} - an unkeyed input makes restores stale`
		);
	}

	const save = findStep(workflow, 'android', '📦 Save AVD snapshot');
	assert.match(save.uses, /actions\/cache\/save@/);
	assert.equal(save.if, "steps.avd-cache.outputs.cache-hit != 'true'");
	assert.equal(save.with.key, cache.with.key, 'save and restore must share the key');
	assert.equal(save.with.path, cache.with.path, 'save and restore must share the paths');

	const generate = findStep(workflow, 'android', '📱 Generate AVD snapshot');
	assert.equal(generate.if, "steps.avd-cache.outputs.cache-hit != 'true'");
	// The generation boot must SAVE its snapshot: no -no-snapshot variant at all.
	assert.doesNotMatch(String(generate.with['emulator-options']), /-no-snapshot/);
	// Every AVD-shaping input must match the suite step or the snapshot is invalid.
	for (const input of [
		'api-level',
		'target',
		'profile',
		'arch',
		'cores',
		'ram-size',
		'heap-size',
	]) {
		assert.deepEqual(
			generate.with[input],
			suite.with[input],
			`snapshot generation ${input} must match the suite step`
		);
	}

	// v2.34.0 writes heap-size to the unrecognised hw.heapSize key. The
	// pre-launch hook runs before the action creates a cache-miss AVD, so it
	// must create the missing AVD before writing the recognised vm.heapSize.
	for (const step of [generate, suite]) {
		const preLaunch = String(step.with['pre-emulator-launch-script']);
		assert.match(preLaunch, /\[ -d "\$ANDROID_AVD_HOME\/test\.avd" \] \|\|/);
		assert.match(preLaunch, /avdmanager create avd/);
		assert.match(preLaunch, /vm\.heapSize=576/);
	}
});

test('the Android screenrecord encodes at half resolution on the guest cores', () => {
	const workflow = readWorkflow('e2e-native.yml');
	const suite = findStep(workflow, 'android', '📱 Run Maestro suite on emulator');
	const recorder = suite.with.script
		.split('\n')
		.find((line) => line.includes('screenrecord --time-limit'));

	assert.ok(recorder, 'missing screenrecord invocation');
	assert.match(recorder, /--size "\$RECORD_SIZE"/);
	assert.match(recorder, /--bit-rate 2000000/);
	assert.equal(suite.env.RECORD_SIZE, '${{ matrix.device.record_size }}');
});

test('the iOS step retries flow 01 when the driver went blind mid-flow', () => {
	// Third driver shape (runs 33327826137 / 33327340303 / 33327456369): commands
	// run, then assertions time out on elements the screenshot shows rendered,
	// with dozens of xcTestDriverStatusCheck [Failed] refusals in the log. Flow 01
	// starts with clearState, so one retry cannot double-apply state.
	const step = findStep(readWorkflow('e2e-native.yml'), 'ios', '📱 Run Maestro suite on simulator');

	const dir = mkdtempSync(path.join(tmpdir(), 'maestro-blind-'));
	try {
		mkdirSync(path.join(dir, 'apps/main/.maestro/flows'), { recursive: true });
		writeFileSync(path.join(dir, 'apps/main/.maestro/flows/01-clean-launch-connect.yml'), '');
		mkdirSync(path.join(dir, 'bin'));
		// The refusals are LOGGER records: the real maestro writes them into
		// ~/.maestro/tests/<ts>/maestro.log, not to stdout. The fake does the
		// same, so this test drives the workflow's file-based grep — an
		// echo-based fake validated the instrument, not the data source
		// (Codex review on #1722).
		const writeRefusalLog = [
			'mkdir -p "$HOME/.maestro/tests/run1"',
			'for i in $(seq 1 12); do echo "[ INFO] xcuitest.installer.LocalXCTestInstaller.xcTestDriverStatusCheck: [Failed] Perform XCUITest driver status check" >> "$HOME/.maestro/tests/run1/maestro.log"; done',
		];
		writeFileSync(
			path.join(dir, 'bin/maestro'),
			[
				'#!/bin/sh',
				'C="$TMPDIR_COUNTER"',
				'if [ -f "$C" ]; then exit 0; fi',
				'touch "$C"',
				...writeRefusalLog,
				'echo "Assertion is false: id: store-url-input is visible"',
				'exit 1',
				'',
			].join('\n')
		);
		spawnSync('chmod', ['+x', path.join(dir, 'bin/maestro')]);

		const result = runShell(step.run, {
			cwd: dir,
			env: {
				PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
				HOME: dir,
				MAESTRO_UDID: 'fake',
				TMPDIR_COUNTER: path.join(dir, 'called-once'),
			},
		});

		assert.equal(
			result.status,
			0,
			`the blind-driver retry did not fire for flow 01: ${result.stdout}${result.stderr}`
		);
		assert.match(result.stdout, /driver went blind mid-flow \(12 status-check refusals\)/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('the blind-driver retry never touches a stateful later flow', () => {
	// The same signature on any flow after 01 must stay red: those flows carry
	// on-device state and are not safely repeatable.
	const step = findStep(readWorkflow('e2e-native.yml'), 'ios', '📱 Run Maestro suite on simulator');

	const dir = mkdtempSync(path.join(tmpdir(), 'maestro-blind-later-'));
	try {
		mkdirSync(path.join(dir, 'apps/main/.maestro/flows'), { recursive: true });
		writeFileSync(path.join(dir, 'apps/main/.maestro/flows/05-drawer-navigation.yml'), '');
		mkdirSync(path.join(dir, 'bin'));
		// The refusals are LOGGER records: the real maestro writes them into
		// ~/.maestro/tests/<ts>/maestro.log, not to stdout. The fake does the
		// same, so this test drives the workflow's file-based grep — an
		// echo-based fake validated the instrument, not the data source
		// (Codex review on #1722).
		const writeRefusalLog = [
			'mkdir -p "$HOME/.maestro/tests/run1"',
			'for i in $(seq 1 12); do echo "[ INFO] xcuitest.installer.LocalXCTestInstaller.xcTestDriverStatusCheck: [Failed] Perform XCUITest driver status check" >> "$HOME/.maestro/tests/run1/maestro.log"; done',
		];
		writeFileSync(
			path.join(dir, 'bin/maestro'),
			[
				'#!/bin/sh',
				'C="$TMPDIR_COUNTER"',
				'if [ -f "$C" ]; then exit 0; fi',
				'touch "$C"',
				...writeRefusalLog,
				'echo "Assertion is false: id: drawer-nav is visible"',
				'exit 1',
				'',
			].join('\n')
		);
		spawnSync('chmod', ['+x', path.join(dir, 'bin/maestro')]);

		const result = runShell(step.run, {
			cwd: dir,
			env: {
				PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
				HOME: dir,
				MAESTRO_UDID: 'fake',
				TMPDIR_COUNTER: path.join(dir, 'called-once'),
			},
		});

		assert.notEqual(
			result.status,
			0,
			'a stateful flow with the blind-driver signature was retried — it must stay red'
		);
		assert.doesNotMatch(result.stdout, /driver went blind mid-flow/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('the offline retry never re-runs into a transport that will not stabilise', () => {
	// Codex on #1724: after the poll bound the old line re-ran unconditionally —
	// a second confusing openLink red instead of "transport never stabilised".
	const step = findStep(
		readWorkflow('e2e-native.yml'),
		'android',
		'📱 Run Maestro suite on emulator'
	);
	const retry = step.with.script
		.split('\n')
		.find((line) => line.includes("grep -Rqs 'device offline'"));
	assert.ok(retry, 'missing the offline retry line');

	const dir = mkdtempSync(path.join(tmpdir(), 'maestro-android-unstable-'));
	try {
		mkdirSync(path.join(dir, '.maestro/tests/first-run'), { recursive: true });
		writeFileSync(path.join(dir, '.maestro/tests/first-run/maestro.log'), 'device offline\n');
		writeFileSync(path.join(dir, '.maestro/tests/exit_code'), '1\n');
		mkdirSync(path.join(dir, 'bin'));
		// get-state answers "offline" forever; sleep is a no-op so the 36-poll
		// bound costs milliseconds instead of three minutes.
		writeFileSync(
			path.join(dir, 'bin/adb'),
			'#!/bin/sh\nif [ "$1" = get-state ]; then echo offline; fi\nexit 0\n'
		);
		writeFileSync(path.join(dir, 'bin/sleep'), '#!/bin/sh\nexit 0\n');
		writeFileSync(path.join(dir, 'bin/timeout'), '#!/bin/sh\nshift\nexec "$@"\n');
		writeFileSync(
			path.join(dir, 'bin/maestro'),
			'#!/bin/sh\necho called >> "$MAESTRO_RETRY_COUNTER"\nexit 0\n'
		);
		for (const bin of ['adb', 'sleep', 'timeout', 'maestro']) {
			spawnSync('chmod', ['+x', path.join(dir, 'bin', bin)]);
		}

		const result = runShell(retry, {
			cwd: dir,
			env: {
				PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
				HOME: dir,
				MAESTRO_RETRY_COUNTER: path.join(dir, 'retry-count'),
				VARIABLE_PRODUCT_ID: '1',
				DEVICE_CLASS: 'phone',
			},
		});

		assert.ok(
			!existsSync(path.join(dir, 'retry-count')),
			'maestro was re-run into a dead transport'
		);
		assert.match(result.stdout, /::error::adb transport never stabilised/);
		assert.equal(readFileSync(path.join(dir, '.maestro/tests/exit_code'), 'utf8').trim(), '1');
		const statePolls = readFileSync(path.join(dir, '.maestro/tests/adb-state.log'), 'utf8')
			.trim()
			.split('\n');
		// 36 polls with a no-op sleep finish far inside the 180 s wall-clock
		// deadline, so the poll bound is what ends the loop here.
		assert.equal(statePolls.length, 36, 'the poll bound must be exhausted, not skipped');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('pull requests run phones only; the main push and dispatches run both device classes', () => {
	const workflow = readWorkflow('e2e-native.yml');
	assert.equal(
		workflow.jobs.android.strategy.matrix.device,
		'${{ fromJSON(needs.build.outputs.android_devices) }}'
	);
	assert.equal(
		workflow.jobs.ios.strategy.matrix.device,
		'${{ fromJSON(needs.build.outputs.ios_devices) }}'
	);
	assert.equal(
		workflow.jobs.build.outputs.android_devices,
		'${{ steps.resolve.outputs.android_devices }}'
	);
	assert.equal(workflow.jobs.build.outputs.ios_devices, '${{ steps.resolve.outputs.ios_devices }}');
	const resolve = workflow.jobs.build.steps.find((step) => step.id === 'resolve');
	// Drive the output logic with the real shell for both event kinds.
	for (const [event, expectPhoneOnly] of [
		['pull_request', true],
		['push', false],
		['workflow_dispatch', false],
	]) {
		const out = path.join(mkdtempSync(path.join(tmpdir(), 'devices-')), 'out');
		writeFileSync(out, '');
		const block = resolve.run
			.split('\n')
			.filter((line) =>
				/ANDROID_(PHONE|TABLET)=|IOS_(PHONE|TABLET)=|GITHUB_EVENT_NAME|_devices=|^\s*(else|fi)\s*$/.test(
					line
				)
			)
			.join('\n');
		const result = spawnSync('bash', ['-c', block], {
			encoding: 'utf8',
			env: { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: out },
		});
		assert.equal(result.status, 0, result.stderr);
		const lines = Object.fromEntries(
			readFileSync(out, 'utf8')
				.trim()
				.split('\n')
				.map((line) => line.split(/=(.*)/s).slice(0, 2))
		);
		const android = JSON.parse(lines.android_devices);
		const ios = JSON.parse(lines.ios_devices);
		assert.deepEqual(
			android.map((device) => device.name),
			expectPhoneOnly ? ['phone'] : ['phone', 'tablet'],
			event
		);
		assert.deepEqual(
			ios.map((device) => device.name),
			expectPhoneOnly ? ['phone'] : ['phone', 'tablet'],
			event
		);
		assert.equal(android[0].record_size, '540x1200');
		assert.equal(ios[0].simulator, 'iPhone 16 Pro');
	}
});

test('pnpm never installs on its own before a script (verifyDepsBeforeRun lives in pnpm-workspace.yaml)', () => {
	// pnpm 11 defaults verifyDepsBeforeRun to `install` and reads it ONLY from
	// pnpm-workspace.yaml (.npmrc carries auth/registry keys). The implicit
	// install it ran before every CI `pnpm run`/`pnpm exec` was the step that
	// wedged silently for 20–75 min on 2026-09-02/03 (runs 33734477552,
	// 33734477584). The setup action's frozen-lockfile install is the one install.
	const workspace = readFileSync(path.join(ROOT, 'pnpm-workspace.yaml'), 'utf8');
	assert.match(workspace, /^verifyDepsBeforeRun: (warn|false)$/m);
	assert.doesNotMatch(workspace, /^verifyDepsBeforeRun: install$/m);
	// A dead .npmrc copy would read as the setting and hide a future regression.
	const npmrc = path.join(ROOT, '.npmrc');
	if (existsSync(npmrc)) assert.doesNotMatch(readFileSync(npmrc, 'utf8'), /verify-deps-before-run/);
});

test('sync packages publish from a verified trunk commit to GitHub Packages', () => {
	const workflow = readWorkflow('publish-sync-packages.yml');
	assert.deepEqual(Object.keys(workflow.on).sort(), ['push', 'workflow_dispatch']);
	assert.deepEqual(workflow.on.push.tags, ['sync-packages-v*']);
	assert.deepEqual(workflow.permissions, {});
	assert.deepEqual(workflow.jobs.build.permissions, { contents: 'read' });
	assert.deepEqual(workflow.jobs.publish.permissions, {
		packages: 'write',
		'id-token': 'write',
		attestations: 'write',
	});
	assert.equal(workflow.jobs.publish.needs, 'build');
	const checkout = findStep(workflow, 'build', '🏗 Setup repository');
	assert.equal(checkout.with['persist-credentials'], false);

	const buildSteps = workflow.jobs.build.steps;
	const buildOrder = [
		'🛡 Require a merged trunk commit',
		'🏗 Setup monorepo',
		'✏️ Stamp version',
		'🧪 Verify packages',
		'📦 Pack tarballs',
		'📤 Upload tarballs',
	].map((name) => findStep(workflow, 'build', name));
	for (let i = 1; i < buildOrder.length; i++) {
		assert.ok(buildSteps.indexOf(buildOrder[i - 1]) < buildSteps.indexOf(buildOrder[i]));
	}
	const publishSteps = workflow.jobs.publish.steps;
	const publishOrder = [
		'📥 Download tarballs',
		'🔏 Attest build provenance',
		'🚀 Publish @wcpos/sync-core',
		'🚀 Publish @wcpos/sync-engine',
	].map((name) => findStep(workflow, 'publish', name));
	for (let i = 1; i < publishOrder.length; i++) {
		assert.ok(publishSteps.indexOf(publishOrder[i - 1]) < publishSteps.indexOf(publishOrder[i]));
	}
	for (const step of publishSteps) {
		assert.doesNotMatch(
			step.uses ?? '',
			/^(actions\/checkout@|\.\/\.github\/actions\/setup-monorepo$)/
		);
		if (step.name !== '📝 Summary') {
			assert.doesNotMatch(step.run ?? '', /\bpnpm\s+(install|i|add|rebuild|exec|run|pack)\b/);
			assert.doesNotMatch(step.run ?? '', /npm install|npm ci|npm rebuild/);
		}
	}

	const setup = findStep(workflow, 'build', '🏗 Setup monorepo');
	assert.ok(!Object.hasOwn(setup.with, 'expo-token'));
	const verify = findStep(workflow, 'build', '🧪 Verify packages');
	assert.equal(verify.run, 'node scripts/check-sync-packages-publish.mjs');
	assert.equal(verify.env.RXDB_PREMIUM, '${{ secrets.RXDB_LICENSE_KEY }}');
	for (const name of ['🚀 Publish @wcpos/sync-core', '🚀 Publish @wcpos/sync-engine']) {
		const publish = findStep(workflow, 'publish', name);
		assert.match(publish.run, /--registry https:\/\/npm\.pkg\.github\.com/);
		assert.equal(publish.env.NODE_AUTH_TOKEN, '${{ secrets.GITHUB_TOKEN }}');
	}
	for (const step of Object.values(workflow.jobs).flatMap((job) => job.steps)) {
		assert.doesNotMatch(JSON.stringify(step), /registry\.npmjs\.org|--provenance/);
	}
});

test('native E2E dispatches accept only commits on main or next', () => {
	const step = findStep(readWorkflow('e2e-native.yml'), 'build', '🔒 Validate trusted ref');
	assert.equal(step.if, "github.event_name != 'pull_request'");
	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-trusted-ref-'));
	const clone = path.join(workspace, 'clone');
	try {
		const setup = runShell(
			`set -e
git init --bare --initial-branch=main origin.git
git clone origin.git clone
cd clone
git -c user.name=t -c user.email=t@t commit --allow-empty -m main
git checkout -b next
git -c user.name=t -c user.email=t@t commit --allow-empty -m next
git checkout main
git -c user.name=t -c user.email=t@t commit --allow-empty -m main-only
git checkout -b stray main
git -c user.name=t -c user.email=t@t commit --allow-empty -m stray
git push origin main next`,
			{ cwd: workspace }
		);
		assert.equal(setup.status, 0, setup.stdout + setup.stderr);

		for (const branch of ['main', 'next', 'stray']) {
			const checkout = runShell(`git checkout ${branch}`, { cwd: clone });
			assert.equal(checkout.status, 0, checkout.stdout + checkout.stderr);
			const result = runShell(step.run, { cwd: clone });
			if (branch === 'stray') {
				assert.notEqual(result.status, 0, result.stdout + result.stderr);
				assert.match(result.stdout, /must resolve to a commit on the main or next branch/);
			} else {
				assert.equal(result.status, 0, `${branch}: ${result.stdout}${result.stderr}`);
			}
		}

		const spoof = runShell('git tag origin/next stray && git checkout stray', { cwd: clone });
		assert.equal(spoof.status, 0, spoof.stdout + spoof.stderr);
		const result = runShell(step.run, { cwd: clone });
		assert.notEqual(result.status, 0, result.stdout + result.stderr);
		assert.match(result.stdout, /must resolve to a commit on the main or next branch/);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('native E2E trusted-ref guard still works while next does not exist', () => {
	const step = findStep(readWorkflow('e2e-native.yml'), 'build', '🔒 Validate trusted ref');
	// Actions runs `run:` under `bash -e`; without it a failed fetch would be ignored.
	const script = `set -e\n${step.run}`;
	const workspace = mkdtempSync(path.join(tmpdir(), 'wcpos-trusted-ref-no-next-'));
	const clone = path.join(workspace, 'clone');
	try {
		const setup = runShell(
			`set -e
git init --bare --initial-branch=main origin.git
git clone origin.git clone
cd clone
git -c user.name=t -c user.email=t@t commit --allow-empty -m main
git checkout -b stray main
git -c user.name=t -c user.email=t@t commit --allow-empty -m stray
git checkout main
git push origin main`,
			{ cwd: workspace }
		);
		assert.equal(setup.status, 0, setup.stdout + setup.stderr);

		for (const branch of ['main', 'stray']) {
			const checkout = runShell(`git checkout ${branch}`, { cwd: clone });
			assert.equal(checkout.status, 0, checkout.stdout + checkout.stderr);
			const result = runShell(script, { cwd: clone });
			if (branch === 'stray') {
				assert.notEqual(result.status, 0, result.stdout + result.stderr);
				assert.match(result.stdout, /must resolve to a commit on the main or next branch/);
			} else {
				assert.equal(result.status, 0, `${branch}: ${result.stdout}${result.stderr}`);
			}
		}

		const spoof = runShell('git tag origin/next stray && git checkout stray', { cwd: clone });
		assert.equal(spoof.status, 0, spoof.stdout + spoof.stderr);
		const result = runShell(script, { cwd: clone });
		assert.notEqual(result.status, 0, result.stdout + result.stderr);
		assert.match(result.stdout, /must resolve to a commit on the main or next branch/);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test('the development profile builds Android on the large worker', () => {
	// The default worker's Gradle daemon dies on the 2.0 tree (#3206).
	const eas = JSON.parse(readFileSync(path.join(ROOT, 'apps/main/eas.json'), 'utf8'));
	assert.equal(eas.build.development.android.resourceClass, 'large');
});
