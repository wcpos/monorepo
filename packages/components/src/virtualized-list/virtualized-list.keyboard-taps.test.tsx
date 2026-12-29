/**
 * Regression pin for monorepo#4374: with the soft keyboard open, React Native's default gives the
 * first tap on a list to the keyboard, so the row never acts. The native list asks for `handled`
 * unless a caller whose fields save on blur says `never`.
 */
import * as React from 'react';

import { render } from '@testing-library/react';

import { List } from './virtualized-list';

import type { ListProps } from './types';

type Taps = Pick<ListProps<string>, 'keyboardShouldPersistTaps'>;

let mockCaptured: Taps;

// Capture the props the native list receives instead of laying anything out.
jest.mock('@shopify/flash-list', () => ({
	FlashList: (props: Taps) => {
		mockCaptured = props;
		return null;
	},
}));

it.each<[string, Taps, string]>([
	['no prop', {}, 'handled'],
	['undefined', { keyboardShouldPersistTaps: undefined }, 'handled'],
	['never', { keyboardShouldPersistTaps: 'never' }, 'never'],
])('hands FlashList the keyboard tap rule (%s)', (_, props, expected) => {
	render(<List data={['a']} renderItem={() => null} estimatedItemSize={50} {...props} />);
	expect(mockCaptured.keyboardShouldPersistTaps).toBe(expected);
});
