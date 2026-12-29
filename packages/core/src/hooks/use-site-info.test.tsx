/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react';

import { useSiteInfo } from './use-site-info';

jest.mock('@wcpos/query/user-db', () => jest.requireActual('../../../query/src/user-db/sites'));

const mockGet = jest.fn();
const mockIncrementalPatch = jest.fn();
const mockError = jest.fn();
const mockHttp = { get: mockGet };
const mockWakeCallbacks: (() => void)[] = [];
const mockSite = {
	uuid: 'site-1',
	collection: { database: { upsertLocal: jest.fn() } },
	wp_api_url: 'https://store.example.test/wp-json/',
	url: 'https://store.example.test',
	incrementalPatch: mockIncrementalPatch,
	getLatest: () => ({ deleted: false }),
};

jest.mock('@wcpos/hooks/use-http-client', () => ({
	useHttpClient: () => mockHttp,
	// The real predicate — a hand-written stub here would ratify the test instead
	// of checking the guard the hook actually uses.
	isAsleepBlock: jest.requireActual('@wcpos/hooks/use-http-client/request-state-manager')
		.isAsleepBlock,
	requestStateManager: {
		onWake: (callback: () => void) => {
			mockWakeCallbacks.push(callback);
			return () => {
				const index = mockWakeCallbacks.indexOf(callback);
				if (index !== -1) mockWakeCallbacks.splice(index, 1);
			};
		},
	},
}));

jest.mock('@wcpos/utils/logger', () => ({
	...jest.requireActual('@wcpos/utils/logger'),
	// Delegate lazily: `request-state-manager` calls getLogger at module scope,
	// which the mock factory reaches before `mockError` is initialised.
	getLogger: () => ({
		error: (...args: unknown[]) => mockError(...args),
		debug: () => undefined,
		warn: () => undefined,
		info: () => undefined,
	}),
}));

const makeAsleepError = () =>
	Object.assign(new Error('App is in background'), {
		isPreFlightBlocked: true,
		blockCode: 'preflight-asleep',
		isSleeping: true,
	});

describe('useSiteInfo', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockWakeCallbacks.length = 0;
		mockGet.mockResolvedValue({
			status: 200,
			data: { wcpos_version: '1.9.6' },
		});
		mockIncrementalPatch.mockResolvedValue(undefined);
	});

	it('cache-busts the site-info GET, so a cached 1.x index answer cannot be written back (AUTH331)', async () => {
		renderHook(() => useSiteInfo({ site: mockSite as never }));

		await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));

		const params = mockGet.mock.calls[0]?.[1]?.params;
		expect(params).toMatchObject({ wcpos: 1 });
		expect(typeof params._wcpos_nocache).toBe('string');
		expect(params._wcpos_nocache).not.toBe('');
	});

	it('preserves the saved license when the site-info response omits it', async () => {
		renderHook(() => useSiteInfo({ site: mockSite as never }));

		await waitFor(() => expect(mockIncrementalPatch).toHaveBeenCalledTimes(1));

		expect(mockIncrementalPatch.mock.calls[0]?.[0]).not.toHaveProperty('license');
	});

	it('patches search_meta_keys when the index carries them, and leaves them alone when it does not', async () => {
		mockGet.mockResolvedValueOnce({
			status: 200,
			data: {
				wcpos_version: '2.0.0',
				search_meta_keys: { customers: ['loyalty_number'], orders: [] },
			},
		});
		renderHook(() => useSiteInfo({ site: mockSite as never }));
		await waitFor(() => expect(mockIncrementalPatch).toHaveBeenCalledTimes(1));
		expect(mockIncrementalPatch.mock.calls[0]?.[0]).toMatchObject({
			search_meta_keys: { customers: ['loyalty_number'], orders: [] },
		});

		mockIncrementalPatch.mockClear();
		renderHook(() => useSiteInfo({ site: mockSite as never }));
		await waitFor(() => expect(mockIncrementalPatch).toHaveBeenCalledTimes(1));
		expect(mockIncrementalPatch.mock.calls[0]?.[0]).not.toHaveProperty('search_meta_keys');
	});

	it('does not report an error when the request is blocked by the asleep pre-flight check', async () => {
		// Regression: mounting in a background tab logged the expected block as a
		// SYNC999 error row ("Failed to fetch site info | App is in background"),
		// which the transport layer itself already suppresses.
		mockGet.mockRejectedValue(makeAsleepError());

		const { result } = renderHook(() => useSiteInfo({ site: mockSite as never }));

		await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(result.current.isLoading).toBe(false));
		expect(mockError).not.toHaveBeenCalled();
		expect(result.current.error).toBeNull();
	});

	it('still reports a genuine fetch failure', async () => {
		// The silence above must be specific to the sleep block: a real failure
		// still has to reach the log, or this guard hides outages.
		mockGet.mockRejectedValue(
			Object.assign(new Error('Request failed with status code 500'), {
				isAxiosError: true,
				response: { status: 500 },
			})
		);

		const { result } = renderHook(() => useSiteInfo({ site: mockSite as never }));

		await waitFor(() => expect(result.current.error).toBe('Request failed with status code 500'));
		// The code of what the store did (SYNC131), not SYNC999's "re-enter and save".
		expect(mockError).toHaveBeenCalledWith(
			'Failed to fetch site info',
			expect.objectContaining({ code: 'SYNC131' })
		);
	});

	it('does not refetch on a wake when nothing was deferred', async () => {
		// This hook is mounted for the whole session in AppLayout, so an unconditional
		// wake tick would re-GET and re-patch mount-only data on every tab switch or
		// window restore.
		renderHook(() => useSiteInfo({ site: mockSite as never }));

		await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));

		await act(async () => {
			for (const callback of [...mockWakeCallbacks]) callback();
		});

		expect(mockGet).toHaveBeenCalledTimes(1);
		expect(mockIncrementalPatch).toHaveBeenCalledTimes(1);
	});

	it('retries the deferred fetch when the app wakes', async () => {
		// Without the retry, wcpos_version — the value the plugin-compat gate reads —
		// stays stale for the whole session, because the effect only fires on mount.
		mockGet
			.mockRejectedValueOnce(makeAsleepError())
			.mockResolvedValue({ status: 200, data: { wcpos_version: '1.9.6' } });

		renderHook(() => useSiteInfo({ site: mockSite as never }));

		await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
		expect(mockIncrementalPatch).not.toHaveBeenCalled();

		await act(async () => {
			for (const callback of [...mockWakeCallbacks]) callback();
		});

		await waitFor(() => expect(mockIncrementalPatch).toHaveBeenCalledTimes(1));
		expect(mockIncrementalPatch.mock.calls[0]?.[0]).toMatchObject({ wcpos_version: '1.9.6' });

		// The deferral is consumed by that retry: later wakes are routine again.
		const callsAfterRetry = mockGet.mock.calls.length;
		await act(async () => {
			for (const callback of [...mockWakeCallbacks]) callback();
		});
		expect(mockGet).toHaveBeenCalledTimes(callsAfterRetry);
	});
});

it('reports a site removed while its info request was in flight', async () => {
	mockGet.mockResolvedValue({ status: 200, data: { wcpos_version: 'new' } });
	const latest = jest.spyOn(mockSite, 'getLatest').mockReturnValue({ deleted: true });
	mockError.mockClear();
	const { result } = renderHook(() => useSiteInfo({ site: mockSite as never }));
	await waitFor(() => expect(result.current.isLoading).toBe(false));
	expect(result.current.error).toBe('Cannot update a removed site');
	expect(mockError).toHaveBeenCalled();
	latest.mockRestore();
});
