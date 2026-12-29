import { Platform } from 'react-native';

// On iOS a timer due within 1 s keeps React Native's display link awake and masks stalls.
const TICK_MS = 2_000;
const LATE_TIMER_MS = 250;
const LONG_TASK_MS = 200;

export function startE2eJsStallLog(): (() => void) | null {
	if (process.env.EXPO_PUBLIC_WCPOS_E2E !== '1' || Platform.OS === 'web') return null;

	const longTasks =
		typeof PerformanceObserver !== 'undefined' &&
		PerformanceObserver.supportedEntryTypes.includes('longtask');
	console.warn(`WCPOS_E2E js-stall watching ${JSON.stringify({ longTasks })}`);

	let observer: PerformanceObserver | undefined;
	if (longTasks) {
		observer = new PerformanceObserver((list) => {
			for (const entry of list.getEntries()) {
				if (entry.duration >= LONG_TASK_MS) {
					const task = {
						durationMs: Math.round(entry.duration),
						startedAtMs: Math.round(Date.now() - (performance.now() - entry.startTime)),
					};
					console.warn(`WCPOS_E2E js-long-task ${JSON.stringify(task)}`);
				}
			}
		});
		observer.observe({ type: 'longtask' });
	}

	let timer: ReturnType<typeof setTimeout>;
	function armTimer() {
		const due = performance.now() + TICK_MS;
		timer = setTimeout(() => {
			const lateMs = performance.now() - due;
			if (lateMs >= LATE_TIMER_MS) {
				const tick = {
					lateMs: Math.round(lateMs),
					dueAtMs: Math.round(Date.now() - lateMs),
				};
				console.warn(`WCPOS_E2E js-timer-late ${JSON.stringify(tick)}`);
			}
			armTimer();
		}, TICK_MS);
	}
	armTimer();

	return () => {
		clearTimeout(timer);
		observer?.disconnect();
	};
}
