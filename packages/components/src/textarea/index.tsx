import * as React from 'react';
import { TextInput } from 'react-native';

import Animated, { useAnimatedStyle, useSharedValue } from 'react-native-reanimated';

import { fieldBox, type InvalidAria } from '../field-box';
import { MAX_FONT_SCALE } from '../lib/scale';
import { cn } from '../lib/utils';

interface TextareaProps extends React.ComponentPropsWithoutRef<typeof TextInput>, InvalidAria {
	minHeight?: number;
}

const AnimatedTextInput = Animated.createAnimatedComponent(TextInput);

function Textarea({
	className,
	multiline = true,
	minHeight = 40,
	style,
	onFocus,
	onBlur,
	onSelectionChange,
	// Capped like `Text` and the `Input` field: a larger OS text size must not
	// break the row it sits in. A caller's prop still wins.
	maxFontSizeMultiplier = MAX_FONT_SCALE,
	...props
}: TextareaProps) {
	/**
	 * Local state for controlling the cursor position.
	 * Initially, this is undefined but is set when the component gains focus.
	 */
	const [isFocused, setIsFocused] = React.useState(false);
	const [selection, setSelection] = React.useState<{ start: number; end: number } | undefined>(
		undefined
	);

	/**
	 * Shared value for controlling the height of the TextInput dynamically.
	 * Initialized with the `minHeight` prop.
	 */
	const height = useSharedValue(minHeight);

	/**
	 * Animated style that adjusts the height of the TextInput.
	 * Ensures the height doesn't go below `minHeight`.
	 */
	const animatedStyle = useAnimatedStyle(() => ({
		height: Math.max(minHeight, height.value),
	}));

	/**
	 * Handler for content size changes (e.g., when the user types or deletes text).
	 * Updates the shared `height` value to match the new content height.
	 */
	const onContentSizeChange = React.useCallback(
		(e: any) => {
			const newHeight = e.nativeEvent.contentSize.height;
			if (height.value !== newHeight) {
				height.set(newHeight);
			}
		},
		[height]
	);

	/**
	 * Handler for when the TextInput gains focus.
	 * Sets the cursor position to the end of the current text and calls the parent `onFocus` handler if provided.
	 */
	const handleFocus = React.useCallback(
		(e: any) => {
			setIsFocused(true);
			const textLength = props.value?.length || 0;
			setSelection({ start: textLength, end: textLength });
			onFocus?.(e);
		},
		[props.value?.length, onFocus]
	);

	/**
	 * Handler for when the selection changes (cursor position or text selection).
	 * Updates the local selection state to prevent cursor jumping on re-renders.
	 */
	const handleSelectionChange = React.useCallback(
		(e: any) => {
			setSelection(e.nativeEvent.selection);
			onSelectionChange?.(e);
		},
		[onSelectionChange]
	);

	/**
	 * Reset textarea height when value is cleared.
	 * Necessary because onContentSizeChange doesn't fire for empty content.
	 * This is a legitimate useEffect for syncing with an external animation value (Reanimated).
	 */
	React.useEffect(() => {
		if (props.value?.length === 0) {
			height.set(minHeight);
		}
	}, [height, minHeight, props.value?.length]);

	return (
		<AnimatedTextInput
			className={cn(
				fieldBox({
					disabled: props.editable === false,
					invalid: props['aria-invalid'],
					open: isFocused,
					multiline: true,
				}),
				// One line sits in the middle of the control's 44 (12 + the base line's 19 + 12), and
				// wrapped lines keep the base rhythm; `leading-none` stacked them touching (Paul,
				// 2026-11-04, the cart line's name).
				'web:flex w-full px-3 py-3',
				className
			)}
			multiline={multiline}
			maxFontSizeMultiplier={maxFontSizeMultiplier}
			textAlignVertical="top"
			onContentSizeChange={onContentSizeChange}
			onFocus={handleFocus}
			onBlur={(event) => {
				setIsFocused(false);
				onBlur?.(event);
			}}
			selection={selection}
			onSelectionChange={handleSelectionChange}
			style={[style, animatedStyle]}
			{...props}
		/>
	);
}

export { Textarea };
