# Behaviour ledger: `stat`

Seeded 2026-10-28 when the stat header moved here from core's `screens/main/health/components/` (no domain imports) with the edge-surface desktop slice of card 18 (2026-10-28). Numbers are assigned once and never reused: a struck line leaves a gap, a new line takes the next number. Every line keeps its evidence.

**Job:** One number with its label, and the stat row that opens a Store health tab.

**Base:** `PressableSurface` (a pressable stat) and `react-native` View; `HStack`, `Text`.

## Lines

1. A stat with `onPress` doubles as a filter control (Store health's idiom: the stats are the primary filters), announced as a button by its label — evidence: Logs and Database tabs — platform: all.
2. The label is the ladder's help rank (`Text variant="help"`), not a restated class string — evidence: the text-ladder fence (`packages/eslint/text-ladder-allowlist.json` lost its entry with the move) — platform: all.
3. `StatHeader` puts the stats left and the actions right over a hairline, and wraps on a narrow screen — evidence: Logs and Database tabs — platform: all.
4. A pressable stat is a `PressableSurface` with the `accent` wash: it presses on `active:bg-accent` and hovers on `web:hover:bg-accent` on a fine pointer only (it hovered on `bg-accent/50` on every pointer and had no pressed state until 2026-12-13), and gives the light haptic on native — evidence: `pressable-surface` line 10 (`accent` is the one hover, Paul 2026-10-30), CODING_STANDARDS § Design "A press shows a visible pressed state within 100 ms"; architecture cleanup `ui-library` slice 5; test `stat/index.test.tsx` — platform: all.
