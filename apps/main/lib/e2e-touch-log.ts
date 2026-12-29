import type { GestureResponderEvent } from 'react-native';

// @ts-expect-error React Native publishes no types for this module.
import pressEvents from 'react-native/Libraries/Pressability/PressabilityPerformanceEventEmitter';

type Props = Record<string, unknown> | null;
type Host = { canonical?: { currentProps?: Props } } | null;
type Fiber = { type: unknown; memoizedProps: Props; stateNode?: Host; return: Fiber | null };

// A testID can end in a typed key, an option value, an email, a code or an amount: cut it there.
const TYPED_END = /(-key|-option|customer-email|checkout-quick|den-tile|remove-coupon)-.*/s;

function logTouch(phase: string, event: GestureResponderEvent) {
	const target = event.target as { __internalInstanceHandle?: Fiber } | null;
	const path: Fiber[] = [];
	for (let at = target?.__internalInstanceHandle ?? null; at; at = at.return) path.push(at);

	// `memoizedProps` can be one render old here; `currentProps` is what the view shows now.
	const hostProps = path.map(({ type, stateNode, memoizedProps }) =>
		typeof type === 'string' ? (stateNode?.canonical?.currentProps ?? memoizedProps) : null
	);
	const ids = hostProps.map((props) => String(props?.testID ?? '').replace(TYPED_END, '$1'));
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
