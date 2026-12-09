import * as fs from 'fs';
import * as path from 'path';

import * as React from 'react';

import { render, screen } from '@testing-library/react';

import { RadioGroup, RadioGroupItem } from './index';

const source = fs.readFileSync(path.join(__dirname, 'index.tsx'), 'utf8');

jest.mock('react-native', () => ({
	...jest.requireActual('react-native'),
	// Keep the classes RN-web drops without Uniwind.
	View: ({ children, className }: React.PropsWithChildren<{ className?: string }>) => (
		<div className={className}>{children}</div>
	),
}));
jest.mock('@rn-primitives/radio-group', () => ({
	Root: ({ children }: React.PropsWithChildren) => <>{children}</>,
	Item: ({ children, className }: React.PropsWithChildren<{ className?: string }>) => (
		<div data-testid="item" className={className}>
			{children}
		</div>
	),
	Indicator: ({ children }: React.PropsWithChildren) => (
		<div data-testid="indicator">{children}</div>
	),
}));
jest.mock('../label', () => ({ Label: () => null }));

it('uses the controls-tier skin', () => {
	render(
		<RadioGroup value="other">
			<RadioGroupItem value="first" disabled />
		</RadioGroup>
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
