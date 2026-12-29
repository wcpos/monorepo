/** @jest-environment jsdom */
import * as React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { retryableLazy } from './retryable-lazy';

/** What Expo's web chunk loader rejects with when the script did not download. */
function chunkError() {
	const error = new Error('Loading module /_expo/static/js/web/index.js failed.');
	error.name = 'AsyncRequireError';
	return error;
}

let online = false;
const load = jest.fn(() =>
	online
		? Promise.resolve({ default: () => <div data-testid="screen" /> })
		: Promise.reject(chunkError())
);
function Unavailable() {
	return <div data-testid="unavailable" />;
}

class Boundary extends React.Component<React.PropsWithChildren, { failed: boolean }> {
	state = { failed: false };

	static getDerivedStateFromError() {
		return { failed: true };
	}

	render() {
		return this.state.failed ? <div data-testid="failed" /> : this.props.children;
	}
}

const tree = (Screen: React.ComponentType) => (
	<Boundary>
		<React.Suspense fallback={null}>
			<Screen />
		</React.Suspense>
	</Boundary>
);

beforeEach(() => {
	online = false;
	load.mockClear();
	jest.useFakeTimers();
});

afterEach(() => {
	jest.useRealTimers();
});

it('shows the unavailable fallback offline and loads a bounded number of times across renders', async () => {
	const Screen = retryableLazy(load, Unavailable);
	const { rerender } = render(tree(Screen));
	await act(async () => {});
	expect(screen.getByTestId('unavailable')).toBeTruthy();
	for (let i = 0; i < 50; i += 1) {
		rerender(tree(Screen));
		await act(async () => {});
	}
	expect(load).toHaveBeenCalledTimes(1);
	expect(screen.queryByTestId('failed')).toBeNull();
	// Ten more seconds offline: the 2 s, 4 s and 8 s steps, not one per render.
	for (let i = 0; i < 10; i += 1) {
		await act(async () => jest.advanceTimersByTime(1_000));
	}
	expect(load.mock.calls.length).toBeLessThanOrEqual(4);
	expect(screen.getByTestId('unavailable')).toBeTruthy();
});

it('retries at once when the browser comes back online and renders the screen', async () => {
	const Screen = retryableLazy(load, Unavailable);
	render(tree(Screen));
	await act(async () => {});
	expect(screen.getByTestId('unavailable')).toBeTruthy();
	online = true;
	await act(async () => {
		window.dispatchEvent(new Event('online'));
	});
	expect(load).toHaveBeenCalledTimes(2);
	expect(screen.getByTestId('screen')).toBeTruthy();
});

it('retries on the backoff without an online event', async () => {
	const Screen = retryableLazy(load, Unavailable);
	render(tree(Screen));
	await act(async () => {});
	online = true;
	await act(async () => jest.advanceTimersByTime(2_000));
	expect(screen.getByTestId('screen')).toBeTruthy();
});

it('lets a failure that is not a download reach the error boundary', async () => {
	const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
	const Screen = retryableLazy(() => Promise.reject(new Error('module threw')), Unavailable);
	try {
		render(tree(Screen));
		await act(async () => {});
		expect(screen.getByTestId('failed')).toBeTruthy();
	} finally {
		consoleError.mockRestore();
	}
});

it('hands the fallback a retry that loads again now', async () => {
	function Offline({ retry }: { retry: () => void }) {
		return <button type="button" data-testid="retry" onClick={retry} />;
	}
	const Screen = retryableLazy(load, Offline);
	render(tree(Screen));
	await act(async () => {});
	online = true;
	await act(async () => fireEvent.click(screen.getByTestId('retry')));
	expect(load).toHaveBeenCalledTimes(2);
	expect(screen.getByTestId('screen')).toBeTruthy();
});
