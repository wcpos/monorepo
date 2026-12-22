import { act, renderHook } from '@testing-library/react';

import {
	clearCashierCapabilities,
	recordCashierProfile,
	useCapabilitiesConfirmed,
} from '../../src/user-db';

it('E3 F10 any list written this session confirms that cashier, even if unchanged', async () => {
	const credentials = {
		uuid: 'one',
		getLatest: () => ({ capabilities: undefined }),
		incrementalPatch: jest.fn(async () => {
			expect(result.current).toBe(false);
		}),
	};
	const { result } = renderHook(() => useCapabilitiesConfirmed(credentials as never));
	const other = renderHook(() => useCapabilitiesConfirmed({ uuid: 'two' } as never));
	const record = (registry: boolean) =>
		recordCashierProfile(
			{} as never,
			credentials as never,
			{ capabilities: [] },
			{
				userUuid: 'user',
				siteUuid: 'site',
				registry,
			}
		);
	expect(result.current).toBe(false);
	await act(() => record(false));
	expect(result.current).toBe(true);
	expect(other.result.current).toBe(false);
	await act(async () => {
		expect(await clearCashierCapabilities(credentials as never)).toBe(false);
	});
	expect(result.current).toBe(false);
	await act(() => record(true));
	expect(result.current).toBe(true);
	expect(other.result.current).toBe(false);
	await act(async () => {
		expect(await clearCashierCapabilities(credentials as never)).toBe(false);
	});
	expect(result.current).toBe(false);
});
