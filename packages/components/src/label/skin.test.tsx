import * as React from 'react';

import { render, screen } from '@testing-library/react';

import { Label } from './index';

jest.mock('@rn-primitives/label', () => ({
	Text: ({ children, className }: React.PropsWithChildren<{ className?: string }>) => (
		<span className={className}>{children}</span>
	),
}));

it('uses the controls-tier skin', () => {
	render(<Label>Name</Label>);
	// On web the label dims with the disabled control beside it (its peer).
	expect(screen.getByText('Name')).toHaveClass(
		'text-muted-foreground',
		'text-sm',
		'web:peer-disabled:opacity-45'
	);
});
