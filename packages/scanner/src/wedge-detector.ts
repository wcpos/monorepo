/**
 * The wedge (HID keyboard mode) detector: decides whether a keystroke stream is
 * a scanner burst or a person typing, using a folded running average of
 * inter-key gaps against a configurable threshold.
 *
 * This file is the single implementation of those semantics. The live hook in
 * `@wcpos/core` streams keys through `createWedgeDetector`, and the settings
 * test panel replays completed traces through `replayWedgeDetector` — both fold
 * every key through the same `foldWedgeKey` reducer, so the panel can never
 * disagree with what the app actually does.
 */

export interface WedgeSettings {
	/** Folded-average gap (ms) below which input latches as a scan. */
	threshold: number;
	/** Configured prefix character — stripped only when it equals the first key. */
	prefix: string;
	/** Configured suffix character — stripped only when it equals the last key. */
	suffix: string;
}

export interface WedgeState {
	avg: number;
	detecting: boolean;
	stack: string[];
	lastTimeMs: number | null;
	/** When the last printable key was made, if it said so. */
	lastMadeMs: number | null;
	/** Time of the first key of the current burst's stack. */
	startedAtMs: number | null;
	/** Lowest folded average reached — the value a threshold suggestion must clear. */
	minAvgGapMs: number;
	/** An Enter/Tab arrived during the burst — the signature of a scanner terminator. */
	sawTerminator: boolean;
}

export function createWedgeState(): WedgeState {
	return {
		avg: 0,
		detecting: false,
		stack: [],
		lastTimeMs: null,
		lastMadeMs: null,
		startedAtMs: null,
		minAvgGapMs: Number.POSITIVE_INFINITY,
		sawTerminator: false,
	};
}

/**
 * The gap to the last printable key. A busy page handles a key late, so when the key also says
 * when it was made, the smaller gap counts (#4425). The made time cannot be used alone: Firefox on
 * Windows gives it in steps of up to 16 ms, and a made gap of 0 or less says nothing.
 */
function gapSinceLastKey(state: WedgeState, timeMs: number, madeMs?: number): number {
	if (state.lastTimeMs === null) return Number.POSITIVE_INFINITY;
	const handledGap = timeMs - state.lastTimeMs;
	const madeGap = madeMs === undefined || state.lastMadeMs === null ? 0 : madeMs - state.lastMadeMs;
	return madeGap > 0 ? Math.min(handledGap, madeGap) : handledGap;
}

/**
 * Fold one keystroke into the detector state. Mutates and returns `state`.
 *
 * Semantics (kept bug-for-bug with the original hook):
 * - only printable (length-1) keys advance timing or the stack;
 * - with no previous keystroke the gap is +Infinity, so the first key after
 *   mount can never read as scanner-fast;
 * - the average folds as `(avg + gap) / 2`, not a whole-trace mean;
 * - scanning latches the first time the folded average drops under the
 *   threshold and stays latched for the rest of the burst;
 * - a slow key outside a burst resets the average and restarts the stack.
 */
export function foldWedgeKey(
	state: WedgeState,
	key: string,
	timeMs: number,
	threshold: number,
	madeMs?: number
): WedgeState {
	if (key.length !== 1) {
		return state;
	}

	const gap = gapSinceLastKey(state, timeMs, madeMs);
	state.avg = state.avg === 0 ? gap : (state.avg + gap) / 2;
	if (Number.isFinite(state.avg)) {
		state.minAvgGapMs = Math.min(state.minAvgGapMs, state.avg);
	}

	if (state.detecting || state.avg < threshold) {
		state.detecting = true;
		state.stack.push(key);
	} else {
		state.avg = 0;
		state.stack = [key];
	}

	if (state.stack.length === 1) state.startedAtMs = timeMs;
	state.lastTimeMs = timeMs;
	state.lastMadeMs = madeMs ?? null;
	return state;
}

/**
 * The detector strips a configured prefix/suffix only when it equals the
 * single key at that edge of the stack — never as a substring.
 */
export function stripBoundary(stack: string[], settings: WedgeSettings): string {
	const inputStack = [...stack];
	if (settings.prefix && inputStack[0] === settings.prefix) {
		inputStack.shift();
	}
	if (settings.suffix && inputStack[inputStack.length - 1] === settings.suffix) {
		inputStack.pop();
	}
	return inputStack.join('');
}

export interface WedgeReplayResult {
	/** Whether the detector would latch onto this trace as a scan. */
	detectedAsScan: boolean;
	/** The barcode the detector would emit (prefix/suffix stripped). */
	code: string;
	/** Lowest folded average reached over the trace. */
	minAvgGapMs: number;
}

export interface TraceKey {
	key: string;
	timeMs: number;
	/** When the key was made, if it said so; `timeMs` is when the page handled it. */
	madeMs?: number;
}

/** Replay the detector over a completed keystroke trace. */
export function replayWedgeDetector(keys: TraceKey[], settings: WedgeSettings): WedgeReplayResult {
	const state = createWedgeState();
	for (const entry of keys) {
		foldWedgeKey(state, entry.key, entry.timeMs, settings.threshold, entry.madeMs);
	}
	if (!state.detecting) {
		return { detectedAsScan: false, code: '', minAvgGapMs: state.minAvgGapMs };
	}
	return {
		detectedAsScan: true,
		code: stripBoundary(state.stack, settings),
		minAvgGapMs: state.minAvgGapMs,
	};
}

/** End-of-scan settle: a burst is complete this long after its last key. */
export const WEDGE_END_OF_SCAN_MS = 150;

export interface WedgeScanMeta {
	/** The burst ended with an Enter/Tab terminator — scanners send one, typists rarely do. */
	terminated: boolean;
	/**
	 * When the burst's first key arrived (the detector's clock): the physical scan time.
	 * The emit itself is WEDGE_END_OF_SCAN_MS after the LAST key.
	 */
	startedAtMs: number;
}

export interface WedgeDetectorOptions {
	/** Read the current settings — called per keystroke so live changes apply. */
	getSettings: () => WedgeSettings;
	/** A completed burst, prefix/suffix already stripped. */
	onScan: (code: string, meta: WedgeScanMeta) => void;
	/** Injectable clock/timers so hosts and tests control time. */
	now?: () => number;
	setTimeout?: (fn: () => void, ms: number) => unknown;
	clearTimeout?: (handle: unknown) => void;
}

export interface WedgeDetector {
	/** Feed one keystroke; returns true when the key belongs to a latched scanner burst (the host must keep it from acting on the focused element). */
	handleKey: (key: string, timeMs?: number, madeMs?: number) => boolean;
	/** Cancel any pending end-of-scan timer (host teardown). */
	dispose: () => void;
}

/**
 * The live, streaming form of the detector: feeds keys through `foldWedgeKey`
 * and emits a scan once the burst has been quiet for `WEDGE_END_OF_SCAN_MS`
 * (and the quiet period exceeds the threshold, mirroring the original hook).
 */
export function createWedgeDetector(options: WedgeDetectorOptions): WedgeDetector {
	const now = options.now ?? Date.now;
	const schedule = options.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
	const cancel = options.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as never));

	let state = createWedgeState();
	let timer: unknown = null;

	const clearTimer = () => {
		if (timer !== null) {
			cancel(timer);
			timer = null;
		}
	};

	const handleKey = (key: string, timeMs?: number, madeMs?: number) => {
		const time = timeMs ?? now();
		const sinceLastMs = gapSinceLastKey(state, time, madeMs);
		if (key.length !== 1) {
			const inBurst = state.detecting && sinceLastMs <= WEDGE_END_OF_SCAN_MS;
			// Non-printable keys never advance the burst, but an Enter/Tab landing
			// inside one is the scanner-terminator signature — remember it so the
			// emit can tell a real (mis-configured) scan from fast typing.
			if ((key === 'Enter' || key === 'Tab') && inBurst) {
				state.sawTerminator = true;
				return true;
			}
			return false;
		}
		const settings = options.getSettings();
		foldWedgeKey(state, key, time, settings.threshold, madeMs);

		if (!state.detecting) {
			return false;
		}
		clearTimer();
		function settle() {
			timer = null;
			const current = options.getSettings();
			if (state.detecting && now() - (state.lastTimeMs || 0) > current.threshold) {
				const code = stripBoundary(state.stack, current);
				const terminated = state.sawTerminator;
				const startedAtMs = state.startedAtMs;
				// Reset for the next burst (lastTimeMs is deliberately kept, as before).
				const lastTimeMs = state.lastTimeMs;
				state = createWedgeState();
				state.lastTimeMs = lastTimeMs;
				options.onScan(code, { terminated, startedAtMs: startedAtMs ?? now() });
			} else if (state.detecting) {
				// A threshold at or above the settle window would otherwise latch forever.
				timer = schedule(settle, WEDGE_END_OF_SCAN_MS);
			}
		}
		timer = schedule(settle, WEDGE_END_OF_SCAN_MS);
		return state.detecting && sinceLastMs <= WEDGE_END_OF_SCAN_MS;
	};

	return { handleKey, dispose: clearTimer };
}
