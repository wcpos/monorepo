import * as fs from 'fs';
import * as path from 'path';

import * as React from 'react';

import { render, screen } from '@testing-library/react';

import { IconButton } from './index';

const source = fs.readFileSync(path.join(__dirname, 'index.tsx'), 'utf8');

jest.mock('react-native', () => ({
	...jest.requireActual('react-native'),
	Pressable: ({ className }: { className?: string }) =>
		React.createElement('div', { 'data-testid': 'surface', className }),
}));
jest.mock('../icon', () => ({ Icon: () => null }));

const button = (props: Pick<React.ComponentProps<typeof IconButton>, 'variant' | 'size'> = {}) =>
	React.createElement(IconButton, {
		name: 'notifications',
		accessibilityLabel: 'Notifications',
		...props,
	});

it('uses the controls-tier skin', () => {
	const { rerender } = render(button());
	expect(screen.getByTestId('surface')).toHaveClass('size-ctl', 'rounded-lg', 'active:bg-accent');
	rerender(button({ size: 'sm' }));
	expect(screen.getByTestId('surface')).toHaveClass('size-8');
	expect(source).not.toContain('focus-visible');
});

it('keeps the muted variant a fraction of the hover wash, distinct from the default', () => {
	render(button({ variant: 'muted' }));
	expect(screen.getByTestId('surface')).toHaveClass(
		'web:hover:bg-accent/15',
		'active:bg-accent/15'
	);
	expect(source).not.toContain('bg-muted/15');
});
