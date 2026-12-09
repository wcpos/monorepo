import * as fs from 'fs';
import * as path from 'path';

import * as React from 'react';

import { render, screen } from '@testing-library/react';

import { RadioGroup, RadioGroupItem } from './index';

const source = fs.readFileSync(path.join(__dirname, 'index.tsx'), 'utf8');

jest.mock('react-native', () => ({
	...jest.requireActual('react-native'),
	// Keep the classes RN-web drops without Uniwind.
	View: ({ children, className }: React.PropsWithChildren<{ className?: string }>) =>
		React.createElement('div', { className }, children),
}));
jest.mock('@rn-primitives/radio-group', () => ({
	Root: ({ children }: React.PropsWithChildren) => children,
	Item: ({ children, className }: React.PropsWithChildren<{ className?: string }>) =>
		React.createElement('div', { 'data-testid': 'item', className }, children),
	Indicator: ({ children }: React.PropsWithChildren) =>
		React.createElement('div', { 'data-testid': 'indicator' }, children),
}));
jest.mock('../label', () => ({ Label: () => null }));

it('uses the controls-tier skin', () => {
	render(
		React.createElement(
			RadioGroup,
			{ value: 'other' },
			React.createElement(RadioGroupItem, { value: 'first', disabled: true })
		)
	);
	expect(screen.getByTestId('item')).toHaveClass(
		'size-5',
		'border-border',
		'bg-card',
		'opacity-45'
	);
	expect(screen.getByTestId('indicator').firstChild).toHaveClass('size-2.5');
	expect(source).not.toContain('grid');
	expect(source).not.toContain('focus-visible');
});
