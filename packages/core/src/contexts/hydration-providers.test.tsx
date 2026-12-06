/** @jest-environment jsdom */
import * as React from 'react';

import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { hideAsync } from 'expo-splash-screen';

import { HydrationProviders } from './hydration-providers';

const mockWarn = jest.fn();
let mockRenderFallback = false;

jest.mock('expo-splash-screen', () => ({
	hideAsync: jest.fn(() => Promise.resolve()),
	preventAutoHideAsync: jest.fn(() => Promise.resolve()),
}));
jest.mock('@wcpos/utils/logger', () => ({
	getLogger: () => ({ warn: (...args: unknown[]) => mockWarn(...args) }),
	getErrorMessage: (error: Error) => error.message,
}));
jest.mock('../screens/splash', () => ({
	Splash: () => null,
	SplashProgressProvider: ({ children }: React.PropsWithChildren) => children,
}));
jest.mock('@wcpos/components/suspense', () => ({ Suspense: React.Suspense }));
jest.mock('@wcpos/components/error-boundary', () => ({
	ErrorBoundary: ({
		children,
		FallbackComponent,
	}: React.PropsWithChildren<{ FallbackComponent: React.ComponentType }>) =>
		mockRenderFallback ? <FallbackComponent /> : children,
}));
jest.mock('@wcpos/components/error-boundary/fallback-screen', () => ({
	FallbackScreen: () => <span>Error fallback</span>,
}));
jest.mock('./app-state', () => ({
	AppStateProvider: ({ children }: React.PropsWithChildren) => children,
}));
jest.mock('./translations', () => ({
	TranslationProvider: ({ children }: React.PropsWithChildren) => children,
	useT: () => (key: string) => key,
}));
jest.mock('./novu', () => ({ NovuProvider: ({ children }: React.PropsWithChildren) => children }));
jest.mock('@wcpos/components/dialog', () => ({
	DialogLabelsProvider: ({ children }: React.PropsWithChildren) => children,
}));
jest.mock('@wcpos/components/property-row', () => ({
	PropertyRowLabelsProvider: ({ children }: React.PropsWithChildren) => children,
}));

beforeEach(() => {
	jest.clearAllMocks();
	mockRenderFallback = false;
});

it('hides the native splash when the hydrated tree commits without the fallback ever rendering', () => {
	render(
		<HydrationProviders>
			<span>Hydrated child</span>
		</HydrationProviders>
	);
	expect(screen.getByText('Hydrated child')).toBeInTheDocument();
	expect(hideAsync).toHaveBeenCalledTimes(1);
});

it('hides the native splash when the error fallback commits', () => {
	mockRenderFallback = true;
	render(<HydrationProviders>{null}</HydrationProviders>);
	expect(screen.getByText('Error fallback')).toBeInTheDocument();
	expect(hideAsync).toHaveBeenCalledTimes(1);
});

it('logs, and does not throw, when hiding the native splash fails', async () => {
	jest.mocked(hideAsync).mockRejectedValueOnce(new Error('no splash'));
	render(<HydrationProviders>{null}</HydrationProviders>);
	await waitFor(() =>
		expect(mockWarn).toHaveBeenCalledWith('Could not hide the native splash screen', {
			context: { source: 'hydrated', error: 'no splash' },
		})
	);
});
