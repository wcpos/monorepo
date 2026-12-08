/**
 * What the till shows for its register, derived once from the binding and the session facts.
 * The precedence is the cart column's: gate → choose → sessions-off → unbound → loading →
 * closed → open → counting-elsewhere → own-count.
 */
export type RegisterStateInput = {
	binding: {
		status: 'bound' | 'choose' | 'none' | 'unknown';
		failed: boolean;
		retrying: false | 'none' | 'failed';
	};
	sessionsOn: boolean;
	loaded: boolean;
	session: { status: 'open' | 'counting' | 'closed' } | null;
	countingHere: boolean;
	refusedClose: boolean;
};

export type RegisterState = {
	/**
	 * This till owns a count: its own count, a close awaiting its closure write (kept for
	 * recovery), or a close the store refused (#2016). A session fact, read under every kind:
	 * the cart asks for the count pane even while the gate card shows.
	 */
	ownsCount: boolean;
} & (
	| { kind: 'gate'; failed: boolean }
	| { kind: 'choose' }
	| { kind: 'sessions-off' }
	| { kind: 'unbound' }
	| { kind: 'loading' }
	| { kind: 'closed' }
	| { kind: 'open'; refusedClose: boolean }
	| { kind: 'counting-elsewhere' }
	| { kind: 'own-count'; status: 'counting' | 'closed'; here: boolean; refused: boolean }
);

function ownsCountOf({
	session,
	countingHere,
	refusedClose,
}: Pick<RegisterStateInput, 'session' | 'countingHere' | 'refusedClose'>) {
	const status = session?.status;
	// A close the store refused (#2016) is this till's count too: its count mark went with the
	// close. One back at open keeps selling: the panel's band offers the retry, nothing is forced.
	return (
		!!session &&
		((status === 'counting' && countingHere) ||
			status === 'closed' ||
			(refusedClose && status !== 'open'))
	);
}

export function deriveRegisterState({
	binding,
	sessionsOn,
	loaded,
	session,
	countingHere,
	refusedClose,
}: RegisterStateInput): RegisterState {
	const ownsCount = ownsCountOf({ session, countingHere, refusedClose });
	// No register answered for this store, or the directory could not be read while unbound
	// (board 2A, 2026-10-21). A retry in flight keeps the gate it retries.
	const failed = (binding.status === 'unknown' && binding.failed) || binding.retrying === 'failed';
	if (binding.status === 'none' || binding.retrying === 'none' || failed)
		return { kind: 'gate', failed, ownsCount };
	if (binding.status === 'choose') return { kind: 'choose', ownsCount };
	if (!sessionsOn) return { kind: 'sessions-off', ownsCount };
	if (binding.status !== 'bound') return { kind: 'unbound', ownsCount };
	// Until the session loads, an open register reads as closed.
	if (!loaded) return { kind: 'loading', ownsCount };
	if (!session) return { kind: 'closed', ownsCount };
	if (session.status === 'open') return { kind: 'open', refusedClose, ownsCount };
	// Another till's count: the close cleared this till's count mark, so a refused close is ours.
	if (session.status === 'counting' && !countingHere && !refusedClose)
		return { kind: 'counting-elsewhere', ownsCount };
	return {
		kind: 'own-count',
		status: session.status,
		here: countingHere,
		refused: refusedClose,
		ownsCount,
	};
}

/**
 * Whether leaving the count abandons it to selling (#2016): a count in progress does, and so
 * does a close the store refused, the count kept. A closed session awaiting its closure write is
 * not one to reopen; one already back at open needs no second abandon. The count's back and the
 * panel's close share this rule.
 */
export const mayAbandonCount = (
	session: { status?: string } | null | undefined,
	refusedClose: boolean | undefined,
	unreachable?: boolean
) =>
	!unreachable &&
	(session?.status === 'counting' || (!!refusedClose && session?.status !== 'open'));

export type RegisterAllowedInput = Pick<
	RegisterStateInput,
	'session' | 'countingHere' | 'refusedClose'
> & {
	binding: Pick<RegisterStateInput['binding'], 'status'>;
	canManageCash: boolean;
	figuresPending: boolean;
	/** The store no longer has the session (#3753). */
	sessionUnreachable: boolean;
};

/**
 * What the cashier may do at this register. Without the cash permission the store refuses every
 * POST (REGISTER231), so nothing that sends one is offered.
 */
export type RegisterAllowed = {
	/** The register panel opens on the count pane: this till owns a count. */
	countPane: boolean;
	/** An outside request starts the count: an open session whose figures are in (§ 4.9). */
	startCount: boolean;
	/** Leaving the count abandons it to selling (`mayAbandonCount`). */
	abandonOnLeave: boolean;
	/** The refused-close band offers Retry. */
	retryClose: boolean;
	/** A session the store no longer has is set aside, never closed or resent (#3753). */
	setAside: boolean;
	/** The cart offers Close register. */
	close: boolean;
	/** The open card offers the float entry, and the store switch offers to carry the drawer. */
	openSession: boolean;
	/** Sign out asks to close the register first. */
	closeFirstOnSignOut: boolean;
};

export function deriveRegisterAllowed({
	binding,
	session,
	countingHere,
	refusedClose,
	canManageCash,
	figuresPending,
	sessionUnreachable,
}: RegisterAllowedInput): RegisterAllowed {
	return {
		countPane: canManageCash && ownsCountOf({ session, countingHere, refusedClose }),
		// The session's own status, not the kind: the panel opens over the gate card too.
		startCount: canManageCash && session?.status === 'open' && !figuresPending,
		abandonOnLeave: mayAbandonCount(session, refusedClose, sessionUnreachable),
		retryClose: canManageCash && (refusedClose || sessionUnreachable),
		// Set aside writes only on the device, so every cashier is offered it (#3753, option A).
		setAside: sessionUnreachable,
		close: canManageCash,
		openSession: canManageCash,
		// Only a session still open or being counted (here or on another till) is one to close
		// first: a closed one awaiting its closure write would be reopened by Close (#3056).
		closeFirstOnSignOut:
			canManageCash && binding.status === 'bound' && !!session && session.status !== 'closed',
	};
}
