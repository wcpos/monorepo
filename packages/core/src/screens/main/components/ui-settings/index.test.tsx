/** @jest-environment jsdom */
import * as React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import type { IconButton } from '@wcpos/components/icon-button';

import { UISettingsDialog } from './index';

type IconButtonProps = React.ComponentProps<typeof IconButton>;

let mockIconButtonProps: IconButtonProps[] = [];
/** What the trigger's Slot merges into its child; only the pass-through test sets it. */
let mockSlotProps: Partial<IconButtonProps> | undefined;

jest.mock('@wcpos/components/dialog', () => {
	const childrenOnly = ({ children }: React.PropsWithChildren) => children;
	return {
		Dialog: ({ open, children }: React.PropsWithChildren<{ open: boolean }>) => (
			<div data-testid="dialog" data-open={String(open)}>
				{children}
			</div>
		),
		DialogBody: childrenOnly,
		DialogContent: childrenOnly,
		DialogFooter: childrenOnly,
		DialogHeader: childrenOnly,
		DialogTitle: childrenOnly,
	};
});
jest.mock('@wcpos/components/tooltip', () => ({
	Tooltip: ({ children }: React.PropsWithChildren) => children,
	TooltipContent: ({ children }: React.PropsWithChildren) => children,
	TooltipTrigger: ({
		children,
		onPress,
	}: {
		children: React.ReactElement<IconButtonProps>;
		onPress: () => void;
	}) => (
		<button data-testid="trigger" onClick={onPress}>
			{mockSlotProps
				? jest.requireActual<typeof import('react')>('react').cloneElement(children, mockSlotProps)
				: children}
		</button>
	),
}));
jest.mock('@wcpos/components/error-boundary', () => ({
	ErrorBoundary: ({ children }: React.PropsWithChildren) => children,
}));
jest.mock('@wcpos/components/icon-button', () => ({
	IconButton: (props: IconButtonProps) => {
		mockIconButtonProps.push(props);
		return null;
	},
}));
jest.mock('@wcpos/components/text', () => ({ Text: 'span' }));
jest.mock('@wcpos/components/form', () => ({}));
jest.mock('@wcpos/components/vstack', () => ({}));
jest.mock('./columns-form', () => ({ columnsFormSchema: { shape: {} } }));
jest.mock('../../../../contexts/translations', () => ({ useT: () => (key: string) => key }));
jest.mock('../../contexts/ui-settings', () => ({}));
jest.mock('@wcpos/query', () => ({}));

const originalE2E = process.env.EXPO_PUBLIC_WCPOS_E2E;
const dialog = (
	<UISettingsDialog
		title="Settings"
		triggerTestID="products-settings-button"
		contentTestID="products-ui-settings"
	>
		<span />
	</UISettingsDialog>
);

afterEach(() => {
	if (originalE2E === undefined) delete process.env.EXPO_PUBLIC_WCPOS_E2E;
	else process.env.EXPO_PUBLIC_WCPOS_E2E = originalE2E;
	mockIconButtonProps = [];
	mockSlotProps = undefined;
	jest.restoreAllMocks();
});

it('E2E bundles trace the settings press and the committed open state', () => {
	process.env.EXPO_PUBLIC_WCPOS_E2E = '1';
	const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
	render(dialog);
	fireEvent.click(screen.getByTestId('trigger'));

	expect(warn.mock.calls).toEqual([
		['WCPOS_E2E ui-settings mount products-settings-button'],
		['WCPOS_E2E ui-settings press products-settings-button'],
		['WCPOS_E2E ui-settings open committed products-settings-button'],
	]);
	expect(screen.getByTestId('dialog').getAttribute('data-open')).toBe('true');
});

it('outside E2E the settings press opens the dialog and logs nothing', () => {
	delete process.env.EXPO_PUBLIC_WCPOS_E2E;
	const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
	render(dialog);
	fireEvent.click(screen.getByTestId('trigger'));

	expect(screen.getByTestId('dialog').getAttribute('data-open')).toBe('true');
	expect(warn.mock.calls.map(([message]) => message)).not.toContainEqual(
		expect.stringContaining('WCPOS_E2E')
	);
});

it('E2E bundles trace each step of a touch on the settings button', () => {
	process.env.EXPO_PUBLIC_WCPOS_E2E = '1';
	const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
	const { unmount } = render(dialog);
	const button = mockIconButtonProps.at(-1);
	button?.onPressIn?.({} as never);
	button?.onPressOut?.({} as never);
	button?.onTouchEnd?.({} as never);
	button?.onTouchCancel?.({} as never);
	unmount();

	expect(warn.mock.calls).toEqual(
		['mount', 'press-in', 'press-out', 'touch-end', 'touch-cancel', 'unmount'].map((what) => [
			`WCPOS_E2E ui-settings ${what} products-settings-button`,
		])
	);
});

it('a re-render in an E2E bundle logs no second mount and no unmount', () => {
	process.env.EXPO_PUBLIC_WCPOS_E2E = '1';
	const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
	render(dialog);
	const rendersBefore = mockIconButtonProps.length;
	fireEvent.click(screen.getByTestId('trigger'));

	expect(mockIconButtonProps.length).toBeGreaterThan(rendersBefore);
	expect(warn.mock.calls.filter(([message]) => /mount/.test(message))).toEqual([
		['WCPOS_E2E ui-settings mount products-settings-button'],
	]);
});

it.each([undefined, ''])('with the E2E flag %j the button is the plain IconButton', (flag) => {
	if (flag === undefined) delete process.env.EXPO_PUBLIC_WCPOS_E2E;
	else process.env.EXPO_PUBLIC_WCPOS_E2E = flag;
	const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
	const { unmount } = render(dialog);
	fireEvent.click(screen.getByTestId('trigger'));
	unmount();

	expect(mockIconButtonProps.length).toBeGreaterThan(0);
	for (const props of mockIconButtonProps)
		expect(Object.keys(props).sort()).toEqual(['accessibilityLabel', 'name', 'testID']);
	expect(warn.mock.calls.map(([message]) => message)).not.toContainEqual(
		expect.stringContaining('WCPOS_E2E')
	);
});

it('the traced button passes on the handlers and the ref the trigger gives it', () => {
	process.env.EXPO_PUBLIC_WCPOS_E2E = '1';
	jest.spyOn(console, 'warn').mockImplementation(() => {});
	const handlers = {
		onPressIn: jest.fn(),
		onPressOut: jest.fn(),
		onTouchEnd: jest.fn(),
		onTouchCancel: jest.fn(),
	};
	const ref = React.createRef<never>();
	mockSlotProps = { ...handlers, ref };
	render(dialog);
	const button = mockIconButtonProps.at(-1);

	expect(button?.ref).toBe(ref);
	for (const name of ['onPressIn', 'onPressOut', 'onTouchEnd', 'onTouchCancel'] as const) {
		const event = {} as never;
		button?.[name]?.(event);
		expect(handlers[name]).toHaveBeenCalledTimes(1);
		expect(handlers[name].mock.calls[0][0]).toBe(event);
	}
	expect(console.warn).toHaveBeenCalledWith(
		'WCPOS_E2E ui-settings press-in products-settings-button'
	);
});
