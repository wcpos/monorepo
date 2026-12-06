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

export function deriveRegisterState({
	binding,
	sessionsOn,
	loaded,
	session,
	countingHere,
	refusedClose,
}: RegisterStateInput): RegisterState {
	const status = session?.status;
	// A close the store refused (#2016) is this till's count too: its count mark went with the
	// close. One back at open keeps selling: the panel's band offers the retry, nothing is forced.
	const ownsCount =
		!!session &&
		((status === 'counting' && countingHere) ||
			status === 'closed' ||
			(refusedClose && status !== 'open'));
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
