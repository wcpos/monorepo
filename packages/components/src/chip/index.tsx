import * as React from 'react';
import { Platform, type PressableProps, View } from 'react-native';

import { Icon, type IconName } from '../icon';
import { cn } from '../lib/utils';
import { PressableSurface } from '../pressable-surface';
import { Text } from '../text';
import { TextClassContext } from '../text/context';

type ChipProps = Omit<PressableProps, 'children'> & {
	label: string;
	icon?: IconName;
	/** A node in the icon's place, e.g. the cart customer's Avatar; wins over `icon`. */
	leading?: React.ReactNode;
	/** A number beside the label, or its own text (`+3`). */
	count?: number | string;
	on?: boolean;
	/** A choice shown, not made here (the reader a till pays with): no press, not a button. */
	readOnly?: boolean;
	dimmed?: boolean;
	add?: boolean;
	onLongPress?: PressableProps['onLongPress'];
	onClear?: () => void;
	clearLabel?: string;
	clearTestID?: string;
	/**
	 * A trailing cell after a hairline with its own press, e.g. the cart customer's address
	 * editor beside the picker (owner, 2026-10-22). It takes the clear control's place, so
	 * `onClear` is ignored when both are given. `muted` greys the glyph when it has nothing yet.
	 */
	action?: {
		icon: IconName;
		onPress: () => void;
		accessibilityLabel: string;
		testID?: string;
		muted?: boolean;
	};
	/**
	 * `sm` (32) is for a dense table cell or a row's filter strip, the smallest a tap target
	 * may be there; `default` (44, the control token) everywhere else. Same radius, border and
	 * on-state at both sizes (ruled 2026-10-16, decision 10).
	 */
	size?: 'default' | 'sm';
	/**
	 * A chip in a grid tile fills the tile (the phone Reports chips): the label half takes the
	 * slack, so a clear control or action sits at the tile's edge. A zero basis is safe there
	 * because the tile gives the pill an exact width.
	 */
	stretch?: boolean;
};

/**
 * The selected state is announced, not only drawn: `on` is a choice, so assistive tech hears
 * which preset is picked (the health chip this replaced carried it). A chip is a button, and
 * on the web a button's toggle state is `aria-pressed` (`aria-selected` is not allowed on the
 * button role); native platforms announce it as `selected`.
 */
function selectedState(on: boolean | undefined) {
	if (on === undefined) return {};
	return Platform.OS === 'web' ? { 'aria-pressed': on } : { 'aria-selected': on };
}

// Every variant carries the same root classes; a cell that renders full-width is a stale
// baseline, not a prop-dependent layout (measured on wcpos/monorepo#2189).
export function Chip({
	label,
	icon,
	leading,
	count,
	on,
	readOnly,
	dimmed,
	add,
	onClear: clearProp,
	clearLabel,
	clearTestID,
	action,
	size = 'default',
	stretch = false,
	disabled,
	testID,
	className,
	onPress,
	onLongPress,
	...props
}: ChipProps) {
	// A boolean, never undefined: Android keeps a view accessibility-disabled when the
	// state key is absent, which is what `button` ledger line 1 records.
	const inactive = !!(disabled || dimmed);
	const contextMenu =
		Platform.OS === 'web' && onLongPress
			? ({
					onContextMenu: (event: Parameters<NonNullable<PressableProps['onLongPress']>>[0]) => {
						if (inactive || event.defaultPrevented) return;
						event.preventDefault();
						onLongPress(event);
					},
				} as PressableProps)
			: {};
	const id = (part: string) => (testID ? `${testID}-${part}` : undefined);
	const sm = size === 'sm';
	// ONE ink for the whole chip, resolved once from its state and provided through
	// `TextClassContext`, which every `Text` and `Icon` below reads (as Button and Card do). No
	// glyph names a colour of its own: a per-site ternary is how the action glyph of an on chip
	// drifted (#3068). The one exception, a muted action, says so explicitly and wins.
	const ink = on ? 'text-selected-foreground' : add ? 'text-muted-foreground' : 'text-foreground';
	const onClear = action ? undefined : clearProp;
	// The trailing cell's press: the action's, or the clear control's. Either makes the chip split.
	const trail = action?.onPress ?? onClear;
	const button = !trail && !readOnly;
	// The halves' press and fine-pointer hover wash: an action chip's cells fill on their own;
	// the clear chip's halves press on opacity and leave the wash to the pill.
	const halfWash = action ? (on ? 'selected' : 'accent') : 'none';
	// The surface's disabled dims and drops the web pointer. A dimmed chip still takes the pointer:
	// it is a tooltip's trigger (the POS filter bar's "not in variations"), which opens on hover,
	// and the clear control's pointerdown stop must still catch a press meant for the chip.
	const keepPointer = inactive && 'web:pointer-events-auto';
	// A split chip dims once, on the pill: each half undoes its own dim (its className merges last).
	const half = cn(inactive && 'opacity-100', keepPointer);
	const content = (
		<>
			{leading ?? (icon && <Icon name={icon} />)}
			<Text
				testID={trail ? undefined : id('label')}
				// One line: a long label (a customer's full name) truncates inside the pill
				// instead of pushing the pill over the controls beside it.
				numberOfLines={1}
				// One weight in both states, regular, one step below a Button's medium (ledger line
				// 21): the tinted block and its ink carry `on` (line 19). A heavier face is wider, so
				// the old semibold on-state grew a lit pill a pixel and every pill after it in the row
				// jumped with each toggle (owner's video, 2026-10-30).
				className={cn('shrink font-normal', sm ? 'text-sm' : 'text-base')}
			>
				{label}
			</Text>
			{count !== undefined && (
				<View className="bg-background rounded-chip min-w-5 items-center px-1">
					<Text testID={id('count')} className="text-xs font-bold">
						{count}
					</Text>
				</View>
			)}
		</>
	);
	return (
		<PressableSurface
			{...props}
			testID={testID}
			disabled={inactive}
			// With a trailing cell the chip is a container: the label half takes the press, so
			// the handler, the focus and the haptic live there and never fire twice from one tap.
			onPress={button ? onPress : undefined}
			onLongPress={onLongPress}
			{...contextMenu}
			role={button ? 'button' : undefined}
			{...(button ? selectedState(on) : {})}
			tabIndex={button ? 0 : -1}
			accessible={trail ? false : undefined}
			// With an action each cell fills on its own (the strip rule, 2026-10-09).
			wash={action ? 'none' : on ? 'selected' : 'accent'}
			// `sm` is drawn under 44 for a dense cell; each press target still gets 44 (§ Design 2).
			minTarget={sm && !trail}
			className={cn(
				// `self-start`: a pill hugs its label. A View stretches across a column parent by
				// default, which turned the chip into a full-width bar outside a filter row; the
				// drawn chip is inline-flex. `stretch` is the one opt-in to fill (the merge drops `self-start`).
				'bg-chip rounded-chip max-w-full flex-row items-center gap-1.5 self-start border-[length:var(--shape-ctl-border)]',
				stretch && 'self-stretch',
				sm ? 'h-8 px-2.5' : 'h-ctl px-3',
				// With an action the label half carries the padding and the pill does not pad.
				action && 'gap-0 px-0',
				on ? 'bg-selected border-selected' : 'border-chip-border',
				add && 'border-dashed',
				keepPointer,
				className
			)}
		>
			<TextClassContext.Provider value={ink}>
				{trail ? (
					<>
						<PressableSurface
							testID={id('label')}
							onLongPress={onLongPress}
							{...contextMenu}
							role="button"
							{...selectedState(on)}
							disabled={inactive}
							wash={halfWash}
							minTarget={sm}
							// `shrink`, never a zero basis: with `flex-1` the half's width was whatever Yoga had
							// measured for the pill's parent, and the cart header's shrinking wrapper gave it
							// zero on a cold start, so the customer chip showed only its avatar and pin until a
							// hot reload re-measured it (owner, iPad, 2026-11-08). Content width, shrinking to
							// truncate, is what a hugging pill's half wants; `stretch` is the one case that fills.
							className={cn(
								stretch ? 'flex-1' : 'shrink',
								'flex-row items-center gap-1.5 self-stretch',
								action ? cn('rounded-l-chip', sm ? 'px-2.5' : 'px-3') : 'active:opacity-70',
								half
							)}
							// The label's press bubbles: with a trailing cell the root has no handler, so
							// nothing fires twice, and a menu trigger wrapping the chip (`asChild`) listens
							// on the root's DOM node on web. Stopping it here made a selected filter
							// impossible to reopen. Only the clear control stops its own press.
							onPress={(event) => {
								onPress?.(event);
							}}
						>
							{content}
						</PressableSurface>
						<PressableSurface
							role="button"
							disabled={inactive}
							testID={action ? (action.testID ?? id('action')) : (clearTestID ?? id('clear'))}
							accessibilityLabel={action ? action.accessibilityLabel : (clearLabel ?? 'Remove')}
							wash={halfWash}
							minTarget={sm}
							className={cn(
								'items-center justify-center self-stretch',
								// The trailing cell spans the chip's height and as much width, so it is never
								// smaller than the chip's own target (line 8); the clear control's negative
								// margin cancels the chip's end padding (an action chip has none).
								action
									? cn(
											'border-chip-border rounded-r-chip border-l-[length:var(--shape-ctl-border)]',
											sm ? 'min-w-8' : 'min-w-ctl'
										)
									: cn('active:opacity-70', sm ? '-mr-2.5 min-w-8' : 'min-w-ctl -mr-3'),
								half
							)}
							onPress={(event) => {
								event?.stopPropagation?.();
								trail();
							}}
							// A web Select trigger (`asChild`) opens from the ROOT's mouse pointerdown, which
							// stopping the press never reaches: clearing a select pill also opened its menu
							// over the screen (#2284). Enter/Space already stop at this press's own keydown.
							onPointerDown={(event) => event.stopPropagation()}
						>
							{action ? (
								<Icon
									name={action.icon}
									className={action.muted ? 'text-muted-foreground' : undefined}
								/>
							) : (
								<Icon name="close" size="sm" />
							)}
						</PressableSurface>
					</>
				) : (
					content
				)}
			</TextClassContext.Provider>
		</PressableSurface>
	);
}
