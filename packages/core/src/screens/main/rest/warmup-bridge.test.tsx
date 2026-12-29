/** @jest-environment jsdom */
import * as React from 'react';

import { act, render } from '@testing-library/react';

import { RestWarmupBridge } from './warmup-bridge';

const mockLoadRest = jest.fn();
let mockStatus = 'online-website-available';
const mockPlatform = jest.requireMock('react-native').Platform;

jest.mock('react-native', () => {
	const actual = jest.requireActual<typeof import('react-native')>('react-native');
	return { ...actual, Platform: { ...actual.Platform, OS: 'web' } };
});
jest.mock('./lazy', () => ({ loadRest: () => mockLoadRest() }));
jest.mock('@wcpos/hooks/use-online-status', () => ({
	useOnlineStatus: () => ({ status: mockStatus }),
}));

beforeEach(() => {
	jest.useFakeTimers();
	mockLoadRest.mockReset().mockResolvedValue({});
	mockStatus = 'online-website-available';
	mockPlatform.OS = 'web';
});

afterEach(() => {
	jest.useRealTimers();
});

it('downloads the screens chunk once after start-up on web', () => {
	const { rerender } = render(<RestWarmupBridge />);
	expect(mockLoadRest).not.toHaveBeenCalled();
	act(() => jest.runAllTimers());
	rerender(<RestWarmupBridge />);
	act(() => jest.runAllTimers());
	expect(mockLoadRest).toHaveBeenCalledTimes(1);
});

it('waits until the till is online', () => {
	mockStatus = 'offline';
	const { rerender } = render(<RestWarmupBridge />);
	act(() => jest.runAllTimers());
	expect(mockLoadRest).not.toHaveBeenCalled();
	mockStatus = 'online-website-available';
	rerender(<RestWarmupBridge />);
	act(() => jest.runAllTimers());
	expect(mockLoadRest).toHaveBeenCalledTimes(1);
});

it('never downloads on native', () => {
	mockPlatform.OS = 'ios';
	render(<RestWarmupBridge />);
	act(() => jest.runAllTimers());
	expect(mockLoadRest).not.toHaveBeenCalled();
});

it('swallows a failed download', async () => {
	const unhandled = jest.fn();
	process.on('unhandledRejection', unhandled);
	mockLoadRest.mockRejectedValue(new Error('chunk'));
	try {
		render(<RestWarmupBridge />);
		act(() => jest.runAllTimers());
		jest.useRealTimers();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(mockLoadRest).toHaveBeenCalledTimes(1);
		expect(unhandled).not.toHaveBeenCalled();
	} finally {
		process.off('unhandledRejection', unhandled);
	}
});
