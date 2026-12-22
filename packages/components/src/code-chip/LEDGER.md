# Behaviour ledger: `code-chip`

Seeded 2026-10-28 when the chip moved here from core's `screens/main/health/components/` (no domain imports) with the edge-surface desktop slice of card 18 (2026-10-28). Numbers are assigned once and never reused: a struck line leaves a gap, a new line takes the next number. Every line keeps its evidence.

**Job:** An error-code chip (`SYNC132`) in the Logs ledger.

**Base:** `PressableSurface` (a catalogued code) and `react-native` View; `Text`.

## Lines

1. Pressable only when the code is in the error catalogue: never a dead link — evidence: Logs ledger (`ledger.tsx`) — platform: all.
2. A pressable chip is a `PressableSurface` with the `bad` wash (`active:bg-bad/20`, `web:hover:bg-bad/20`): its hover step is kept, it now also shows it on press, the hover is drawn on a fine pointer only, and it gives the light haptic on native — evidence: architecture cleanup `ui-library` slice 5; test `code-chip/index.test.tsx` — platform: all.
