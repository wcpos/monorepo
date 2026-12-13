import * as React from 'react';
import { type LayoutChangeEvent, Platform, type ViewStyle } from 'react-native';

/**
 * How a picker's anchored panel sizes against its trigger. `'trigger'`: exactly the trigger's
 * width (both platforms). `'at-least-trigger'`: natively at least max(trigger, `min-w-32`); on web
 * the floor is the adapter's own CSS (Radix's trigger-width variable), so nothing is added.
 */
export type TriggerFit = 'trigger' | 'at-least-trigger';

/** `min-w-32` in points: the panel's floor under a trigger narrower than it. */
const PANEL_MIN_WIDTH = 128;

const TriggerWidthContext = React.createContext<number | undefined>(undefined);
const SetTriggerWidthContext = React.createContext<((width: number) => void) | undefined>(
	undefined
);

/** At a picker's root: holds the trigger's measured width for its panel. */
export function TriggerWidthScope({ children }: { children: React.ReactNode }) {
	const [width, setWidth] = React.useState<number | undefined>();
	return (
		<SetTriggerWidthContext.Provider value={setWidth}>
			<TriggerWidthContext.Provider value={width}>{children}</TriggerWidthContext.Provider>
		</SetTriggerWidthContext.Provider>
	);
}

/** On the trigger: the onLayout that records its width (a caller's own onLayout still runs). */
export function useTriggerLayout(onLayout?: (e: LayoutChangeEvent) => void) {
	const setWidth = React.useContext(SetTriggerWidthContext);
	return React.useCallback(
		(e: LayoutChangeEvent) => {
			setWidth?.(e.nativeEvent.layout.width);
			onLayout?.(e);
		},
		[setWidth, onLayout]
	);
}

/**
 * The anchored panel's width from the measured trigger, and natively under a pin `min-w-0`, so a
 * trigger narrower than the panel's `min-w-32` wins over that fallback. Nothing until measured.
 * A native list needs the floor: a `MenuRow` label is `flex-1 min-w-0` and lends a shrink-to-fit
 * list no width, which was a ~60 pt blank card (merchant, iPad, 2026-11-24).
 */
export function useTriggerFit(fit: TriggerFit | undefined): {
	style?: ViewStyle;
	className?: string;
} {
	const width = React.useContext(TriggerWidthContext);
	if (!fit || !width) return {};
	// Read per render, not the shell's load-time `isWeb`: the width is the only platform split here.
	const native = Platform.OS !== 'web';
	if (fit === 'trigger') return { style: { width }, className: native ? 'min-w-0' : undefined };
	// An inline minWidth replaces the `min-w-32` class, so a narrow trigger keeps that floor here.
	return native ? { style: { minWidth: Math.max(width, PANEL_MIN_WIDTH) } } : {};
}
