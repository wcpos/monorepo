/**
 * @jest-environment jsdom
 */
import * as React from 'react';
import { Platform, TextInput } from 'react-native';

import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { BehaviorSubject, Subject } from 'rxjs';

import type { ScanEvent } from '@wcpos/scanner';

import { resetScanOwnersForTests } from './scan-owner';
import { resetHeuristicTooShortRateLimit } from './too-short-feedback';
import { useBarcodeDetection } from './use-barcode-detection';
import { lockTill, resetTillLockForTests } from '../../../../services/till-lock/till-lock-store';

const minChars$ = new BehaviorSubject(8);
const prefix$ = new BehaviorSubject('');
const suffix$ = new BehaviorSubject('');
const avgThreshold$ = new BehaviorSubject(24);

const mockToastShow = jest.fn();
const mockMarkUserActivity = jest.fn();
const attributedEvents$ = new Subject<ScanEvent>();
const hubEvents$ = new Subject<ScanEvent>();
const mockUseAttributedWedge = jest.fn((_enabled?: boolean) => ({
	scanEvents$: attributedEvents$,
	available: true,
	profiles: [],
}));
let mockIsFocused = true;

// Pass-through mock: the focus gate must use the layout-effect variant so a
// blur reaches the gate in the same commit (see the layout-phase test below).
jest.mock('observable-hooks', () => {
	const actual = jest.requireActual('observable-hooks');
	return {
		...actual,
		useLayoutObservable: jest.fn(actual.useLayoutObservable),
	};
});

// ADR 0028: settings reads go through useDocField; the shared mock bridges to
// the doc's `${field}$` observables so tests keep steering the subjects.
jest.mock('@wcpos/query', () => ({
	useDocField: jest.requireActual('@wcpos/core-test/mock-use-doc-field').mockUseDocField,
}));
jest.mock('expo-router/react-navigation', () => ({
	useIsFocused: () => mockIsFocused,
}));
jest.mock('./use-attributed-wedge', () => ({
	useAttributedWedge: (enabled?: boolean) => mockUseAttributedWedge(enabled),
}));
jest.mock('./scan-hub-context', () => ({
	useScanHub: () => ({ events$: hubEvents$, emit: jest.fn(), registerSource: jest.fn() }),
}));

// Stable storeDB stub: the attributed-wedge source (merged into scanEvents$)
// reads scanner_profiles through useCollection.
const mockScannerProfiles = { find: () => ({ $: new BehaviorSubject([]) }) };
const mockStoreDB = {
	reset$: new Subject(),
	collections: { scanner_profiles: mockScannerProfiles },
};

jest.mock('../../../../contexts/app-state', () => {
	const useAppState = () => ({
		store: {
			barcode_scanning_min_chars$: minChars$,
			barcode_scanning_prefix$: prefix$,
			barcode_scanning_suffix$: suffix$,
			barcode_scanning_avg_time_input_threshold$: avgThreshold$,
		},
		storeDB: mockStoreDB,
	});
	return { useAppState, useStoreSession: useAppState };
});

jest.mock('../../../../contexts/translations', () => ({
	useT: () => (key: string, values?: Record<string, unknown>) =>
		key === 'common.barcode_must_be_at_least_characters'
			? `Barcode must be at least ${values?.minLength} characters long`
			: key,
}));

jest.mock('@wcpos/utils/logger', () => {
	const barcodeLogger = { warn: jest.fn(), debug: jest.fn() };

	return {
		getLogger: () => barcodeLogger,
		__barcodeLogger: barcodeLogger,
	};
});

jest.mock('@wcpos/components/toast', () => ({
	// Lazy closure: the hoisted factory must not evaluate mockToastShow before init.
	Toast: { show: (...args: unknown[]) => mockToastShow(...args) },
}));
jest.mock('@wcpos/utils/user-activity', () => ({
	markUserActivity: (...args: unknown[]) => mockMarkUserActivity(...args),
}));

const barcodeLogger = jest.requireMock('@wcpos/utils/logger').__barcodeLogger as {
	warn: jest.Mock;
	debug: jest.Mock;
};

// jsdom stamps events with the REAL time, also under fake timers, and the detector reads the stamp.
const keydown = (key: string, madeMs = Date.now()) => {
	const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
	Object.defineProperty(event, 'timeStamp', { value: madeMs });
	return event;
};

const dispatchBarcode = (barcode: string) => {
	for (const key of barcode) {
		document.dispatchEvent(keydown(key));
	}
};

describe('useBarcodeDetection', () => {
	beforeEach(() => {
		jest.useFakeTimers();
		jest.clearAllMocks();
		(Platform as { OS: string }).OS = 'web';
		resetHeuristicTooShortRateLimit();
		resetScanOwnersForTests();
		minChars$.next(8);
		prefix$.next('');
		suffix$.next('');
		avgThreshold$.next(24);
		mockIsFocused = true;
	});

	afterEach(() => {
		jest.runOnlyPendingTimers();
		jest.useRealTimers();
		(Platform as { OS: string }).OS = 'web';
	});

	it('only the newest active consumer scans, then hands ownership back on unmount', () => {
		const firstScans: string[] = [];
		const secondScans: string[] = [];
		const first = renderHook(() => useBarcodeDetection({ isActive: true }));
		const firstSubscription = first.result.current.barcode$.subscribe((code) =>
			firstScans.push(code)
		);
		const second = renderHook(() => useBarcodeDetection({ isActive: true }));
		const secondSubscription = second.result.current.barcode$.subscribe((code) =>
			secondScans.push(code)
		);
		try {
			act(() => {
				dispatchBarcode('12345678');
				jest.advanceTimersByTime(200);
			});
			expect(firstScans).toEqual([]);
			expect(secondScans).toEqual(['12345678']);
			second.unmount();
			act(() => {
				dispatchBarcode('87654321');
				jest.advanceTimersByTime(200);
			});
			expect(firstScans).toEqual(['87654321']);
			expect(secondScans).toEqual(['12345678']);
		} finally {
			firstSubscription.unsubscribe();
			secondSubscription.unsubscribe();
		}
	});

	// Pins the pipeline gate: the keydown gate alone would keep the wedge case green.
	it.each(['hub', 'attributed'] as const)('gates the %s stream to the newest owner', (source) => {
		const first = renderHook(() => useBarcodeDetection({ isActive: true }));
		const second = renderHook(() => useBarcodeDetection({ isActive: true }));
		const firstCodes: string[] = [];
		const firstEvents: ScanEvent[] = [];
		const secondCodes: string[] = [];
		const secondEvents: ScanEvent[] = [];
		const subscriptions = [
			first.result.current.barcode$.subscribe((code) => firstCodes.push(code)),
			first.result.current.scanEvents$.subscribe((event) => firstEvents.push(event)),
			second.result.current.barcode$.subscribe((code) => secondCodes.push(code)),
			second.result.current.scanEvents$.subscribe((event) => secondEvents.push(event)),
		];
		const event: ScanEvent = {
			code: '12345678',
			source:
				source === 'hub' ? { kind: 'serial' } : { kind: 'wedge-attributed', profileId: 'one' },
			timestamp: 123,
		};
		act(() => (source === 'hub' ? hubEvents$ : attributedEvents$).next(event));
		expect(firstCodes).toEqual([]);
		expect(firstEvents).toEqual([]);
		expect(secondCodes).toEqual(['12345678']);
		expect(secondEvents).toEqual([event]);
		subscriptions.forEach((subscription) => subscription.unsubscribe());
	});

	// Pins the keydown gate: a non-owner must not feed its detector, so its callback never runs.
	it('does not invoke a non-owner callback on a web burst', () => {
		const firstCallback = jest.fn();
		const secondCallback = jest.fn();
		const first = renderHook(() =>
			useBarcodeDetection({ isActive: true, callback: firstCallback })
		);
		const second = renderHook(() =>
			useBarcodeDetection({ isActive: true, callback: secondCallback })
		);
		const subscriptions = [
			first.result.current.barcode$.subscribe(),
			second.result.current.barcode$.subscribe(),
		];
		act(() => {
			dispatchBarcode('12345678');
			jest.advanceTimersByTime(200);
		});
		expect(firstCallback).not.toHaveBeenCalled();
		expect(secondCallback).toHaveBeenCalledTimes(1);
		expect(secondCallback).toHaveBeenCalledWith('12345678');
		subscriptions.forEach((subscription) => subscription.unsubscribe());
	});

	// Pins the ownership-loss disposal: a burst in flight dies with the claim, callback and all.
	it('drops a burst in flight when another consumer claims ownership before it settles', () => {
		const firstCallback = jest.fn();
		const first = renderHook(() =>
			useBarcodeDetection({ isActive: true, callback: firstCallback })
		);
		const firstScans: string[] = [];
		const firstSubscription = first.result.current.barcode$.subscribe((code) =>
			firstScans.push(code)
		);
		act(() => {
			dispatchBarcode('12345678');
		});
		const second = renderHook(() => useBarcodeDetection({ isActive: true }));
		const secondScans: string[] = [];
		const secondSubscription = second.result.current.barcode$.subscribe((code) =>
			secondScans.push(code)
		);
		act(() => {
			jest.advanceTimersByTime(200);
		});
		expect(firstCallback).not.toHaveBeenCalled();
		expect(firstScans).toEqual([]);
		expect(secondScans).toEqual([]);
		firstSubscription.unsubscribe();
		secondSubscription.unsubscribe();
	});

	it.each([10, 20])('never turns focused search typing at %i ms/key into a scan', (gap) => {
		const scans: string[] = [];
		function Search() {
			const { onKeyPress, barcode$ } = useBarcodeDetection();
			const [value, setValue] = React.useState('');
			React.useEffect(() => {
				const subscription = barcode$.subscribe((code) => scans.push(code));
				return () => subscription.unsubscribe();
			}, [barcode$]);
			return React.createElement(TextInput, {
				testID: 'typing-search',
				value,
				onChangeText: setValue,
				onKeyPress,
			});
		}
		render(React.createElement(Search));
		const input = screen.getByTestId('typing-search') as HTMLInputElement;
		act(() => input.focus());
		let value = '';
		for (const key of 'fasttypist12345') {
			fireEvent(input, keydown(key));
			value += key;
			fireEvent.change(input, { target: { value } });
			act(() => jest.advanceTimersByTime(gap));
		}
		act(() => jest.advanceTimersByTime(200));
		expect(input.value).toBe('fasttypist12345');
		expect(document.activeElement).toBe(input);
		expect(scans).toEqual([]);
	});

	it.each(['input', 'textarea'])(
		'cancels a pending wedge burst when typing enters a focused %s',
		(tag) => {
			const detected: string[] = [];
			const { result } = renderHook(() => useBarcodeDetection());
			const subscription = result.current.barcode$.subscribe((code) => detected.push(code));
			const input = document.createElement(tag);
			document.body.appendChild(input);
			try {
				act(() => {
					for (const key of '12345678') {
						document.dispatchEvent(keydown(key));
						jest.advanceTimersByTime(10);
					}
				});
				input.focus();
				fireEvent(input, keydown('f'));
				act(() => jest.advanceTimersByTime(200));
				expect(detected).toEqual([]);
				// Cancelling the interrupted burst must not disable subsequent outside scans.
				input.blur();
				act(() => {
					for (const key of '87654321') {
						document.dispatchEvent(keydown(key));
						jest.advanceTimersByTime(10);
					}
					jest.advanceTimersByTime(200);
				});
				expect(detected).toEqual(['87654321']);
			} finally {
				input.remove();
				subscription.unsubscribe();
			}
		}
	);

	it('does not treat human-speed typing after mount as a barcode scan', () => {
		const detected: string[] = [];
		const { result } = renderHook(() => useBarcodeDetection());
		const subscription = result.current.barcode$.subscribe((barcode) =>
			detected.push(String(barcode))
		);

		act(() => {
			// 120ms between keys — human typing, well above the 24ms scanner threshold
			for (const key of 'dfgh') {
				document.dispatchEvent(keydown(key));
				jest.advanceTimersByTime(120);
			}
			jest.advanceTimersByTime(200);
		});

		expect(barcodeLogger.warn).not.toHaveBeenCalled();
		expect(detected).toEqual([]);

		subscription.unsubscribe();
	});

	it('does not emit the first keystroke after mount as a pseudo-scan', () => {
		const detected: string[] = [];
		const { result } = renderHook(() => useBarcodeDetection());
		const subscription = result.current.barcode$.subscribe((barcode) =>
			detected.push(String(barcode))
		);

		act(() => {
			document.dispatchEvent(keydown('x'));
			jest.advanceTimersByTime(500);
		});

		expect(barcodeLogger.warn).not.toHaveBeenCalled();
		expect(detected).toEqual([]);

		subscription.unsubscribe();
	});

	it('does not treat human-speed typing as a scan when earlier keystrokes exist', () => {
		const detected: string[] = [];
		const { result } = renderHook(() => useBarcodeDetection());
		const subscription = result.current.barcode$.subscribe((barcode) =>
			detected.push(String(barcode))
		);

		act(() => {
			document.dispatchEvent(keydown('x'));
			jest.advanceTimersByTime(500);
			for (const key of 'dfgh') {
				document.dispatchEvent(keydown(key));
				jest.advanceTimersByTime(120);
			}
			jest.advanceTimersByTime(200);
		});

		expect(barcodeLogger.warn).not.toHaveBeenCalled();
		expect(detected).toEqual([]);

		subscription.unsubscribe();
	});

	it('still detects a scanner burst immediately after mount, including the first character', () => {
		const detected: string[] = [];
		const { result } = renderHook(() => useBarcodeDetection());
		const subscription = result.current.barcode$.subscribe((barcode) =>
			detected.push(String(barcode))
		);

		act(() => {
			// scanner-speed input: 10ms between keys, below the 24ms threshold
			for (const key of '12345678') {
				document.dispatchEvent(keydown(key));
				jest.advanceTimersByTime(10);
			}
			jest.advanceTimersByTime(200);
		});

		expect(detected).toEqual(['12345678']);
		expect(barcodeLogger.warn).not.toHaveBeenCalled();

		subscription.unsubscribe();
	});

	it('hears the whole code when the page is late with the second key (#4425)', () => {
		const detected: string[] = [];
		const { result } = renderHook(() => useBarcodeDetection());
		const subscription = result.current.barcode$.subscribe((code) => detected.push(code));

		act(() => {
			for (const [index, key] of [...'9310988001234'].entries()) {
				// Made 20 ms apart, on the page's own clock; the second is handled 40 ms after the first.
				if (index > 0) jest.advanceTimersByTime(index === 1 ? 40 : 20);
				document.dispatchEvent(keydown(key, 500 + index * 20));
			}
			jest.advanceTimersByTime(200);
		});

		expect(detected).toEqual(['9310988001234']);
		subscription.unsubscribe();
	});

	it('takes no made time from a native key press (#4425)', () => {
		(Platform as { OS: string }).OS = 'ios';
		const detected: string[] = [];
		const { result } = renderHook(() => useBarcodeDetection());
		const subscription = result.current.barcode$.subscribe((code) => detected.push(code));

		act(() => {
			for (const [index, key] of [...'9310988001234'].entries()) {
				const stamp = 500 + index * 5;
				result.current.onKeyPress({
					timeStamp: stamp,
					nativeEvent: { key, timestamp: stamp },
				} as unknown as Parameters<typeof result.current.onKeyPress>[0]);
				jest.advanceTimersByTime(120);
			}
			jest.advanceTimersByTime(200);
		});

		expect(detected).toEqual([]);
		subscription.unsubscribe();
	});

	it('a scanner terminator does not reach a focused button', () => {
		const detected: string[] = [];
		const { result } = renderHook(() => useBarcodeDetection());
		const subscription = result.current.barcode$.subscribe((code) => detected.push(code));
		const button = document.createElement('button');
		const keys: string[] = [];
		button.addEventListener('keydown', (event) => keys.push(event.key));
		document.body.appendChild(button);
		button.focus();
		try {
			act(() => {
				for (const key of '12345678') {
					button.dispatchEvent(keydown(key));
					jest.advanceTimersByTime(10);
				}
			});
			const enter = keydown('Enter');
			act(() => {
				button.dispatchEvent(enter);
			});
			// The burst latches on the second key; every key from there belongs to the scanner.
			expect(keys).toEqual(['1']);
			expect(enter.defaultPrevented).toBe(true);
			act(() => jest.advanceTimersByTime(200));
			expect(detected).toEqual(['12345678']);
		} finally {
			button.remove();
			subscription.unsubscribe();
		}
	});

	it('a slow typist and Enter outside a burst reach the focused button', () => {
		renderHook(() => useBarcodeDetection());
		const button = document.createElement('button');
		const keys: string[] = [];
		button.addEventListener('keydown', (event) => keys.push(event.key));
		document.body.appendChild(button);
		button.focus();
		try {
			act(() => {
				for (const key of '123') {
					button.dispatchEvent(keydown(key));
					jest.advanceTimersByTime(200);
				}
			});
			const enter = keydown('Enter');
			act(() => {
				button.dispatchEvent(enter);
			});
			expect(keys).toEqual(['1', '2', '3', 'Enter']);
			expect(enter.defaultPrevented).toBe(false);
		} finally {
			button.remove();
		}
	});

	it('uses the updated minimum length when scanner settings change after mount', () => {
		const detected: string[] = [];
		const { result } = renderHook(() => useBarcodeDetection());
		const subscription = result.current.barcode$.subscribe((barcode) =>
			detected.push(String(barcode))
		);

		act(() => {
			minChars$.next(4);
		});

		act(() => {
			dispatchBarcode('1234');
			jest.advanceTimersByTime(151);
		});

		expect(detected).toEqual(['1234']);
		expect(barcodeLogger.warn).not.toHaveBeenCalled();

		subscription.unsubscribe();
	});

	it('uses the latest minimum length when scanner settings change during scan timeout', () => {
		const detected: string[] = [];
		const callback = jest.fn();
		const { result } = renderHook(() => useBarcodeDetection({ callback }));
		const subscription = result.current.barcode$.subscribe((barcode) =>
			detected.push(String(barcode))
		);

		act(() => {
			dispatchBarcode('1234');
			jest.advanceTimersByTime(50);
			minChars$.next(4);
			jest.advanceTimersByTime(101);
		});

		expect(detected).toEqual(['1234']);
		expect(callback).toHaveBeenCalledWith('1234');
		expect(barcodeLogger.warn).not.toHaveBeenCalled();

		subscription.unsubscribe();
	});

	it('shows a warning toast and logs a short scan-shaped burst (all digits)', () => {
		const detected: string[] = [];
		const { result } = renderHook(() => useBarcodeDetection());
		const subscription = result.current.barcode$.subscribe((barcode) =>
			detected.push(String(barcode))
		);

		act(() => {
			dispatchBarcode('1234');
			jest.advanceTimersByTime(151);
		});

		expect(detected).toEqual([]);
		expect(mockToastShow).toHaveBeenCalledWith({
			type: 'warning',
			title: 'common.barcode_scanned',
			description: 'Barcode must be at least 8 characters long',
			duration: 6000,
		});
		expect(barcodeLogger.warn).toHaveBeenCalledWith(
			'Fast keystroke burst was shorter than the minimum length',
			expect.not.objectContaining({ showToast: expect.anything(), toast: expect.anything() })
		);

		subscription.unsubscribe();
	});

	it('suppresses the toast for a short typing-shaped burst (letters, no terminator)', () => {
		const detected: string[] = [];
		const { result } = renderHook(() => useBarcodeDetection());
		const subscription = result.current.barcode$.subscribe((barcode) =>
			detected.push(String(barcode))
		);

		act(() => {
			dispatchBarcode('sdafs');
			jest.advanceTimersByTime(151);
		});

		// Still rejected as too short — but a fast typist isn't scolded with a
		// toast; the rejection is only logged (and visible in the test panel).
		expect(detected).toEqual([]);
		expect(mockToastShow).not.toHaveBeenCalled();
		// …and only forensically: no toast means almost certainly a typist, so no amber row.
		expect(barcodeLogger.warn).not.toHaveBeenCalled();
		expect(barcodeLogger.debug).toHaveBeenCalledWith(
			'Fast keystroke burst was shorter than the minimum length',
			expect.objectContaining({
				context: expect.objectContaining({ terminated: false, toastShown: false }),
			})
		);

		subscription.unsubscribe();
	});

	describe('cross-source de-dup (#2263)', () => {
		it('a slow long wedge burst is still one scan when the device copy came first', () => {
			avgThreshold$.next(40);
			const barcodes: string[] = [];
			const { result } = renderHook(() => useBarcodeDetection());
			const subscription = result.current.barcode$.subscribe((code) => barcodes.push(code));
			try {
				act(() => {
					hubEvents$.next({ code: '1234567890123', source: { kind: 'hid-pos' }, timestamp: 1 });
					for (const [index, key] of [...'1234567890123'].entries()) {
						if (index > 0) jest.advanceTimersByTime(30);
						document.dispatchEvent(keydown(key));
					}
					jest.advanceTimersByTime(151);
				});

				expect(barcodes).toEqual(['1234567890123']);
			} finally {
				subscription.unsubscribe();
			}
		});

		it.each([
			{ name: 'one scan, two sources', structuredFirst: false },
			{ name: 'structured source first', structuredFirst: true },
		])('$name', ({ structuredFirst }) => {
			const barcodes: string[] = [];
			const events: ScanEvent[] = [];
			const { result } = renderHook(() => useBarcodeDetection());
			const barcodeSubscription = result.current.barcode$.subscribe((code) => barcodes.push(code));
			const eventSubscription = result.current.scanEvents$.subscribe((event) => events.push(event));
			const deviceEvent: ScanEvent = {
				code: '12345678',
				source: { kind: 'hid-pos' },
				timestamp: 1,
			};
			try {
				act(() => {
					if (structuredFirst) hubEvents$.next(deviceEvent);
					dispatchBarcode('12345678');
					jest.advanceTimersByTime(151);
					if (!structuredFirst) hubEvents$.next(deviceEvent);
				});

				expect({ barcodes, eventCount: events.length }).toEqual({
					barcodes: ['12345678'],
					eventCount: 1,
				});
			} finally {
				barcodeSubscription.unsubscribe();
				eventSubscription.unsubscribe();
			}
		});

		it('emits a deliberate re-scan after the window', () => {
			const barcodes: string[] = [];
			const { result } = renderHook(() => useBarcodeDetection());
			const subscription = result.current.barcode$.subscribe((code) => barcodes.push(code));
			const deviceEvent: ScanEvent = {
				code: '12345678',
				source: { kind: 'hid-pos' },
				timestamp: 1,
			};
			try {
				act(() => {
					dispatchBarcode('12345678');
					jest.advanceTimersByTime(151);
					hubEvents$.next(deviceEvent);
					jest.advanceTimersByTime(501);
					hubEvents$.next(deviceEvent);
				});

				expect(barcodes).toEqual(['12345678', '12345678']);
			} finally {
				subscription.unsubscribe();
			}
		});

		it('passes different codes within the window', () => {
			const barcodes: string[] = [];
			const { result } = renderHook(() => useBarcodeDetection());
			const subscription = result.current.barcode$.subscribe((code) => barcodes.push(code));
			try {
				act(() => {
					hubEvents$.next({ code: '11111111', source: { kind: 'hid-pos' }, timestamp: 1 });
					hubEvents$.next({ code: '22222222', source: { kind: 'hid-pos' }, timestamp: 1 });
				});

				expect(barcodes).toEqual(['11111111', '22222222']);
			} finally {
				subscription.unsubscribe();
			}
		});

		it('same source, same code, 300 ms apart counts twice', () => {
			const barcodes: string[] = [];
			const { result } = renderHook(() => useBarcodeDetection());
			const subscription = result.current.barcode$.subscribe((code) => barcodes.push(code));
			try {
				act(() => {
					dispatchBarcode('12345678');
					jest.advanceTimersByTime(151);
					jest.advanceTimersByTime(300);
					dispatchBarcode('12345678');
					jest.advanceTimersByTime(151);
				});

				expect(barcodes).toEqual(['12345678', '12345678']);
			} finally {
				subscription.unsubscribe();
			}
		});
	});

	it('bridges attributed scans to barcode$ without duplicating scanEvents$', () => {
		const barcodes: string[] = [];
		const events: ScanEvent[] = [];
		const { result } = renderHook(() => useBarcodeDetection());
		const barcodeSubscription = result.current.barcode$.subscribe((code) => barcodes.push(code));
		const eventSubscription = result.current.scanEvents$.subscribe((event) => events.push(event));
		const attributedEvent: ScanEvent = {
			code: '9310988001234',
			source: { kind: 'wedge-attributed', profileId: 'profile-1' },
			timestamp: 123,
		};

		act(() => attributedEvents$.next(attributedEvent));

		expect(barcodes).toEqual(['9310988001234']);
		expect(events).toEqual([attributedEvent]);
		barcodeSubscription.unsubscribe();
		eventSubscription.unsubscribe();
	});

	it('marks native wedge scans as user activity after they pass the scan gate', () => {
		(Platform as { OS: string }).OS = 'ios';
		const { result } = renderHook(() => useBarcodeDetection());
		const subscription = result.current.scanEvents$.subscribe();

		act(() => {
			for (const key of '12345678') {
				result.current.onKeyPress({
					nativeEvent: { key },
				} as Parameters<typeof result.current.onKeyPress>[0]);
				jest.advanceTimersByTime(10);
			}
			jest.advanceTimersByTime(200);
		});

		expect(mockMarkUserActivity).toHaveBeenCalledTimes(1);
		subscription.unsubscribe();
	});

	it('marks attributed, camera, serial, and HID scans as user activity', () => {
		const { result } = renderHook(() => useBarcodeDetection());
		const subscription = result.current.scanEvents$.subscribe();
		const events: ScanEvent[] = [
			{
				code: 'attributed',
				source: { kind: 'wedge-attributed', profileId: 'profile-1' },
				timestamp: 1,
			},
			{ code: 'camera', source: { kind: 'camera' }, timestamp: 2 },
			{ code: 'serial', source: { kind: 'serial' }, timestamp: 3 },
			{ code: 'hid', source: { kind: 'hid-pos' }, timestamp: 4 },
		];

		act(() => {
			attributedEvents$.next(events[0]!);
			hubEvents$.next(events[1]!);
			hubEvents$.next(events[2]!);
			hubEvents$.next(events[3]!);
		});

		expect(mockMarkUserActivity).toHaveBeenCalledTimes(4);
		subscription.unsubscribe();
	});

	it('drops device scans while blurred and resumes them when focused', () => {
		const barcodes: string[] = [];
		const events: ScanEvent[] = [];
		const { result, rerender } = renderHook(() => useBarcodeDetection());
		const barcodeSubscription = result.current.barcode$.subscribe((code) => barcodes.push(code));
		const eventSubscription = result.current.scanEvents$.subscribe((event) => events.push(event));
		const deviceEvent: ScanEvent = {
			code: '9310988001234',
			source: { kind: 'serial' },
			timestamp: 123,
		};

		mockIsFocused = false;
		rerender();
		act(() => hubEvents$.next(deviceEvent));

		expect(barcodes).toEqual([]);
		expect(events).toEqual([]);
		expect(mockMarkUserActivity).not.toHaveBeenCalled();

		mockIsFocused = true;
		rerender();
		act(() => hubEvents$.next(deviceEvent));

		expect(barcodes).toEqual(['9310988001234']);
		expect(events).toEqual([deviceEvent]);
		expect(mockMarkUserActivity).toHaveBeenCalledTimes(1);
		barcodeSubscription.unsubscribe();
		eventSubscription.unsubscribe();
	});

	it('handles device and document scans when explicitly active despite leaf blur', () => {
		mockIsFocused = false;
		const barcodes: string[] = [];
		const events: ScanEvent[] = [];
		const { result } = renderHook(() => useBarcodeDetection({ isActive: true }));
		const barcodeSubscription = result.current.barcode$.subscribe((code) => barcodes.push(code));
		const eventSubscription = result.current.scanEvents$.subscribe((event) => events.push(event));
		const deviceEvent: ScanEvent = {
			code: '9310988001234',
			source: { kind: 'serial' },
			timestamp: 123,
		};

		act(() => {
			hubEvents$.next(deviceEvent);
			dispatchBarcode('12345678');
			jest.advanceTimersByTime(151);
		});

		expect(barcodes).toEqual(['9310988001234', '12345678']);
		expect(events.map((event) => event.code)).toEqual(['9310988001234', '12345678']);
		barcodeSubscription.unsubscribe();
		eventSubscription.unsubscribe();
	});

	it('drops device and document scans when explicitly inactive despite leaf focus', () => {
		const barcodes: string[] = [];
		const events: ScanEvent[] = [];
		const { result } = renderHook(() => useBarcodeDetection({ isActive: false }));
		const barcodeSubscription = result.current.barcode$.subscribe((code) => barcodes.push(code));
		const eventSubscription = result.current.scanEvents$.subscribe((event) => events.push(event));

		act(() => {
			hubEvents$.next({
				code: '9310988001234',
				source: { kind: 'serial' },
				timestamp: 123,
			});
			dispatchBarcode('12345678');
			jest.advanceTimersByTime(151);
		});

		expect(barcodes).toEqual([]);
		expect(events).toEqual([]);
		barcodeSubscription.unsubscribe();
		eventSubscription.unsubscribe();
	});

	it('drops a partial document burst when scan scope deactivates', () => {
		const detected: string[] = [];
		const { result, rerender } = renderHook(() => useBarcodeDetection());
		const subscription = result.current.barcode$.subscribe((barcode) => detected.push(barcode));

		act(() => dispatchBarcode('1234'));
		mockIsFocused = false;
		rerender();
		mockIsFocused = true;
		rerender();
		act(() => {
			dispatchBarcode('5678');
			jest.advanceTimersByTime(151);
		});

		expect(detected).toEqual([]);
		subscription.unsubscribe();
	});

	it('disposes a partial native burst when the scan scope deactivates', () => {
		// Native has no document listener, so the disposal must not live only in
		// the web branch — a surviving detector would join 1234+5678 into a
		// valid 8-char scan after refocus.
		const platform = Platform as { OS: string };
		const originalOS = platform.OS;
		platform.OS = 'ios';
		try {
			const detected: string[] = [];
			const { result, rerender } = renderHook(() => useBarcodeDetection());
			const subscription = result.current.barcode$.subscribe((barcode) => detected.push(barcode));
			const pressKeys = (keys: string) => {
				for (const key of keys) {
					result.current.onKeyPress({
						nativeEvent: { key },
					} as Parameters<typeof result.current.onKeyPress>[0]);
					jest.advanceTimersByTime(10);
				}
			};

			act(() => pressKeys('1234'));
			mockIsFocused = false;
			rerender();
			mockIsFocused = true;
			rerender();
			act(() => {
				pressKeys('5678');
				jest.advanceTimersByTime(200);
			});

			expect(detected).toEqual([]);
			subscription.unsubscribe();
		} finally {
			platform.OS = originalOS;
		}
	});

	it('propagates focus to the gate in the layout phase, not a passive effect', () => {
		// The race this pins (a device event delivered after a blur commit but
		// before passive effects flush) cannot be opened black-box on React 19:
		// a rerender nested in act() defers the commit itself, and flushSync
		// drains the new passive effects before returning, inside and outside
		// act. So the pin is the mechanism: the focus stream must be built on
		// the layout-effect observable variant.
		const { useLayoutObservable } = jest.requireMock('observable-hooks');
		(useLayoutObservable as jest.Mock).mockClear();
		renderHook(() => useBarcodeDetection());
		expect(useLayoutObservable).toHaveBeenCalled();
	});

	it('disables attributed capture when the screen loses focus', () => {
		const { rerender } = renderHook(() => useBarcodeDetection());
		expect(mockUseAttributedWedge).toHaveBeenLastCalledWith(true);

		mockIsFocused = false;
		rerender();

		expect(mockUseAttributedWedge).toHaveBeenLastCalledWith(false);
	});

	it('a scan while locked reaches no callback', () => {
		const barcodes: string[] = [];
		const events: ScanEvent[] = [];
		const { result } = renderHook(() => useBarcodeDetection({ isActive: true }));
		const barcodeSubscription = result.current.barcode$.subscribe((code) => barcodes.push(code));
		const eventSubscription = result.current.scanEvents$.subscribe((event) => events.push(event));
		const scan = () => {
			hubEvents$.next({ code: '9310988001234', source: { kind: 'serial' }, timestamp: 1 });
			dispatchBarcode('12345678');
			jest.advanceTimersByTime(151);
		};
		try {
			act(() => lockTill('cashier'));
			act(scan);
			expect(barcodes).toEqual([]);
			expect(events).toEqual([]);
			expect(mockUseAttributedWedge).toHaveBeenLastCalledWith(false);
		} finally {
			act(() => resetTillLockForTests());
		}
		act(() => jest.advanceTimersByTime(2000));
		act(scan);
		expect(barcodes).toEqual(['9310988001234', '12345678']);
		barcodeSubscription.unsubscribe();
		eventSubscription.unsubscribe();
	});

	it('passes the active override to attributed capture', () => {
		mockIsFocused = false;
		renderHook(() => useBarcodeDetection({ isActive: true }));

		expect(mockUseAttributedWedge).toHaveBeenLastCalledWith(true);
	});
});
