import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const validHash = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const inFlight = ['NEW', 'IN_QUEUE', 'IN_PROGRESS'];
const active = [...inFlight, 'FINISHED'];

export function checkVersion(tag, packageJsonText) {
	let version;
	try {
		version = JSON.parse(packageJsonText)?.version;
	} catch {
		throw new Error(`Tag ${tag}, package version unreadable: invalid JSON`);
	}
	if (typeof version !== 'string' || `v${version}` !== tag)
		throw new Error(`Tag ${tag} does not match package version ${JSON.stringify(version)}`);
}

export function pluginFloor(sourceText) {
	const line = /^export const MINIMUM_WCPOS_PLUGIN_VERSION = '(\d+\.\d+\.\d+)';$/gm;
	const matches = [...sourceText.matchAll(line)];
	if (matches.length !== 1) throw new Error(`Expected one plugin floor, found ${matches.length}`);
	return matches[0][1];
}

export function nativeRoute({ sha, fingerprint, builds }) {
	if (!validHash(sha)) throw new Error('Invalid commit sha');
	if (typeof fingerprint !== 'object' || !validHash(fingerprint?.hash))
		throw new Error('Invalid fingerprint hash');
	if (!Array.isArray(builds)) throw new Error('Expected a builds array');
	for (const build of builds) {
		if (['id', 'status', 'createdAt'].some((key) => typeof build?.[key] !== 'string'))
			throw new Error('Build requires string id, status and createdAt');
		if (Number.isNaN(Date.parse(build.createdAt))) throw new Error('Invalid build createdAt');
	}
	const runtime = fingerprint.hash;
	const same = builds.find((build) => build.gitCommitHash === sha && active.includes(build.status));
	if (same) return { route: 'none', runtime, buildId: same.id };
	const pending = builds.find(
		(build) =>
			inFlight.includes(build.status) &&
			(build.fingerprint?.hash ?? build.runtime?.version) === runtime
	);
	if (pending)
		return {
			route: 'wait',
			runtime,
			buildId: pending.id,
			buildSha: pending.gitCommitHash ?? 'an unknown commit',
		};
	const base = builds
		.filter((build) => build.status === 'FINISHED')
		.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0];
	if (!base) throw new Error('No finished base build');
	const baseHash = base.fingerprint?.hash ?? base.runtime?.version;
	if (!validHash(baseHash)) throw new Error('Invalid base build hash');
	return { route: baseHash === runtime ? 'ota' : 'store', runtime, buildId: base.id };
}

function main([command, ...args]) {
	const read = (path) => readFileSync(path, 'utf8');
	if (command === 'version' && args.length === 2) {
		const [tag, packagePath] = args;
		checkVersion(tag, read(packagePath));
	} else if (command === 'floor' && args.length === 2) {
		const [current, previous] = args.map((path) => pluginFloor(read(path)));
		console.log(`current=${current}\nprevious=${previous}\nmoved=${current !== previous}`);
	} else if (command === 'route' && args.length === 3) {
		const [sha, fingerprintPath, buildsPath] = args;
		const fingerprint = JSON.parse(read(fingerprintPath));
		const builds = JSON.parse(read(buildsPath));
		const { route, runtime, buildId, buildSha } = nativeRoute({ sha, fingerprint, builds });
		console.log(`route=${route}\nruntime=${runtime}\nbuild_id=${buildId}`);
		if (route === 'wait') console.log(`build_sha=${buildSha}`);
	} else {
		console.error(
			'Usage: native-route.mjs version <tag> <package.json> | floor <current.ts> <previous.ts> | route <sha> <fingerprint.json> <builds.json>'
		);
		process.exitCode = 2;
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		main(process.argv.slice(2));
	} catch (error) {
		console.error(`::error::${error.message}`);
		process.exitCode = 1;
	}
}
