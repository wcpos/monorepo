/** @jest-environment jsdom */
import * as React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { lazyRest } from './lazy-screen';

const mockLoadRest = jest.fn();
let mockOnline = false;

jest.mock('@wcpos/core/screens/main/rest/lazy', () => ({ loadRest: () => mockLoadRest() }), {
	virtual: true,
});
// The empty state's docs link reaches expo-linking (ESM).
jest.mock('@wcpos/components/docs-link', () => ({ DocsLink: () => null }));
jest.mock('../../../contexts/translations', () => ({
	useT: () => jest.requireActual('../../../../jest/translate').createTestT(),
}));

it('says the screen needs a connection until the chunk downloads, then shows it', async () => {
	mockLoadRest.mockImplementation(() => {
		if (mockOnline) return Promise.resolve({ OrdersScreen: () => <div data-testid="screen" /> });
		const error = new Error('Loading module failed.');
		error.name = 'AsyncRequireError';
		return Promise.reject(error);
	});
	const Screen = lazyRest((rest) => rest.OrdersScreen);
	render(
		<React.Suspense fallback={null}>
			<Screen />
		</React.Suspense>
	);
	await screen.findByTestId('screen-needs-connection');
	expect(mockLoadRest).toHaveBeenCalledTimes(1);
	// Retry tries again now, still offline: the line stays.
	await act(async () => {
		fireEvent.click(screen.getByTestId('screen-needs-connection-retry'));
	});
	expect(mockLoadRest).toHaveBeenCalledTimes(2);
	await screen.findByTestId('screen-needs-connection');
	mockOnline = true;
	await act(async () => {
		window.dispatchEvent(new Event('online'));
	});
	await screen.findByTestId('screen');
});
