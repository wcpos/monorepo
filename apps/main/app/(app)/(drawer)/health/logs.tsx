import * as React from 'react';

import { useFocusEffect } from 'expo-router';

import { lazyRest } from '@wcpos/core/screens/main/rest/lazy-screen';

import { useMarkLogsAsRead } from '../../../../components/unread-logs';

/** Part of the loaded screen, so it only marks the logs read once they are on screen. */
function MarkLogsRead() {
	const markAsRead = useMarkLogsAsRead();

	useFocusEffect(
		React.useCallback(() => {
			markAsRead();
		}, [markAsRead])
	);

	return null;
}

// Not a sibling of the lazy screen: offline, that renders a "needs a connection" line instead.
const Screen = lazyRest((m) => {
	const Logs = m.LogsScreen;
	function LogsOnScreen() {
		return (
			<>
				<Logs />
				<MarkLogsRead />
			</>
		);
	}
	return LogsOnScreen;
});

/**
 * The unread-error badge clears only when the logs themselves are viewed —
 * visiting Database or Performance must not mark errors as read.
 */
export default function HealthLogsRoute() {
	return (
		<React.Suspense fallback={null}>
			<Screen />
		</React.Suspense>
	);
}
