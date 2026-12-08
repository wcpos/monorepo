import * as React from 'react';
import { type GestureResponderEvent, Pressable, type ViewInstance } from 'react-native';

import * as Select from '@radix-ui/react-select';
import { useComposedRefs } from '@rn-primitives/hooks';
import * as SelectPrimitive from '@rn-primitives/select';
import { Slot } from '@rn-primitives/slot';

import { shouldToggleFromPress } from './pointer-type';
import { type InvalidAria } from '../field-box';
import { cn } from '../lib/utils';

/**
 * Custom Select Trigger that passes onPress to the Pressable component.
 *
 * Radix's Select trigger opens on touch through its own `onClick`, but
 * react-native-web's Pressable spreads its press handlers (including `onClick`)
 * over the props it was given, so Radix's click handler is dropped and never
 * runs — and the one it does keep, `stopPropagation`, would swallow it anyway.
 * Passing `onPress` to the Pressable puts the touch/pen open back under our
 * control; mouse and keyboard still open through Radix's own handlers.
 *
 * See: https://github.com/founded-labs/react-native-reusables/issues/274
 * See: https://github.com/roninoss/rn-primitives/pull/65
 */
function Trigger({
	asChild,
	className,
	onPress: onPressProp,
	onPointerDown: onPointerDownProp,
	onKeyDown: onKeyDownProp,
	role: _role,
	disabled,
	ref,
	...props
}: SelectPrimitive.TriggerProps &
	InvalidAria & {
		ref?: React.Ref<ViewInstance>;
		onPointerDown?: (ev: React.PointerEvent) => void;
	}) {
	const { open, onOpenChange } = SelectPrimitive.useRootContext();

	const localRef = React.useRef<ViewInstance>(null);
	const composedRef = useComposedRefs(ref, localRef);

	React.useImperativeHandle(ref, () =>
		Object.assign(localRef.current ?? ({} as ViewInstance), {
			open() {
				onOpenChange(true);
			},
			close() {
				onOpenChange(false);
			},
		})
	);

	/**
	 * The pointer type of the gesture in flight, captured from `pointerdown`.
	 *
	 * It has to come from `pointerdown` and not from the press event itself:
	 * react-native-web synthesises `onPress` from the DOM `click` event, and
	 * WebKit reports `pointerType: 'mouse'` on the compatibility `click` it
	 * dispatches after a touch. Every browser on iPadOS is WebKit, so reading
	 * the click's own `pointerType` made every touch look like a mouse click
	 * and no select ever opened on an iPad (#863). `pointerdown` reports the
	 * true pointer type in every engine — this is also how Radix itself tracks
	 * it internally.
	 *
	 * `null` means "no pointer gesture in flight", which is the keyboard case:
	 * Enter/Space reach `onPress` without a preceding `pointerdown`. It is
	 * reset after every completed press and when keyboard activation begins so
	 * an aborted touch can never leak into a later keyboard activation.
	 */
	const pointerTypeRef = React.useRef<string | null>(null);

	function onPointerDown(ev: React.PointerEvent) {
		pointerTypeRef.current = ev.pointerType || null;
		onPointerDownProp?.(ev);
	}

	function onKeyDown(ev: React.KeyboardEvent) {
		if (ev.key === 'Enter' || ev.key === ' ') pointerTypeRef.current = null;
		onKeyDownProp?.(ev);
	}

	/**
	 * Only toggle for touch/pen — mouse opens via Radix's onPointerDown,
	 * and keyboard opens via Radix's onKeyDown. Without this guard we'd
	 * double-toggle (open then immediately close) on mouse clicks.
	 */
	function onPress(ev: GestureResponderEvent) {
		if (disabled) return;
		onPressProp?.(ev);
		const pointerType = pointerTypeRef.current;
		pointerTypeRef.current = null;
		if (shouldToggleFromPress(pointerType)) {
			onOpenChange(!open);
		}
	}

	const Component = asChild ? Slot : Pressable;
	return (
		<Select.Trigger disabled={disabled ?? undefined} asChild>
			<Component
				onPress={onPress}
				onPointerDown={onPointerDown}
				onKeyDown={onKeyDown}
				ref={composedRef}
				role="button"
				disabled={disabled}
				{...props}
				// An invalid field keeps its red border while open (`field-box` line 6).
				className={cn(className, open && !props['aria-invalid'] && 'border-ring')}
			/>
		</Select.Trigger>
	);
}

export { Trigger };
