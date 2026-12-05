/** @jest-environment node */

import {
	getCustomerDisplayService,
	isSupportedDisplayAdvertisement,
	startCustomerDisplayService,
	stopCustomerDisplayService,
} from './index';

import type { HttpFunction } from './signaling-client';

test('starts and exposes the current singleton service', async () => {
	const http: HttpFunction = async <T>(request: Parameters<HttpFunction>[0]) => ({
		data: (request.url.endsWith('/displays') ? [] : { messages: [] }) as T,
	});
	const service = startCustomerDisplayService({
		posKey: null,
		http,
		deviceId: 'device-1',
		storeId: 7,
		siteRestRoot: '/wcpos/v2/display',
	});

	expect(getCustomerDisplayService()).toBe(service);
	await service.refreshDisplays();
	stopCustomerDisplayService();
	expect(getCustomerDisplayService()).toBeNull();
});

test('accepts contract 1 and 2 and refuses other contracts', () => {
	for (const contract of [1, 2, 3, '2']) {
		expect(isSupportedDisplayAdvertisement({ contract, signaling: '/wcpos/v2/display' })).toBe(
			contract === 1 || contract === 2
		);
	}
});

test.each([
	[{ contract: 1, signaling: '' }, false],
	[{ contract: 1, signaling: '/wp-json/display' }, false],
])('validates display advertisements against contract v1', (display, supported) => {
	expect(isSupportedDisplayAdvertisement(display)).toBe(supported);
});

describe('service start/stop notifier', () => {
	it('tells subscribers when the service starts and stops', async () => {
		const {
			getCustomerDisplayService,
			getCustomerDisplayServiceStartVersion,
			startCustomerDisplayService,
			stopCustomerDisplayService,
			subscribeCustomerDisplayServiceStart,
		} = await import('./index');
		const listener = jest.fn();
		const unsubscribe = subscribeCustomerDisplayServiceStart(listener);
		const before = getCustomerDisplayServiceStartVersion();

		const service = startCustomerDisplayService({
			posKey: null,
			http: async () => ({ data: [] }) as never,
			deviceId: 'device-1',
			storeId: 1,
			siteRestRoot: 'display',
		});
		expect(getCustomerDisplayService()).toBe(service);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(getCustomerDisplayServiceStartVersion()).toBe(before + 1);

		stopCustomerDisplayService();
		expect(getCustomerDisplayService()).toBeNull();
		expect(listener).toHaveBeenCalledTimes(2);

		stopCustomerDisplayService();
		expect(listener).toHaveBeenCalledTimes(2);

		unsubscribe();
		startCustomerDisplayService({
			posKey: null,
			http: async () => ({ data: [] }) as never,
			deviceId: 'device-1',
			storeId: 1,
			siteRestRoot: 'display',
		});
		expect(listener).toHaveBeenCalledTimes(2);
		stopCustomerDisplayService();
	});
});
