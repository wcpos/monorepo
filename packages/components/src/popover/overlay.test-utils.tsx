import * as React from 'react';
import type { ViewProps } from 'react-native';

const mockView = ({ children, className, testID, role, ...rest }: ViewProps) =>
	React.createElement(
		'div',
		{
			className,
			role,
			'data-testid': testID,
			onClick: (rest as { onPress?: () => void }).onPress,
			onMouseDown: (rest as { onPressIn?: () => void }).onPressIn,
		},
		children
	);
export const mockOnOpenChange = jest.fn();
jest.mock('react-native', () => ({
	...jest.requireActual('react-native'),
	View: mockView,
	Text: mockView,
	useWindowDimensions: () => ({ width: 1024, height: 768, scale: 1, fontScale: 1 }),
}));
jest.mock('../keyboard-controller', () => ({ KeyboardAvoidingView: () => null }));
jest.mock('react-native-safe-area-context', () => ({
	// A searched list's frame reads the insets context directly (`native-popover-sizing`).
	SafeAreaInsetsContext: jest.requireActual('react').createContext(null),
	useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
const mockAnimation = { duration: jest.fn().mockReturnThis(), easing: jest.fn().mockReturnThis() };
jest.mock('react-native-reanimated', () => ({
	__esModule: true,
	default: { View: () => null },
	Keyframe: jest.fn(() => ({ duration: jest.fn() })),
	Easing: { bezier: jest.fn() },
	ReduceMotion: { System: 'system' },
	useSharedValue: (value: unknown) => jest.requireActual('react').useRef({ value }).current,
	useAnimatedStyle: () => ({}),
	withTiming: (value: unknown) => value,
	...Object.fromEntries(
		'FadeIn FadeOut SlideInLeft SlideOutLeft SlideInRight SlideOutRight SlideInDown SlideOutDown'
			.split(' ')
			.map((name) => [name, mockAnimation])
	),
}));
jest.mock('../text', () => ({
	TextClassContext: React.createContext(''),
	Text: ({ children }: React.PropsWithChildren) => <span>{children}</span>,
}));
jest.mock('../icon', () => ({ Icon: () => null }));

export function mockPrimitive() {
	const { View: Part } = jest.requireMock('react-native');
	return {
		...Object.fromEntries(
			'Root Portal Overlay Trigger Item Label Separator SubContent SubTrigger CheckboxItem RadioItem'
				.split(' ')
				.map((name) => [name, Part])
		),
		Content: ({ children, ...props }: ViewProps) => (
			<Part {...props}>
				<div data-testid="primitive-content">{children}</div>
			</Part>
		),
		useRootContext: () => ({ open: true, onOpenChange: mockOnOpenChange }),
		useSubContext: () => ({ open: true }),
	};
}
