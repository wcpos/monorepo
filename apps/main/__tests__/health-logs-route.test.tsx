import type * as React from 'react';

const mockMarkAsRead = jest.fn();
const mockLoad = jest.fn<Promise<{ LogsScreen: () => null }>, []>();

jest.mock('expo-router', () => {
	const React = require('react') as typeof import('react');
	return {
		useFocusEffect: (callback: () => void) => React.useEffect(() => callback(), [callback]),
	};
});
jest.mock('../components/unread-logs', () => ({
	useMarkLogsAsRead: () => mockMarkAsRead,
}));
jest.mock('@wcpos/core/screens/main/rest/lazy', () => ({ loadRest: () => mockLoad() }), {
	virtual: true,
});

// The screens' offline fallback (lazy-screen) is not under test; its icons pull uniwind (ESM).
jest.mock('@wcpos/components/empty-state', () => ({ EmptyState: () => null }));
jest.mock('@wcpos/core/contexts/translations', () => ({ useT: () => (key: string) => key }));

beforeEach(() => {
	mockMarkAsRead.mockClear();
	mockLoad.mockReset();
});

/**
 * Renders the route in a fresh module registry, runs `check`, and always unmounts: a tree left
 * mounted after a failed expectation keeps the offline screen retrying on its backoff timer,
 * and Jest never exits.
 */
async function withRoute(check: () => void) {
	await jest.isolateModulesAsync(async () => {
		const React = require('react') as typeof import('react');
		const { act, create } = require('react-test-renderer') as typeof import('react-test-renderer');
		const { default: HealthLogsRoute } =
			require('../app/(app)/(drawer)/health/logs') as typeof import('../app/(app)/(drawer)/health/logs');

		let renderer: ReturnType<typeof create> | undefined;
		try {
			await act(async () => {
				renderer = create(React.createElement(HealthLogsRoute));
			});
			check();
		} finally {
			act(() => renderer?.unmount());
		}
	});
}

it('does not mark logs read while the screen is suspended', async () => {
	mockLoad.mockImplementation(() => new Promise(() => undefined));
	await withRoute(() => expect(mockMarkAsRead).not.toHaveBeenCalled());
});

it('marks logs read once the screen resolves', async () => {
	mockLoad.mockResolvedValue({ LogsScreen: () => null });
	await withRoute(() => expect(mockMarkAsRead).toHaveBeenCalledTimes(1));
});

it('does not mark logs read when the screens chunk did not download (offline)', async () => {
	const error = new Error('Loading module failed.');
	error.name = 'AsyncRequireError';
	mockLoad.mockRejectedValue(error);
	await withRoute(() => {
		expect(mockLoad).toHaveBeenCalledTimes(1);
		expect(mockMarkAsRead).not.toHaveBeenCalled();
	});
});
