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
	const { result, rerender } = renderHook(
		(registry: boolean) => useCapabilitiesConfirmed(credentials as never, registry),
		{ initialProps: false }
	);
	const other = renderHook(
		(registry: boolean) => useCapabilitiesConfirmed({ uuid: 'two' } as never, registry),
		{ initialProps: false }
	);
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
	rerender(true);
	expect(result.current).toBe(false);
	rerender(false);
	expect(result.current).toBe(true);
	await act(async () => {
		expect(await clearCashierCapabilities(credentials as never)).toBe(false);
	});
	expect(result.current).toBe(false);
	rerender(true);
	other.rerender(true);
	await act(() => record(true));
	expect(result.current).toBe(true);
	expect(other.result.current).toBe(false);
	rerender(false);
	expect(result.current).toBe(false);
	rerender(true);
	await act(async () => {
		expect(await clearCashierCapabilities(credentials as never)).toBe(false);
	});
	expect(result.current).toBe(false);
});
