import { execSync } from 'node:child_process';

import { ConfigContext, ExpoConfig } from 'expo/config';

import packageJson from './package.json';

/**
 * Native version stamped into the `development`-profile dev client. FROZEN on
 * purpose: `version` feeds the EAS fingerprint, so a release-only package bump
 * would otherwise miss the shared dev-client cache and cost a build ($2 iOS /
 * $1 Android) for a client whose JS comes from Metro anyway. Move it only when
 * a native change forces a new dev-client build regardless.
 */
const DEV_CLIENT_NATIVE_VERSION = '1.10.4';

// One camera string for every plugin that writes NSCameraUsageDescription (expo-camera and
// react-native-webrtc both do); the barcode scanner is the only camera user.
const CAMERA_USAGE_DESCRIPTION = 'WCPOS uses the camera to scan product barcodes.';

export default ({ config }: ConfigContext): ExpoConfig => {
	const easProfile = process.env.EAS_BUILD_PROFILE ?? 'production';
	const iosInfoPlist = config.ios?.infoPlist ?? {};
	const bonjourServices = Array.isArray(iosInfoPlist.NSBonjourServices)
		? iosInfoPlist.NSBonjourServices
		: [];
	const externalAccessoryProtocols = Array.isArray(
		iosInfoPlist.UISupportedExternalAccessoryProtocols
	)
		? iosInfoPlist.UISupportedExternalAccessoryProtocols
		: [];

	// The former `e2e-test` profile is gone: native E2E drives the same
	// `development`-profile dev client developers use, with Metro serving the
	// JS (e2e-native.yml, 2026-08-28).
	// `development-device` is the same dev client built for a registered iPhone
	// instead of the simulator (eas.json): Tap to Pay on iPhone only runs on a device.
	const isDev = easProfile === 'development' || easProfile === 'development-device';
	const isAdhoc = easProfile === 'adhoc';

	// Set env var for web builds (used by @wcpos/utils/app-info)
	process.env.EXPO_PUBLIC_APP_VERSION = packageJson.version;
	// The bundle's commit for the Sentry `build_commit` tag. Env only, never the returned config:
	// the native fingerprint hashes that config, and a per-commit value would cost an EAS build.
	if (!process.env.EXPO_PUBLIC_BUILD_COMMIT) {
		try {
			process.env.EXPO_PUBLIC_BUILD_COMMIT = execSync('git rev-parse HEAD', {
				stdio: ['ignore', 'pipe', 'ignore'],
			})
				.toString()
				.trim()
				.slice(0, 12);
		} catch {
			process.env.EXPO_PUBLIC_BUILD_COMMIT = 'unknown';
		}
	}

	return {
		...config,
		name: 'WCPOS',
		slug: 'wcpos',
		owner: 'wcpos',
		// Metro serves the checked-out JS to dev clients, so release-only package
		// bumps must keep using the native metadata already cached by EAS.
		version: isDev ? DEV_CLIENT_NATIVE_VERSION : packageJson.version,

		// Fingerprint hashes native deps and config; a package.json version bump
		// alone does NOT move it (verified with @expo/fingerprint 0.21.5, 2026-10-17).
		// One store binary receives every JS-only patch until a native change lands.
		// fallbackToCacheTimeout: 0 starts the POS instantly; a downloaded update
		// applies on the next cold start.
		// maxUpdatesToKeep: reaper target for downloaded updates kept on disk, not a strict bound (newer and embedded updates stay).
		// 2 is expo-updates' default and minimum (58.0.11+); set explicitly so the value is ours.
		// CI resolves once before Metro: Expo otherwise fingerprints every manifest,
		// exceeding the iOS launcher's 10 s timeout (expo/expo#46415).
		runtimeVersion: (process.env.EXPO_PUBLIC_WCPOS_E2E === '1' &&
			process.env.WCPOS_E2E_RUNTIME_VERSION) || { policy: 'fingerprint' },
		updates: {
			url: 'https://u.expo.dev/eb1b6e66-92d7-47f5-b93f-95bf51287f60',
			checkAutomatically: 'ON_LOAD',
			fallbackToCacheTimeout: 0,
			maxUpdatesToKeep: 2,
		},

		orientation: 'default',
		icon: './assets/images/icon.png',
		// One URL scheme per build profile, mirroring the bundle ids below. The
		// login redirect returns through this scheme; when two variants share
		// one, Android shows a chooser and iOS picks an arbitrary app (Apple
		// documents it as undefined). The plugin's redirect_uri allow-list
		// (includes/Templates/Auth.php) must accept every scheme listed here.
		// The dev-client deep link matches on host, so
		// `wcpos-dev://expo-development-client/?url=…` works unchanged.
		scheme: isDev ? 'wcpos-dev' : isAdhoc ? 'wcpos-adhoc' : 'wcpos',
		userInterfaceStyle: 'automatic',

		ios: {
			...config.ios,
			supportsTablet: true,
			bundleIdentifier: isDev
				? 'com.wcpos.main.dev'
				: isAdhoc
					? 'com.wcpos.main.adhoc'
					: 'com.wcpos.main',
			buildNumber: '1',
			// Tap to Pay on iPhone. Apple granted the DEVELOPMENT entitlement on
			// 2026-10-06 (roadmap#113): it provisions only for devices registered to
			// the team, and a TestFlight or App Store build carrying it is refused
			// until Apple grants the publishing entitlement after reviewing the
			// mandated flows. So dev clients only, until that review passes.
			...(isDev
				? {
						entitlements: {
							...config.ios?.entitlements,
							'com.apple.developer.proximity-reader.payment.acceptance': true,
						},
					}
				: {}),
			infoPlist: {
				...iosInfoPlist,
				ITSAppUsesNonExemptEncryption: false,
				// Keep in step with the react-native-ble-plx plugin entry below — the
				// plugin's withInfoPlist mod runs after this static merge, so both must
				// carry the same combined readers+printers+scanners wording.
				NSBluetoothAlwaysUsageDescription:
					iosInfoPlist.NSBluetoothAlwaysUsageDescription ??
					'WCPOS uses Bluetooth to connect card readers, supported barcode scanners and receipt printers.',
				// Local network access for printer discovery
				NSLocalNetworkUsageDescription:
					iosInfoPlist.NSLocalNetworkUsageDescription ??
					'WCPOS uses the local network to connect card readers and receipt printers.',
				// Bonjour services for printer discovery
				NSBonjourServices: Array.from(
					new Set([...bonjourServices, '_ipp._tcp', '_ipps._tcp', '_pdl-datastream._tcp'])
				),
				UISupportedExternalAccessoryProtocols: Array.from(
					new Set([...externalAccessoryProtocols, 'jp.star-m.starpro', 'com.epson.escpos'])
				),
			},
		},

		android: {
			...config.android,
			adaptiveIcon: {
				foregroundImage: './assets/images/adaptive-icon.png',
				backgroundColor: '#ffffff',
			},
			package: isDev ? 'com.wcpos.main.dev' : isAdhoc ? 'com.wcpos.main.adhoc' : 'com.wcpos.main',
			versionCode: 1,
			permissions: [
				...new Set([
					...(config.android?.permissions ?? []),
					'android.permission.ACCESS_COARSE_LOCATION',
					'android.permission.ACCESS_FINE_LOCATION',
					'android.permission.BLUETOOTH',
					'android.permission.BLUETOOTH_ADMIN',
					'android.permission.BLUETOOTH_CONNECT',
					'android.permission.BLUETOOTH_SCAN',
					'android.permission.INTERNET',
				]),
			],
			// Stripped from the merged manifest (`tools:node="remove"`). The audit of the
			// 2026-10-01 dev client (aapt2 on the EAS APK, 2026-10-05) found these declared
			// by libraries for features the app never uses:
			// - RECORD_AUDIO / MODIFY_AUDIO_SETTINGS: @config-plugins/react-native-webrtc
			//   adds them unconditionally; WebRTC here carries only the customer-display
			//   data channel (no media). RECORD_AUDIO is a dangerous permission that would
			//   list "Microphone" on the Play listing. expo-audio (scan sounds,
			//   play-scan-sound.ts) declares MODIFY_AUDIO_SETTINGS too, but only its
			//   setAudioModeAsync / recording paths touch audio routing; plain playback
			//   never does, and Android ignores rather than throws without it.
			// - SYSTEM_ALERT_WINDOW ("display over other apps"): the same plugin plus
			//   Expo's template. Only React Native's debug overlay uses it, so the dev
			//   client keeps it and store/ad-hoc builds drop it.
			// WAKE_LOCK stays: androidx.work (transitive) runs its jobs under it.
			blockedPermissions: [
				'android.permission.RECORD_AUDIO',
				'android.permission.MODIFY_AUDIO_SETTINGS',
				...(isDev ? [] : ['android.permission.SYSTEM_ALERT_WINDOW']),
			],
		},

		web: {
			bundler: 'metro',
			output: 'single',
			favicon: './assets/images/favicon.png',
		},

		plugins: [
			// Pinned to 8.25.0 over Expo SDK 57's ~7.11.0 (excluded from `expo install`
			// checks in package.json): only 8.25.0 carries the fix for
			// getsentry/sentry-react-native#6630 — on Expo 57 / RN 0.86 iOS, envelopes
			// report HTTP 200 but never ingest. The 7.x line ended 2026-02-12.
			// Source maps and debug symbols upload during the STORE build's native
			// Release step, authenticated by the SENTRY_AUTH_TOKEN EAS environment
			// variable (an organization token, `org:ci`, on `production` only).
			// sentry-xcode.sh FAILS a Release build when that upload fails, so every
			// other profile — dev client, ad-hoc, the reusable `monorepo` base — never
			// attempts it. No profile means production (`easProfile` above), so a local
			// Release build of the store binary uploads too and needs the token in its
			// shell; a missing or revoked token there is a red build, not a silent gap.
			// Uploads are keyed <applicationId>@<version>+<build>, which is why
			// sentry-sink.native.ts lets the SDK derive release/dist.
			[
				'@sentry/react-native/expo',
				{
					organization: 'wcpos',
					project: 'woocommerce-pos',
					disableAutoUpload: easProfile !== 'production',
				},
			],
			// Expo 57 already supplies compile/target SDK >= 35; only the minimum must move.
			// Printer, SumUp and WebRTC use reflection; enabling R8 is a separate ticket.
			[
				'expo-build-properties',
				{
					android: {
						minSdkVersion: 26,
						enableMinifyInReleaseBuilds: false,
						// The dev client only ever runs on 64-bit hardware: arm64-v8a on real devices,
						// x86_64 on the E2E emulators. Building the two 32-bit ABIs as well is what
						// pushed the SDK 58 (React Native 0.88) native compile past EAS's medium
						// worker on 2026-09-28: the Gradle daemon was killed mid-C++ after 57 minutes
						// (EAS build 8c72b2ba). Store and adhoc builds keep the template's four ABIs.
						...(isDev ? { buildArchs: ['arm64-v8a', 'x86_64'] } : {}),
					},
				},
			],
			[
				'@stripe/stripe-terminal-react-native',
				{
					// Tap to Pay on Android reads the card in a separate process of this app. Stripe
					// requires TerminalApplicationDelegate.onCreate in MainApplication.onCreate() and
					// an early return in that subprocess; the plugin injects both at prebuild. The
					// guard sits before React Native and Expo start-up, so the subprocess skips them
					// and the printer, SumUp and WebRTC modules' native start-up. The plugin puts the delegate
					// call ahead of the guard (Stripe's Expo example gets the same order); the device
					// check on roadmap#429 settles whether that matters.
					appDelegate: true,
					tapToPayCheck: true,
					bluetoothBackgroundMode: true,
					locationWhenInUsePermission:
						'WCPOS uses your location to connect card readers and accept payments.',
					bluetoothPeripheralPermission: 'WCPOS uses Bluetooth to connect card readers.',
					bluetoothAlwaysUsagePermission:
						'WCPOS uses Bluetooth to connect card readers, supported barcode scanners and receipt printers.',
					localNetworkUsagePermission:
						'WCPOS uses the local network to connect card readers and receipt printers.',
				},
			],
			'./plugins/with-printer-support',
			// Every DEVICE build needs this (store builds included): the Star pod drops React's
			// framework search path on iphoneos and fails to compile. See the plugin.
			'./plugins/with-star-io10-device-frameworks',
			'./plugins/with-wedge-key-events',
			'./plugins/with-sumup-reader',
			[
				'@config-plugins/react-native-webrtc',
				{
					// WebRTC requires native declarations; the app never opens the microphone
					// (its Android RECORD_AUDIO is blocked above). This plugin's withInfoPlist
					// runs AFTER expo-camera's below (an earlier entry in this list wins), so
					// the camera string must be the barcode scanner's — the webrtc default
					// shipped as "WCPOS does not use the camera." on the scanner's prompt.
					cameraPermission: CAMERA_USAGE_DESCRIPTION,
					microphonePermission: 'WCPOS does not use the microphone.',
				},
			],
			// Android trusts user-installed CAs on dev/adhoc builds ONLY (ruling
			// 2026-08-21, #1415): self-signed/enterprise dev stores become testable
			// on-device; production keeps the platform default (system CAs only).
			...(isDev || isAdhoc ? ['./plugins/with-user-ca-trust'] : []),
			// The dev client's dev-menu overlays (floating button, menu-at-launch,
			// onboarding card) are switched off by default on the development
			// profile — the build the native E2E suite drives (2026-08-29). The
			// menu itself remains reachable and the defaults can be re-enabled in
			// its settings; see the plugin.
			...(isDev ? ['./plugins/with-quiet-dev-menu'] : []),
			// Dev-client builds cap Gradle at one worker: the 64-bit-only ABI list
			// above was not enough on its own — EAS's medium Android worker still
			// OOM-killed the daemon with several modules compiling C++ at once
			// (EAS build ace57765, 2026-09-30). See the plugin for the numbers.
			...(isDev ? ['./plugins/with-dev-gradle-workers'] : []),
			[
				'expo-camera',
				{
					cameraPermission: CAMERA_USAGE_DESCRIPTION,
					recordAudioAndroid: false,
				},
			],
			[
				'react-native-ble-plx',
				{
					// iOS app-mode scanning for supported BLE barcode scanners (#1461).
					// Scanner discovery is foreground-only; Stripe enables background Bluetooth.
					// This overwrites the
					// static infoPlist NSBluetoothAlwaysUsageDescription above at prebuild;
					// both carry the same combined readers+printers+scanners wording.
					bluetoothAlwaysPermission:
						'WCPOS uses Bluetooth to connect card readers, supported barcode scanners and receipt printers.',
				},
			],
			[
				'expo-router',
				{
					sitemap: false,
					// Every route in the entry bundle on web: a till that loses its connection can
					// still open checkout and the receipt. Native keeps the router's default.
					asyncRoutes: { web: false },
				},
			],
			[
				'expo-splash-screen',
				{
					// The app's splash token, `--color-splash` in global.css (`@theme static`, always light):
					// the native splash, the app's own splash screen and the plugin's POS page
					// (woocommerce-pos templates/pos.php) paint the same colour behind the mark.
					backgroundColor: '#F0F4F8',
					image: './assets/images/splash-icon.png',
					// dark: {
					// 	image: './assets/splash-icon-dark.png',
					// 	backgroundColor: '#000000',
					// },
					imageWidth: 120,
				},
			],
			[
				'react-native-edge-to-edge',
				{
					android: {
						parentTheme: 'Default',
						enforceNavigationBarContrast: false,
					},
				},
			],
			'expo-image',
			'expo-localization',
			'expo-web-browser',
		],

		experiments: {
			typedRoutes: true,
			reactCompiler: true,
			...(process.env.WCPOS_BASEURL_PLACEHOLDER && {
				baseUrl: process.env.WCPOS_BASEURL_PLACEHOLDER,
			}),
		},

		extra: {
			router: {
				origin: false,
			},
			eas: {
				projectId: 'eb1b6e66-92d7-47f5-b93f-95bf51287f60',
			},
		},
	};
};
