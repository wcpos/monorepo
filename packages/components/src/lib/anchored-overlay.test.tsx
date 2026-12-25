import '../popover/overlay.test-utils';
import * as React from 'react';
import { type LayoutChangeEvent, type StyleProp, StyleSheet, type ViewStyle } from 'react-native';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { TitleBarStripProvider } from '../edge-surface';
import { DeviceScope } from './device';
import {
	type AnchoredContent,
	AnchoredOverlay,
	type OverlayAnchor,
	TriggerWidthScope,
	useOverlayListFrame,
	useTriggerLayout,
} from './overlay';

// The app's platform module, which a searched list's sizing reads per render (`searched` below).
jest.mock('@wcpos/utils/platform', () => ({ Platform: { OS: 'web' } }));

const { View: Part } = jest.requireMock('react-native');
const ANCHOR: OverlayAnchor = {
	Portal: ({ children }) => <div data-testid="portal">{children}</div>,
	Scrim: Part,
	Content: ({ children, align, insets, ...props }) => (
		<Part {...props}>
			<div data-testid="anchored" data-align={align} data-insets={JSON.stringify(insets)}>
				{children}
			</div>
		</Part>
	),
};
const onOpenChange = jest.fn();
type Case = { open?: boolean; list?: 'menu'; outsidePress?: boolean; content?: AnchoredContent };
function overlay(phone: boolean | undefined, { content, ...props }: Case = {}) {
	return render(
		<DeviceScope phone={phone}>
			<AnchoredOverlay
				anchor={ANCHOR}
				open
				onOpenChange={onOpenChange}
				size="min-w-50"
				content={{
					testID: 'panel',
					className: 'w-auto max-w-80',
					align: 'start',
					inline: true,
					children: <span>rows</span>,
					...content,
				}}
				{...props}
			/>
		</DeviceScope>
	);
}
beforeEach(() => onOpenChange.mockClear());

// The standards' rule, decided once: a phone gets the bottom sheet, anything wider the
// primitive's positioned panel. Unset, the window decides (the harness is 1024 × 768).
it.each([
	[true, 'sheet'],
	[false, 'anchored'],
	[undefined, 'anchored'],
] as const)('phone=%s is the %s', (phone, kind) => {
	overlay(phone);
	const panel = screen.getByTestId('panel');
	if (kind === 'sheet') {
		// The sheet's geometry wins over an anchored caller's width cap; it rises, and its scrim closes it.
		expect(panel).toHaveClass('rounded-t-2xl w-full max-w-full web:animate-sheet-in');
		expect(panel).not.toHaveClass('max-w-80');
		expect(screen.queryByTestId('anchored')).toBeNull();
		fireEvent.mouseDown(screen.getByTestId('panel-scrim'));
		fireEvent.click(screen.getByTestId('panel-scrim'));
		expect(onOpenChange).toHaveBeenCalledWith(false);
	} else {
		expect(panel).toHaveClass('bg-card rounded-lg z-50 min-w-50 max-w-80 web:animate-pop-in');
		expect(screen.getByTestId('anchored')).toHaveAttribute('data-align', 'start');
	}
});

it('scrolls a list on the sheet in a container with its role, and leaves the anchored panel bare', () => {
	const sheet = overlay(true, { list: 'menu' });
	expect(screen.getByRole('menu')).toHaveTextContent('rows');
	sheet.unmount();
	overlay(false, { list: 'menu' });
	expect(screen.queryByRole('menu')).toBeNull();
});

it('closes an anchored panel on an outside press only when asked', () => {
	const bare = overlay(false);
	fireEvent.click(screen.getByTestId('panel-scrim'));
	expect(onOpenChange).not.toHaveBeenCalled();
	bare.unmount();
	overlay(false, { outsidePress: true });
	fireEvent.mouseDown(screen.getByTestId('panel-scrim'));
	fireEvent.click(screen.getByTestId('panel-scrim'));
	expect(onOpenChange).toHaveBeenCalledWith(false);
});

it('renders nothing closed inline, and goes through the portal otherwise', () => {
	const closed = overlay(true, { open: false });
	expect(closed.container).toBeEmptyDOMElement();
	closed.unmount();
	overlay(false, { content: { inline: false } });
	expect(screen.getByTestId('portal')).toContainElement(screen.getByTestId('panel'));
});

// A menu opened near the top never slides over the desktop title bar: the strip is the panel's
// collision padding (Radix `collisionPadding`, the primitives' `insets`); none without a strip.
it.each([
	[28, '{"top":28}'],
	[0, undefined],
] as const)('with a title-bar strip of %s pads the anchored panel %s', (height, insets) => {
	render(
		<TitleBarStripProvider value={{ node: null, height }}>
			<DeviceScope phone={false}>
				<AnchoredOverlay
					anchor={ANCHOR}
					open
					onOpenChange={onOpenChange}
					size="min-w-50"
					content={{ testID: 'panel', inline: true, children: <span>rows</span> }}
				/>
			</DeviceScope>
		</TitleBarStripProvider>
	);
	const anchored = screen.getByTestId('anchored');
	if (insets) expect(anchored).toHaveAttribute('data-insets', insets);
	else expect(anchored).not.toHaveAttribute('data-insets');
});

// A caller's own collision padding survives the strip: the strip is the floor of the top edge,
// never a replacement for the rest.
it.each([
	[28, { top: 8, right: 16 }, '{"top":28,"right":16}'],
	[28, { top: 40, right: 16 }, '{"top":40,"right":16}'],
	[0, { top: 8, right: 16 }, '{"top":8,"right":16}'],
] as const)('with a strip of %s merges caller insets %j into %s', (height, own, insets) => {
	render(
		<TitleBarStripProvider value={{ node: null, height }}>
			<DeviceScope phone={false}>
				<AnchoredOverlay
					anchor={ANCHOR}
					open
					onOpenChange={onOpenChange}
					size="min-w-50"
					content={{ testID: 'panel', inline: true, insets: own, children: <span>rows</span> }}
				/>
			</DeviceScope>
		</TitleBarStripProvider>
	);
	expect(screen.getByTestId('anchored')).toHaveAttribute('data-insets', insets);
});

// A picker's panel against its trigger (select, multi-select, tree combobox): the overlay holds
// the trigger's measured width and applies it to the anchored panel only.
describe('fit', () => {
	const mockPlatform = { OS: 'web' };
	const rn = jest.requireMock('react-native');
	const KeepPlatform = rn.Platform;
	beforeAll(() => Object.assign(rn, { Platform: mockPlatform }));
	afterAll(() => Object.assign(rn, { Platform: KeepPlatform }));
	afterEach(() => (mockPlatform.OS = 'web'));
	const seen = jest.fn();
	const SPY: OverlayAnchor = {
		...ANCHOR,
		Content: ({ style, className }) => {
			seen(style, className);
			return null;
		},
	};
	const callerLayout = jest.fn();
	const layout: { current: (e: LayoutChangeEvent) => void } = { current: () => {} };
	function Trigger() {
		const onLayout = useTriggerLayout(callerLayout);
		// The hook's callback exists only once this renders, and writing it out during render is a
		// side effect the React compiler refuses: the effect hands the test the committed callback.
		React.useEffect(() => {
			layout.current = onLayout;
		});
		return null;
	}
	/** A whole layout event, as React Native delivers it to a trigger's onLayout. */
	const layoutEvent = (width: number): LayoutChangeEvent => ({
		bubbles: false,
		cancelable: false,
		currentTarget: 1,
		defaultPrevented: false,
		dispatchConfig: { registrationName: 'onLayout' },
		eventPhase: 2,
		preventDefault: () => {},
		isDefaultPrevented: () => false,
		stopPropagation: () => {},
		isPropagationStopped: () => false,
		isTrusted: true,
		nativeEvent: { layout: { x: 0, y: 0, width, height: 40 } },
		persist: () => {},
		target: 1,
		timeStamp: 0,
		type: 'layout',
	});
	function picker(phone: boolean, fit?: 'trigger' | 'at-least-trigger', style?: object) {
		render(
			<DeviceScope phone={phone}>
				<TriggerWidthScope>
					<Trigger />
					<AnchoredOverlay
						anchor={SPY}
						open
						onOpenChange={onOpenChange}
						size="min-w-32"
						fit={fit}
						content={{ testID: 'panel', inline: true, style, children: <span>rows</span> }}
					/>
				</TriggerWidthScope>
			</DeviceScope>
		);
	}
	const measure = (width: number) => act(() => layout.current(layoutEvent(width)));
	beforeEach(() => {
		seen.mockClear();
		callerLayout.mockClear();
	});

	it.each([
		['ios', 'trigger', 96, { width: 96 }, true],
		['web', 'trigger', 96, { width: 96 }, false],
		['ios', 'at-least-trigger', 240, { minWidth: 240 }, false],
		// A trigger narrower than `min-w-32` keeps that floor: the inline minWidth replaces the class.
		['ios', 'at-least-trigger', 96, { minWidth: 128 }, false],
		// Web's floor is the adapter's own CSS (Radix's trigger-width variable), not a style.
		['web', 'at-least-trigger', 240, undefined, false],
		['ios', undefined, 240, undefined, false],
	] as const)(
		'on %s, fit=%s at a %s trigger is %j (pin wins over min-w-32: %s)',
		(OS, fit, width, style, pin) => {
			mockPlatform.OS = OS;
			picker(false, fit);
			measure(width);
			const [lastStyle, className] = seen.mock.calls.at(-1)!;
			expect(lastStyle).toEqual(style);
			expect(className.includes('min-w-0')).toBe(pin);
			expect(className.includes('min-w-32')).toBe(!pin);
			// The trigger's own onLayout still runs.
			expect(callerLayout).toHaveBeenCalledTimes(1);
		}
	);

	it("puts a caller's style after the width (#3827)", () => {
		mockPlatform.OS = 'ios';
		picker(false, 'at-least-trigger', { maxHeight: 300 });
		measure(240);
		expect(seen.mock.calls.at(-1)![0]).toEqual([{ minWidth: 240 }, { maxHeight: 300 }]);
	});

	it('adds nothing before the trigger is measured', () => {
		mockPlatform.OS = 'ios';
		picker(false, 'trigger', { maxHeight: 300 });
		const [style, className] = seen.mock.calls.at(-1)!;
		expect(style).toEqual({ maxHeight: 300 });
		expect(className.includes('min-w-0')).toBe(false);
	});

	it('gives the phone sheet no width', () => {
		mockPlatform.OS = 'ios';
		picker(true, 'trigger');
		measure(240);
		expect(seen).not.toHaveBeenCalled();
		expect(screen.getByTestId('panel')).toHaveClass('w-full');
	});
});

// A searched, virtualised list (combobox, tree combobox): the overlay caps the sheet at 70% of the
// window and the native anchored panel at 300 pt, and gives the list its native frame.
describe('searched', () => {
	const app = jest.requireMock('@wcpos/utils/platform').Platform;
	const rn = jest.requireMock('react-native');
	const KeepView = rn.View;
	type Recorded = { testID?: string; style?: StyleProp<ViewStyle> };
	const views: Recorded[] = [];
	beforeAll(() =>
		Object.assign(rn, {
			View: (props: Recorded) => {
				views.push(props);
				return <KeepView {...props} />;
			},
		})
	);
	afterAll(() => Object.assign(rn, { View: KeepView }));
	afterEach(() => {
		app.OS = 'web';
		views.length = 0;
	});
	const seen = jest.fn();
	const frame = jest.fn();
	const SPY: OverlayAnchor = {
		...ANCHOR,
		Content: ({ style, children }) => {
			seen(style);
			return <>{children}</>;
		},
	};
	function Rows({ count }: { count: number }) {
		frame(useOverlayListFrame(count, 36));
		return null;
	}
	function searched(phone: boolean, props: { style?: object; sheetStyle?: object; rows?: number }) {
		render(
			<DeviceScope phone={phone}>
				<AnchoredOverlay
					anchor={SPY}
					open
					onOpenChange={onOpenChange}
					size="max-h-75 w-80"
					searched
					sheetStyle={props.sheetStyle}
					content={{
						testID: 'panel',
						inline: true,
						style: props.style,
						children: <Rows count={props.rows ?? 20} />,
					}}
				/>
			</DeviceScope>
		);
	}
	const sheetStyle = () =>
		StyleSheet.flatten(views.filter((view) => view.testID === 'panel').at(-1)?.style);
	beforeEach(() => {
		seen.mockClear();
		frame.mockClear();
	});

	it.each([
		['ios', undefined, { maxHeight: 300 }],
		// A caller's panel style comes before the cap.
		['ios', { maxHeight: 500, minWidth: 10 }, { maxHeight: 300, minWidth: 10 }],
		['web', undefined, undefined],
		['web', { minWidth: 10 }, { minWidth: 10 }],
	] as const)('on %s with a caller style %j caps the anchored panel at %j', (OS, style, capped) => {
		app.OS = OS;
		searched(false, { style });
		expect(seen.mock.calls.at(-1)![0]).toEqual(capped);
	});

	// 70% of the 768 window; a caller's sheet style comes after the cap.
	it.each(['ios', 'web'])('on %s caps the sheet at 70%% of the window', (OS) => {
		app.OS = OS;
		searched(true, { sheetStyle: { paddingTop: 4 } });
		expect(sheetStyle()).toMatchObject({ maxHeight: 538, paddingTop: 4 });
		views.length = 0;
		searched(true, { sheetStyle: { maxHeight: 400 } });
		expect(sheetStyle()).toMatchObject({ maxHeight: 400 });
	});

	it('leaves a sheet that is not searched uncapped', () => {
		render(
			<DeviceScope phone>
				<AnchoredOverlay
					anchor={SPY}
					open
					onOpenChange={onOpenChange}
					size="w-80"
					content={{ testID: 'panel', inline: true, children: null }}
				/>
			</DeviceScope>
		);
		expect(sheetStyle()?.maxHeight).toBeUndefined();
	});

	// The sheet's list cap is what 70% of 768 leaves after the search field and padding, capped at
	// 420; the anchored panel's is 300 less the same; no rows still get one (an empty state's).
	it.each([
		[true, 'ios', 20, { height: 420, maxHeight: 420 }],
		[false, 'ios', 20, { height: 236, maxHeight: 236 }],
		[false, 'android', 2, { height: 72, maxHeight: 236 }],
		[false, 'ios', 0, { height: 36, maxHeight: 236 }],
		[true, 'web', 20, undefined],
		[false, 'web', 20, undefined],
	] as const)('phone=%s on %s frames %s rows as %j', (phone, OS, rows, expected) => {
		app.OS = OS;
		searched(phone, { rows });
		expect(frame.mock.calls.at(-1)![0]).toEqual(expected);
	});

	// Owner, 2026-12-16: a searched panel never jumps mid-search. Its height holds at the tallest it
	// has been while open, so the primitive has no smaller box to re-place on the other side.
	describe('while open', () => {
		const panel: { layout?: (e: LayoutChangeEvent) => void; style?: StyleProp<ViewStyle> } = {};
		const LAYOUT: OverlayAnchor = {
			...ANCHOR,
			Content: ({ style, onLayout }) => {
				Object.assign(panel, { style, layout: onLayout });
				return null;
			},
		};
		const callerLayout = jest.fn();
		type Props = { phone?: boolean; searched?: boolean; style?: object };
		function picker(open: boolean, props: Props = {}) {
			return (
				<DeviceScope phone={props.phone ?? false}>
					<AnchoredOverlay
						anchor={LAYOUT}
						open={open}
						onOpenChange={onOpenChange}
						size="max-h-75 w-80"
						searched={props.searched ?? true}
						// Portalled, not inline: a closing panel still renders, so its exit size is seen.
						content={{
							testID: 'panel',
							style: props.style,
							onLayout: callerLayout,
							children: null,
						}}
					/>
				</DeviceScope>
			);
		}
		const laidOut = (height: number) =>
			act(() => panel.layout!({ nativeEvent: { layout: { height } } } as LayoutChangeEvent));
		const minHeight = () => StyleSheet.flatten(panel.style)?.minHeight;
		beforeEach(() => callerLayout.mockClear());

		it.each(['ios', 'web'])('on %s holds the tallest height until it closes', (OS) => {
			app.OS = OS;
			const { rerender } = render(picker(true));
			laidOut(300);
			laidOut(120);
			expect(minHeight()).toBe(300);
			laidOut(320);
			expect(minHeight()).toBe(320);
			// A caller's own onLayout still runs.
			expect(callerLayout).toHaveBeenCalledTimes(3);
			// It closes at the same size, and opens again at its own.
			rerender(picker(false));
			expect(minHeight()).toBe(320);
			rerender(picker(true));
			expect(minHeight()).toBeUndefined();
			laidOut(140);
			expect(minHeight()).toBe(140);
		});

		it("wins over a caller's own minHeight, which it is never under", () => {
			render(picker(true, { style: { minHeight: 100 } }));
			expect(minHeight()).toBe(100);
			laidOut(300);
			laidOut(120);
			expect(minHeight()).toBe(300);
		});

		it('leaves a panel that is not searched to its own height', () => {
			render(picker(true, { searched: false }));
			laidOut(300);
			laidOut(120);
			expect(minHeight()).toBeUndefined();
			expect(callerLayout).toHaveBeenCalledTimes(2);
		});
	});
});
