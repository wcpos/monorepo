import * as fs from 'fs';
import * as path from 'path';

import * as React from 'react';

import { render, screen } from '@testing-library/react';
import { withTiming } from 'react-native-reanimated';

import { Switch } from './index';
import { CROSSFADE } from '../lib/motion';

const source = fs.readFileSync(path.join(__dirname, 'index.tsx'), 'utf8');

let mockOS = 'web';
jest.mock('react-native', () => {
	const actual = jest.requireActual('react-native');
	const { createElement } = jest.requireActual('react');
	return {
		...actual,
		// `Switch` is picked per platform at import; pick it per render, so one suite draws both.
		Platform: {
			...actual.Platform,
			select:
				(options: { web: React.ComponentType; default: React.ComponentType }) => (props: object) =>
					createElement(mockOS === 'web' ? options.web : options.default, props),
		},
	};
});
jest.mock('react-native-reanimated', () => ({
	...jest.requireActual('react-native-reanimated'),
	useAnimatedStyle: (style: () => object) => style(),
	withTiming: jest.fn((value: number) => value),
}));
jest.mock('uniwind', () => ({ useCSSVariable: () => ['border', 'primary'] }));
jest.mock('../label', () => ({ Label: () => null }));
jest.mock('@rn-primitives/switch', () => ({
	Root: ({ children, className }: React.PropsWithChildren<{ className?: string }>) => (
		<div data-testid="track" className={className}>
			{children}
		</div>
	),
	Thumb: ({ className }: { className?: string }) => (
		<div data-testid="thumb" className={className} />
	),
}));

it('uses the controls-tier skin', () => {
	mockOS = 'web';
	const { unmount } = render(<Switch onCheckedChange={() => {}} checked={false} />);
	expect(screen.getByTestId('track')).toHaveClass('h-5', 'w-8.5', 'bg-border');
	expect(screen.getByTestId('thumb')).toHaveClass('size-4', 'bg-card');
	unmount();
	// Native paints the track colour on the thumb's clock, so neither leads.
	mockOS = 'ios';
	jest.mocked(withTiming).mockClear();
	render(<Switch onCheckedChange={() => {}} checked={false} />);
	expect(jest.mocked(withTiming).mock.calls.map(([, config]) => config?.duration)).toEqual([
		CROSSFADE,
		CROSSFADE,
	]);
	expect(source).not.toContain('focus-visible');
	expect(source).not.toContain('getTranslateX');
	expect(source).not.toContain('px-px');
});

it('the rows a native switch sits in carry no row floor, so stacked switches keep the web pitch', () => {
	// The 44 pt press square overflows the drawn track and its row (Paul: a 44 row read too wide);
	// geometry.test.tsx pins that the square still covers the track.
	expect(source).not.toContain('min-h-row');
	expect(fs.readFileSync(path.join(__dirname, '../form/switch.tsx'), 'utf8')).not.toContain(
		'min-h-row'
	);
});
