/** @jest-environment jsdom */
import * as React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { DeviceScope } from '../lib/device';
import { Text } from '../text';
import { GrowKeypad } from './index';

// The grow is the web presentation: load the web primitive (Radix under react-native-web), as the
// keypads' suites do.
jest.mock('@rn-primitives/popover', () =>
	jest.requireActual(
		require.resolve('@rn-primitives/popover').replace(/index\.js$/, 'popover.web.js')
	)
);
jest.mock('react-native-reanimated', () => {
	const animation = { duration: () => animation, easing: () => animation };
	const mod: Record<string | symbol, unknown> = {
		__esModule: true,
		Keyframe: jest.fn(() => ({ duration: jest.fn() })),
		Easing: { bezier: jest.fn() },
		ReduceMotion: { System: 'system' },
		useSharedValue: (value: unknown) => jest.requireActual('react').useRef({ value }).current,
		useAnimatedStyle: () => ({}),
		withTiming: (value: unknown) => value,
	};
	return new Proxy(mod, { get: (target, key) => target[key] ?? animation });
});
jest.mock('../keyboard-controller', () => ({ KeyboardAvoidingView: () => null }));
jest.mock('react-native-safe-area-context', () => ({
	useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('expo-haptics', () => ({ impactAsync: jest.fn() }));
jest.mock('../loader', () => ({ Loader: () => null }));
jest.mock('../icon', () => ({
	Icon: ({ name }: { name: string }) => <span data-icon={name} />,
}));

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

// The four density steps' box heights: the clip was drawn for 36, the box is now 40/44/52.
it.each([
	[36, '6px'],
	[40, '4px'],
	[44, '2px'],
	[52, '-2px'],
])(
	'a %i px box: the grow starts from it (--grow-inset %s, the cell and the row)',
	async (height, inset) => {
		const rect = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
		rect.mockReturnValue({ top: 100, height } as DOMRect);
		render(
			<DeviceScope phone={false}>
				<GrowKeypad
					rows={[[{ display: <Text testID="grow-value">3</Text>, span: 3 }]]}
					ruled={1}
					cell={56}
					align="center"
					animation={{ down: 'web:animate-quantity-grow', up: 'web:animate-quantity-grow-up' }}
					decimalSeparator="."
					onPress={jest.fn()}
					onOpen={jest.fn()}
					onClose={jest.fn()}
				>
					<button data-testid="grow-trigger">3</button>
				</GrowKeypad>
			</DeviceScope>
		);
		fireEvent.click(screen.getByTestId('grow-trigger'));
		await act(async () => jest.runOnlyPendingTimers());
		const panel = screen.getByTestId('grow-value').closest('[data-grow]') as HTMLElement;
		expect(panel.style.getPropertyValue('--grow-inset')).toBe(inset);
		expect(panel.style.getPropertyValue('--grow-cell')).toBe('56px');
		expect(panel.style.getPropertyValue('--grow-row')).toBe('48px');
		rect.mockRestore();
	}
);
