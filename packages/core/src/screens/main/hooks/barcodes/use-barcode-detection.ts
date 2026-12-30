import * as React from 'react';
import { Platform, TextInputKeyPressEvent } from 'react-native';

import { useIsFocused } from 'expo-router/react-navigation';
import { useLayoutObservable, useObservableCallback } from 'observable-hooks';
import { merge } from 'rxjs';
import { filter, map, tap, withLatestFrom } from 'rxjs/operators';

import {
	createWedgeDetector,
	dedupeScans,
	SCAN_DEDUP_WINDOW_MS,
	type ScanEvent,
	type WedgeDetector,
} from '@wcpos/scanner';
import { markUserActivity } from '@wcpos/utils/user-activity';
import { useDocField } from '@wcpos/query';

import {
	claimScanOwner,
	createScanConsumerToken,
	isScanOwner,
	releaseScanOwner,
	scanOwner$,
} from './scan-owner';
import { showHeuristicTooShortFeedback } from './too-short-feedback';
import { useAttributedWedge } from './use-attributed-wedge';
import { useScanHub } from './scan-hub-context';
import { useStoreSession } from '../../../../contexts/app-state';
import { useT } from '../../../../contexts/translations';
import { useTillLock } from '../../../../services/till-lock/till-lock-store';

// Runs at scan time (not render): wraps a detected code in the normalized event.
function toWedgeScanEvent(scan: { code: string; startedAtMs: number }): ScanEvent {
	return { code: scan.code, source: { kind: 'wedge' }, timestamp: scan.startedAtMs };
}

// A wedge copy is timed from its burst's first key (the physical scan); every
// other source is timed at receipt, because sources stamp on different clocks (#2263).
const scanTimeOf = (event: ScanEvent) =>
	event.source.kind === 'wedge' ? event.timestamp : Date.now();

type BarcodeScanEvent = {
	barcode: string;
	callback: (barcode: string) => void;
	/** The burst ended with an Enter/Tab terminator (see WedgeScanMeta). */
	terminated: boolean;
	startedAtMs: number;
};

const noopBarcodeCallback = () => {};

/**
 * The wedge (HID keyboard mode) input source. Keystroke timing/latching lives
 * in `@wcpos/scanner`'s wedge detector — the same implementation the settings
 * test panel replays — this hook only wires it to the platform (document
 * keydown on web, TextInput onKeyPress on native) and to the app pipeline
 * (min-length gate → `barcode$` / `scanEvents$`).
 */
export const useBarcodeDetection = (
	options: { callback?: (barcode: string) => void; isActive?: boolean } = {}
) => {
	const t = useT();
	const callback = options.callback ?? noopBarcodeCallback;
	const leafFocused = useIsFocused();
	// A locked till takes no scan from any source: every producer reaches the app through here (roadmap#635).
	const locked = useTillLock().locked;
	const isActive = (options.isActive ?? leafFocused) && !locked;
	const [token] = React.useState(() => createScanConsumerToken());
	const { store } = useStoreSession();
	const prefix = useDocField(store, (value) => value.barcode_scanning_prefix) as string;
	const suffix = useDocField(store, (value) => value.barcode_scanning_suffix) as string;
	const avgTimeInputThreshold = useDocField(
		store,
		(value) => value.barcode_scanning_avg_time_input_threshold
	) as number;

	// Subject to emit detected barcodes
	const [onBarcodeScan, wedgeBarcode$] = useObservableCallback<
		{ code: string; startedAtMs: number },
		BarcodeScanEvent,
		[string, (barcode: string) => void, boolean, number]
	>(
		(event$) =>
			event$.pipe(
				withLatestFrom(store.barcode_scanning_min_chars$!),
				filter(([event, currentMinLength]) => {
					const currentMinLengthNumber = Number(currentMinLength);
					if (event.barcode.length >= currentMinLengthNumber) {
						return true;
					}
					// Timing-guessed input: only scan-shaped bursts toast (rate
					// limited) — fast typists aren't scolded for short searches.
					showHeuristicTooShortFeedback(t, event.barcode, currentMinLengthNumber, {
						terminated: event.terminated,
					});
					return false;
				}),
				// options.callback runs per wedge burst, before the cross-source de-dup below (review nit on #2272).
				tap(([event]) => {
					event.callback(event.barcode);
				}),
				map(([event]) => ({ code: event.barcode, startedAtMs: event.startedAtMs }))
			),
		([barcode, callback, terminated, startedAtMs]) => ({
			barcode,
			callback,
			terminated,
			startedAtMs,
		})
	);

	// Active scope as a stream for event-time gating below (a ref read inside
	// the memoized pipelines would trip the react-compiler render-purity lint).
	// Layout variant: the gate must update in the same commit as the blur — a
	// device event arriving before passive effects flush would otherwise see the
	// previous value and slip through. The consumer decides scope via
	// options.isActive; the default leaf focus prevents #1409 while POS section
	// ownership keeps Cart and checkout active (#1438).
	const isActive$ = useLayoutObservable(
		(inputs$) => inputs$.pipe(map(([active]) => active)),
		[isActive]
	);

	// Live values behind stable refs so the long-lived detector always reads the
	// latest settings and emitter without being recreated per render. Refs may
	// not be written during render, so a sync effect keeps them fresh.
	const settingsRef = React.useRef({ threshold: avgTimeInputThreshold, prefix, suffix });
	const emitRef = React.useRef<(code: string, terminated: boolean, startedAtMs: number) => void>(
		() => {}
	);
	// Ref-sync effect: mirrors the latest reactive values for event-time reads.
	React.useEffect(() => {
		settingsRef.current = { threshold: avgTimeInputThreshold, prefix, suffix };
	}, [avgTimeInputThreshold, prefix, suffix]);
	React.useEffect(() => {
		emitRef.current = (code: string, terminated: boolean, startedAtMs: number) =>
			onBarcodeScan(code, callback, terminated, startedAtMs);
	}, [onBarcodeScan, callback]);

	const detectorRef = React.useRef<WedgeDetector | null>(null);

	/**
	 * Shared logic for handling key input. The detector is created lazily at
	 * event time (render must not touch refs or call impure factories).
	 */
	const handleKeyInput = React.useCallback((key: string, madeMs?: number) => {
		if (detectorRef.current === null) {
			detectorRef.current = createWedgeDetector({
				getSettings: () => settingsRef.current,
				onScan: (code, meta) => emitRef.current(code, meta.terminated, meta.startedAtMs),
			});
		}
		return detectorRef.current.handleKey(key, undefined, madeMs);
	}, []);

	/**
	 * Event handler for keyup event (Web).
	 */
	const onKeyUp = React.useCallback(
		(e: KeyboardEvent) => {
			if (!isScanOwner(token)) return;
			const target = e.target as HTMLElement | null;
			const ignoreInput = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA';
			if (ignoreInput) {
				// A burst started outside the field must not replay over new typing.
				detectorRef.current?.dispose();
				detectorRef.current = null;
			} else {
				if (handleKeyInput(e.key, e.timeStamp)) {
					e.preventDefault();
					e.stopPropagation();
				}
			}
		},
		[handleKeyInput, token]
	);

	/**
	 * Event handler for React Native's onKeyPress event.
	 */
	const onKeyPress = React.useCallback(
		(e: TextInputKeyPressEvent) => {
			if (!isScanOwner(token)) return;
			// On web/Electron a focused text field belongs to the typist, regardless
			// of speed. The document listener still handles wedges outside inputs;
			// device-identified scans arrive independently through the scan hub.
			if (Platform.OS !== 'web') handleKeyInput(e.nativeEvent.key);
		},
		[handleKeyInput, token]
	);

	// Claim before attaching listeners: overlapping tills must never consume the same scan.
	React.useEffect(() => {
		if (!isActive) return;
		claimScanOwner(token);
		return () => releaseScanOwner(token);
	}, [isActive, token]);

	// Losing ownership mid-burst drops the partial burst, as a scope change does: the settle
	// timer must not run this consumer's callback after another consumer has claimed the scan.
	React.useEffect(() => {
		const subscription = scanOwner$.subscribe((owner) => {
			if (owner !== token) {
				detectorRef.current?.dispose();
				detectorRef.current = null;
			}
		});
		return () => subscription.unsubscribe();
	}, [token]);

	/**
	 * Enable/Disable web barcode detection for the active scan scope.
	 *
	 * A user was experiencing an issue where keyup events were only giving the lowercase, even
	 * though the barcode was uppercase. They recommend to not use keydown events, but it should
	 * still work on almost all browsers.
	 * Keys of a latched scanner burst, including the Enter/Tab terminator, must not
	 * act on the focused element: the cart quantity numpad reopened for the wrong
	 * row, and any last-clicked button could be re-pressed. The detector decides,
	 * bounded to its settle window. A typist's keys outside a burst and every key
	 * inside a text field pass through untouched.
	 */
	// Platform listener lifecycle follows the consumer-selected scan scope.
	React.useEffect(() => {
		const listenOnWeb = Platform.OS === 'web' && isActive;
		if (listenOnWeb) {
			// reverted to keydown, because keyup was only giving lowercase
			document.addEventListener('keydown', onKeyUp, { capture: true });
		}
		return () => {
			if (listenOnWeb) {
				document.removeEventListener('keydown', onKeyUp, { capture: true });
			}
			// Drop the detector with its latched state on EVERY platform — native
			// onKeyPress feeds the same detector, so a partial burst must not
			// survive a scope change and corrupt the next scan. A fresh detector
			// is created lazily on the next keystroke.
			detectorRef.current?.dispose();
			detectorRef.current = null;
		};
	}, [isActive, onKeyUp]);

	/**
	 * Post-gate scan events (architecture: wcpos/monorepo#715). Consumers like
	 * the POS product route subscribe here; additional sources (attributed
	 * wedge, serial, HID-POS, camera) will feed the same shape.
	 */
	const attributed = useAttributedWedge(isActive);
	const hub = useScanHub();
	const gatedScans$ = React.useMemo(
		() =>
			merge(wedgeBarcode$.pipe(map(toWedgeScanEvent)), attributed.scanEvents$, hub.events$).pipe(
				// Blurred drawer consumers stay mounted/subscribed while the app-scoped
				// hub is shared; drop events here (#1409).
				withLatestFrom(isActive$, scanOwner$),
				filter(([, active, owner]) => active && owner === token),
				map(([event]) => event),
				dedupeScans(SCAN_DEDUP_WINDOW_MS, scanTimeOf)
			),
		[wedgeBarcode$, attributed.scanEvents$, hub.events$, isActive$, token]
	);
	const barcode$ = React.useMemo(() => gatedScans$.pipe(map((event) => event.code)), [gatedScans$]);
	const scanEvents$ = React.useMemo(
		() => gatedScans$.pipe(tap(() => markUserActivity())),
		[gatedScans$]
	);

	/**
	 * Return the detected-barcode observables and the onKeyPress handler for
	 * the POS products search input.
	 */
	return {
		barcode$,
		scanEvents$,
		onKeyPress,
	};
};
