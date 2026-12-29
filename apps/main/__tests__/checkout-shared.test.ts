import { fetchDescriptors } from '../e2e/checkout-shared';

import type { StoreAuthorization } from '../e2e/probe-credential';
import type { APIRequestContext, TestInfo } from '@playwright/test';

jest.mock('@wcpos/utils/logger', () => ({ log: { info: jest.fn(), warn: jest.fn() } }));

// Reset at module scope to avoid jest-expo's winter-runtime "require outside test scope" error.
jest.resetModules();

const STORE = 'https://store.example';
const METHODS_ROUTE = '/wcpos/v2/payment-methods';
const EXPIRED: StoreAuthorization = { transport: 'header', value: 'Bearer expired' };
const FRESH: StoreAuthorization = { transport: 'header', value: 'Bearer fresh' };
const METHODS = [{ id: 'pos_cash', kind: 'cash' }];
const testInfo = { project: { use: { storeUrl: STORE } } } as unknown as TestInfo;

type Ask = { address: 'pretty' | 'plain'; credential: string };

/** A store whose payment-methods route answers with `statusOf`; every other read takes FRESH only. */
function fakeStore(statusOf: (ask: Ask) => number) {
	const asks: Ask[] = [];
	const get = async (
		url: string,
		options: { headers: Record<string, string>; params: Record<string, string> }
	) => {
		const credential = options.headers.Authorization;
		const pretty = url.startsWith(`${STORE}/wp-json/`);
		const route = pretty ? url.slice(`${STORE}/wp-json`.length) : options.params.rest_route;
		let status = credential === FRESH.value ? 200 : 401;
		if (route === METHODS_ROUTE) {
			asks.push({ address: pretty ? 'pretty' : 'plain', credential });
			status = statusOf(asks[asks.length - 1]);
		}
		return {
			status: () => status,
			ok: () => status < 400,
			json: async () => ({ schema: 1, methods: METHODS }),
		};
	};
	return { asks, request: { get } as unknown as APIRequestContext };
}

describe('fetchDescriptors', () => {
	it('asks once and returns the sign-in it was given when that one works', async () => {
		const { asks, request } = fakeStore(() => 200);
		const storeAuthorization = jest.fn(() => FRESH);
		await expect(fetchDescriptors(request, testInfo, EXPIRED, storeAuthorization)).resolves.toEqual(
			{ descriptors: METHODS, authorization: EXPIRED }
		);
		expect(asks).toEqual([{ address: 'pretty', credential: EXPIRED.value }]);
		expect(storeAuthorization).not.toHaveBeenCalled();
	});

	it('asks again with a fresh sign-in after a 401, and returns that sign-in', async () => {
		const { asks, request } = fakeStore(({ credential }) =>
			credential === FRESH.value ? 200 : 401
		);
		await expect(fetchDescriptors(request, testInfo, EXPIRED, () => FRESH)).resolves.toEqual({
			descriptors: METHODS,
			authorization: FRESH,
		});
		expect(asks.map(({ credential }) => credential)).toEqual([EXPIRED.value, FRESH.value]);
	});

	it('fails on a second 401', async () => {
		const { asks, request } = fakeStore(() => 401);
		await expect(fetchDescriptors(request, testInfo, EXPIRED, () => FRESH)).rejects.toThrow(
			'must answer or 404, not error'
		);
		expect(asks).toHaveLength(2);
	});

	it('returns null descriptors when both addresses answer 404', async () => {
		const { asks, request } = fakeStore(() => 404);
		await expect(fetchDescriptors(request, testInfo, FRESH, () => FRESH)).resolves.toEqual({
			descriptors: null,
			authorization: FRESH,
		});
		expect(asks.map(({ address }) => address)).toEqual(['pretty', 'plain']);
	});

	it('falls back to the plain address on the second try too', async () => {
		const { asks, request } = fakeStore(({ address, credential }) => {
			if (credential !== FRESH.value) return 401;
			return address === 'pretty' ? 404 : 200;
		});
		await expect(fetchDescriptors(request, testInfo, EXPIRED, () => FRESH)).resolves.toEqual({
			descriptors: METHODS,
			authorization: FRESH,
		});
		expect(asks).toEqual([
			{ address: 'pretty', credential: EXPIRED.value },
			{ address: 'pretty', credential: FRESH.value },
			{ address: 'plain', credential: FRESH.value },
		]);
	});
});
