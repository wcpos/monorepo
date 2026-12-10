/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react';

import { getLogger, isErrorReported } from '@wcpos/utils/logger';
import { CashierIdentityClashError } from '@wcpos/query/user-db';

import { createTestT } from '../../../../jest/translate';
import { useLoginHandler } from './use-login-handler';

const mockT = jest.fn(createTestT());
const mockSaveLoginCredentials = jest.fn();
const mockStorePinVerifierForSite = jest.fn();

jest.mock('expo-router', () => ({ router: { canGoBack: () => false, back: jest.fn() } }));
jest.mock('@wcpos/query/user-db', () => ({
	...jest.requireActual('@wcpos/query/user-db'),
	saveLoginCredentials: (...args: unknown[]) => mockSaveLoginCredentials(...args),
}));
jest.mock('../../../contexts/translations', () => ({ useT: () => mockT }));
jest.mock('../../../services/offline-pin/store', () => ({
	storePinVerifierForSite: (...args: unknown[]) => mockStorePinVerifierForSite(...args),
}));
jest.mock('../../../contexts/app-state', () => ({
	useAppState: () => ({ userDB: {} }),
}));

const site = { uuid: 's-1', name: 'Store' } as never;
const logger = getLogger([]) as unknown as Record<'error' | 'warn', jest.Mock>;
const params = {
	access_token: 'a',
	refresh_token: 'r',
	uuid: 'u-1',
	id: '7',
	display_name: 'Ada',
	expires_at: 1,
};

describe('useLoginHandler', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockSaveLoginCredentials.mockResolvedValue({
			created: true,
			linked: true,
			credentials: { stores: [] },
		});
	});

	it('translates a cashier identity clash, reports AUTH342 once and rethrows it marked', async () => {
		const clash = new CashierIdentityClashError('Store A');
		mockSaveLoginCredentials.mockRejectedValueOnce(clash);
		const { result } = renderHook(() => useLoginHandler(site));
		const message = 'This account is already saved under your store Store A.';

		await act(async () => {
			await expect(result.current.handleLoginSuccess({ params })).rejects.toBe(clash);
		});

		expect(mockT).toHaveBeenCalledWith('auth.cashier_identity_clash', { name: 'Store A' });
		expect(result.current.error).toBe(message);
		expect(logger.error).toHaveBeenCalledTimes(1);
		expect(logger.error).toHaveBeenCalledWith(
			`Failed to save WordPress credentials: ${message}`,
			expect.objectContaining({
				code: 'AUTH342',
				showToast: true,
				toast: { title: message },
				context: { error: message },
			})
		);
		expect(isErrorReported(clash)).toBe(true);
	});

	it('reports an invalid login response once and rethrows it, so no caller says "Session renewed"', async () => {
		const { result } = renderHook(() => useLoginHandler(site));

		let thrown: unknown;
		await act(async () => {
			await result.current
				.handleLoginSuccess({ params: { ...params, access_token: '' } })
				.catch((error: unknown) => {
					thrown = error;
				});
		});

		// One toast: AUTH999 for the missing parameters — not a second SYNC101 "do not
		// clear local data" for the same failure.
		expect(logger.error).toHaveBeenCalledTimes(1);
		expect(logger.error).toHaveBeenCalledWith(
			'Invalid login response - missing required parameters',
			expect.objectContaining({ code: 'AUTH999', showToast: true })
		);
		expect(thrown).toBeInstanceOf(Error);
		expect(isErrorReported(thrown)).toBe(true);
	});

	it('reports a failed credential write once as SYNC101 and rethrows it marked', async () => {
		mockSaveLoginCredentials.mockRejectedValueOnce(new Error('disk full'));
		const { result } = renderHook(() => useLoginHandler(site));

		let thrown: unknown;
		await act(async () => {
			await result.current.handleLoginSuccess({ params }).catch((error: unknown) => {
				thrown = error;
			});
		});

		expect(logger.error).toHaveBeenCalledTimes(1);
		expect(logger.error).toHaveBeenCalledWith(
			'Failed to save WordPress credentials: disk full',
			expect.objectContaining({ code: 'SYNC101', showToast: true })
		);
		expect(isErrorReported(thrown)).toBe(true);
	});
});

describe('useLoginHandler offline PIN verifier', () => {
	const VALID = {
		alg: 'pbkdf2-sha256',
		iterations: 100000,
		salt: 'AwEEAQUJAgYFAwUICQcJAw==',
		hash: 'ZmFrZS1oYXNoLWZvci1hLXdpcmluZy10ZXN0LTMyYg==',
	};

	beforeEach(() => {
		jest.clearAllMocks();
		mockSaveLoginCredentials.mockResolvedValue({
			created: true,
			linked: true,
			credentials: { stores: [] },
		});
	});

	it('login stores an object verifier, ignores a string', async () => {
		const { result } = renderHook(() => useLoginHandler(site));
		await act(async () => {
			await result.current.handleLoginSuccess({ params: { ...params, pin_verifier: VALID } });
		});
		expect(mockStorePinVerifierForSite).toHaveBeenCalledTimes(1);
		expect(mockStorePinVerifierForSite).toHaveBeenCalledWith('s-1', 7, VALID);
		expect(mockSaveLoginCredentials.mock.invocationCallOrder[0]).toBeLessThan(
			mockStorePinVerifierForSite.mock.invocationCallOrder[0]
		);

		mockStorePinVerifierForSite.mockClear();
		await act(async () => {
			await result.current.handleLoginSuccess({
				params: { ...params, pin_verifier: JSON.stringify(VALID) },
			});
			await result.current.handleLoginSuccess({ params });
		});
		expect(mockStorePinVerifierForSite).not.toHaveBeenCalled();
	});
});
