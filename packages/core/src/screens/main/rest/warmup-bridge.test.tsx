/** @jest-environment jsdom */
import * as React from 'react';

import { act, cleanup, render } from '@testing-library/react';

import { RestWarmupBridge, TillShownSignal } from './warmup-bridge';

const mockLoadRest = jest.fn();
const mockLoadCalendar = jest.fn();
let mockStatus = 'online-website-available';
const mockPlatform = jest.requireMock('react-native').Platform;

jest.mock('react-native', () => {
	const actual = jest.requireActual<typeof import('react-native')>('react-native');
	return { ...actual, Platform: { ...actual.Platform, OS: 'web' } };
});
jest.mock('./lazy', () => ({ loadRest: () => mockLoadRest() }));
jest.mock('@wcpos/components/calendar', () => ({ loadCalendar: () => mockLoadCalendar() }));
jest.mock('@wcpos/hooks/use-online-status', () => ({
	useOnlineStatus: () => ({ status: mockStatus }),
}));

beforeEach(() => {
	jest.useFakeTimers();
	mockLoadRest.mockReset().mockResolvedValue({});
	mockLoadCalendar.mockReset().mockResolvedValue({});
	mockStatus = 'online-website-available';
	mockPlatform.OS = 'web';
});

afterEach(() => {
	jest.useRealTimers();
});

/** The app layout's bridge, and the till's signal while a till layout shows it. */
function Till({ shown = true }: { shown?: boolean }) {
	return (
		<>
			<RestWarmupBridge />
			{shown && <TillShownSignal />}
		</>
	);
}

it('never downloads before the till has rendered', () => {
	const { rerender } = render(<Till shown={false} />);
	act(() => jest.runAllTimers());
	expect(mockLoadRest).not.toHaveBeenCalled();
	rerender(<Till />);
	act(() => jest.runAllTimers());
	expect(mockLoadRest).toHaveBeenCalledTimes(1);
});

it('keeps the download when the layout switches before the browser goes idle', () => {
	const { rerender } = render(<Till />);
	// A phone widened to columns: the marker that sent the signal unmounts.
	rerender(<Till shown={false} />);
	act(() => jest.runAllTimers());
	expect(mockLoadRest).toHaveBeenCalledTimes(1);
});

it('downloads the screens chunk, then the date pickers, once after start-up on web', async () => {
	const { rerender } = render(<Till />);
	expect(mockLoadRest).not.toHaveBeenCalled();
	act(() => jest.runAllTimers());
	rerender(<Till />);
	act(() => jest.runAllTimers());
	await act(async () => {});
	expect(mockLoadRest).toHaveBeenCalledTimes(1);
	expect(mockLoadCalendar).toHaveBeenCalledTimes(1);
	expect(mockLoadRest.mock.invocationCallOrder[0]).toBeLessThan(
		mockLoadCalendar.mock.invocationCallOrder[0]
	);
});

it('waits until the till is online', () => {
	mockStatus = 'offline';
	const { rerender } = render(<Till />);
	act(() => jest.runAllTimers());
	expect(mockLoadRest).not.toHaveBeenCalled();
	mockStatus = 'online-website-available';
	rerender(<Till />);
	act(() => jest.runAllTimers());
	expect(mockLoadRest).toHaveBeenCalledTimes(1);
});

it('never downloads on native', async () => {
	mockPlatform.OS = 'ios';
	render(<Till />);
	act(() => jest.runAllTimers());
	await act(async () => {});
	expect(mockLoadRest).not.toHaveBeenCalled();
	expect(mockLoadCalendar).not.toHaveBeenCalled();
});

it('swallows a failed download', async () => {
	const unhandled = jest.fn();
	process.on('unhandledRejection', unhandled);
	mockLoadRest.mockRejectedValue(new Error('chunk'));
	mockLoadCalendar.mockRejectedValue(new Error('chunk'));
	try {
		render(<Till />);
		act(() => jest.runAllTimers());
		jest.useRealTimers();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(mockLoadRest).toHaveBeenCalledTimes(1);
		// A failed screens chunk does not stop the date pickers' download.
		expect(mockLoadCalendar).toHaveBeenCalledTimes(1);
		expect(unhandled).not.toHaveBeenCalled();
	} finally {
		process.off('unhandledRejection', unhandled);
	}
});

describe('where the browser has an idle callback', () => {
	const idle = jest.fn((_callback: () => void, _options: { timeout: number }) => 7);
	const cancelIdle = jest.fn();
	const browser = globalThis as Record<string, unknown>;

	beforeEach(() => {
		idle.mockClear();
		cancelIdle.mockClear();
		browser.requestIdleCallback = idle;
		browser.cancelIdleCallback = cancelIdle;
	});

	afterEach(() => {
		// Unmount first: the bridge's cleanup calls cancelIdleCallback.
		cleanup();
		delete browser.requestIdleCallback;
		delete browser.cancelIdleCallback;
	});

	it('downloads when the browser goes idle, waiting at most the timeout', async () => {
		render(<Till />);
		expect(idle).toHaveBeenCalledTimes(1);
		expect(idle.mock.calls[0][1]).toEqual({ timeout: 5000 });
		expect(mockLoadRest).not.toHaveBeenCalled();
		await act(async () => idle.mock.calls[0][0]());
		expect(mockLoadRest).toHaveBeenCalledTimes(1);
		expect(mockLoadCalendar).toHaveBeenCalledTimes(1);
	});

	it('cancels the idle callback when the till goes offline', () => {
		const { rerender } = render(<Till />);
		mockStatus = 'offline';
		rerender(<Till />);
		expect(cancelIdle).toHaveBeenCalledWith(7);
	});

	it('cancels the idle callback on sign-out, when the bridge unmounts', () => {
		const { unmount } = render(<Till />);
		unmount();
		expect(cancelIdle).toHaveBeenCalledWith(7);
	});
});
