/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';

import { usePrinterCapabilities } from './printers';

const profile = { id: 'counter', name: 'Counter', connectionType: 'network', autoOpenDrawer: true };
const mockTestPrint = jest.fn().mockResolvedValue({ status: null });
let mockDrawer = { registry: false, caps: { canOpenDrawer: false } };
const denied = { registry: true, caps: { canOpenDrawer: false } };

jest.mock('@wcpos/printer', () => ({
	PrinterService: class {
		testPrint = mockTestPrint;
		dispose = async () => {};
	},
	probeVendorEndpoint: jest.fn(),
	usePrinterDiscovery: () => ({ error: null, startScan: jest.fn() }),
}));
jest.mock('@wcpos/query', () => ({
	PrinterProfileNotFoundError: class extends Error {},
	savePrinterProfile: jest.fn(),
}));
jest.mock('../../settings/printer/use-available-printer-profiles', () => ({
	useAvailablePrinterProfiles: () => ({ printers: [profile] }),
}));
jest.mock('../../../../contexts/app-state', () => ({ useStoreSession: () => ({ storeDB: {} }) }));
jest.mock('../../hooks/use-user-capabilities', () => ({ useUserCapabilities: () => mockDrawer }));

// #4094: a mini-app's test print opens no drawer for a registry cashier without
// open_woocommerce_pos_drawer; a holder and a pre-registry store print as before.
describe('printers.testPrint', () => {
	it.each([
		['denied', denied, [profile, { openDrawer: false }]],
		['a holder', { registry: true, caps: { canOpenDrawer: true } }, [profile]],
		['pre-registry (flag off)', { registry: false, caps: { canOpenDrawer: false } }, [profile]],
	])('%s', async (_label, caps, args) => {
		mockDrawer = caps;
		const { result } = renderHook(() => usePrinterCapabilities());
		await act(async () => {
			await expect(
				result.current['printers.testPrint']({ profileId: 'counter' })
			).resolves.toMatchObject({ ok: true });
		});
		expect(mockTestPrint.mock.lastCall?.filter((arg: unknown) => arg !== undefined)).toEqual(args);
	});
});
