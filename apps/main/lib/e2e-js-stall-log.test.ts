import { Platform } from 'react-native';

import { startE2eJsStallLog } from './e2e-js-stall-log';

// New-file collection under the jest-expo winter runtime requires this at module scope.
jest.resetModules();

const originalFlag = process.env.EXPO_PUBLIC_WCPOS_E2E;
const originalObserver = Object.getOwnPropertyDescriptor(globalThis, 'PerformanceObserver');
const watching = 'WCPOS_E2E js-stall watching {"longTasks":true}';
const constructed = jest.fn();
const observe = jest.fn();
const disconnect = jest.fn();
type Task = { duration: number; startTime: number };
let notify: (list: { getEntries: () => Task[] }) => void;

class FakePerformanceObserver {
	static supportedEntryTypes = ['longtask'];
	observe = observe;
	disconnect = disconnect;

	constructor(callback: typeof notify) {
		constructed();
		notify = callback;
	}
}

describe('startE2eJsStallLog', () => {
	let now: number;
	let warn: jest.SpyInstance;

	beforeEach(() => {
		jest.useFakeTimers();
		now = 1_000;
		jest.spyOn(performance, 'now').mockImplementation(() => now);
		jest.spyOn(Date, 'now').mockImplementation(() => 1_700_000_000_000 + now);
		warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
		process.env.EXPO_PUBLIC_WCPOS_E2E = '1';
		Object.defineProperty(globalThis, 'PerformanceObserver', {
			configurable: true,
			value: FakePerformanceObserver,
		});
	});

	afterEach(() => {
		jest.clearAllMocks();
		jest.restoreAllMocks();
		jest.useRealTimers();
		if (originalFlag === undefined) delete process.env.EXPO_PUBLIC_WCPOS_E2E;
		else process.env.EXPO_PUBLIC_WCPOS_E2E = originalFlag;
		if (originalObserver)
			Object.defineProperty(globalThis, 'PerformanceObserver', originalObserver);
		else Reflect.deleteProperty(globalThis, 'PerformanceObserver');
	});

	it.each([
		{ os: 'ios', flag: undefined },
		{ os: 'ios', flag: '' },
		{ os: 'web', flag: '1' },
	] as const)('does nothing on $os with flag "$flag"', ({ os, flag }) => {
		jest.replaceProperty(Platform, 'OS', os);
		if (flag === undefined) delete process.env.EXPO_PUBLIC_WCPOS_E2E;
		else process.env.EXPO_PUBLIC_WCPOS_E2E = flag;

		expect(startE2eJsStallLog()).toBeNull();
		expect(jest.getTimerCount()).toBe(0);
		expect(constructed).not.toHaveBeenCalled();
		expect(warn).not.toHaveBeenCalled();
	});

	it('announces long task support first on iOS', () => {
		jest.replaceProperty(Platform, 'OS', 'ios');
		startE2eJsStallLog();

		expect(warn.mock.calls).toEqual([[watching]]);
		expect(observe).toHaveBeenCalledWith({ type: 'longtask' });
	});

	it('logs a 200 ms task with its epoch start and ignores a 199 ms task', () => {
		jest.replaceProperty(Platform, 'OS', 'ios');
		startE2eJsStallLog();
		notify({
			getEntries: () => [
				{ duration: 199, startTime: 100 },
				{ duration: 200, startTime: 500.6 },
			],
		});

		expect(warn.mock.calls).toEqual([
			[watching],
			['WCPOS_E2E js-long-task {"durationMs":200,"startedAtMs":1700000000501}'],
		]);
	});

	it('logs 250 ms late, ignores 249 ms and measures the next tick from re-arming', () => {
		jest.replaceProperty(Platform, 'OS', 'ios');
		startE2eJsStallLog();
		now = 3_249;
		jest.advanceTimersByTime(2_000);
		expect(warn.mock.calls).toEqual([[watching]]);

		now = 5_499;
		jest.advanceTimersByTime(2_000);
		expect(warn.mock.calls).toEqual([
			[watching],
			['WCPOS_E2E js-timer-late {"lateMs":250,"dueAtMs":1700000005249}'],
		]);

		now = 7_499;
		jest.advanceTimersByTime(2_000);
		expect(warn).toHaveBeenCalledTimes(2);
		expect(jest.getTimerCount()).toBe(1);
	});

	it('still logs late timers without PerformanceObserver', () => {
		jest.replaceProperty(Platform, 'OS', 'ios');
		Reflect.deleteProperty(globalThis, 'PerformanceObserver');
		startE2eJsStallLog();
		now = 3_300.6;
		jest.advanceTimersByTime(2_000);

		expect(warn.mock.calls).toEqual([
			['WCPOS_E2E js-stall watching {"longTasks":false}'],
			['WCPOS_E2E js-timer-late {"lateMs":301,"dueAtMs":1700000003000}'],
		]);
	});

	it('clears the timer and disconnects the observer when stopped', () => {
		jest.replaceProperty(Platform, 'OS', 'ios');
		const stop = startE2eJsStallLog();
		expect(jest.getTimerCount()).toBe(1);

		stop?.();
		expect(jest.getTimerCount()).toBe(0);
		expect(disconnect).toHaveBeenCalledTimes(1);
	});
});
