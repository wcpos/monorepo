import { deriveRegisterState, type RegisterStateInput } from './register-state';

type Session = RegisterStateInput['session'];
const bound = { status: 'bound', failed: false, retrying: false } as const;
const input = (overrides: Partial<RegisterStateInput> = {}): RegisterStateInput => ({
	binding: bound,
	sessionsOn: true,
	loaded: true,
	session: null,
	countingHere: false,
	refusedClose: false,
	...overrides,
});
const open: Session = { status: 'open' };
const counting: Session = { status: 'counting' };
const closed: Session = { status: 'closed' };

describe('deriveRegisterState', () => {
	it.each([
		['no register for this store', input({ binding: { ...bound, status: 'none' } }), 'gate', false],
		[
			'the directory failed while unbound',
			input({ binding: { status: 'unknown', failed: true, retrying: false } }),
			'gate',
			true,
		],
		[
			'a retry of the none gate in flight',
			input({ binding: { status: 'unknown', failed: false, retrying: 'none' } }),
			'gate',
			false,
		],
		[
			'a retry of the failed gate in flight',
			input({ binding: { status: 'unknown', failed: false, retrying: 'failed' } }),
			'gate',
			true,
		],
		// A bound till whose list request failed is not gated: `failed` gates only while unbound.
		[
			'bound, the list request failed',
			input({ binding: { ...bound, failed: true } }),
			'closed',
			false,
		],
	] as const)('%s', (_name, value, kind, failed) => {
		const state = deriveRegisterState(value);
		expect(state.kind).toBe(kind);
		expect(state.kind === 'gate' && state.failed).toBe(failed);
	});

	it.each([
		['choose', input({ binding: { ...bound, status: 'choose' } }), 'choose', false],
		['sessions off, bound', input({ sessionsOn: false }), 'sessions-off', false],
		[
			'sessions off, unknown',
			input({ sessionsOn: false, binding: { ...bound, status: 'unknown' } }),
			'sessions-off',
			false,
		],
		['unknown, sessions on', input({ binding: { ...bound, status: 'unknown' } }), 'unbound', false],
		['bound, not loaded', input({ loaded: false }), 'loading', false],
		['no session', input(), 'closed', false],
		['open', input({ session: open }), 'open', false],
		['open after a refused close', input({ session: open, refusedClose: true }), 'open', false],
		['counting here', input({ session: counting, countingHere: true }), 'own-count', true],
		// #2016: the close cleared the count mark; a close the store refused is still this till's count.
		[
			'counting, refused close, not here',
			input({ session: counting, refusedClose: true }),
			'own-count',
			true,
		],
		['counting elsewhere', input({ session: counting }), 'counting-elsewhere', false],
		['closed, closure unwritten', input({ session: closed }), 'own-count', true],
		['closed, close refused', input({ session: closed, refusedClose: true }), 'own-count', true],
		// The cart's count request runs before any branch, the gate card's included.
		[
			'the gate over a session counting here',
			input({ binding: { ...bound, status: 'none' }, session: counting, countingHere: true }),
			'gate',
			true,
		],
		[
			'sessions off over an unknown binding with a closed session',
			input({ sessionsOn: false, binding: { ...bound, status: 'unknown' }, session: closed }),
			'sessions-off',
			true,
		],
	] as const)('%s', (_name, value, kind, ownsCount) => {
		const state = deriveRegisterState(value);
		expect(state.kind).toBe(kind);
		expect(state.ownsCount).toBe(ownsCount);
	});

	it('carries the facts each kind names', () => {
		expect(deriveRegisterState(input({ session: open, refusedClose: true }))).toEqual({
			kind: 'open',
			refusedClose: true,
			ownsCount: false,
		});
		expect(deriveRegisterState(input({ session: counting, refusedClose: true }))).toEqual({
			kind: 'own-count',
			status: 'counting',
			here: false,
			refused: true,
			ownsCount: true,
		});
		expect(deriveRegisterState(input({ session: closed }))).toEqual({
			kind: 'own-count',
			status: 'closed',
			here: false,
			refused: false,
			ownsCount: true,
		});
	});
});
