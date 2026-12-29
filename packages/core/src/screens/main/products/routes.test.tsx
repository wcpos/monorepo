/** @jest-environment jsdom */
import * as React from 'react';

import { render, screen } from '@testing-library/react';

import ProductsRoute from '../../../../../../apps/main/app/(app)/(drawer)/products';

// The offline fallback's empty state reaches expo-linking (ESM) through its docs link.
jest.mock('@wcpos/components/empty-state', () => ({ EmptyState: () => null }));
jest.mock('../../../contexts/translations', () => ({ useT: () => (key: string) => key }));
jest.mock(
	'@wcpos/core/screens/main/components/pro-guard',
	() => ({
		withProAccess: (Component: React.ComponentType) => () => (
			<div data-testid="route-guard">
				<Component />
			</div>
		),
	}),
	{ virtual: true }
);
jest.mock(
	'@wcpos/core/screens/main/rest/lazy',
	() => ({
		loadRest: () =>
			Promise.resolve({ ProductsScreen: () => <div data-testid="products-screen" /> }),
	}),
	{ virtual: true }
);
it('exports the screen without wrapping the management bar in the guard', async () => {
	render(<ProductsRoute />);
	expect(await screen.findByTestId('products-screen')).toBeTruthy();
	expect(screen.queryByTestId('route-guard')).toBeNull();
});
