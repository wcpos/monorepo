import * as React from 'react';

import { render, screen } from '@testing-library/react';

import { Tooltip, TooltipContent, TooltipTrigger } from './index';

type MockProps = { children?: React.ReactNode };

// The primitive mounts the portal's children only while the tooltip is open.
let mockOpen = false;

jest.mock('@rn-primitives/tooltip', () => ({
	Root: ({ children }: MockProps) => <>{children}</>,
	Trigger: ({ children }: MockProps) => <>{children}</>,
	Portal: ({ children }: MockProps) => (mockOpen ? <>{children}</> : null),
	Overlay: ({ children }: MockProps) => <>{children}</>,
	Content: ({ children }: MockProps) => <>{children}</>,
}));
jest.mock('../lib/overlay', () => ({
	AnchoredLayer: ({ children }: MockProps) => <div data-testid="layer">{children}</div>,
}));

const tooltip = (showOnNative?: boolean) => (
	<Tooltip showOnNative={showOnNative}>
		<TooltipTrigger>
			<span>trigger</span>
		</TooltipTrigger>
		<TooltipContent>
			<span data-testid="content">hint</span>
		</TooltipContent>
	</Tooltip>
);

beforeEach(() => {
	mockOpen = false;
});

it('mounts the fading layer when the tooltip opens, not with its trigger', () => {
	const { rerender } = render(tooltip(true));
	expect(screen.getByText('trigger')).toBeInTheDocument();
	expect(screen.queryByTestId('layer')).toBeNull();
	mockOpen = true;
	rerender(tooltip(true));
	expect(screen.getByTestId('layer')).toContainElement(screen.getByTestId('content'));
});

it('renders neither layer nor content without showOnNative', () => {
	mockOpen = true;
	render(tooltip());
	expect(screen.getByText('trigger')).toBeInTheDocument();
	expect(screen.queryByTestId('layer')).toBeNull();
	expect(screen.queryByTestId('content')).toBeNull();
});
