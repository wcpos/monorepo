import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STORE_ID = 24128;
const TOKEN = 'secret-writer-jwt';
const NATIVE = ['E2E iPhone', 'E2E iPad', 'E2E Android phone', 'E2E Android tablet'];
const SUITE = { id: 'reg-suite', name: 'Register', store_id: STORE_ID };
const row = (name) => ({ id: `reg-${name}`, name, store_id: STORE_ID });

/**
 * Runs in the child, in place of the network: sign-in and healthy products, plus the registers
 * routes as `scenario` describes them. Every request is recorded and printed when the seed exits.
 */
function stubStore(scenario) {
	const calls = [];
	process.on('exit', () => console.log(`CALLS ${JSON.stringify(calls)}`));
	const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
	const sellable = { status: 'publish', stock_status: 'instock', regular_price: '1', price: '1' };
	const option = (id, name) => ({
		...sellable,
		id,
		attributes: [{ name: 'Size', option: name }],
	});
	globalThis.fetch = async (input, init = {}) => {
		const url = new URL(input);
		const method = init.method ?? 'GET';
		if (url.pathname === '/wp-json') return json({});
		if (url.pathname === '/wcpos-auth/')
			return method === 'POST'
				? new Response(null, {
						status: 302,
						headers: { location: `https://localhost/cb?access_token=${scenario.token}` },
					})
				: new Response('name="_wpnonce" value="n" name="auth_session" value="s"');
		// A store whose proxy strips the header: only the query transport signs in.
		if (scenario.queryOnly && !url.searchParams.has('authorization')) return json({}, 401);
		const route = url.pathname.replace('/wp-json/', '');
		calls.push({
			method,
			route,
			storeId: url.searchParams.get('store_id'),
			signedIn: (url.searchParams.get('authorization') ?? init.headers.authorization) !== undefined,
			body: init.body && JSON.parse(init.body),
		});
		if (route.startsWith('wcpos/v2/registers')) {
			if (method === 'GET') return json(scenario.registers, scenario.listStatus);
			const { status = 201, body } = scenario.post ?? {};
			const request = JSON.parse(init.body);
			const register = body ?? { id: `reg-new-${request.name}`, ...request };
			const response = json(register, status);
			if (method === 'POST' && response.ok && !scenario.forgetful)
				scenario.registers.push(register);
			return response;
		}
		if (route.endsWith('/variations')) return json([option(3, 'Small'), option(4, 'Large')]);
		if (route === 'wc/v3/products')
			return json([
				{ ...sellable, id: 1, name: 'WCPOS E2E Simple', type: 'simple' },
				{
					...sellable,
					id: 2,
					name: 'WCPOS E2E Variable',
					type: 'variable',
					attributes: [{ name: 'Size', variation: true, options: ['Small', 'Large'] }],
				},
			]);
		return json({ code: 'unexpected_route' }, 404);
	};
}

/** Run the real seed against the stub; asserts what must hold in every case. */
function seed(scenario, storeUrl = 'https://dev-pro.wcpos.com') {
	const child = spawnSync(
		process.execPath,
		[
			'--input-type=module',
			'--eval',
			`(${stubStore})(${JSON.stringify({ ...scenario, token: TOKEN })}); await import('./scripts/e2e-native-seed.mjs');`,
		],
		{
			cwd: ROOT,
			encoding: 'utf8',
			env: {
				...process.env,
				E2E_STORE_URL: storeUrl,
				E2E_PRODUCT_WRITER_USER: 'writer',
				E2E_PRODUCT_WRITER_PASS: 'password',
				GITHUB_OUTPUT: '',
			},
		}
	);
	const output = child.stdout + child.stderr;
	const recorded = /^CALLS (.*)$/m.exec(child.stdout);
	assert.ok(recorded, output);
	const calls = JSON.parse(recorded[1]);
	const registerCalls = calls.filter((call) => call.route.startsWith('wcpos/v2/registers'));
	assert.ok(!output.includes(TOKEN), 'the output carries no token');
	assert.deepEqual(
		registerCalls.filter((call) => !['GET', 'POST'].includes(call.method)),
		[],
		'a register is only ever added'
	);
	assert.ok(registerCalls.every((call) => call.signedIn));
	const posts = registerCalls.filter((call) => call.method === 'POST');
	return {
		status: child.status,
		output,
		calls,
		registerCalls,
		posts: posts.map((call) => call.body),
	};
}

const created = (names) => names.map((name) => ({ name, store_id: STORE_ID }));

test('adds each missing native register once, and only the missing ones', () => {
	for (const [listed, missing] of [
		[[], NATIVE],
		[
			['E2E iPad', 'E2E Android phone'],
			['E2E iPhone', 'E2E Android tablet'],
		],
		[NATIVE, []],
		// Names are case-sensitive: this is some other register.
		[['e2e iphone'], NATIVE],
	]) {
		const run = seed({ registers: [SUITE, ...listed.map(row)] });
		assert.equal(run.status, 0, run.output);
		assert.deepEqual(run.posts, created(missing));
		assert.equal(run.registerCalls[0].storeId, String(STORE_ID));
		assert.deepEqual(
			run.registerCalls.map((call) => call.method),
			['GET', ...missing.map(() => 'POST'), 'GET']
		);
		assert.equal(run.registerCalls.at(-1).storeId, String(STORE_ID));
		const expected = [
			...listed.filter((name) => NATIVE.includes(name)).map((name) => `"${name}" (reg-${name})`),
			...missing.map((name) => `"${name}" (reg-new-${name})`),
		];
		assert.equal(
			run.output.split('\n').find((line) => line.startsWith('✔ Store 24128 holds')),
			`✔ Store 24128 holds 4 native registers: ${expected.join(', ')}.`
		);
		assert.match(run.output, /Variable product .* present/, 'the product steps still run');
	}
});

test('reports all missing native registers when the store forgets the created rows', () => {
	const run = seed({ registers: [SUITE], forgetful: true });
	assert.equal(run.status, 1, run.output);
	assert.deepEqual(run.posts, created(NATIVE));
	assert.equal(
		run.output.split('\n').find((line) => line.startsWith('✖ Store 24128')),
		'✖ Store 24128 does not list these native registers after the setup: ' +
			'"E2E iPhone", "E2E iPad", "E2E Android phone", "E2E Android tablet"'
	);
});

test('counts duplicate native registers and excludes rows from another store', () => {
	const run = seed({
		registers: [
			SUITE,
			...NATIVE.map(row),
			{ ...row('E2E iPad'), id: 'reg-second-ipad' },
			{ ...row('E2E iPhone'), id: 'reg-other-store', store_id: 7 },
		],
	});
	assert.equal(run.status, 0, run.output);
	assert.deepEqual(run.posts, []);
	assert.equal(
		run.output.split('\n').find((line) => line.startsWith('✔ Store 24128 holds')),
		'✔ Store 24128 holds 5 native registers: "E2E iPhone" (reg-E2E iPhone), "E2E iPad" (reg-E2E iPad), ' +
			'"E2E Android phone" (reg-E2E Android phone), "E2E Android tablet" (reg-E2E Android tablet), ' +
			'"E2E iPad" (reg-second-ipad).'
	);
});

test('reaches the registers over the query transport, without printing the token', () => {
	const run = seed({ registers: [SUITE], queryOnly: true });
	assert.equal(run.status, 0, run.output);
	assert.deepEqual(run.posts, created(NATIVE));
});

test('creates nothing unless the suite register proves the login may use the store', () => {
	for (const registers of [
		[],
		[row('E2E iPhone')],
		[{ ...SUITE, store_id: 7 }],
		[{ ...SUITE, store_id: null }],
	]) {
		const run = seed({ registers });
		assert.equal(run.status, 1, run.output);
		assert.match(run.output, /No register named "Register" listed for store 24128/);
		assert.deepEqual(run.posts, []);
	}
});

test('stops when the register list is refused or is not a list', () => {
	for (const scenario of [
		{ registers: { code: 'rest_forbidden' }, listStatus: 403 },
		{ registers: { code: 'x' } },
	]) {
		const run = seed(scenario);
		assert.equal(run.status, 1, run.output);
		assert.match(run.output, /Could not list the registers of store 24128: HTTP (403|200)/);
		assert.deepEqual(run.posts, []);
	}
});

test('stops at the first register that is refused or lands on no store', () => {
	const refused = seed({
		registers: [SUITE],
		post: { status: 403, body: { code: 'rest_forbidden' } },
	});
	assert.equal(refused.status, 1, refused.output);
	assert.match(refused.output, /Failed to create register "E2E iPhone": HTTP 403 .*rest_forbidden/);
	assert.deepEqual(refused.posts, created(['E2E iPhone']));

	const stray = seed({ registers: [SUITE], post: { body: { id: 'reg-stray', store_id: null } } });
	assert.equal(stray.status, 1, stray.output);
	assert.match(stray.output, /"E2E iPhone" \(reg-stray\) was created on store null, not 24128/);
	assert.deepEqual(stray.posts, created(['E2E iPhone']));
});

test('leaves the registers of every other store alone', () => {
	const run = seed({ registers: [] }, 'https://dev-next.wcpos.com');
	assert.equal(run.status, 0, run.output);
	assert.deepEqual(run.registerCalls, []);
});
