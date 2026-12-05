import * as React from 'react';

import * as SplashScreen from 'expo-splash-screen';

import { getErrorMessage, getLogger } from '@wcpos/utils/logger';

const splashLogger = getLogger(['wcpos', 'app', 'splash']);

export function hideNativeSplash(source: 'fallback' | 'hydrated'): void {
	void SplashScreen.hideAsync().catch((error) => {
		splashLogger.warn('Could not hide the native splash screen', {
			context: { source, error: getErrorMessage(error) },
		});
	});
}

export function HideNativeSplash(): null {
	React.useEffect(() => {
		hideNativeSplash('hydrated');
	}, []);
	return null;
}
