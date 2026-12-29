/**
 * Wraps a `waitForResponse` matcher so it takes the settled answer: the first matching 401 starts
 * the app's single refresh-and-retry cycle (see probe-credential.ts) and is skipped; a second 401
 * is the answer, so a client that loops fails the test. Call it once per wait: it holds state.
 */
export function skipFirstUnauthorized<R extends { status: () => number }>(
	matches: (response: R) => boolean
): (response: R) => boolean {
	let sawUnauthorized = false;
	return (response) => {
		if (!matches(response)) return false;
		if (response.status() !== 401 || sawUnauthorized) return true;
		sawUnauthorized = true;
		return false;
	};
}
