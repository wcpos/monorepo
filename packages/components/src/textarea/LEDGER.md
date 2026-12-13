# Behaviour ledger: `textarea`

Seeded 2026-09-18 from `.claude/research/2026-09-12-component-behaviour-ledger.md` on `research/component-ledger` (wcpos/roadmap#285) by wcpos/roadmap#345. Numbers are assigned once and never reused: a struck line leaves a gap, a new line takes the next number. Every line keeps its evidence. The rules for preserving or striking a line are in the [library strategy](https://github.com/wcpos/roadmap/blob/worktree-docs%2Bdesign-program-2026-09-12/docs/design/2026-09-18-library-strategy.md), section 3. Not reworded from the source.

**Job:** An autosizing multiline text input with controlled cursor-selection handling.

**Base:** `react-native` (`TextInput`) and `react-native-reanimated`; no split. Shared classes include web-specific focus rings and disabled cursor styling.

## Lines

1. Resizes to content height without shrinking below `minHeight` — evidence: `17b72a05ee 2024-09-28 autosize textarea component`, code: "`height: Math.max(minHeight, height.value),`" in `packages/components/src/textarea/index.tsx:44`.
2. Explicitly resets height when the value becomes empty because the content-size event does not fire — evidence: code: "Necessary because onContentSizeChange doesn't fire for empty content." in `packages/components/src/textarea/index.tsx:88`.
3. Positions the cursor at the end on focus while forwarding the caller’s focus handler — evidence: `17b72a05ee 2024-09-28 autosize textarea component`, code: "Sets the cursor position to the end of the current text and calls the parent `onFocus` handler if provided." in `packages/components/src/textarea/index.tsx:63`.
4. Tracks selection changes to prevent native cursor jumps on re-render — evidence: `19e7955605 2025-11-06 Fix textarea cursor issues on native`, code: "Updates the local selection state to prevent cursor jumping on re-renders." in `packages/components/src/textarea/index.tsx:76`.
5. The box is `fieldBox({ state, multiline: true })` (`field-box` line 1), growing from `min-h-ctl`; focus is `open`, `editable={false}` is `disabled`. The `placeholderClassName` prop had no caller and is gone: the placeholder tone is the box's — evidence: the field box is `field-box` (card 2 of the component-library review, 2026-10-28).
6. The text sits `px-3 py-3` with the base line-height: one line is in the middle of the control's 44 (12 + 19 + 12, CODING_STANDARDS § Design heights table) and wrapped lines keep the base rhythm. `py-2 leading-none` put the line at the top of the box and stacked wrapped lines touching — evidence: Paul 2026-11-04, the cart line's name (editable-field line 3); the textarea gallery cells — platform: all.
7. The box reads the Textarea's own `aria-invalid`: a form's error on the field draws it red (`field-box` line 6); line 5's `state` is now resolved by the box from `disabled` / `invalid` / `open` — evidence: owner ruling 2026-12-08 on the architecture-cleanup UI-library spec, Q3 A: "every field box draws the red `invalid` state"; test `form/invalid.test.tsx`.
