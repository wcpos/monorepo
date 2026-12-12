import {
	deriveRegisterAllowed,
	deriveRegisterState,
	mayAbandonCount,
	type RegisterAllowedInput,
	type RegisterStateInput,
} from './register-state';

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

describe('deriveRegisterAllowed', () => {
	const facts = (overrides: Partial<RegisterAllowedInput> = {}): RegisterAllowedInput => ({
		binding: bound,
		session: null,
		countingHere: false,
		refusedClose: false,
		canManageCash: true,
		figuresPending: false,
		sessionUnreachable: false,
		...overrides,
	});
	const none = {
		countPane: false,
		startCount: false,
		abandonOnLeave: false,
		retryClose: false,
		setAside: false,
		close: true,
		openSession: true,
		closeFirstOnSignOut: false,
	};
	// A live session to close before signing out, with the cash permission.
	const live = { ...none, closeFirstOnSignOut: true };

	it.each([
		['no session', facts(), none],
		['open', facts({ session: open }), { ...live, startCount: true }],
		['open, figures pending', facts({ session: open, figuresPending: true }), live],
		[
			'open after a refused close',
			facts({ session: open, refusedClose: true }),
			{ ...live, startCount: true, retryClose: true },
		],
		[
			'counting here',
			facts({ session: counting, countingHere: true }),
			{ ...live, countPane: true, abandonOnLeave: true },
		],
		// #2016: the close cleared the count mark; a close the store refused is still this till's count.
		[
			'counting, refused close, not here',
			facts({ session: counting, refusedClose: true }),
			{ ...live, countPane: true, abandonOnLeave: true, retryClose: true },
		],
		// Sign out still asks to close a session counted on another till (D5, kept).
		['counting elsewhere', facts({ session: counting }), { ...live, abandonOnLeave: true }],
		['closed, closure unwritten', facts({ session: closed }), { ...none, countPane: true }],
		[
			'closed, close refused',
			facts({ session: closed, refusedClose: true }),
			{ ...none, countPane: true, abandonOnLeave: true, retryClose: true },
		],
		// #3753: a session the store no longer has is set aside, never abandoned or resent.
		[
			'counting, the store no longer has the session',
			facts({ session: counting, countingHere: true, sessionUnreachable: true }),
			{ ...live, countPane: true, retryClose: true, setAside: true },
		],
		// Without the cash permission the store refuses every POST (REGISTER231).
		[
			'counting here, no cash permission',
			facts({ session: counting, countingHere: true, canManageCash: false }),
			{ ...none, abandonOnLeave: true, close: false, openSession: false },
		],
		[
			'open, refused close, no cash permission',
			facts({ session: open, refusedClose: true, canManageCash: false }),
			{ ...none, close: false, openSession: false },
		],
		// The set-aside writes only on the device, so every cashier is offered it.
		[
			'unreachable, no cash permission',
			facts({ session: open, sessionUnreachable: true, canManageCash: false }),
			{ ...none, setAside: true, close: false, openSession: false },
		],
	] as const)('%s', (_name, value, allowed) => {
		expect(deriveRegisterAllowed(value)).toEqual(allowed);
	});

	// The panel's landing rule before it read `allowed` (#3489 applied the permission), and the
	// cart's `ownsCount`: one rule, on every combination.
	it('lands on the count pane exactly when this till owns a count and may count', () => {
		for (const session of [null, open, counting, closed])
			for (const countingHere of [false, true])
				for (const refusedClose of [false, true])
					for (const canManageCash of [false, true]) {
						const { ownsCount } = deriveRegisterState(
							input({ session, countingHere, refusedClose })
						);
						const landing =
							canManageCash &&
							((session?.status === 'counting' && (countingHere || refusedClose)) ||
								session?.status === 'closed');
						const { countPane } = deriveRegisterAllowed(
							facts({ session, countingHere, refusedClose, canManageCash })
						);
						expect(countPane).toBe(landing);
						expect(countPane).toBe(canManageCash && ownsCount);
					}
	});

	// The cashier sheet's Sign out before it read `allowed` (#3056, #3489): only a session still
	// open or being counted is one to close first; a closed one awaiting its closure write is not.
	it('asks to close first exactly as the cashier sheet did', () => {
		for (const status of ['bound', 'choose', 'none', 'unknown'] as const)
			for (const session of [null, open, counting, closed])
				for (const canManageCash of [false, true]) {
					const { closeFirstOnSignOut, openSession } = deriveRegisterAllowed(
						facts({ binding: { status }, session, canManageCash })
					);
					expect(closeFirstOnSignOut).toBe(
						status === 'bound' && !!session && session.status !== 'closed' && canManageCash
					);
					expect(openSession).toBe(canManageCash);
				}
	});
});

it.each([
	['counting', false, true],
	['counting', true, true],
	['open', true, false],
	['closed', true, true],
	['open', false, false],
	['closed', false, false],
])('leaving the count at %s (refused %s) abandons it: %s', (status, refused, result) => {
	expect(mayAbandonCount({ status }, refused)).toBe(result);
});
