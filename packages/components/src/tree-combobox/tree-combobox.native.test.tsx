/* eslint-disable import/first, @typescript-eslint/no-require-imports */
const mockPendingTransitions: (() => void)[] = [];
const mockAnimation = { duration: jest.fn().mockReturnThis(), easing: jest.fn().mockReturnThis() };
const mockPlatform = { OS: 'ios' };
const mockGestureHandlerScrollView = jest.fn();
const mockTriggerLayout: { current?: (e: unknown) => void } = {};

jest.mock('react', () => {
	const actual = jest.requireActual('react');
	return {
		...actual,
		useTransition: () => [false, (callback: () => void) => mockPendingTransitions.push(callback)],
	};
});

import { act, fireEvent, render, screen } from '@testing-library/react';

import { TreeCombobox, TreeComboboxContent, TreeComboboxTrigger } from './tree-combobox';

jest.mock(
	'@wcpos/utils/platform',
	() => ({
		Platform: mockPlatform,
	}),
	{ virtual: true }
);

jest.mock('react-native-gesture-handler', () => ({
	ScrollView: mockGestureHandlerScrollView,
}));

// The shared sizing module now imports the optional safe-area context.
jest.mock('react-native-safe-area-context', () => ({
	SafeAreaInsetsContext: require('react').createContext(null),
	useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

jest.mock('../keyboard-controller', () => ({
	KeyboardAvoidingView: jest.requireActual('react-native').View,
	useKeyboardState: () => false,
}));
jest.mock('react-native', () => ({
	...jest.requireActual('react-native'),
	useWindowDimensions: () => ({ width: 1024, height: 768, scale: 1, fontScale: 1 }),
}));

jest.mock('react-native-reanimated', () => ({
	Keyframe: jest.fn(() => ({ duration: jest.fn() })),
	Easing: { bezier: () => (value: number) => value },
	ReduceMotion: { System: 'system' },
	useSharedValue: (value: unknown) => jest.requireActual('react').useRef({ value }).current,
	useAnimatedStyle: () => ({}),
	withTiming: (value: unknown) => value,
	__esModule: true,
	default: {
		View: ({ children, ...props }: any) => <div {...props}>{children}</div>,
	},
	...Object.fromEntries(
		'FadeIn FadeOut SlideInLeft SlideOutLeft SlideInRight SlideOutRight SlideInDown SlideOutDown'
			.split(' ')
			.map((name) => [name, mockAnimation])
	),
}));

jest.mock('@rn-primitives/popover', () => {
	const React = require('react');
	return {
		Root: ({ children }: any) => <>{children}</>,
		Trigger: ({ children, onLayout, ...props }: any) => {
			mockTriggerLayout.current = onLayout;
			return <button {...props}>{children}</button>;
		},
		Portal: ({ children }: any) => <>{children}</>,
		Overlay: ({ children, ...props }: any) => <div {...props}>{children}</div>,
		Content: ({
			children,
			style,
			className,
			align: _align,
			sideOffset: _sideOffset,
			...props
		}: any) => (
			<div
				data-testid="tree-combobox-content"
				data-classname={className}
				// A width and a caller's cap arrive as an RN style array; the DOM takes one object.
				style={Array.isArray(style) ? Object.assign({}, ...style) : style}
				{...props}
			>
				{children}
			</div>
		),
		useRootContext: () => ({ open: true, onOpenChange: jest.fn() }),
	};
});

jest.mock('../input', () => ({
	Input: ({ value, onChangeText, placeholder, ...props }: any) => (
		<input
			aria-label={placeholder}
			value={value ?? ''}
			onChange={(event) => onChangeText?.(event.currentTarget.value)}
			{...props}
		/>
	),
}));

jest.mock('../virtualized-list', () => ({
	Root: ({ children, style: _style, ...props }: any) => (
		<div data-testid="tree-combobox-list-root" style={{ flex: 1 }} {...props}>
			{children}
		</div>
	),
	List: ({ data, renderItem, parentProps, renderScrollComponent }: any) => (
		<div
			data-testid="tree-combobox-list-parent"
			data-uses-gesture-scroll-view={String(renderScrollComponent === mockGestureHandlerScrollView)}
			style={parentProps?.style}
		>
			{data.map((item: any, index: number) => (
				<div key={item.value}>{renderItem({ item, index })}</div>
			))}
		</div>
	),
	Item: ({ children }: any) => <>{children}</>,
}));

// The rows are MenuRows; jsdom has no matchMedia for the hover gate.
jest.mock('../lib/device', () => ({
	...jest.requireActual('../lib/device'),
	usePointer: () => 'coarse',
}));

jest.mock('../icon', () => ({
	Icon: ({ name }: any) => <span>{name}</span>,
}));

jest.mock('../text', () => ({
	Text: ({ children }: any) => <span>{children}</span>,
	TextClassContext: { Provider: ({ children }: any) => <>{children}</> },
}));

jest.mock('../lib/use-arrow-key-navigation', () => ({
	useArrowKeyNavigation: jest.fn(),
}));

describe('TreeCombobox native content', () => {
	beforeEach(() => {
		mockPendingTransitions.length = 0;
		mockPlatform.OS = 'ios';
	});

	it('keeps typed search text immediately visible while tree filtering is deferred', () => {
		render(
			<TreeCombobox options={[{ value: '1', label: 'Clothing' }]}>
				<TreeComboboxTrigger>Open</TreeComboboxTrigger>
				<TreeComboboxContent searchPlaceholder="Search categories" />
			</TreeCombobox>
		);

		const input = screen.getByLabelText('Search categories') as HTMLInputElement;
		fireEvent.change(input, { target: { value: 'shirts' } });

		expect(input.value).toBe('shirts');
		expect(mockPendingTransitions).toHaveLength(1);
	});

	it('caps the native virtualized list height for long lists', () => {
		const options = Array.from({ length: 20 }, (_, index) => ({
			value: String(index),
			label: `Category ${index}`,
		}));

		render(
			<TreeCombobox options={options} defaultExpanded="all">
				<TreeComboboxTrigger>Open</TreeComboboxTrigger>
				<TreeComboboxContent searchPlaceholder="Search categories" estimatedItemSize={36} />
			</TreeCombobox>
		);

		const listRoot = screen.getByTestId('tree-combobox-list-root');

		expect(listRoot.parentElement).toHaveStyle({ height: '236px' });
		expect(listRoot.parentElement).toHaveStyle({ maxHeight: '236px' });
		expect(listRoot).toHaveStyle({ flex: '1' });
		expect(screen.getByTestId('tree-combobox-list-parent')).toHaveStyle({ height: '100%' });
	});

	// The trigger width is the overlay's (`fit`): pinned under `matchWidth`, and the native cap stays.
	it.each([
		[true, { width: '240px', maxHeight: '300px' }],
		[false, { maxHeight: '300px' }],
	] as const)('matchWidth=%s sizes the anchored panel %j', (matchWidth, style) => {
		render(
			<TreeCombobox options={[{ value: '1', label: 'Category 1' }]}>
				<TreeComboboxTrigger>Open</TreeComboboxTrigger>
				<TreeComboboxContent matchWidth={matchWidth} searchPlaceholder="Search categories" />
			</TreeCombobox>
		);
		act(() => mockTriggerLayout.current?.({ nativeEvent: { layout: { width: 240 } } }));
		const content = screen.getByTestId('tree-combobox-content');
		expect(content).toHaveStyle(style);
		if (!matchWidth) expect(content.style.width).toBe('');
	});

	it('uses the gesture-handler scroll view for Android popover lists', () => {
		mockPlatform.OS = 'android';

		render(
			<TreeCombobox options={[{ value: '1', label: 'Category 1' }]} defaultExpanded="all">
				<TreeComboboxTrigger>Open</TreeComboboxTrigger>
				<TreeComboboxContent searchPlaceholder="Search categories" estimatedItemSize={36} />
			</TreeCombobox>
		);

		expect(screen.getByTestId('tree-combobox-list-parent')).toHaveAttribute(
			'data-uses-gesture-scroll-view',
			'true'
		);
	});

	it('shrinks the native virtualized list height for short lists', () => {
		render(
			<TreeCombobox
				options={[
					{ value: '1', label: 'Category 1' },
					{ value: '2', label: 'Category 2' },
				]}
				defaultExpanded="all"
			>
				<TreeComboboxTrigger>Open</TreeComboboxTrigger>
				<TreeComboboxContent searchPlaceholder="Search categories" estimatedItemSize={24} />
			</TreeCombobox>
		);

		const listRoot = screen.getByTestId('tree-combobox-list-root');

		expect(listRoot.parentElement).toHaveStyle({ height: '72px' });
		expect(listRoot.parentElement).toHaveStyle({ maxHeight: '236px' });
	});
});
