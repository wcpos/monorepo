/** @jest-environment jsdom */
import * as React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { UISettingsDialog } from './index';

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
	TooltipTrigger: ({ children, onPress }: React.PropsWithChildren<{ onPress: () => void }>) => (
		<button data-testid="trigger" onClick={onPress}>
			{children}
		</button>
	),
}));
jest.mock('@wcpos/components/error-boundary', () => ({
	ErrorBoundary: ({ children }: React.PropsWithChildren) => children,
}));
jest.mock('@wcpos/components/icon-button', () => ({ IconButton: () => null }));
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
	jest.restoreAllMocks();
});

it('E2E bundles trace the settings press and the committed open state', () => {
	process.env.EXPO_PUBLIC_WCPOS_E2E = '1';
	const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
	render(dialog);
	fireEvent.click(screen.getByTestId('trigger'));

	expect(warn.mock.calls).toEqual([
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
