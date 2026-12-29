import * as React from 'react';
import { Platform } from 'react-native';

import { loadCalendar } from '@wcpos/components/calendar';
import { useOnlineStatus } from '@wcpos/hooks/use-online-status';

import { loadRest } from './lazy';

const ignore = () => {};

// The longest the download waits for the browser to go idle; Safari has no idle callback.
const WARMUP_IDLE_TIMEOUT_MS = 5000;

/**
 * Downloads the non-POS screens' chunk (./lazy.ts) once the web till is up and online (it is
 * mounted with the till's interactive marker, so after the till's first render), so
 * Orders, Store health and the rest still open if the connection drops later in the tab:
 * a loaded chunk's modules stay in memory for the life of the page. The date pickers follow
 * (the Orders date filter, the order screen's paid date). Reports' charts are left out: Reports
 * shows nothing without the store. Native bundles have no chunks. A failed download is
 * dropped: the screen fetches it again when opened.
 */
export function RestWarmupBridge() {
	const online = useOnlineStatus().status !== 'offline';
	React.useEffect(() => {
		if (Platform.OS !== 'web' || !online) return;
		const warm = () =>
			void loadRest()
				.catch(ignore)
				.then(() => loadCalendar())
				.catch(ignore);
		if (typeof requestIdleCallback === 'function') {
			const id = requestIdleCallback(warm, { timeout: WARMUP_IDLE_TIMEOUT_MS });
			return () => cancelIdleCallback(id);
		}
		const id = setTimeout(warm, WARMUP_IDLE_TIMEOUT_MS);
		return () => clearTimeout(id);
	}, [online]);
	return null;
}
