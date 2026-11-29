/** @jest-environment jsdom */
import { renderHook } from '@testing-library/react';

import { COST_FIELD, useWithheldFields } from './withheld-fields';
import { WithheldFieldsProvider } from './withheld-fields-provider';

jest.mock('../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ known: true, caps: { canViewCosts: false } }),
}));

it('the provider reads the capability source', () => {
	expect(renderHook(useWithheldFields, { wrapper: WithheldFieldsProvider }).result.current).toEqual(
		new Set([COST_FIELD])
	);
});
