import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	createWedgeDetector,
	replayWedgeDetector,
	type TraceKey,
	WEDGE_END_OF_SCAN_MS,
} from './wedge-detector';

const SETTINGS = { threshold: 24, prefix: '', suffix: '' };

function trace(chars: string[], gapMs: number, startMs = 1000): TraceKey[] {
	let time = startMs;
	return chars.map((key, index) => {
		if (index > 0) time += gapMs;
		return { key, timeMs: time };
	});
}

describe('replayWedgeDetector', () => {
	it('latches a fast burst and reports the folded average', () => {
		const result = replayWedgeDetector(trace('9310988001234'.split(''), 13), SETTINGS);
		expect(result.detectedAsScan).toBe(true);
		expect(result.code).toBe('9310988001234');
		expect(result.minAvgGapMs).toBeLessThan(SETTINGS.threshold);
	});

	it('rejects typing-speed input', () => {
		const result = replayWedgeDetector(trace(['H', 'L', '-', '1', '5'], 220), SETTINGS);
		expect(result.detectedAsScan).toBe(false);
		expect(result.code).toBe('');
	});

	it('strips a configured single-key prefix and suffix only at the edges', () => {
		const keys = trace(['*', ...'12345678'.split(''), '#'], 13);
		const result = replayWedgeDetector(keys, { threshold: 24, prefix: '*', suffix: '#' });
		expect(result.code).toBe('12345678');
	});
});

describe('createWedgeDetector (streaming)', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	function stream(keys: TraceKey[], settings = { ...SETTINGS }) {
		const scans: string[] = [];
		const detector = createWedgeDetector({
			getSettings: () => settings,
			onScan: (code) => scans.push(code),
		});
		for (const entry of keys) {
			vi.setSystemTime(entry.timeMs);
			detector.handleKey(entry.key, entry.timeMs);
		}
		vi.advanceTimersByTime(WEDGE_END_OF_SCAN_MS);
		return { scans, detector };
	}

	it('emits a fast burst after the end-of-scan settle', () => {
		const { scans } = stream(trace('9310988001234'.split(''), 13));
		expect(scans).toEqual(['9310988001234']);
	});

	it('reports the first key time for each slow 13-key burst', () => {
		const onScan = vi.fn();
		const detector = createWedgeDetector({
			getSettings: () => ({ ...SETTINGS, threshold: 40 }),
			onScan,
			now: () => Date.now(),
			setTimeout: (fn, ms) => setTimeout(fn, ms),
		});
		for (const startedAtMs of [1000, 10_000]) {
			for (const entry of trace('1234567890123'.split(''), 30, startedAtMs)) {
				vi.setSystemTime(entry.timeMs);
				detector.handleKey(entry.key);
			}
			vi.advanceTimersByTime(WEDGE_END_OF_SCAN_MS);
			expect(onScan).toHaveBeenLastCalledWith('1234567890123', {
				terminated: false,
				startedAtMs,
			});
		}
		expect(onScan).toHaveBeenCalledTimes(2);
	});

	it('handleKey reports keys that belong to a latched burst', () => {
		const onScan = vi.fn();
		const detector = createWedgeDetector({
			getSettings: () => SETTINGS,
			onScan,
			now: () => Date.now(),
			setTimeout: (fn, ms) => setTimeout(fn, ms),
		});
		for (const entry of trace('12345678'.split(''), 13)) {
			vi.setSystemTime(entry.timeMs);
			expect(detector.handleKey(entry.key)).toBe(entry.key !== '1');
		}
		expect(detector.handleKey('Enter')).toBe(true);
		expect(onScan).not.toHaveBeenCalled();
		vi.advanceTimersByTime(WEDGE_END_OF_SCAN_MS);
		expect(onScan).toHaveBeenCalledWith('12345678', expect.objectContaining({ terminated: true }));
		expect(detector.handleKey('Enter')).toBe(false);
	});

	it('a terminator long after the last key is not part of the burst', () => {
		const onScan = vi.fn();
		const detector = createWedgeDetector({ getSettings: () => SETTINGS, onScan });
		for (const entry of trace('12345678'.split(''), 13)) {
			vi.setSystemTime(entry.timeMs);
			detector.handleKey(entry.key);
		}
		vi.setSystemTime(Date.now() + WEDGE_END_OF_SCAN_MS + 1);
		expect(detector.handleKey('Enter')).toBe(false);
		vi.advanceTimersByTime(WEDGE_END_OF_SCAN_MS);
		expect(onScan).toHaveBeenCalledWith('12345678', expect.objectContaining({ terminated: false }));
	});

	it('a threshold at or above the settle window still emits once the burst is quiet', () => {
		const onScan = vi.fn();
		const detector = createWedgeDetector({
			getSettings: () => ({ ...SETTINGS, threshold: 200 }),
			onScan,
		});
		for (const entry of trace('12345678'.split(''), 13)) {
			vi.setSystemTime(entry.timeMs);
			detector.handleKey(entry.key);
		}
		vi.advanceTimersByTime(WEDGE_END_OF_SCAN_MS);
		expect(onScan).not.toHaveBeenCalled();
		vi.advanceTimersByTime(WEDGE_END_OF_SCAN_MS);
		expect(onScan).toHaveBeenCalledTimes(1);
		expect(onScan).toHaveBeenCalledWith('12345678', expect.objectContaining({ terminated: false }));
	});

	it('does not emit for typing-speed input', () => {
		const { scans } = stream(trace(['H', 'L', '-', '1', '5'], 220));
		expect(scans).toEqual([]);
	});

	it('emits two separate bursts as two scans', () => {
		const first = trace('11111111'.split(''), 13, 1000);
		const detectorState = { ...SETTINGS };
		const scans: string[] = [];
		const detector = createWedgeDetector({
			getSettings: () => detectorState,
			onScan: (code) => scans.push(code),
		});
		for (const entry of first) {
			vi.setSystemTime(entry.timeMs);
			detector.handleKey(entry.key, entry.timeMs);
		}
		vi.advanceTimersByTime(WEDGE_END_OF_SCAN_MS);
		const second = trace('22222222'.split(''), 13, 10_000);
		for (const entry of second) {
			vi.setSystemTime(entry.timeMs);
			detector.handleKey(entry.key, entry.timeMs);
		}
		vi.advanceTimersByTime(WEDGE_END_OF_SCAN_MS);
		expect(scans).toEqual(['11111111', '22222222']);
	});

	it('agrees with the replay for every shared fixture', () => {
		const fixtures: {
			keys: TraceKey[];
			settings: { threshold: number; prefix: string; suffix: string };
		}[] = [
			{ keys: trace('9310988001234'.split(''), 13), settings: { ...SETTINGS } },
			{ keys: trace(['H', 'L', '-', '1', '5'], 220), settings: { ...SETTINGS } },
			{
				keys: trace(['*', ...'12345678'.split(''), '#'], 13),
				settings: { threshold: 24, prefix: '*', suffix: '#' },
			},
			// The folded-average latch case: mean says typing, the fold latches.
			{
				keys: [40, 10, 10, 10, 10, 10, 10, 10, 10].reduce<TraceKey[]>(
					(acc, gap, index) => {
						const prev = acc[acc.length - 1];
						acc.push({ key: String(index % 10), timeMs: prev.timeMs + gap });
						return acc;
					},
					[{ key: '9', timeMs: 1000 }]
				),
				settings: { ...SETTINGS },
			},
		];

		for (const fixture of fixtures) {
			const replay = replayWedgeDetector(fixture.keys, fixture.settings);
			const { scans } = stream(fixture.keys, fixture.settings);
			expect(scans.length > 0).toBe(replay.detectedAsScan);
			if (replay.detectedAsScan) {
				expect(scans[0]).toBe(replay.code);
			}
		}
	});

	function streamWithMeta(entries: { key: string; timeMs: number }[]) {
		const results: { code: string; terminated: boolean }[] = [];
		const detector = createWedgeDetector({
			getSettings: () => ({ ...SETTINGS }),
			onScan: (code, meta) => results.push({ code, terminated: meta.terminated }),
		});
		for (const entry of entries) {
			vi.setSystemTime(entry.timeMs);
			detector.handleKey(entry.key, entry.timeMs);
		}
		vi.advanceTimersByTime(WEDGE_END_OF_SCAN_MS);
		return results;
	}

	it('flags a burst ending in Enter as terminated', () => {
		const keys = trace('4006'.split(''), 13);
		const last = keys[keys.length - 1].timeMs;
		const results = streamWithMeta([...keys, { key: 'Enter', timeMs: last + 13 }]);
		expect(results).toEqual([{ code: '4006', terminated: true }]);
	});

	it('flags a burst ending in Tab as terminated', () => {
		const keys = trace('4006'.split(''), 13);
		const last = keys[keys.length - 1].timeMs;
		const results = streamWithMeta([...keys, { key: 'Tab', timeMs: last + 13 }]);
		expect(results).toEqual([{ code: '4006', terminated: true }]);
	});

	it('reports an unterminated burst as terminated: false', () => {
		const results = streamWithMeta(trace('sdafs'.split(''), 13));
		expect(results).toEqual([{ code: 'sdafs', terminated: false }]);
	});

	it('an Enter outside any burst does not mark the next burst terminated', () => {
		const keys = trace('sdafs'.split(''), 13, 1000);
		const results = streamWithMeta([{ key: 'Enter', timeMs: 500 }, ...keys]);
		expect(results).toEqual([{ code: 'sdafs', terminated: false }]);
	});
});

/** A page that handles keys late must not cost a scan its first digit (#4425). */
describe('keys that say when they were made', () => {
	const CODE = '9310988001234';
	type MadeKey = Required<TraceKey>;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	/** Keys handled `gapMs` apart; made at the same moments, on a clock with its own start. */
	function handled(gapMs: number, madeAt = (index: number) => 500 + index * gapMs): MadeKey[] {
		return trace(CODE.split(''), gapMs).map((entry, index) => ({
			...entry,
			madeMs: madeAt(index),
		}));
	}

	/** Keys made 20 ms apart; the page handles the second `lateMs` after the first. */
	function lateSecondKey(lateMs: number, startMs = 1000): MadeKey[] {
		return CODE.split('').map((key, index) => ({
			key,
			timeMs: index === 0 ? startMs : startMs + lateMs + (index - 1) * 20,
			madeMs: startMs - 500 + index * 20,
		}));
	}

	/** Feed each burst, let it settle, and keep what every key returned. */
	function feed(...bursts: MadeKey[][]) {
		const scans: { code: string; terminated: boolean; startedAtMs: number }[] = [];
		const kept: boolean[] = [];
		const detector = createWedgeDetector({
			getSettings: () => SETTINGS,
			onScan: (code, meta) => scans.push({ code, ...meta }),
		});
		for (const burst of bursts) {
			for (const entry of burst) {
				vi.setSystemTime(entry.timeMs);
				kept.push(detector.handleKey(entry.key, undefined, entry.madeMs));
			}
			vi.advanceTimersByTime(WEDGE_END_OF_SCAN_MS);
		}
		return { scans, kept, codes: scans.map((scan) => scan.code) };
	}

	it('K1: hears the whole code when the page is late with the second key', () => {
		expect(feed(lateSecondKey(40)).codes).toEqual([CODE]);
	});

	it('K2: made times that move in steps do not break a scan handled on time', () => {
		const steps = [31, 16, 16];
		const madeTimes = [500];
		for (let index = 1; index < CODE.length; index += 1) {
			madeTimes.push(madeTimes[index - 1] + steps[(index - 1) % steps.length]);
		}
		expect(feed(handled(20, (index) => madeTimes[index])).codes).toEqual([CODE]);
	});

	it('K3: a scan whose keys all carry the made time 0 is heard', () => {
		expect(feed(handled(20, () => 0)).codes).toEqual([CODE]);
	});

	it.each([
		['made as they are handled', undefined],
		['every made time 0', () => 0],
		['made times running backwards', (index: number) => 5000 - index * 5],
	])('K4: typing is not a scan: %s', (_name, madeAt) => {
		const { codes, kept } = feed(handled(120, madeAt));
		expect(codes).toEqual([]);
		expect(kept).not.toContain(true);
	});

	it('K5: keeps a very late second key from the page', () => {
		expect(feed(lateSecondKey(200)).kept[1]).toBe(true);
	});

	it('K6: an Enter handled late still ends the scan', () => {
		const keys = handled(20);
		const last = keys[keys.length - 1];
		const { scans, kept } = feed([
			...keys,
			{ key: 'Enter', timeMs: last.timeMs + 200, madeMs: last.madeMs + 20 },
		]);
		expect(kept[kept.length - 1]).toBe(true);
		expect(scans).toEqual([{ code: CODE, terminated: true, startedAtMs: 1000 }]);
	});

	it('K7: the scan starts when its first key was handled, not made', () => {
		expect(feed(lateSecondKey(40)).scans[0].startedAtMs).toBe(1000);
	});

	it('K8: the replay hears the same code, and loses the first digit without made times', () => {
		const keys = lateSecondKey(40);
		expect(replayWedgeDetector(keys, SETTINGS).code).toBe(CODE);
		const withoutMade = keys.map(({ key, timeMs }) => ({ key, timeMs }));
		expect(replayWedgeDetector(withoutMade, SETTINGS).code).toBe(CODE.slice(1));
	});

	it('K9: a late second key in the next scan does not cost its first digit', () => {
		const first = handled(20);
		const nextStartMs = first[first.length - 1].timeMs + 2000;
		expect(feed(first, lateSecondKey(40, nextStartMs)).codes).toEqual([CODE, CODE]);
	});
});
