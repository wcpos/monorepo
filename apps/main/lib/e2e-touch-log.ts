import type { GestureResponderEvent } from 'react-native';

// @ts-expect-error React Native publishes no types for this module.
import pressEvents from 'react-native/Libraries/Pressability/PressabilityPerformanceEventEmitter';

type Fiber = { type: unknown; memoizedProps: Record<string, unknown> | null; return: Fiber | null };

function logTouch(phase: string, event: GestureResponderEvent) {
	const target = event.target as { __internalInstanceHandle?: Fiber } | null;
	const path: Fiber[] = [];
	for (let at = target?.__internalInstanceHandle ?? null; at; at = at.return) path.push(at);

	// A testID can end in a typed key, an email or an amount: cut it there.
	const ids = path.map(({ memoizedProps }) =>
		String(memoizedProps?.testID ?? '').replace(/(-key|customer-email|checkout-quick)-.*/s, '$1')
	);
	const hostProps = path.map(({ type, memoizedProps }) =>
		typeof type === 'string' ? memoizedProps : null
	);
	const scroll = hostProps.findIndex((props) => props?.onScrollShouldSetResponder);
	const pressable = hostProps.findIndex(
		(props) => props?.onResponderGrant && !props.onScrollShouldSetResponder
	);
	const nameAt = (index: number) =>
		index < 0 ? null : (ids.slice(index).find(Boolean) ?? path[index].type);
	const line = {
		view: typeof path[0]?.type === 'string' ? path[0].type : null,
		ids: [...new Set(ids.filter(Boolean))].slice(0, 4),
		pressable: nameAt(pressable),
		scroll: nameAt(scroll),
	};
	console.warn(`WCPOS_E2E touch ${phase} ${JSON.stringify(line)}`);
}

export const e2eTouchProps = {
	onTouchStartCapture: (event: GestureResponderEvent) => logTouch('start', event),
	onTouchEndCapture: (event: GestureResponderEvent) => logTouch('end', event),
	onTouchCancelCapture: (event: GestureResponderEvent) => logTouch('cancel', event),
};

let last: string;
pressEvents.addListener(({ signal }: { signal: string }) => {
	// A finger moving on a pressable repeats these two.
	if (signal === 'DELAY' || (signal === last && signal.endsWith('_PRESS_RECT'))) return;
	last = signal;
	console.warn(`WCPOS_E2E press ${signal}`);
});
