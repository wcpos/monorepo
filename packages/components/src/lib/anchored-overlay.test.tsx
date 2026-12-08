import '../popover/overlay.test-utils';
import * as React from 'react';
import type { LayoutChangeEvent } from 'react-native';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { TitleBarStripProvider } from '../edge-surface';
import { DeviceScope } from './device';
import {
	type AnchoredContent,
	AnchoredOverlay,
	type OverlayAnchor,
	TriggerWidthScope,
	useTriggerLayout,
} from './overlay';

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
