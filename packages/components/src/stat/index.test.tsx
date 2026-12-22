import * as React from 'react';
import { Platform } from 'react-native';

import { fireEvent, render, screen } from '@testing-library/react';

import { DeviceScope } from '../lib/device';
import { Stat } from './index';

// Keep react-native-web's press behaviour; expose classes because Jest does not compile Uniwind.
jest.mock('react-native', () => {
	const actual = jest.requireActual('react-native');
	return {
		...actual,
		View: ({
			testID,
			className,
			children,
		}: React.PropsWithChildren<{ testID?: string; className?: string }>) =>
			React.createElement('div', { 'data-testid': testID, 'data-classes': className }, children),
		Pressable: ({
			className,
			...props
		}: import('react-native').PressableProps & { className?: string }) =>
			React.createElement(actual.Pressable, { ...props, dataSet: { classes: className } }),
	};
});
const mockImpact = jest.fn();
jest.mock('expo-haptics', () => ({
	impactAsync: (...args: unknown[]) => mockImpact(...args),
	ImpactFeedbackStyle: { Light: 'light' },
}));

const classes = (node: HTMLElement) => node.dataset.classes ?? '';

it('a stat without onPress is a plain view, no control', () => {
	render(<Stat value={3} label="Errors" testID="stat" />);
	expect(screen.queryByRole('button')).toBeNull();
	expect(screen.getByTestId('stat').tagName).toBe('DIV');
	expect(screen.getByText('3')).toBeInTheDocument();
});

it.each(['fine', 'coarse'] as const)(
	'a pressable stat is a button named by its label, washed on press, hovered on a fine pointer only (%s)',
	(pointer) => {
		const onPress = jest.fn();
		render(
			<DeviceScope pointer={pointer}>
				<Stat value={1234} label="Errors" tone="bad" onPress={onPress} testID="stat" />
			</DeviceScope>
		);
		const button = screen.getByRole('button', { name: 'Errors' });
		expect(button).toBe(screen.getByTestId('stat'));
		expect(classes(button)).toContain('active:bg-accent');
		expect(classes(button)).not.toContain('bg-accent/50');
		if (pointer === 'fine') expect(classes(button)).toContain('web:hover:bg-accent');
		else expect(classes(button)).not.toContain('hover:');
		fireEvent.click(button);
		expect(onPress).toHaveBeenCalledTimes(1);
	}
);

it('a pressed stat gives the light haptic on native', () => {
	const os = Platform.OS;
	(Platform as { OS: string }).OS = 'ios';
	try {
		mockImpact.mockClear();
		render(<Stat value={1} label="Errors" onPress={jest.fn()} />);
		fireEvent.click(screen.getByRole('button', { name: 'Errors' }));
		expect(mockImpact).toHaveBeenCalledTimes(1);
	} finally {
		(Platform as { OS: string }).OS = os;
	}
});
