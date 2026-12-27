import * as React from 'react';
import {
	Pressable,
	type PressableProps,
	type ScrollViewProps,
	StyleSheet,
	View,
	type ViewProps,
} from 'react-native';

import { render, screen } from '@testing-library/react';

import { EdgeSurface } from '../../edge-surface';
import { DeviceScope } from '../device';
import { EASE, EASE_EXIT, POPOVER_FADE } from '../motion';
import {
	AnchoredOverlay,
	OVERLAY_MOTION,
	OVERLAY_PANEL,
	type OverlayPresentation,
	OverlayShell,
	useOverlay,
	useSheetInset,
} from './index';

const mockViews: ViewProps[] = [];
const mockScrimProps: PressableProps[] = [];
const mockScrollProps: ScrollViewProps[] = [];
const mockAnimatedViews: (ViewProps & { entering?: unknown; exiting?: unknown })[] = [];

jest.mock('react-native', () => {
	const actual = jest.requireActual<typeof import('react-native')>('react-native');
	return {
		...actual,
		Platform: {
			...actual.Platform,
			OS: 'ios',
			select: (o: { ios?: unknown; native?: unknown; default?: unknown }) =>
				o.ios ?? o.native ?? o.default,
		},
		// jsdom measures the window as 0×0, where a slide would start at its resting place.
		useWindowDimensions: () => ({ width: 1024, height: 768, scale: 1, fontScale: 1 }),
		// RN-web omits native-only props from the DOM; record them at its boundary.
		View: (props: ViewProps) => {
			mockViews.push(props);
			return <actual.View {...props} />;
		},
		Pressable: (props: PressableProps) => {
			mockScrimProps.push(props);
			return <actual.Pressable {...props} />;
		},
		ScrollView: (props: ScrollViewProps) => {
			mockScrollProps.push(props);
			return <>{props.children}</>;
		},
		// RN-web's throws; the phone sheet asks for it to move accessibility focus.
		findNodeHandle: () => null,
	};
});
// The spacing unit: Regular's 4 unless a test steps it (Spacious 5).
let mockSpacingUnit = 4;
jest.mock('../use-spacing-unit', () => ({ useSpacingUnit: () => mockSpacingUnit }));
jest.mock('react-native-safe-area-context', () => ({
	useSafeAreaInsets: () => ({ top: 20, bottom: 34, left: 12, right: 12 }),
}));
let mockKeyboardVisible = false;
jest.mock('../../keyboard-controller', () => ({
	KeyboardAvoidingView: jest.requireMock('react-native').View,
	useKeyboardState: <T,>(select: (state: { isVisible: boolean }) => T) =>
		select({ isVisible: mockKeyboardVisible }),
}));
jest.mock('expo-router', () => ({ router: { back: jest.fn() } }));
jest.mock('react-native-reanimated', () => {
	const started: {
		toValue: unknown;
		config: unknown;
		callback?: (finished: boolean) => void;
	}[] = [];
	const pending: ((finished: boolean) => void)[] = [];
	return {
		__esModule: true,
		default: {
			View: (props: ViewProps & { entering?: unknown; exiting?: unknown }) => {
				mockAnimatedViews.push(props);
				return <div>{props.children}</div>;
			},
		},
		Keyframe: jest.fn(() => ({ duration: jest.fn() })),
		Easing: { bezier: () => (value: number) => value },
		ReduceMotion: { System: 'system' },
		...Object.fromEntries(
			[
				'FadeIn',
				'FadeOut',
				'SlideInLeft',
				'SlideOutLeft',
				'SlideInRight',
				'SlideOutRight',
				'SlideInDown',
				'SlideOutDown',
			].map((name) => [
				name,
				{
					duration() {
						return this;
					},
					easing: jest.fn().mockReturnThis(),
				},
			])
		),
		__started: started,
		__pending: pending,
		cancelAnimation: () => pending.splice(0).forEach((callback) => callback(false)),
		useAnimatedStyle: (style: () => unknown) => style(),
		useSharedValue: (value: unknown) => jest.requireActual('react').useRef({ value }).current,
		withSequence: (...animations: unknown[]) => animations,
		withTiming: (toValue: unknown, config: unknown, callback?: (finished: boolean) => void) => {
			started.push({ toValue, config, callback });
			if (callback) pending.push(callback);
			return toValue;
		},
	};
});
jest.mock('react-native-worklets', () => ({
	scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
}));

const { __started: startedTimings } = jest.requireMock<{
	__started: { toValue: unknown; config: unknown }[];
}>('react-native-reanimated');

beforeEach(() => {
	startedTimings.length = 0;
	mockViews.length = 0;
	mockScrimProps.length = 0;
	mockScrollProps.length = 0;
	mockAnimatedViews.length = 0;
});

it.each([true, false])('pins a real root wrapper only when pinned=%s', (pinned) => {
	const { container } = render(
		<OverlayShell presentation="right" open pinned={pinned} Scrim={Pressable} testID="d">
			<View testID="panel" />
		</OverlayShell>
	);
	const wrappers = mockViews.filter((props) => props.collapsable === false);
	expect(wrappers).toHaveLength(pinned ? 1 : 0);
	expect(mockViews[0].collapsable).toBe(pinned ? false : undefined);
	expect(StyleSheet.flatten(mockViews[0].style)).toMatchObject(StyleSheet.absoluteFill);
	expect(container.firstElementChild).toBe(screen.getByTestId('d-scrim').parentElement);
	expect(container.firstElementChild).toContainElement(screen.getByTestId('panel'));
});

it('keeps the panel outside the hidden sibling scrim', () => {
	render(
		<OverlayShell presentation="right" open Scrim={Pressable} testID="d">
			<View testID="panel" />
		</OverlayShell>
	);
	const scrim = screen.getByTestId('d-scrim');
	expect(scrim).not.toContainElement(screen.getByTestId('panel'));
	expect(scrim).toBeEmptyDOMElement();
	expect(mockScrimProps.at(-1)?.children).toBeUndefined();
});

function Probe() {
	const { deferAutoFocus } = useOverlay();
	return <View testID="probe" {...{ dataSet: { defer: String(deferAutoFocus) } }} />;
}

it.each(['center', 'left', 'right', 'bottom', 'page'] as OverlayPresentation[])(
	'%s configures native insets, accessibility, keyboard and panel motion',
	(presentation) => {
		const { container } = render(
			<OverlayShell presentation={presentation} open Scrim={Pressable} testID="d">
				<Probe />
			</OverlayShell>
		);
		const scrim = mockScrimProps.at(-1)!;
		expect(scrim).toMatchObject({
			accessible: false,
			importantForAccessibility: 'no',
			accessibilityElementsHidden: true,
		});
		expect(scrim.onPress).toBeUndefined();
		// Not blocking: the primitives' Overlay dismisses on a press, so the scrim keeps its touches.
		expect(scrim.pointerEvents).toBeUndefined();
		expect(scrim.style).toBe(StyleSheet.absoluteFill);
		// A bottom sheet paints its own bottom inset (OverlaySheetPanel), and a full-height panel
		// all of its own (owner, iPad landscape, 2026-11-08), so the shell leaves those strips
		// unpadded: no scrim band beside the panel.
		const fullHeight = ['left', 'right', 'page'].includes(presentation);
		const bottom = presentation === 'bottom';
		const owed = fullHeight
			? { top: 0, bottom: 0, side: 0 }
			: { top: 20, bottom: bottom ? 0 : 34, side: 12 };
		expect(StyleSheet.flatten(mockViews[0].style)).toMatchObject({
			paddingTop: owed.top,
			paddingBottom: owed.bottom,
			paddingLeft: owed.side,
			paddingRight: owed.side,
		});
		expect(container.firstElementChild).toHaveStyle({
			paddingTop: `${owed.top}px`,
			paddingBottom: `${owed.bottom}px`,
			paddingLeft: `${owed.side}px`,
			paddingRight: `${owed.side}px`,
		});
		// A bottom sheet sits on the screen edge: the keyboard wrapper is off (with the keyboard
		// hidden it still padded the sheet ~9 dp up) and carries the sheet's height cap.
		expect(mockViews).toContainEqual(
			expect.objectContaining({
				behavior: 'padding',
				keyboardVerticalOffset: bottom || fullHeight ? 0 : 34,
				enabled: !bottom,
				className: bottom
					? 'max-w-full max-h-[92%] w-full'
					: presentation === 'page'
						? 'max-w-full h-full w-full max-h-full'
						: fullHeight
							? 'max-w-full h-full max-h-full'
							: 'max-w-full max-h-full',
				pointerEvents: 'box-none',
			})
		);
		const panel = mockAnimatedViews.at(-1)!;
		expect(panel.pointerEvents).toBe('box-none');
		// The entrance is an animated style, not `entering` (#3678).
		expect(panel.entering).toBeUndefined();
		expect(panel.exiting).toBe(OVERLAY_MOTION[presentation].exiting);
		// A fade leaves on the shared ease; a surface that slides away speeds up into its edge.
		expect((panel.exiting as { easing: jest.Mock }).easing).toHaveBeenCalledWith(
			presentation === 'center' ? EASE : EASE_EXIT
		);
		expect(panel.className?.split(' ')).toEqual(
			expect.arrayContaining(['max-h-full', 'max-w-full'])
		);
		expect(panel.className?.split(' ').includes('h-full')).toBe(fullHeight);
		expect(panel.className?.split(' ').includes('w-full')).toBe(presentation === 'page' || bottom);
		expect(screen.getByTestId('probe')).toHaveAttribute('data-defer', 'false');
	}
);

it('gives a phone page the window width on both native wrappers', () => {
	const { rerender } = render(
		<OverlayShell presentation="page" open Scrim={Pressable}>
			<View />
		</OverlayShell>
	);
	const keyboard = mockViews.find((props) => 'behavior' in props);
	expect(keyboard?.className?.split(' ')).toEqual(expect.arrayContaining(['w-full', 'h-full']));
	expect(mockAnimatedViews.at(-1)?.className?.split(' ')).toEqual(
		expect.arrayContaining(['w-full', 'h-full'])
	);
	rerender(
		<OverlayShell presentation="right" open Scrim={Pressable}>
			<View />
		</OverlayShell>
	);
	const rightKeyboard = mockViews.filter((props) => 'behavior' in props).at(-1);
	expect(rightKeyboard?.className?.split(' ')).not.toContain('w-full');
	expect(mockAnimatedViews.at(-1)?.className?.split(' ')).not.toContain('w-full');
});

it("turns a bottom sheet's keyboard wrapper on only while the keyboard is up", () => {
	// Hidden: the it.each above pins it off (`enabled: !bottom`).
	mockKeyboardVisible = true;
	try {
		render(
			<OverlayShell presentation="bottom" open Scrim={Pressable}>
				<View />
			</OverlayShell>
		);
		// A searchable picker opens the keyboard on mount; the wrapper pushes the sheet above it.
		expect(mockViews).toContainEqual(
			expect.objectContaining({ behavior: 'padding', enabled: true, keyboardVerticalOffset: 0 })
		);
	} finally {
		mockKeyboardVisible = false;
	}
});

it('takes no touches on a blocking scrim (a confirmation)', () => {
	render(
		<OverlayShell presentation="center" open Scrim={Pressable} blocking testID="c">
			<View />
		</OverlayShell>
	);
	expect(mockScrimProps.at(-1)?.pointerEvents).toBe('none');
});

it.each([
	['bottom', { paddingBottom: 34 + 16 }],
	['center', undefined],
	['left', { paddingTop: 20 + 16, paddingBottom: 34 + 16, paddingLeft: 12 }],
	['right', { paddingTop: 20 + 16, paddingBottom: 34 + 16, paddingRight: 12 }],
	['page', { paddingTop: 20 + 16, paddingBottom: 34 + 16, paddingLeft: 12, paddingRight: 12 }],
] as const)(
	"pads a native sheet's bottom and a full-height panel's edges (%s)",
	(presentation, expected) => {
		const seen: unknown[] = [];
		function InsetProbe() {
			seen.push(useSheetInset(4));
			return null;
		}
		render(
			<OverlayShell presentation={presentation} open Scrim={Pressable}>
				<InsetProbe />
			</OverlayShell>
		);
		expect(seen.at(-1)).toEqual(expected);
	}
);

it.each(['left', 'right', 'page', 'center', 'bottom'] as OverlayPresentation[])(
	'hands the %s panel the owed top inset through its context (insetTop)',
	(presentation) => {
		const seen: number[] = [];
		function TopProbe() {
			seen.push(useOverlay().insetTop);
			return null;
		}
		render(
			<OverlayShell presentation={presentation} open Scrim={Pressable}>
				<TopProbe />
			</OverlayShell>
		);
		// The owed top (`useEdgeInsets`), whoever pads it: the panel for a full-height one, the wrapper otherwise.
		expect(seen.at(-1)).toBe(20);
		const wrapperTop = StyleSheet.flatten(mockViews[0].style)?.paddingTop;
		expect(wrapperTop).toBe(['left', 'right', 'page'].includes(presentation) ? 0 : seen.at(-1));
	}
);

it('scales the panel padding with the spacing step, on top of the inset (Spacious)', () => {
	mockSpacingUnit = 5;
	try {
		const seen: ReturnType<typeof useSheetInset>[] = [];
		function Probe() {
			seen.push(useSheetInset(4));
			return null;
		}
		render(
			<OverlayShell presentation="right" open Scrim={Pressable}>
				<Probe />
			</OverlayShell>
		);
		// `py-4` would be 20 on Spacious; the inset style stands in for it, so it must be 20 too.
		expect(seen.at(-1)).toEqual({ paddingTop: 20 + 20, paddingBottom: 34 + 20, paddingRight: 12 });
	} finally {
		mockSpacingUnit = 4;
	}
});

it.each(['left', 'right', 'page'] as const)(
	'owes no top inset for a %s panel under a host surface that pads the status bar',
	(presentation) => {
		const seen: { top: number; inset: ReturnType<typeof useSheetInset> }[] = [];
		function Probe() {
			seen.push({ top: useOverlay().insetTop, inset: useSheetInset(4) });
			return null;
		}
		render(
			<EdgeSurface edges={['top']}>
				<OverlayShell presentation={presentation} open Scrim={Pressable}>
					<Probe />
				</OverlayShell>
			</EdgeSurface>
		);
		// The host padded the status bar once (`useEdgeInsets`); the panel keeps only its own 16.
		expect(seen.at(-1)?.top).toBe(0);
		expect(seen.at(-1)?.inset).toMatchObject({ paddingTop: 16, paddingBottom: 34 + 16 });
	}
);

it('caps the native sheet on the wrappers, so its panel only fills them', () => {
	expect(OVERLAY_PANEL.bottom).toContain('max-h-full');
	expect(OVERLAY_PANEL.bottom).not.toContain('max-h-[92%]');
});

it('keeps anchored native content full-bleed and reachable without keyboard or inset layout', () => {
	render(
		<OverlayShell presentation="anchored" open Scrim={Pressable} testID="a">
			<Probe />
		</OverlayShell>
	);
	expect(mockViews[0].style).toBe(StyleSheet.absoluteFill);
	expect(mockViews[0].pointerEvents).toBe('box-none');
	expect(mockViews.some((p) => 'behavior' in p)).toBe(false);
	expect(mockScrimProps.at(-1)).toMatchObject({
		style: StyleSheet.absoluteFill,
		accessible: false,
		importantForAccessibility: 'no',
		accessibilityElementsHidden: true,
	});
	expect(mockScrimProps.at(-1)?.className).toBeUndefined();
	const layer = mockAnimatedViews.at(-1)!;
	expect(StyleSheet.flatten(layer.style)).toMatchObject(StyleSheet.absoluteFill);
	expect(layer.pointerEvents).toBe('box-none');
	// The entrance is an animated style, not `entering` (#3707).
	expect(layer.entering).toBeUndefined();
	expect(layer.exiting).toBe(OVERLAY_MOTION.anchored.exiting);
	expect(screen.getByTestId('probe')).toHaveAttribute('data-defer', 'false');
});

/** The panel's style on its first render, and once its entrance has run. */
function enterStyles(presentation: OverlayPresentation) {
	const shell = () => (
		<OverlayShell presentation={presentation} open Scrim={Pressable}>
			<View />
		</OverlayShell>
	);
	const { rerender } = render(shell());
	const first = StyleSheet.flatten(mockAnimatedViews[0].style)!;
	rerender(shell());
	return { first, last: StyleSheet.flatten(mockAnimatedViews.at(-1)!.style)! };
}

it('fades anchored native content in with an animated style that rests at full opacity', () => {
	const { first, last } = enterStyles('anchored');
	expect(first.opacity).toBe(0);
	expect(last.opacity).toBe(1);
	expect(last.transform).toBeUndefined();
	expect(startedTimings).toContainEqual(
		expect.objectContaining({
			toValue: 1,
			config: { duration: POPOVER_FADE, easing: EASE, reduceMotion: 'system' },
		})
	);
});

it.each([
	['center', undefined, 0],
	['left', 'translateX', -1024],
	['right', 'translateX', 1024],
	['page', 'translateX', 1024],
	['bottom', 'translateY', 768],
] as const)('brings the native %s panel to rest', (presentation, axis, from) => {
	const { first, last } = enterStyles(presentation);
	if (!axis) {
		expect(first.opacity).toBe(from);
		expect(last.opacity).toBe(1);
		return;
	}
	expect(first.transform).toEqual([{ [axis]: from }]);
	// `closeTo`: the left panel rests at -0.
	expect(last.transform).toEqual([{ [axis]: expect.closeTo(0) }]);
});

it('closes a sheet on the hardware back and the accessibility escape when it owns its dismiss', () => {
	const { BackHandler } = jest.requireActual<typeof import('react-native')>('react-native');
	const remove = jest.fn();
	const add = jest.spyOn(BackHandler, 'addEventListener').mockReturnValue({ remove });
	const onDismiss = jest.fn();
	const { unmount } = render(
		<OverlayShell presentation="bottom" open Scrim={Pressable} onDismiss={onDismiss} testID="s">
			<View testID="panel" />
		</OverlayShell>
	);
	expect(add).toHaveBeenCalledWith('hardwareBackPress', expect.any(Function));
	expect((add.mock.calls.at(-1)?.[1] as () => boolean)()).toBe(true);
	expect(onDismiss).toHaveBeenCalledTimes(1);
	unmount();
	expect(remove).toHaveBeenCalled();
	add.mockClear();
	render(
		<OverlayShell presentation="bottom" open Scrim={Pressable} testID="t">
			<View testID="panel" />
		</OverlayShell>
	);
	expect(add).not.toHaveBeenCalled();
	add.mockRestore();
});

it('paints the insets in card colour and fills its wrappers for a fill shell', () => {
	render(
		<OverlayShell presentation="center" open fill Scrim={Pressable}>
			<View />
		</OverlayShell>
	);
	expect(mockScrimProps.at(-1)?.className).toBe('bg-card');
	expect(mockScrimProps.at(-1)?.className).not.toContain('bg-scrim');
	expect(mockScrimProps.at(-1)?.style).toBe(StyleSheet.absoluteFill);
	expect(mockViews[0].className?.split(' ')).toEqual(
		expect.arrayContaining(['items-stretch', 'justify-start', 'p-0'])
	);
	expect(StyleSheet.flatten(mockViews[0].style)).toMatchObject({
		paddingTop: 20,
		paddingBottom: 34,
		paddingLeft: 12,
		paddingRight: 12,
	});
	const keyboard = mockViews.find((props) => 'behavior' in props);
	expect(keyboard?.className?.split(' ')).toEqual(expect.arrayContaining(['h-full', 'w-full']));
	expect(mockAnimatedViews.at(-1)?.className?.split(' ')).toEqual(
		expect.arrayContaining(['h-full', 'w-full'])
	);
});

it('keeps the scrim colour for a non-fill centre shell', () => {
	render(
		<OverlayShell presentation="center" open Scrim={Pressable}>
			<View />
		</OverlayShell>
	);
	expect(mockScrimProps.at(-1)?.className).toBe('bg-scrim');
});

it.each([true, false, undefined])('exposes the native fill decision for fill=%s', (fill) => {
	const seen: unknown[] = [];
	function FillProbe() {
		seen.push(useOverlay());
		return null;
	}
	render(
		<OverlayShell presentation="center" open fill={fill} Scrim={Pressable}>
			<FillProbe />
		</OverlayShell>
	);
	expect(seen.at(-1)).toMatchObject({ fill: fill === true });
});

// #4374: the default gives the first tap to the open keyboard, and the option never acts.
it('lets the first tap on a phone sheet list act while the keyboard is open', () => {
	render(
		<DeviceScope phone>
			<AnchoredOverlay
				anchor={{ Portal: React.Fragment, Scrim: Pressable, Content: View }}
				open
				onOpenChange={jest.fn()}
				size="w-72"
				list="menu"
				content={{ children: <View testID="option" /> }}
			/>
		</DeviceScope>
	);
	expect(mockScrollProps.at(-1)?.keyboardShouldPersistTaps).toBe('handled');
});
