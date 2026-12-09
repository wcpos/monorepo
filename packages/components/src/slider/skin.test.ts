import * as React from 'react';

import { render, screen } from '@testing-library/react';

import { Slider } from './index';

jest.mock('@rn-primitives/slider', () => {
	const part = (testID: string) => {
		function Part({
			children,
			className,
			hitSlop,
		}: React.PropsWithChildren<{ className?: string; hitSlop?: number }>) {
			return React.createElement(
				'div',
				{ 'data-testid': testID, className, 'data-hit-slop': hitSlop },
				children
			);
		}
		return Part;
	};
	return { Root: part('root'), Track: part('track'), Range: part('range'), Thumb: part('thumb') };
});

it('uses the controls-tier skin', () => {
	render(React.createElement(Slider, { value: 50, disabled: true }));
	expect(screen.getByTestId('thumb')).toHaveClass('bg-card', 'border-primary', 'block', 'size-5');
	expect(screen.getByTestId('thumb')).toHaveAttribute('data-hit-slop', '12');
	expect(screen.getByTestId('root')).toHaveClass('opacity-45');
});
