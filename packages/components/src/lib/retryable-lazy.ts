import * as React from 'react';

// After a failed load the next try waits 2 s, doubling to 30 s: a till back online opens the
// screen within one step, and one still offline makes at most two requests a minute.
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 30_000;

/**
 * React.lazy caches a rejected import forever, so a failed load is retried with a fresh one, on
 * the backoff above or at once when the browser comes back online. Never on the next render:
 * retrying there let an offline till re-request the chunk thousands of times a second. A chunk
 * that failed to download (offline) renders `unavailable` meanwhile, handed `retry` to try again
 * now; any other failure is a bug and reaches the error boundary.
 */
export function retryableLazy<T extends React.ComponentType<any>>(
	load: () => Promise<{ default: T }>,
	unavailable: React.ComponentType<{ retry: () => void }> = () => null
): T {
	const listeners = new Set<() => void>();
	let failures = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let Lazy = create();
	function Unavailable() {
		return React.createElement(unavailable, { retry });
	}

	function retry() {
		clearTimeout(timer);
		globalThis.removeEventListener?.('online', retry);
		Lazy = create();
		listeners.forEach((listener) => listener());
	}

	function create(): React.LazyExoticComponent<T> {
		return React.lazy(() =>
			load().then(
				(module) => {
					failures = 0;
					return module;
				},
				(error: unknown) => {
					clearTimeout(timer);
					timer = setTimeout(retry, Math.min(RETRY_BASE_MS * 2 ** failures, RETRY_MAX_MS));
					failures += 1;
					globalThis.addEventListener?.('online', retry);
					// Expo's web chunk loader rejects a script that did not download with this name.
					if ((error as Error | undefined)?.name !== 'AsyncRequireError') throw error;
					return { default: Unavailable as unknown as T };
				}
			)
		);
	}

	const subscribe = (listener: () => void) => {
		listeners.add(listener);
		return () => listeners.delete(listener);
	};
	const current = () => Lazy;

	function RetryableLazy(props: React.ComponentProps<T>) {
		return React.createElement(React.useSyncExternalStore(subscribe, current, current), props);
	}

	return RetryableLazy as unknown as T;
}
