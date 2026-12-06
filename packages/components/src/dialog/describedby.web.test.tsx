import * as React from 'react';

import { render, screen } from '@testing-library/react';

import { Text } from '../text';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './index';

jest.mock('@rn-primitives/dialog', () =>
	jest.requireActual('../../../../node_modules/@rn-primitives/dialog/dist/dialog.web.js')
);
jest.mock('expo-router', () => ({ router: { back: jest.fn() } }));
jest.mock('../loader', () => ({ Loader: () => null }));
jest.mock('../icon', () => ({ Icon: () => null }));
jest.mock('react-native-safe-area-context', () => ({
	useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../keyboard-controller', () => ({
	KeyboardAvoidingView: jest.requireActual('react-native').View,
}));
jest.mock('../lib/overlay', () => ({
	__esModule: true,
	...jest.requireActual('../lib/overlay'),
	isWeb: true,
}));

function dialog(withDescription: boolean) {
	return (
		<Dialog open onOpenChange={() => {}}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Email receipt</DialogTitle>
				</DialogHeader>
				{withDescription && <DialogDescription>Send a copy to the customer.</DialogDescription>}
				<Text>Receipt details</Text>
			</DialogContent>
		</Dialog>
	);
}

let warn: jest.SpyInstance;
beforeEach(() => {
	warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	warn.mockRestore();
});

it('without a DialogDescription, the dialog names no description and Radix does not warn', () => {
	render(dialog(false));
	expect(screen.getByRole('dialog')).not.toHaveAttribute('aria-describedby');
	expect(warn.mock.calls.map(([message]) => String(message))).not.toContainEqual(
		expect.stringContaining('Missing `Description`')
	);
});

it('with a DialogDescription, aria-describedby points at it', () => {
	render(dialog(true));
	const id = screen.getByText('Send a copy to the customer.').id;
	expect(id).not.toBe('');
	expect(screen.getByRole('dialog')).toHaveAttribute('aria-describedby', id);
	expect(warn.mock.calls.map(([message]) => String(message))).not.toContainEqual(
		expect.stringContaining('Missing `Description`')
	);
});

it('a description added on a later render gets the reference back', () => {
	const { rerender } = render(dialog(false));
	expect(screen.getByRole('dialog')).not.toHaveAttribute('aria-describedby');
	rerender(dialog(true));
	expect(screen.getByRole('dialog')).toHaveAttribute(
		'aria-describedby',
		screen.getByText('Send a copy to the customer.').id
	);
});
