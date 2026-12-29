import * as React from 'react';
import {
	AccessibilityInfo,
	BackHandler,
	findNodeHandle,
	type GestureResponderEvent,
	type LayoutChangeEvent,
	Platform,
	ScrollView,
	type StyleProp,
	StyleSheet,
	useWindowDimensions,
	View,
	type ViewInstance,
	type ViewStyle,
} from 'react-native';

import Animated, {
	FadeOut,
	ReduceMotion,
	SlideOutDown,
	SlideOutLeft,
	SlideOutRight,
	useAnimatedStyle,
	useSharedValue,
	withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useEdgeInsets, useTitleBarStrip } from '../../edge-surface';
import { useSpacingUnit } from '../use-spacing-unit';
import { KeyboardAvoidingView, useKeyboardState } from '../../keyboard-controller';
import { TextClassContext } from '../../text/context';
import { useIsPhone } from '../device';
import {
	capNativePanel,
	getNativeListFrame,
	getPhoneSheetMaxHeight,
	NATIVE_LIST_MAX_HEIGHT,
	usePhoneSheetMetrics,
} from '../native-popover-sizing';
import {
	EASE,
	EASE_EXIT,
	OVERLAY_FADE,
	PANEL_SLIDE,
	PANEL_SLIDE_OUT,
	POPOVER_FADE,
	SHEET_RISE,
} from '../motion';
import { SheetFocusScope } from './sheet-focus-scope';
import { type TriggerFit, useTriggerFit } from './trigger-width';
import { cn } from '../utils';

export { TriggerWidthScope, useTriggerLayout, type TriggerFit } from './trigger-width';
/** The shell's platform verdict; consumers branch on this, never on `Platform` themselves. */
export const isWeb = Platform.OS === 'web';
/**
 * Web: a closing overlay stays mounted until its exit has played. Radix keeps the portal,
 * the scrim and the panel until the scrim's animation ends, but only while the caller goes
 * on rendering them, and only if the portal can see the scrim: its presence check reads the
 * animation off the node its child hands back, so the shell passes its `ref` on to the
 * scrim. Native's primitives unmount at once and Reanimated plays the exit on the way out.
 */
export const OVERLAY_EXIT_MOUNTED = isWeb;
/**
 * Native: a panel never claims the touch responder. The @rn-primitives native `Content`s
 * (dialog `dist/dialog.js` ~173, and popover's and select's) set
 * `onStartShouldSetResponder={() => true}` on the panel, which on RN 0.88 (new architecture)
 * starves a ScrollView inside it: a long dialog body did not scroll at all on iOS. The shell's
 * scrim is the panel's sibling, never its ancestor, so declining loses nothing. Spread it before
 * a caller's props, so a caller can still claim.
 */
export const CONTENT_LETS_CHILDREN_SCROLL = isWeb
	? null
	: { onStartShouldSetResponder: () => false };
// Only the native shell has a keyboard wrapper; web never reads the keyboard's state.
const useKeyboardVisible = isWeb ? () => false : () => useKeyboardState((state) => state.isVisible);
export type OverlayPresentation = 'center' | 'left' | 'right' | 'bottom' | 'page' | 'anchored';
export type OverlayScrimProps = {
	ref?: React.Ref<never>;
	children?: React.ReactNode;
	className?: string;
	style?: StyleProp<ViewStyle>;
	testID?: string;
	focusable?: boolean;
	accessible?: boolean;
	importantForAccessibility?: 'auto' | 'yes' | 'no' | 'no-hide-descendants';
	accessibilityElementsHidden?: boolean;
	/** Native: a blocking scrim takes no touches (see `OverlayShellProps.blocking`). */
	pointerEvents?: 'auto' | 'none';
	onPress?: (event: GestureResponderEvent) => void;
	onPressIn?: (event: GestureResponderEvent) => void;
};
export type OverlayScrimComponent = React.ComponentType<OverlayScrimProps>;
export type OverlayShellProps = {
	/** Web: handed to the scrim, so the portal above can wait for its exit (see `OVERLAY_EXIT_MOUNTED`). */
	ref?: React.Ref<never>;
	presentation: OverlayPresentation;
	open: boolean;
	Scrim: OverlayScrimComponent;
	/**
	 * A sheet's own dismiss, for a panel that mounts no primitive `Content`: on web the
	 * popover-family `Overlay` is a bare Pressable, so a press on the backdrop itself (not
	 * one bubbling up from the panel) calls it; on native the hardware back and the
	 * accessibility escape call it, the jobs `Content` would have done. Radix dialog
	 * overlays and every native `Overlay` already dismiss on a press: leave it unset there.
	 */
	onDismiss?: () => void;
	/**
	 * Web, anchored: the dismiss for a press outside a non-modal panel. The scrim becomes a
	 * transparent full-screen layer behind the panel that takes the press, so it closes the
	 * panel and reaches nothing underneath (monorepo#2313: closing the footer tax popover
	 * pressed the product tile under the tap). Native's anchored `Overlay` is full-screen
	 * already. Radix still closes on a mouse pointer-down, and the browser drops the click
	 * whose target went with the layer; a touch it leaves to the click, which lands here.
	 */
	onOutsidePress?: () => void;
	/**
	 * A confirmation: the scrim takes no touches on native; on web the panel sits inside the
	 * scrim, so it keeps taking clicks.
	 */
	blocking?: boolean;
	pinned?: boolean;
	/** Rendered where its caller is (a route dialog), not portalled: laid out under the caller's surfaces. */
	inline?: boolean;
	/**
	 * Native: a full-size panel IS the screen. The scrim takes the card colour so the inset
	 * bands read as the card, and the keyboard and motion wrappers fill the shell. Web ignores it.
	 */
	fill?: boolean;
	testID?: string;
	children: React.ReactNode;
};
export type OverlayContextValue = {
	/** The shell's decision, so a panel can take its full-size geometry without reading the platform itself. */
	fill: boolean;
	presentation: OverlayPresentation;
	open: boolean;
	deferAutoFocus: boolean;
	onPanelNode: (node: HTMLElement | null) => void;
	/** Native: the status-bar inset a full-height panel pads itself (0 under a surface that pads it). */
	insetTop: number;
};
const OverlayContext = React.createContext<OverlayContextValue | undefined>(undefined);
export function useOverlay(): OverlayContextValue {
	const context = React.useContext(OverlayContext);
	if (!context) throw new Error('useOverlay must be used within an OverlayShell');
	return context;
}
export function useOverlayPresentation(): OverlayPresentation | undefined {
	return React.useContext(OverlayContext)?.presentation;
}
/**
 * Inside the overlay, a searched list's native frame (`AnchoredOverlay`'s `searched`): an explicit
 * height for its rows, room for one (an empty state's) when there are none, capped by the sheet's
 * metrics on a sheet and by the anchored panel elsewhere. Undefined on web, where the list sizes by flex.
 */
export function useOverlayListFrame(rowCount: number, estimatedRowSize: number) {
	const presentation = useOverlayPresentation();
	const { listMaxHeight } = usePhoneSheetMetrics();
	const maxHeight = presentation === 'bottom' ? listMaxHeight : NATIVE_LIST_MAX_HEIGHT;
	return getNativeListFrame(rowCount, estimatedRowSize, maxHeight);
}
type PanelInset = Partial<
	Record<'paddingTop' | 'paddingBottom' | 'paddingLeft' | 'paddingRight', number>
>;
/**
 * The safe-area insets a native panel that touches the screen's edges pads inside its own card:
 * the shell leaves those strips unpadded so the scrim never shows as a band beside the panel.
 * A phone sheet pads the bottom (owner, 2026-10-13); a side panel and the phone page pad the top
 * and bottom and the side edges they touch (owner, iPad landscape, 2026-11-08: grey bands above
 * and below the cart-settings panel). `units` is the panel's own top and bottom padding on top of
 * the inset, in spacing units, so it follows Compact/Regular/Spacious the way the `py-4` class it
 * stands in for does (a style wins over the class). A panel that renders the shell itself (the
 * alert) is outside the shell's context and names its presentation.
 */
export function useSheetInset(
	units: number,
	presentation?: OverlayPresentation
): PanelInset | undefined {
	const insets = useSafeAreaInsets();
	const padding = units * useSpacingUnit();
	const context = React.useContext(OverlayContext);
	const current = presentation ?? context?.presentation;
	if (isWeb) return undefined;
	if (current === 'bottom') return { paddingBottom: insets.bottom + padding };
	if (current !== 'left' && current !== 'right' && current !== 'page') return undefined;
	const ends = {
		paddingTop: (context?.insetTop ?? insets.top) + padding,
		paddingBottom: insets.bottom + padding,
	};
	if (current === 'left') return { ...ends, paddingLeft: insets.left };
	if (current === 'right') return { ...ends, paddingRight: insets.right };
	return { ...ends, paddingLeft: insets.left, paddingRight: insets.right };
}
/**
 * Every sheet's height cap, 92% of the screen (c3b4cabca): on web the Radix wrapper's and the
 * panel's, natively the keyboard wrapper's. A searched list's sheet stops lower (`searched`).
 */
const SHEET_CAP = {
	box: 'max-h-[92%]',
	radixWrapper: '[&>[role=dialog]:not([data-sheet])]:max-h-[92%]',
} as const;
/**
 * Web: Radix mounts an auto-sized `role="dialog"` wrapper between the scrim and the panel.
 * The panel's `h-full` / `max-h-full` must resolve against the scrim, which the wrapper
 * used to be flattened out of (`display: contents`). But a `display: contents` wrapper
 * under the scrim kills native HTML5 drag for everything inside it (Chromium: no
 * `dragstart` for any descendant — the column reorder in every settings panel,
 * 2026-10-12), so the wrapper is a real box: a row flex box, stretched on the scrim's
 * cross axis and capped at the scrim, whose one child is stretched to its height, so the
 * panel's percentages resolve against the wrapper and the wrapper's against the scrim.
 * The bottom cap lives here, not on the panel: a percentage cap on the panel would be a
 * share of the wrapper's own content height and cut a short sheet.
 * A panel that asks for the whole scrim (`h-full` at the centre, `w-full` on a side — the
 * legacy checkout modal, a `size="full"` dialog) gets a wrapper that fills it too (`:has`),
 * which is what the flattening used to give it; the wrapper still never exceeds the panel's
 * box, so the scrim outside the panel keeps taking the outside press.
 * The phone sheet mounts no wrapper (its own panel is the `role="dialog"`) and is marked out.
 * Full literals: the class scanner cannot see a composed string.
 */
const WRAPPER_FILLS_WITH_PANEL =
	'[&>[role=dialog]:not([data-sheet]):has(>.h-full)]:h-full [&>[role=dialog]:not([data-sheet]):has(>.w-full)]:w-full';
export const SCRIM_WRAPPER: Record<OverlayPresentation, string> = {
	anchored: '',
	center: `[&>[role=dialog]:not([data-sheet])]:flex [&>[role=dialog]:not([data-sheet])]:max-h-full [&>[role=dialog]:not([data-sheet])]:max-w-full ${WRAPPER_FILLS_WITH_PANEL}`,
	left: `[&>[role=dialog]:not([data-sheet])]:flex [&>[role=dialog]:not([data-sheet])]:max-h-full [&>[role=dialog]:not([data-sheet])]:max-w-full ${WRAPPER_FILLS_WITH_PANEL}`,
	right: `[&>[role=dialog]:not([data-sheet])]:flex [&>[role=dialog]:not([data-sheet])]:max-h-full [&>[role=dialog]:not([data-sheet])]:max-w-full ${WRAPPER_FILLS_WITH_PANEL}`,
	page: `[&>[role=dialog]:not([data-sheet])]:flex [&>[role=dialog]:not([data-sheet])]:max-h-full [&>[role=dialog]:not([data-sheet])]:max-w-full [&>[role=dialog]:not([data-sheet])]:w-full ${WRAPPER_FILLS_WITH_PANEL}`,
	bottom: `[&>[role=dialog]:not([data-sheet])]:flex ${SHEET_CAP.radixWrapper} [&>[role=dialog]:not([data-sheet])]:max-w-full ${WRAPPER_FILLS_WITH_PANEL}`,
};
const SHEET_MARK = { dataSet: { sheet: '' } } as object;
/** Web: marks a scrim or panel whose Radix wrapper must wait for its exit (`overlay-hold` in global.css). */
export const EXIT_MARK = { dataSet: { exit: '' } } as object;
// `auto`: under a Radix modal dialog the body has `pointer-events: none`, which the layer would inherit.
const OUTSIDE_PRESS_LAYER: StyleProp<ViewStyle> = [
	StyleSheet.absoluteFill,
	{ pointerEvents: 'auto' },
];
export const OVERLAY_PANEL = {
	anchored: 'bg-card border-border rounded-lg border p-2',
	// `max-w-full`: the phone sheet is the phone's width, whatever cap an anchored caller set
	// (`max-w-80` on the variations popover left a 280 dp sheet, Pixel 2026-10-06).
	// Native caps the sheet on the shell's wrappers (a percentage on the panel resolved against
	// its own content); web has no such wrapper for a `[data-sheet]`, so the panel keeps the cap.
	bottom: `bg-card border-border w-full max-w-full ${isWeb ? SHEET_CAP.box : 'max-h-full'} rounded-t-2xl border-t p-2`,
};
export const OVERLAY_MOTION: Record<
	OverlayPresentation,
	{
		enter: string;
		exit: string;
		exiting: NonNullable<React.ComponentProps<typeof Animated.View>['exiting']>;
	}
> = {
	anchored: {
		enter: 'web:animate-pop-in',
		exit: 'web:animate-pop-out',
		exiting: FadeOut.duration(POPOVER_FADE).easing(EASE),
	},
	center: {
		enter: 'web:animate-dialog-in',
		exit: 'web:animate-dialog-out',
		exiting: FadeOut.duration(OVERLAY_FADE).easing(EASE),
	},
	left: {
		enter: 'web:animate-panel-in-left',
		exit: 'web:animate-panel-out-left',
		exiting: SlideOutLeft.duration(PANEL_SLIDE_OUT).easing(EASE_EXIT),
	},
	right: {
		enter: 'web:animate-panel-in-right',
		exit: 'web:animate-panel-out-right',
		exiting: SlideOutRight.duration(PANEL_SLIDE_OUT).easing(EASE_EXIT),
	},
	bottom: {
		enter: 'web:animate-sheet-in',
		exit: 'web:animate-sheet-out',
		exiting: SlideOutDown.duration(PANEL_SLIDE_OUT).easing(EASE_EXIT),
	},
	page: {
		enter: 'web:animate-panel-in-right',
		exit: 'web:animate-panel-out-right',
		exiting: SlideOutRight.duration(PANEL_SLIDE_OUT).easing(EASE_EXIT),
	},
};
/** Native: how long each presentation takes to enter, played by an animated style (#3678, #3707). */
const PANEL_ENTER_DURATION: Record<OverlayPresentation, number> = {
	anchored: POPOVER_FADE,
	center: OVERLAY_FADE,
	left: PANEL_SLIDE,
	right: PANEL_SLIDE,
	page: PANEL_SLIDE,
	bottom: SHEET_RISE,
};
/** Native: 0 at mount, then to 1 over `duration`; the caller's animated style turns it into the entrance. */
function useEnterProgress(duration: number) {
	const enter = useSharedValue(0);
	// An effect because the entrance starts when the view mounts, with no event to start it from.
	React.useEffect(() => {
		if (isWeb) return;
		enter.value = withTiming(1, {
			duration,
			easing: EASE,
			reduceMotion: ReduceMotion.System,
		});
	}, [enter, duration]);
	return enter;
}
/**
 * Native: the full-bleed layer an anchored panel or a tooltip fades in and out on. No `entering`,
 * for the reason at the shell's panel below (#3678, #3707). Mount it inside the portal, whose
 * children mount on open: anywhere higher, the fade plays once, unseen, when the screen loads.
 */
export function AnchoredLayer({
	onAccessibilityEscape,
	children,
}: {
	onAccessibilityEscape?: () => void;
	children: React.ReactNode;
}) {
	const enter = useEnterProgress(PANEL_ENTER_DURATION.anchored);
	const enterStyle = useAnimatedStyle(() => ({ opacity: enter.value }));
	return (
		<Animated.View
			style={[StyleSheet.absoluteFill, enterStyle]}
			pointerEvents="box-none"
			onAccessibilityEscape={onAccessibilityEscape}
			exiting={OVERLAY_MOTION.anchored.exiting}
		>
			{children}
		</Animated.View>
	);
}
/**
 * The phone sheet's panel for an overlay that mounts no primitive `Content` (the popover
 * family under the phone width): the drawn sheet skin, the rise from `open`, the caller's
 * classes first so the sheet's geometry wins, and the node handed to the shell so it can
 * focus the first field once the rise settles.
 */
export function OverlaySheetPanel({
	className,
	style,
	testID,
	children,
}: {
	className?: string;
	style?: StyleProp<ViewStyle>;
	testID?: string;
	children: React.ReactNode;
}) {
	const { open, onPanelNode } = useOverlay();
	const inset = useSheetInset(2);
	const setNode = React.useCallback(
		(panel: ViewInstance | null) => {
			onPanelNode(panel as unknown as HTMLElement | null);
			// Native: the primitive Content moved accessibility focus into itself on open; the sheet does the same.
			if (isWeb || !panel) return;
			const tag = findNodeHandle(panel);
			if (tag) AccessibilityInfo.setAccessibilityFocus(tag);
		},
		[onPanelNode]
	);
	return (
		<SheetFocusScope>
			<View
				ref={setNode}
				role="dialog"
				aria-modal
				// The shell's scrim sizes its Radix `role="dialog"` wrapper as the panel's box
				// (`SCRIM_WRAPPER`); this panel IS the box, so it marks itself out of that rule.
				{...SHEET_MARK}
				// Focusable itself, for a sheet with nothing tabbable inside (the settle fallback).
				tabIndex={-1}
				testID={testID}
				className={cn(
					className,
					OVERLAY_PANEL.bottom,
					open ? OVERLAY_MOTION.bottom.enter : OVERLAY_MOTION.bottom.exit,
					'z-50'
				)}
				// One flat object: the scope's Slot spreads the style it is handed, and an RN array
				// spread that way becomes `{0, 1}`, which the DOM refuses and the page goes blank.
				style={StyleSheet.flatten([inset, style])}
			>
				{children}
			</View>
		</SheetFocusScope>
	);
}
const TOP = ['top'] as const;
const STRIP = ['strip'] as const;

const align: Record<OverlayPresentation, string> = {
	anchored: '',
	center: 'items-center justify-center p-2',
	right: 'flex-row justify-end items-stretch p-0',
	left: 'flex-row justify-start items-stretch p-0',
	bottom: 'flex-col justify-end items-stretch p-0',
	page: 'flex-row items-stretch justify-start p-0',
};
const TEXT_FIELD =
	'input:not([disabled]):not([type="hidden"]),textarea:not([disabled]),select:not([disabled])';
const TABBABLE = `a[href],button:not([disabled]),${TEXT_FIELD},[tabindex]:not([tabindex="-1"])`;
/** The open sheets that own their dismiss, oldest first; the last one owns the keys. */
const keyOwners: object[] = [];
/**
 * Web only, side panels and the sheets that own their dismiss. Radix focuses the first tabbable the moment the content
 * mounts, while `slide-in-from-*` still has the panel translated a full width off-screen.
 * The browser then scrolls the nearest scrollable ancestor (in the POS that is a
 * react-native-screens wrapper) to reveal the focused element, and the whole screen
 * lurches sideways as the animation brings the panel back. So: cancel the mount-time
 * autofocus and focus the first field — without scrolling — once the animation ends.
 *
 * Takes the node as STATE, not a ref: a trigger-opened dialog's content mounts one
 * render after `open` flips (Radix Presence), so a ref is still null when an effect
 * keyed on `open` runs, and that effect would never re-run.
 */
export function OverlayShell(props: OverlayShellProps): React.JSX.Element {
	const {
		ref,
		presentation,
		open,
		Scrim,
		onDismiss,
		onOutsidePress,
		blocking,
		pinned,
		fill = false,
		inline = false,
		testID,
		children,
	} = props;
	const insets = useSafeAreaInsets();
	// The top through the edge surfaces: a modal that is a screen's root view under the POS
	// upgrade notice, which pads the status bar itself, pads none again.
	const { paddingTop = 0 } = useEdgeInsets(TOP);
	// The desktop title bar stays a thing apart, above every overlay: the scrim starts under it. A
	// portalled shell is laid out from the window's top; an inline one (a route dialog inside the POS
	// ground) from its caller's, so only the strip its surfaces still owe.
	const { height: stripHeight } = useTitleBarStrip();
	const { paddingTop: owedStrip = 0 } = useEdgeInsets(STRIP);
	const stripTop = inline ? owedStrip : stripHeight;
	const keyboardVisible = useKeyboardVisible();
	const { width: windowWidth, height: windowHeight } = useWindowDimensions();
	// Fixed at mount, so the entrance plays once, as `entering` did.
	const [enterDuration] = React.useState(() => PANEL_ENTER_DURATION[presentation]);
	const enter = useEnterProgress(enterDuration);
	const enterStyle = useAnimatedStyle(() => {
		const rest = 1 - enter.value;
		if (presentation === 'center') return { opacity: enter.value };
		if (presentation === 'bottom') return { transform: [{ translateY: rest * windowHeight }] };
		const from = presentation === 'left' ? -windowWidth : windowWidth;
		return { transform: [{ translateX: rest * from }] };
	});
	const [node, onPanelNode] = React.useState<HTMLElement | null>(null);
	const fullHeight = presentation === 'left' || presentation === 'right' || presentation === 'page';
	const deferAutoFocus = isWeb && fullHeight;
	const ownsDismiss = Boolean(onDismiss);
	const onDismissRef = React.useRef(onDismiss);
	React.useEffect(() => {
		onDismissRef.current = onDismiss;
	});
	// Web: a Radix trigger opens on pointer-down, so a phone sheet's scrim mounts under the finger
	// and takes that tap's click. Only a press that began on the scrim dismisses (roadmap#505).
	const pressedIn = React.useRef(false);
	const onScrimPressIn = React.useCallback(() => {
		pressedIn.current = true;
	}, []);
	const onScrimPress = React.useCallback(
		(event?: GestureResponderEvent) => {
			const began = pressedIn.current;
			pressedIn.current = false;
			if (!began) return;
			// On web the scrim is the panel's ancestor, so a press inside the panel bubbles
			// here too; only the backdrop itself dismisses.
			if (event?.target && event.currentTarget && event.target !== event.currentTarget) return;
			(onDismiss ?? onOutsidePress)?.();
		},
		[onDismiss, onOutsidePress]
	);
	React.useEffect(() => {
		if (!open || !ownsDismiss) return;
		if (isWeb) {
			// A sheet without primitive Content has no Radix dismissable layer or focus scope:
			// Escape is ours, and Tab stays inside the modal sheet, wrapping at either end.
			// Every open sheet listens on the document, so only the newest one (a sheet opened
			// from a sheet sits above it) acts; native's BackHandler already serves its newest
			// subscriber first.
			const owner = {};
			keyOwners.push(owner);
			let handled: Event | null = null;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const onKey = (event: KeyboardEvent) => {
				if (keyOwners[keyOwners.length - 1] !== owner) return;
				if (event.key === 'Escape') {
					handled = event;
					onDismissRef.current?.();
					return;
				}
				if (event.key !== 'Tab' || !node) return;
				const tabbables = Array.from(node.querySelectorAll<HTMLElement>(TABBABLE));
				const first = tabbables[0];
				const last = tabbables[tabbables.length - 1];
				const active = document.activeElement;
				const inside = active instanceof Node && node.contains(active);
				if (!first) {
					event.preventDefault();
					node.focus({ preventScroll: true });
				} else if (event.shiftKey && (active === first || !inside)) {
					event.preventDefault();
					last.focus();
				} else if (!event.shiftKey && (active === last || !inside)) {
					event.preventDefault();
					first.focus();
				}
			};
			document.addEventListener('keydown', onKey);
			// RN-web's TextInput stops every keydown, so the listener above never hears Escape
			// struck in a sheet's search field. Catch it on the way down instead, and defer, so the
			// field's own handlers and the bubble path still go first: a key the bubble path took
			// is not taken twice, and a field that prevents Escape keeps its sheet open.
			const onEscapeInField = (event: KeyboardEvent) => {
				if (event.key !== 'Escape' || keyOwners[keyOwners.length - 1] !== owner || !node) return;
				const target = event.target;
				if (!(target instanceof Element) || !node.contains(target) || !target.matches(TEXT_FIELD)) {
					return;
				}
				timer = setTimeout(() => {
					if (handled !== event && !event.defaultPrevented) onDismissRef.current?.();
				}, 0);
			};
			document.addEventListener('keydown', onEscapeInField, true);
			return () => {
				keyOwners.splice(keyOwners.indexOf(owner), 1);
				document.removeEventListener('keydown', onKey);
				document.removeEventListener('keydown', onEscapeInField, true);
				clearTimeout(timer);
			};
		}
		const back = BackHandler.addEventListener('hardwareBackPress', () => {
			onDismissRef.current?.();
			return true;
		});
		return () => back.remove();
	}, [open, ownsDismiss, node]);
	// The external animation event (or reduced-motion timer) determines when focus is safe.
	React.useEffect(() => {
		// Side panels, and a sheet that owns its dismiss (no primitive Content to focus it).
		const ownsSheet = presentation === 'bottom' && ownsDismiss;
		if (!isWeb || !open || !node || !(fullHeight || ownsSheet)) return;
		// The primitive Content returned focus to the trigger on close; a sheet that owns its
		// dismiss remembers the opener and hands focus back when it closes or unmounts.
		const opener = ownsSheet ? (document.activeElement as HTMLElement | null) : null;
		let done = false;
		const focusFirst = () => {
			if (done) return;
			done = true;
			if (node.contains(document.activeElement)) return;
			const target =
				node.querySelector<HTMLElement>(TEXT_FIELD) ??
				node.querySelector<HTMLElement>(TABBABLE) ??
				node;
			target.focus({ preventScroll: true });
		};
		const onAnimationEnd = (event: AnimationEvent) => {
			if (event.target === node) focusFirst();
		};
		node.addEventListener('animationend', onAnimationEnd);
		// Reduced-motion or a missing keyframe never fires animationend; the timer covers it.
		const timer = setTimeout(focusFirst, PANEL_SLIDE + 50);
		return () => {
			done = true;
			clearTimeout(timer);
			node.removeEventListener('animationend', onAnimationEnd);
			const active = document.activeElement;
			if (
				opener &&
				opener !== document.body &&
				(!active || active === document.body || node.contains(active))
			) {
				opener.focus({ preventScroll: true });
			}
		};
	}, [node, open, presentation, fullHeight, ownsDismiss]);
	const context = {
		presentation,
		open,
		deferAutoFocus,
		onPanelNode,
		fill: !isWeb && fill,
		insetTop: paddingTop,
	};
	if (presentation === 'anchored') {
		/**
		 * The primitive positions the panel; the shell supplies only the plumbing the
		 * popover family used to carry each on its own. On web that is nothing: the
		 * primitive's `Overlay` is a passthrough and Radix Popper places the content,
		 * unless `onOutsidePress` makes it the full-screen layer that takes an outside press.
		 *
		 * Native: full-bleed + box-none. Unsized, the wrapper measures width×0 — its
		 * absolutely-positioned child still DRAWS (RN doesn't clip), but Android
		 * accessibility intersects every node's bounds with its ancestors', so the entire
		 * popover subtree is pruned from the a11y tree: invisible to TalkBack and to
		 * testID-driven E2E while looking perfect on screen (monorepo#1614; proven via
		 * `dumpsys activity top` showing the wrapper at 0,0-2560,0). box-none keeps
		 * outside-taps falling through to the Overlay's dismiss. Fixed in monorepo#1623
		 * for popover, hover-card, select, select-multi, combobox, tree-combobox and the
		 * dropdown menu; those ledger lines now point here.
		 */
		return (
			<OverlayContext.Provider value={context}>
				{isWeb ? (
					<Scrim
						focusable={false}
						style={onOutsidePress ? OUTSIDE_PRESS_LAYER : undefined}
						onPress={onDismiss || onOutsidePress ? onScrimPress : undefined}
						onPressIn={onDismiss || onOutsidePress ? onScrimPressIn : undefined}
						testID={testID ? `${testID}-scrim` : 'overlay-scrim'}
					>
						{children}
					</Scrim>
				) : (
					<View style={StyleSheet.absoluteFill} pointerEvents="box-none">
						<Scrim
							style={StyleSheet.absoluteFill}
							accessible={false}
							importantForAccessibility="no"
							accessibilityElementsHidden
							testID={testID ? `${testID}-scrim` : 'overlay-scrim'}
						/>
						<AnchoredLayer onAccessibilityEscape={onDismiss}>{children}</AnchoredLayer>
					</View>
				)}
			</OverlayContext.Provider>
		);
	}
	/**
	 * `collapsable={false}` below is load-bearing on Android/Fabric, not a style choice.
	 * This scrim is the screen's root view. Until its background lands it is layout-only,
	 * so Fabric flattens it away and mounts its child straight into RNSScreenContentWrapper;
	 * the commit that gives it a background un-flattens it, and Fabric then re-parents that
	 * child into the newly created view. A re-parent inside a screen that react-native-screens
	 * has put into a removal transition is fatal: `Screen.startRemovalTransition()` calls
	 * `startViewTransition()` on every descendant, so Android leaves `mParent` set on
	 * `removeView` and the follow-up insert throws "View already has a parent"
	 * (software-mansion/react-native-screens#3249). The POS checkout -> receipt
	 * `router.replace` hits exactly that window. Pinning the view means there is no
	 * re-parent to defeat.
	 */
	const shell = isWeb ? (
		<Scrim
			ref={ref}
			{...EXIT_MARK}
			className={cn(
				'bg-scrim absolute top-0 right-0 bottom-0 left-0 flex',
				align[presentation],
				// A leaving overlay takes no presses: the next tap goes to what is under it. An open one
				// takes them even over a modal Radix dialog, which sets `pointer-events: none` on the body.
				open
					? 'web:animate-overlay-in pointer-events-auto'
					: 'web:animate-overlay-out pointer-events-none',
				// Radix inserts an auto-height [role=dialog] wrapper; give it the panel's box on every
				// presentation so h-full / max-h-full / max-w-full resolve (see SCRIM_WRAPPER — never
				// `display: contents`, which kills native drag inside the panel).
				SCRIM_WRAPPER[presentation]
			)}
			// The scrim is a Pressable, so RN-web would give it tabIndex=0 and the click that
			// opened the dialog can land on it and focus it. A focus during a side panel's
			// enter animation scrolls the nearest scrollable ancestor (see focusAfterSlideIn).
			focusable={false}
			style={stripTop > 0 ? { top: stripTop } : undefined}
			onPress={onDismiss ? onScrimPress : undefined}
			onPressIn={onDismiss ? onScrimPressIn : undefined}
			testID={testID ? `${testID}-scrim` : 'overlay-scrim'}
		>
			{children}
		</Scrim>
	) : (
		<View
			collapsable={pinned ? false : undefined}
			style={[
				StyleSheet.absoluteFill,
				// A sheet carries its own bottom inset, a full-height panel all of its own
				// (`useSheetInset`): its card runs under the bars, so no scrim band shows beside it.
				fullHeight
					? { paddingTop: 0, paddingBottom: 0, paddingLeft: 0, paddingRight: 0 }
					: {
							paddingTop,
							paddingBottom: presentation === 'bottom' ? 0 : insets.bottom,
							paddingLeft: insets.left,
							paddingRight: insets.right,
						},
			]}
			className={cn(
				'flex bg-transparent',
				align[presentation],
				fill && 'items-stretch justify-start p-0'
			)}
		>
			<Scrim
				style={StyleSheet.absoluteFill}
				className={fill ? 'bg-card' : 'bg-scrim'}
				accessible={false}
				importantForAccessibility="no"
				accessibilityElementsHidden
				// A confirmation's scrim (`blocking`) must never take a touch: on Android a
				// scrim given its own z-index (the alert's `z-70`) ends up above the panel's
				// wrapper and swallows every tap. Measured on a Pixel 10, 2026-10-13 (Restore
				// server settings: Cancel and Confirm dead). Every other scrim dismisses on a
				// press (the primitives' Overlay), so it keeps its touches.
				pointerEvents={blocking && !isWeb ? 'none' : undefined}
				testID={testID ? `${testID}-scrim` : 'overlay-scrim'}
			/>
			<KeyboardAvoidingView
				pointerEvents="box-none"
				behavior="padding"
				// Measured on a Pixel 10 (2026-10-13): with the keyboard hidden the padding
				// behaviour still pads a bottom sheet ~9 dp off the screen edge. A sheet sits on
				// the edge, so its wrapper is on only while the keyboard is up, and pushes the
				// sheet (a searchable picker opens the keyboard on mount) from the edge.
				// The offset stands for the wrapper's bottom padding, which a sheet and a full-height panel lack.
				keyboardVerticalOffset={presentation === 'bottom' || fullHeight ? 0 : insets.bottom}
				enabled={presentation !== 'bottom' || keyboardVisible}
				// The sheet's height cap lives on the wrappers, not the panel: a percentage cap on
				// the panel resolves against a wrapper that is itself sized by the panel, and the
				// panel ends up clipped to 92% of its own content (same measurement).
				className={cn(
					'max-w-full',
					fullHeight && 'h-full',
					fill && 'h-full w-full',
					// A w-full phone page needs window-wide wrappers or it sizes to content (Android emulator, 2026-12-13: 393 of 1080 px).
					presentation === 'page' && 'w-full',
					presentation === 'bottom' ? cn(SHEET_CAP.box, 'w-full') : 'max-h-full'
				)}
			>
				{/* No `entering` here (#3678): Reanimated's Android layout-animation fade could strand
				    the panel at opacity 0 on a busy device, mounted but never drawn. An animated style
				    is re-applied on every commit and always lands; same duration, easing and motion. */}
				<Animated.View
					pointerEvents="box-none"
					onAccessibilityEscape={onDismiss}
					style={enterStyle}
					exiting={OVERLAY_MOTION[presentation].exiting}
					className={cn(
						'max-h-full max-w-full',
						fullHeight && 'h-full',
						fill && 'h-full w-full',
						presentation === 'page' && 'w-full',
						presentation === 'bottom' && 'w-full'
					)}
				>
					{children}
				</Animated.View>
			</KeyboardAvoidingView>
		</View>
	);
	return (
		<OverlayContext.Provider value={context}>
			{isWeb && pinned ? (
				<View collapsable={false} style={StyleSheet.absoluteFill}>
					{shell}
				</View>
			) : (
				shell
			)}
		</OverlayContext.Provider>
	);
}

/** The anchored adapter: one primitive family's portal, its scrim and its positioned panel. */
export type OverlayAnchor = {
	Portal: React.ComponentType<{ hostName?: string; children: React.ReactNode }>;
	Scrim: OverlayScrimComponent;
	Content: React.ComponentType<any>;
};
/** The primitives' collision padding: how far a positioned panel stays from each window edge. */
type Insets = { top?: number; right?: number; bottom?: number; left?: number };
export type AnchoredContent = {
	className?: string;
	testID?: string;
	inline?: boolean;
	portalHost?: string;
	children?: React.ReactNode;
	[prop: string]: unknown;
};
export type AnchoredOverlayProps = {
	anchor: OverlayAnchor;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The anchored panel's size and padding; the skin, the layer and the motion are the shell's. */
	size: string;
	/** All of it reaches the anchored panel; the sheet takes its classes, testID and children. */
	content: AnchoredContent;
	sheetStyle?: StyleProp<ViewStyle>;
	/** Rows of a menu or a list: the sheet scrolls them in a container with this role, eight points apart. */
	list?: 'menu' | 'group';
	/** Web, anchored: a press outside the panel closes it and reaches nothing underneath (#2313). */
	outsidePress?: boolean;
	/**
	 * The anchored panel against the trigger measured in its `TriggerWidthScope` (`TriggerFit`);
	 * unset, the panel's own size. The sheet is `w-full` either way. A caller's style comes after it.
	 */
	fit?: TriggerFit;
	/**
	 * A searched, virtualised list, whose rows size through `useOverlayListFrame`: the sheet stops at
	 * 70% of the window so a tall phone keeps the screen above it (#1960), before a caller's
	 * `sheetStyle`; the native anchored panel at 300 pt, after a caller's `content.style`.
	 */
	searched?: boolean;
};
type Held = { open: boolean; height: number };
/**
 * A searched anchored panel's height while it is open: never under the tallest it has been
 * (owner, 2026-12-16: the panel never jumps mid-search). It used to shrink with its list as the
 * cashier typed and the primitive re-placed the smaller box: on web Radix flipped a panel that had
 * opened above its field back below once the short list fitted there, natively the collision
 * clamp slid it down; the search field moved under the typing either way. Held, a short list
 * leaves room under its rows. Growth past the room on its side (a longer list, a smaller window)
 * is still the primitive's to re-place. It closes at that size and opens again at its own.
 */
function useHeldHeight(open: boolean, active: boolean, onLayout?: unknown) {
	const [held, setHeld] = React.useState<Held>({ open, height: 0 });
	if (held.open !== open) setHeld({ open, height: open ? 0 : held.height });
	const callerLayout = onLayout as ((event: LayoutChangeEvent) => void) | undefined;
	const onPanelLayout = React.useCallback(
		(event: LayoutChangeEvent) => {
			const { height } = event.nativeEvent.layout;
			setHeld((now) => (now.open && height > now.height ? { ...now, height } : now));
			callerLayout?.(event);
		},
		[callerLayout]
	);
	if (!active) return { onLayout: callerLayout, style: undefined };
	return { onLayout: onPanelLayout, style: held.height ? { minHeight: held.height } : undefined };
}
/**
 * Every menu, select and popover on a trigger: on a phone the bottom sheet, else the primitive's
 * positioned panel (the standards' rule, decided once), with both panels' skin, motion and dismiss.
 */
export function AnchoredOverlay({
	anchor,
	open,
	onOpenChange,
	size,
	content,
	sheetStyle,
	list,
	outsidePress,
	fit,
	searched,
}: AnchoredOverlayProps) {
	const { className, testID, inline, portalHost, children, insets, ...position } = content;
	const fitted = useTriggerFit(fit);
	const { height: windowHeight } = useWindowDimensions();
	const style = position.style as StyleProp<ViewStyle>;
	const phone = useIsPhone();
	const held = useHeldHeight(open, Boolean(searched) && !phone, position.onLayout);
	const own = searched ? capNativePanel(style) : style;
	// The held height last: it is a measured height, so never under a caller's own minHeight.
	const sized = [fitted.style, own, held.style].filter(Boolean);
	const panelStyle = sized.length > 1 ? sized : sized[0];
	const { height: stripHeight } = useTitleBarStrip();
	// The primitives' name for Radix's collisionPadding: a menu never slides over the title bar,
	// whatever else its caller keeps it clear of.
	const collision = React.useMemo(() => {
		const own = insets as Insets | undefined;
		if (stripHeight <= 0) return own;
		return { ...own, top: Math.max(stripHeight, own?.top ?? 0) };
	}, [insets, stripHeight]);
	const close = () => onOpenChange(false);
	const shell = (
		<OverlayShell
			presentation={phone ? 'bottom' : 'anchored'}
			open={open}
			Scrim={anchor.Scrim}
			onDismiss={phone ? close : undefined}
			onOutsidePress={!phone && outsidePress ? close : undefined}
			inline={inline}
			testID={testID}
		>
			<TextClassContext.Provider value="text-foreground">
				{phone ? (
					<OverlaySheetPanel
						testID={testID}
						className={className}
						style={
							searched
								? [{ maxHeight: getPhoneSheetMaxHeight(windowHeight) }, sheetStyle]
								: sheetStyle
						}
					>
						{list ? (
							<ScrollView keyboardShouldPersistTaps="handled">
								<View role={list} className="gap-2">
									{children}
								</View>
							</ScrollView>
						) : (
							children
						)}
					</OverlaySheetPanel>
				) : (
					<anchor.Content
						{...(collision ? { insets: collision } : null)}
						{...position}
						onLayout={held.onLayout}
						{...(panelStyle ? { style: panelStyle } : null)}
						testID={testID}
						className={cn(
							OVERLAY_PANEL.anchored,
							'z-50',
							size,
							fitted.className,
							open ? OVERLAY_MOTION.anchored.enter : OVERLAY_MOTION.anchored.exit,
							className
						)}
					>
						{children}
					</anchor.Content>
				)}
			</TextClassContext.Provider>
		</OverlayShell>
	);
	// Inline has no portal, whose presence would unmount a closed sheet.
	if (inline) return open ? shell : null;
	return <anchor.Portal hostName={portalHost}>{shell}</anchor.Portal>;
}
