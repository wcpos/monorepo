import * as React from 'react';

import { ObserveInteractiveMarker } from 'expo-observe';

import { TillShownSignal } from '@wcpos/core/screens/main/rest/warmup-bridge';

/**
 * The till is on screen: EAS Observe's time-to-interactive (lib/observe.ts), and the signal the
 * background download of the other screens waits for (RestWarmupBridge, in the app layout).
 */
export function TillInteractiveMarker() {
	return (
		<>
			<ObserveInteractiveMarker />
			<TillShownSignal />
		</>
	);
}
