import * as React from 'react';

import { render, screen } from '@testing-library/react';

import { Label } from './index';

jest.mock('@rn-primitives/label', () => ({
	Text: ({ children, className }: React.PropsWithChildren<{ className?: string }>) =>
		React.createElement('span', { className }, children),
}));

it('uses the controls-tier skin', () => {
	render(React.createElement(Label, null, 'Name'));
	// On web the label dims with the disabled control beside it (its peer).
	expect(screen.getByText('Name')).toHaveClass(
		'text-muted-foreground',
		'text-sm',
		'web:peer-disabled:opacity-45'
	);
});
