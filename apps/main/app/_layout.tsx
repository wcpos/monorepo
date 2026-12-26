import * as React from 'react';

import { ObserveRoot } from 'expo-observe';
import { Stack } from 'expo-router';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import * as WebBrowser from 'expo-web-browser';
import { useUniwind } from 'uniwind';

import { isLightTheme } from '@wcpos/components/lib/themes';
import { GalleryRootLayout, IS_GALLERY_BUILD } from '@wcpos/main/components/gallery/registry';
import { e2eTouchProps } from '@wcpos/main/lib/e2e-touch-log';
import { ErrorBoundary } from '@wcpos/components/error-boundary';
import { KeyboardProvider } from '@wcpos/components/keyboard-controller';
import { Toast, Toaster } from '@wcpos/components/toast';
import { hasStoreSession, useAppState } from '@wcpos/core/contexts/app-state';
import { HydrationProviders } from '@wcpos/core/contexts/hydration-providers';
import { createMerchantToast } from '@wcpos/core/contexts/merchant-toast';
import { ScaleProvider } from '@wcpos/core/contexts/scale';
import { ThemeSettingProvider } from '@wcpos/core/contexts/theme-setting';
import { useT } from '@wcpos/core/contexts/translations';
import { useTelemetryConsent } from '@wcpos/core/hooks/use-telemetry-consent';
import { markRedirectHandedToOpener } from '@wcpos/core/hooks/use-wcpos-auth/redirect-result';
import { setToast } from '@wcpos/utils/logger';

import {
	ClearLocalDataBlockedScreen,
	useClearLocalDataOnStartup,
} from '../components/clear-local-data-on-startup';
import { DesktopWindowChrome } from '../components/desktop-window-chrome';
import { LiveTabGate } from '../components/live-tab-gate';
import { RootError } from '../components/root-error';
import { startE2eJsStallLog } from '../lib/e2e-js-stall-log';
// Configures EAS Observe at import, before any screen mounts (see lib/observe.ts).
import { useObserveConsent } from '../lib/observe';
import '../global.css';
import '../polyfills';

const authSession = WebBrowser.maybeCompleteAuthSession();
if (authSession.type === 'success') markRedirectHandedToOpener();

// Does nothing outside native E2E bundles.
startE2eJsStallLog();

/**
 * Determines the appropriate toast theme based on the current Uniwind theme.
 * Light themes get 'light' toasts, dark themes get 'dark' toasts.
 */
function useToastTheme(): 'light' | 'dark' {
	const { theme } = useUniwind();
	return isLightTheme(theme) ? 'light' : 'dark';
}

function RootStack() {
	const appState = useAppState();
	// One merchant preference, two telemetry clients: the Sentry sink (inside the
	// hook) and EAS Observe. Neither sends anything before it is `allowed`.
	const telemetryConsent = useTelemetryConsent();
	useObserveConsent(telemetryConsent);
	const t = useT();
	// `Toast.show` on its own would print the developer log message when a call
	// site logs `showToast: true` without cashier copy. The adapter resolves the
	// error code's translated sentence first; it is re-created whenever `t`
	// changes identity so a language switch takes effect on the next toast.
	setToast(createMerchantToast(t, Toast.show));

	return (
		<>
			<Stack screenOptions={{ headerShown: false }}>
				{/* The whole session, not just the store database: the (app) stack calls
				    useStoreSession on its first render, and a partially hydrated session
				    used to mount it and throw (#2112). */}
				<Stack.Protected guard={hasStoreSession(appState)}>
					<Stack.Screen name="(app)" />
				</Stack.Protected>
				<Stack.Screen name="(auth)" />
			</Stack>
		</>
	);
}

/**
 * Theme-aware Toaster wrapper that automatically switches between
 * light and dark toast themes based on the current Uniwind theme.
 */
function ThemedToaster() {
	const toastTheme = useToastTheme();

	return <Toaster position="top-center" theme={toastTheme} richColors />;
}

function RootLayout() {
	// A build-time constant: false in every merchant build (Metro resolves the gallery
	// registry to its stub), so production never reads the route to decide anything.
	if (IS_GALLERY_BUILD) return <GalleryRootLayout merchant={MerchantRootLayout} />;
	return (
		<LiveTabGate>
			<MerchantRootLayout />
		</LiveTabGate>
	);
}

/**
 * EAS Observe marks time-to-first-render from this wrapper and scopes its
 * per-route hooks under it. No `errorBoundaryFallback`: the merchant-facing
 * root boundary (`RootError`, with its unsent-changes count) stays the app's
 * own, and unhandled JS errors still reach Observe through its global handler.
 */
export default ObserveRoot.wrap(RootLayout);

function MerchantRootLayout() {
	const clearLocalDataState = useClearLocalDataOnStartup();

	if (clearLocalDataState === 'clearing') {
		return null;
	}

	// Fail closed: a failed or unverifiable clear leaves the reset flag armed,
	// and hydrating would let its retry destroy everything sold before the next
	// launch. See clear-local-data-on-startup.tsx.
	if (clearLocalDataState === 'blocked') {
		return <ClearLocalDataBlockedScreen />;
	}

	return (
		<ErrorBoundary FallbackComponent={RootError}>
			<SafeAreaProvider style={{ overflow: 'hidden' }}>
				{/* Desktop only: publishes the frameless window's title-bar strip, part of the top edge. */}
				<DesktopWindowChrome>
					{/* The touch props do nothing outside native E2E bundles. */}
					<GestureHandlerRootView style={{ flex: 1 }} {...e2eTouchProps}>
						<KeyboardProvider>
							<HydrationProviders>
								{/* Inside the hydration sandwich (it reads the store's Scale
								    override) and around the toaster, so every PortalHost —
								    the app's, the (auth) one and the named `pos` host — sits
								    inside the scale scope. */}
								<ScaleProvider>
									{/* Inside the scale scope for the same reason: it reads the store's
									    icon family, and the toaster and every PortalHost draw icons too.
									    It also applies the store's theme before the first frame paints. */}
									<ThemeSettingProvider>
										<RootStack />
										<ErrorBoundary>
											<ThemedToaster />
										</ErrorBoundary>
									</ThemeSettingProvider>
								</ScaleProvider>
							</HydrationProviders>
						</KeyboardProvider>
					</GestureHandlerRootView>
				</DesktopWindowChrome>
			</SafeAreaProvider>
		</ErrorBoundary>
	);
}
