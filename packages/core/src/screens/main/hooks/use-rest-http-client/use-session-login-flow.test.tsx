/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react';

import { getLogger } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';

const mockHandleLoginSuccess = jest.fn(async () => undefined);
const mockSessionRestored = jest.fn();
jest.mock('@wcpos/query', () => ({
	useQueryRuntime: () => ({ engine: { sessionRestored: mockSessionRestored } }),
}));
jest.mock('@wcpos/components/toast', () => ({
	Toast: { show: jest.fn() },
}));
jest.mock('../../../../contexts/translations', () => ({
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	useT: () => require('../../../../../jest/translate').createTestT(),
}));
jest.mock('../../../auth/hooks/use-login-handler', () => ({
	useLoginHandler: () => ({ handleLoginSuccess: mockHandleLoginSuccess }),
}));

/**
 * One prompt the test settles by hand. Settling it hands the result to the
 * instance whose promptAsync opened it, then resolves, as Electron does.
 */
interface MockPrompt {
	settle: (result: Record<string, unknown>) => void;
	reject: (error: Error) => void;
}
const mockPromptAsync = jest.fn();
const mockPrompts: MockPrompt[] = [];
jest.mock('../../../../hooks/use-wcpos-auth', () => {
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const React = require('react');
	return {
		// Per instance: each caller keeps its own response, like the real platforms.
		useWcposAuth: () => {
			const [response, setResponse] = React.useState(null);
			const promptAsync = React.useCallback(() => {
				mockPromptAsync();
				return new Promise((resolve, reject) => {
					mockPrompts.push({
						settle: (result: Record<string, unknown>) => {
							setResponse(result);
							resolve(result);
						},
						reject,
					});
				});
			}, []);
			return { isReady: true, response, promptAsync };
		},
	};
});

// eslint-disable-next-line import/first -- Jest mocks must be registered before importing the hook.
import { useSessionLoginFlow } from './use-session-login-flow';

// eslint-disable-next-line import/first
import type { Site, WPCredentials } from './types';

const authLogger = getLogger(['wcpos', 'auth', 'error']) as unknown as {
	success: jest.Mock;
	warn: jest.Mock;
	error: jest.Mock;
	debug: jest.Mock;
};

const site = { name: 'Test Store', wcpos_login_url: 'https://example.com/login' } as Site;
const otherSite = { name: 'Other Store', wcpos_login_url: 'https://other.example/login' } as Site;
const wpCredentials = { id: 7 } as WPCredentials;

function renderInstances(count: number, forSite: Site = site) {
	return Array.from(
		{ length: count },
		() => renderHook(() => useSessionLoginFlow(forSite, wpCredentials)).result
	);
}

function warnsWithCode(code: string) {
	return authLogger.warn.mock.calls.filter(([, options]) => options?.code === code);
}

describe('useSessionLoginFlow shared in-flight guard', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockPrompts.length = 0;
	});

	it('five concurrent refresh failures open one prompt', async () => {
		const instances = renderInstances(5);

		let triggers: Promise<void>[] = [];
		act(() => {
			triggers = instances.map((result) => result.current.triggerAuthFlow());
		});

		expect(mockPromptAsync).toHaveBeenCalledTimes(1);
		expect(mockPrompts).toHaveLength(1);

		await act(async () => {
			mockPrompts[0].settle({ type: 'cancel' });
			await Promise.all(triggers);
		});
	});

	it('all five continue after one successful sign-in', async () => {
		const instances = renderInstances(5);

		let triggers: Promise<void>[] = [];
		act(() => {
			triggers = instances.map((result) => result.current.triggerAuthFlow());
		});

		let settled: void[] = [];
		await act(async () => {
			mockPrompts[0].settle({
				type: 'success',
				params: { access_token: 't', id: wpCredentials.id },
			});
			settled = await Promise.all(triggers);
		});

		expect(settled).toHaveLength(5);
		await waitFor(() => expect(authLogger.success).toHaveBeenCalledTimes(1));
		expect(mockHandleLoginSuccess).toHaveBeenCalledTimes(1);
		expect(mockSessionRestored).toHaveBeenCalledTimes(1);
		expect(mockPromptAsync).toHaveBeenCalledTimes(1);
	});

	it('a cancelled prompt does not re-fire a storm', async () => {
		const instances = renderInstances(5);

		let triggers: Promise<void>[] = [];
		act(() => {
			triggers = instances.map((result) => result.current.triggerAuthFlow());
		});

		let settled: void[] = [];
		await act(async () => {
			mockPrompts[0].settle({ type: 'cancel' });
			settled = await Promise.all(triggers);
		});

		expect(settled).toHaveLength(5);
		expect(mockPromptAsync).toHaveBeenCalledTimes(1);
		expect(warnsWithCode(ERROR_CODES.SESSION_EXPIRED)).toHaveLength(1);
	});

	it('the guard releases when the flow settles', async () => {
		const [first] = renderInstances(1);

		let trigger: Promise<void> = Promise.resolve();
		act(() => {
			trigger = first.current.triggerAuthFlow();
		});
		await act(async () => {
			mockPrompts[0].settle({ type: 'cancel' });
			await trigger;
		});

		act(() => {
			trigger = first.current.triggerAuthFlow();
		});
		expect(mockPromptAsync).toHaveBeenCalledTimes(2);

		await act(async () => {
			mockPrompts[1].settle({ type: 'dismiss' });
			await trigger;
		});
	});

	it('a rejected prompt releases too', async () => {
		const instances = renderInstances(5);

		let triggers: Promise<void>[] = [];
		act(() => {
			triggers = instances.map((result) => result.current.triggerAuthFlow());
		});

		let settled: void[] = [];
		await act(async () => {
			mockPrompts[0].reject(new Error('IPC failed'));
			settled = await Promise.all(triggers);
		});

		expect(settled).toHaveLength(5);
		expect(warnsWithCode(ERROR_CODES.AUTH_UNEXPECTED)).toHaveLength(1);

		let later: Promise<void> = Promise.resolve();
		act(() => {
			later = instances[0].current.triggerAuthFlow();
		});
		expect(mockPromptAsync).toHaveBeenCalledTimes(2);

		await act(async () => {
			mockPrompts[1].settle({ type: 'cancel' });
			await later;
		});
	});

	it('another site is not joined', async () => {
		const [first] = renderInstances(1);
		const [second] = renderInstances(1, otherSite);

		let triggers: Promise<void>[] = [];
		act(() => {
			triggers = [first.current.triggerAuthFlow(), second.current.triggerAuthFlow()];
		});

		expect(mockPromptAsync).toHaveBeenCalledTimes(2);

		await act(async () => {
			mockPrompts[0].settle({ type: 'cancel' });
			mockPrompts[1].settle({ type: 'cancel' });
			await Promise.all(triggers);
		});
	});
});
