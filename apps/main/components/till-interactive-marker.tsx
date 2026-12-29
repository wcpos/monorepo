import * as React from 'react';

import { ObserveInteractiveMarker } from 'expo-observe';

import { RestWarmupBridge } from '@wcpos/core/screens/main/rest/warmup-bridge';

/**
 * The till is on screen: EAS Observe's time-to-interactive (lib/observe.ts), and from here the
 * web till downloads the other screens in the background, never before the till's first render.
 */
export function TillInteractiveMarker() {
	return (
		<>
			<ObserveInteractiveMarker />
			<RestWarmupBridge />
		</>
	);
}
