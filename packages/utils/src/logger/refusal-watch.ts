/**
 * A store refusal that one caller is waiting for and answers itself: the void's
 * `woocommerce_rest_cannot_delete`, answered by cancelling the order on the store.
 * While the caller watches, the log pipeline holds the refusal's row and the
 * caller's verdict writes it: answered, a quiet row; not answered, the row exactly
 * as it would have been. A refusal nobody is watching is never held.
 *
 * Keyed by `collection:recordId`, so the watch exists before the write is queued.
 */
type Watch = { write: ((answered: boolean) => void) | null };

const watches = new Map<string, Watch>();

/** Start watching; returns the verdict. Only the first verdict counts. */
export function watchRefusal(key: string): (answered: boolean) => void {
	const watch: Watch = { write: null };
	watches.set(key, watch);
	let settled = false;
	return (answered) => {
		if (settled) return;
		settled = true;
		if (watches.get(key) === watch) watches.delete(key);
		watch.write?.(answered);
	};
}

/** The log pipeline's half: true when a watcher holds the row and will write it. */
export function holdWatchedRefusal(key: string, write: (answered: boolean) => void): boolean {
	const watch = watches.get(key);
	if (watch === undefined || watch.write !== null) return false;
	watch.write = write;
	return true;
}
