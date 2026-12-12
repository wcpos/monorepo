/**
 * @jest-environment jsdom
 */
import * as React from 'react';

import { render } from '@testing-library/react';

import { RegisterAmount } from './register-amount';

/**
 * Every field box draws the red `invalid` state on a form error (owner ruling 2026-12-08): the
 * composed amount hands its `aria-invalid` to the box it composes, not only to the numerals.
 */
const mockRoot = jest.fn();
jest.mock('@wcpos/components/input', () => {
	function Part({ children }: { children?: React.ReactNode }) {
		return <>{children}</>;
	}
	return {
		Input: {
			Root: (props: { invalid?: boolean; children?: React.ReactNode }) => {
				mockRoot(props.invalid);
				return <>{props.children}</>;
			},
			Left: Part,
			Right: Part,
			InputField: () => null,
		},
	};
});
jest.mock('@wcpos/components/pressable-surface', () => ({ PressableSurface: () => null }));
jest.mock('../../hooks/use-currency-format', () => ({
	useCurrencyFormat: () => ({ prefix: '$', suffix: '', format: (n: number) => `$${n.toFixed(2)}` }),
}));

it.each([
	[true, true],
	[false, false],
	[undefined, false],
] as const)('aria-invalid %s draws the box invalid: %s', (ariaInvalid, invalid) => {
	render(
		<RegisterAmount value="" onChangeText={jest.fn()} testID="amount" aria-invalid={ariaInvalid} />
	);
	expect(mockRoot).toHaveBeenLastCalledWith(invalid);
});
