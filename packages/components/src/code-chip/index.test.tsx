import * as React from 'react';
import { Platform } from 'react-native';

import { fireEvent, render, screen } from '@testing-library/react';

import { DeviceScope } from '../lib/device';
import { CodeChip } from './index';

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

it('a code outside the catalogue is a plain view, never a dead link', () => {
	render(<CodeChip code="SYNC132" testID="code" />);
	expect(screen.queryByRole('button')).toBeNull();
	expect(screen.getByTestId('code').tagName).toBe('DIV');
	expect(classes(screen.getByTestId('code'))).toContain('bg-bad/15');
});

it.each(['fine', 'coarse'] as const)(
	'a catalogued code is a button named by the code, a step deeper on press, hovered on a fine pointer only (%s)',
	(pointer) => {
		const onPress = jest.fn();
		render(
			<DeviceScope pointer={pointer}>
				<CodeChip code="SYNC132" onPress={onPress} testID="code" />
			</DeviceScope>
		);
		const button = screen.getByRole('button', { name: 'SYNC132' });
		expect(button).toBe(screen.getByTestId('code'));
		expect(classes(button).split(' ')).toEqual(
			expect.arrayContaining(['bg-bad/15', 'active:bg-bad/20'])
		);
		if (pointer === 'fine') expect(classes(button)).toContain('web:hover:bg-bad/20');
		else expect(classes(button)).not.toContain('hover:');
		fireEvent.click(button);
		expect(onPress).toHaveBeenCalledTimes(1);
	}
);

it('a pressed code gives the light haptic on native', () => {
	const os = Platform.OS;
	(Platform as { OS: string }).OS = 'ios';
	try {
		mockImpact.mockClear();
		render(<CodeChip code="SYNC132" onPress={jest.fn()} />);
		fireEvent.click(screen.getByRole('button', { name: 'SYNC132' }));
		expect(mockImpact).toHaveBeenCalledTimes(1);
	} finally {
		(Platform as { OS: string }).OS = os;
	}
});
