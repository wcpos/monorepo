# Native E2E (Maestro) playbook

The rules in this file were paid for. Between 2026-08-28 and 2026-09-04 the
native suite went from "has never passed" to two consecutive fully green
four-device runs on `main`, through roughly twenty-five pull requests, one
paid diagnostic build, and several nights. Each rule below names the failure
that produced it, so you can judge whether it still applies rather than obey
it blindly. When you remove a guard, expect the failure it names to come back.

Green baseline (compare any red against it):

| Lane           | Whole job | Flow 01 | Other flows  |
| -------------- | --------- | ------- | ------------ |
| iOS phone      | 35–45 min | 4–8 min | 15 s – 4 min |
| iPad           | 35–45 min | 4–8 min | 15 s – 4 min |
| Android phone  | 35–45 min | ~2 min  | 15 s – 4 min |
| Android tablet | 35–45 min | ~2 min  | 15 s – 4 min |

Reference runs: 33821073731 and 33826506217 (2026-09-04, 36/36 flows each,
zero recovery-guard log lines). A flow that takes ten minutes is not slow, it
is broken, whatever its verdict says.

## 1. What runs, and what it costs

- The job installs the **development-profile dev client** (the build
  developers use) and serves the JS from **Metro on the runner**, bundling the
  checked-out revision with `--no-dev --minify`. The dev client contains no
  JS, so **JS-only changes never need a build**.
- A build is spent when `npx @expo/fingerprint` moves: native deps, config
  plugins, app config, native code, and **`package.json` scripts** (they are
  in the fingerprint; a throwaway script costs a build). A push to `main` also
  builds when the cached dev client has been **evicted** and no recent `main`
  run's artifact holds it (§5, Cache); that path exists so `main` never goes
  untested, and it is the one that spent $6 on 2026-09-03. Builds are metered:
  $2 iOS, $1 Android, against a $45/month credit shared with release builds.
  PR builds and unapproved dispatches are refused at a monthly ceiling of 20;
  `main` is exempt.
- **Never dispatch `e2e-native.yml` with `build=true` without asking the
  owner.** A plain dispatch defaults to `build=false` and fails fast on a
  cache miss. When a native change genuinely needs a build, pass a single
  `platform=`.
- PRs that touch native-E2E inputs run **phones only**; pushes to `main` and
  `workflow_dispatch` run all four devices (a dispatch can be narrowed with
  `platform=`). A tablet fix is proven by its merge run, not its PR run.
- A red run on a push to `main` opens (or refreshes) a `ci:main-native-red`
  issue carrying the per-platform results. It closes itself only on a run
  where both platforms passed at the current tip of `main`; a red on any
  first-attempt run is recorded even after `main` has moved on (devices take
  ~45 min), and a rerun of an older push never moves it.
  The web suite's equivalent is `ci:main-red` from `deploy.yml`.
- PRs whose base is `next` skip the native suite by ruling (2026-09-03). The
  `next` branch was deleted on 2026-11-03 after 2.0 was promoted to `main`,
  and returns at the GA re-cut; the rule returns with it.
- Red native checks on a PR that is not itself native-E2E work do not block a
  merge (owner ruling, 2026-09-03). Native-E2E PRs merge on evidence.

## 2. Run it locally first

```bash
scripts/e2e-native-local.sh --platform ios            # phone, flows 01–09, records screen.mp4
scripts/e2e-native-local.sh --platform ios --device tablet
scripts/e2e-native-local.sh --platform android --flow apps/main/.maestro/flows/07-variation-add-to-cart.yml
```

A local iOS run of the suite takes about ten minutes; the CI round trip is an
hour. Diagnose locally, confirm in CI. Flows 04 and 06 sell the seeded
`WCPOS E2E Simple` product and flow 07 the seeded variable product
(`VARIABLE_PRODUCT_*`); `scripts/e2e-native-seed.mjs` creates or repairs both,
creates the per-device registers on dev-pro when they are missing, and needs
`E2E_PRODUCT_WRITER_USER` / `_PASS`. Without the credentials the
seed stops after the reachability check, the run warns, and those three flows
fail on missing data, which says nothing about the product. One Metro per
machine on port 8081; never share a simulator between two runs.

Some failures **cannot** reproduce locally because their ingredient is the
starved three-core CI runner (the dropped `openLink` after `clearState`, lost
presses inside React Native, the WebKit payment-frame stall). If it does not
reproduce locally, that is the finding: read the runner's differences, not the
app's code.

## 3. Rules for writing and changing flows

1. **Every file starts with the config section**, subflows included. Without
   it batch mode aborts before the first flow with "Config Section Required"
   and no verdict at all (run 33627088324).
2. **Select app-owned UI by `testID` only**, never by localized text. The
   exceptions are surfaces the app cannot label: the iOS deep-link
   confirmation ("Open in WCPOS" / "Open"), the sign-in consent alert
   ("Continue"), the sign-in sheet's own `Cancel` button ("Cancel"), and the
   Android ANR dialog ("Wait"). Each such selector
   carries a comment saying whose UI it is. The lint
   `pnpm --filter @wcpos/main test:e2e:native:check` verifies that every id a
   flow references exists in the app source, and resolves ids written as
   `${VAR}` through every `VAR: value` assignment in the flows.
3. **Every POS flow (04–09) ends on the POS products screen with
   `search-products` visible**, established by `subflows/ensure-pos-ready.yml`,
   so the next flow starts from a known state. The onboarding flows are the
   exception by design: 01 ends on `store-url-input` for 02 to continue, and
   02/03 end by asserting it is gone. Flows 03 and 09 relaunch the app **as
   the behaviour under test**; apart from those, the healthy path performs
   **zero relaunches**. Any other relaunch is recovery, and every recovery
   logs a `WCPOS_E2E …` line so the run's artifacts can count it.
4. **Use the subflows; do not paste their bodies into a flow.** Four inline
   copies of the relaunch and three of the drawer guard each carried their own
   bug (tablet rail, cold-start crash) after the shared copy was fixed.
   - `open-drawer.yml` brings the navigation items on screen on both device
     classes.
   - `relaunch-app.yml` cold-starts the app and waits for `READY_ID`.
   - `relaunch-to-pos.yml` is the same with `READY_ID: search-products`.
   - `ensure-pos-ready.yml` is the end-of-flow invariant.
5. **Two device classes, two layouts.** Phones have a hamburger drawer and a
   scrollable tab strip. Tablets have a **permanent rail**, marked
   `drawer-panel-permanent`, that never closes: a guard that waits for the
   drawer to disappear waits forever on a tablet (Android tablet flow 04 died
   at 19 s, run 33750030091). The "+" tab is always on screen, outside the scroller; tap
   `new-order-tab` directly, with no stepping.
6. **Never assert a state a one-shot look can miss.** Async overlays (the
   sign-in consent alert, the login prompt, a popover closing) can appear
   seconds after the step that causes them. The shape that works is: an
   optional `extendedWaitUntil` for _either_ outcome, then `runFlow when:`
   branches for each. Flow 02 and `ensure-pos-ready.yml` are the models.
7. **Retries are counted, logged, and bounded.**
   - Maestro's `retry` executes `maxRetries + 1` times. State the intended
     number of executions in the comment and multiply the block's worst-case
     waits by it against the per-flow budget (iOS flows run under a 20-minute
     deadline). The flow 01/02 launch wrapper is pinned at one retry by
     `scripts/ci-workflows.test.mjs`.
   - Every **conditional recovery guard** (a `runFlow when:` branch that
     re-taps, re-submits or relaunches) logs
     `WCPOS_E2E <what happened, what is being done>` through `evalScript`.
     The rate of those lines across runs is the evidence for deciding whether
     the class is worth an app fix; a guard that does not log hides the defect
     it papers over. Maestro's own `retry` blocks (the launch wrappers in 01/02,
     the search-input retries in 04/06/07) do **not** log per attempt: count
     their attempts from the `RUNNING`/`FAILED` cycles in `maestro.log`.
   - An unquoted `:` followed by a space inside a plain YAML scalar (typically
     that log string)
     breaks the flow parse, and the parse failure is invisible if you filtered
     the run's output. Quote the string.
8. **A harness retry is for the runner, an app fix is for the app.** Add a
   retry only when the evidence shows the event was delivered (UIKit
   `Sending UIEvent` pairs in `app-console.log`, or a tap that Maestro reports
   `COMPLETED`) and the UI did not react on the starved runner. When the app
   is wrong, fix the app and cover it with a unit test:
   - tab strip did not re-centre the active tab on content change (#1814)
   - quantity input appended instead of replacing on iPad (`selectTextOnFocus`)
   - popover Add button accepted a second press during a slow write (#1832)
   - payment frame had no exit from `loading` when WebKit stalled (#1820)
9. **Keyboard.** `hideKeyboard` is flaky on iOS, so it is `optional` and never
   the thing a step depends on. A tap under the keyboard silently no-ops. On
   iOS, verify dismissal with `notVisible … focused: true` and submit again if
   the field is still focused (`ensure-pos-ready.yml`). On Android a view's
   focus outlives the keyboard, so that check is iOS-only.
   With the keyboard open on iOS, Maestro sometimes drops the covered tab bar
   (run 52095650226) and sometimes still reports it as visible (run
   52090563842, where `focused` also read `false`). The keyboard's own Return
   key (`id: "Return"`) is the signal that it is open.
   **On Android `hideKeyboard` is `input keyevent 4` (Back).** With no keyboard
   up, that Back reaches the activity, and at the POS root it finishes the app:
   the ❌ frame is the launcher home screen and the next assertion reads
   "element not found" (runs 33662941896 and 34124672113, both in a recovery
   branch right after tapping a VISIBLE tab). Never call it unconditionally on
   the POS screens; use the `ensure-pos-ready.yml` guard — phone, `search-products`
   visible, `pos-tab-products` NOT visible — which is the keyboard's only
   reliable tell. Inside a form with a focused input (flows 01, 02, 08) the
   keyboard is up and the plain call is fine. Flow 02's post-login call is the
   exception: on `main` (2.0) the URL input is gone once a site is saved, so that call
   is guarded on `store-url-input` being visible (run 36882430308, both Android
   lanes).
10. **Relaunch by platform.** iOS relaunches with `launchApp`. **Android
    relaunches with `openLink` to the dev-client URL** because Maestro's
    `launchApp` re-grants every manifest permission through `pm grant` first
    and the emulator's package manager can hang on one call for 47 minutes
    while the flow still reports `[Passed]` (run 33808415134). `relaunch-app.yml`
    encodes this; do not call `launchApp` on Android elsewhere. The flip side:
    nothing grants runtime permissions on Android, so a dialog the app raises
    stays up until a flow answers it; flow 02 answers the POS's location and
    Nearby devices prompts once (`answer-android-permission-dialogs.yml`).
11. **Flow 01/02 wrap `openLink` in a retry.** After `clearState` reinstalls
    the app, a link issued before the OS has registered the install is dropped
    with exit 0 or throws a timeout. Seen on both platforms; it cannot
    reproduce locally (a local reinstall takes 0.4 s).
12. **Waits reflect a physical expectation, not a past guess.** A cashier sees
    search results in about a second. The workflow's timing triage labels a
    flow over 600 s `STARVED` and **fails** the job over 1200 s `ABSURD`, even
    when every flow passed. Do not weaken that gate back to a warning; a
    warning is what let a 45-minute "pass" through.
13. **Seeded data.** `scripts/e2e-native-seed.mjs` creates the variable
    product flow 07 uses. Reads retry through a store blip (six attempts, ten
    seconds apart, `scripts/store-transient-retry.mjs`); **writes never
    retry**. It sends credentials only to the dev stores over https.
14. **Adding a native input to the plan.** If a PR touches a path that changes
    the fingerprint and the workflow did not expect a build, add the path to
    the native-config rule in `scripts/ci-plan.mjs`. The warning in the resolve
    job names this case.

## Add-to-cart performance in the ordinary flows

Native flows 04/06 and the web add-product case in `e2e/pos-cart.spec.ts` check
performance alongside the cart outcome; there is no separate performance suite.
For native, start Metro in `apps/main` with
`EXPO_NO_METRO_LAZY=1 EXPO_PUBLIC_WCPOS_E2E=1 npx expo start --no-dev --minify --clear`.
CI sets both variables. Restart Metro after edits if `CI=1` disables its watcher.
Native timing in `packages/core/e2e` is excluded from normal bundles by literal
E2E guards. Playwright injects web measurement without app instrumentation.

Native measures **add-handler entry → expected quantity's React cart-table commit**;
web measures **DOM click/submit intent → expected cart quantity in the DOM**.
Neither includes paint or server acknowledgement; native also excludes input
queueing before the handler. These are not a shared web/native metric.
These serial checks exclude rapid bursts, variations, startup and idle stalls.

Native requires the next completed `e2e-cart-add-timing` sequence and emits
`WCPOS_E2E_CART_ADD` JSON; web attaches `cart-add-performance` JSON.
The native sample's `marks` give the elapsed ms at `queued` (the cart action
queue entered `run`), `birthRead`, `hooks` (the `cart.line.add` hooks finished)
and `written`, so a slow add names its segment (#3340).
Budgets live in the web assertion and `subflows/assert-cart-add-timing.yml`.
Change budgets only with evidence. Validate a gate by temporarily slowing the
actual handler: correct quantity must still fail performance; remove and rerun.

Flow 10 and the web test `should absorb twenty rapid adds and paint the exact
quantity` cover the burst case: one verified setup add, then nineteen taps at
200 ms with nothing between them, then the quantity field must read exactly
`20`. Flow 10 needs the empty cart flow 08's void leaves; selecting the
new-order tab is not a substitute on a phone (the Products -> Cart round trip
re-delivered the previous order's id and the setup add landed there, local run
2026-09-09). Native logs `WCPOS_E2E_CART_BURST` with `tapSpanMs` (driver
pacing, logged only), `settleAfterLastTapMs` (gated, provisional 15000 ms;
local iPhone 16 Pro simulator measured 7454 / 5261 on 2026-09-09) and
`totalMs`; web attaches `cart-add-burst` JSON and gates first burst click ->
quantity 20 in the DOM at a provisional 8000 ms. After two green four-device
runs, tighten both ceilings to the observed CI maximum plus ~30%.
Phones time `settleAfterLastTapMs` to the Cart tab badge reading 20, before
the tab tap; tablets and local runs time the quantity field.
On phones, `settleSignal` is `badge` when the badge read 20, or `field` when
the badge read another count, so the cart was slow and the field was timed.
If the label matched no count, `settleSignal` is `badge-unreadable` and the
flow fails on its own assertion before the gate. The 15000 ms ceiling is unchanged.

Known blind spot: Maestro asserts the accessibility value, not the pixels.
On 2026-09-09 the field's value was `20` while it painted `2`: the shared
input's 12-point horizontal padding left ~17 points for digits inside the
56-wide quantity column, so wider values clipped (fixed separately in PR
1923). The flow passes on a clipped or stale paint with a correct value; only
a screenshot comparison would catch it, and the lab's persisted-47-painted-46
remains unreproduced.

## 4. Reading a red run

Reading order:

1. The app's own errors, already captured: the job summary's "App errors
   logged during this run", the `::warning::` annotations, and the
   `app-errors-*` artifact. A red overlay, a 502 from the store, or a sync
   failure is named here before any flow evidence is.
2. The verdict line and its duration, against the baseline above.
3. The ❌ screenshot.
4. The gap in `maestro.log` (`grep RUNNING$`).
5. `logcat.txt` for `Fatal signal`, or the store's nginx log for the request
   that never arrived.

**The verdict names the element Maestro could not find. It never names why**,
and the two are routinely unrelated: the canonical
`search-products is visible FAILED` has meant a red overlay over a working
app, a dead process, a permanent rail, and a keyboard.

On Android, grep `logcat.txt` for
`WCPOS_E2E_ENGINE`: the sync engine emits one JSON line per event under
`EXPO_PUBLIC_WCPOS_E2E=1`, and it is the only detailed Android evidence there
is under `--no-dev --minify`.

For a still screen, grep the same log for `WCPOS_E2E js-`: `js-long-task` is JS
work that held the thread for 200 ms or more, `js-timer-late` a 2 s timer that
fired at least 250 ms late. Late with a long task over the same time means the
thread was busy; late without one means it was not woken. Read this only when
the start line says `js-stall watching {"longTasks":true}` (#4342).

For a tap that did nothing (#3886, #4306, #4369), grep the same log for `WCPOS_E2E touch` and
`WCPOS_E2E press`. A good tap: `RESPONDER_GRANT`, `touch start`, perhaps `ENTER_PRESS_RECT`,
`RESPONDER_RELEASE`, `touch end`. No `touch start`: the touch never reached React. `touch start`
names another view: that view was on top. `start`, no `RESPONDER_GRANT`, a `scroll` name: that list
may have taken it (still moving, or the keyboard was up and the list does not pass taps on); `scroll`
null: nothing took it. `RESPONDER_TERMINATED` or `touch cancel`: the system or a gesture took it.
`LEAVE_PRESS_RECT` before the release: finger judged outside. `start`, no `end` or `cancel`: the view
went away under the finger. Good release, no screen change: the app's own code or drawing.
`pressable` is read from the tree, not reported by React Native: a disabled one is named too. The log
is removed once the three issues have a cause.

Known classes, by what the screenshot shows:

| Screenshot / verdict                                                                                                                     | Class                                                                                                               | Handled by                                                                                                                    | Do not                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Android launcher home screen ~50 s after a relaunch; logcat `Fatal signal 11 … mqt_v_js`, `MountingCoordinator::pullTransaction`         | #1661 cold-start SIGSEGV in react-native-screens' mounting delegate (~1 in 12 cold starts). Native bug, still open. | `relaunch-app.yml` relaunches once and logs `cold start never reached …`                                                      | raise the readiness wait; blame the flow                         |
| Android flow `[Passed]` at 45–55 min, job red on the timing gate; `maestro.log` gap after `Launch app … RUNNING` with a `pm grant` stack | Maestro `launchApp` permission pass hung in the emulator's package manager                                          | Android relaunches via `openLink` (#1840)                                                                                     | read it as a slow device                                         |
| iOS flow 04 on a legacy (non-v2) store, pay dialog with an empty body, `process-payment-button` never enabled; store nginx shows the order-pay GET late or absent   | WKWebView on the simulator stalls before the request leaves the process                                             | 90 s watchdog, one silent remount, then a Retry button flow 04 presses (#1820)                                                | raise the 180 s wait; touch the store                            |
| Full-screen red/black overlay with Dismiss / Reload / Copy buttons; `Element not found` on ids that were just visible                    | expo-dev-launcher draws its own overlay on any `console.error`, regardless of `--no-dev`                            | Logger routes error-level output to `console.warn` under `EXPO_PUBLIC_WCPOS_E2E=1`; the report step still captures it (#1840) | try to silence LogBox; debug selectors                           |
| OS home screen during flow 01/02 after `clearState`                                                                                      | `openLink` dropped or timed out while the reinstall was still registering                                           | Flow 01/02 retry wrapper (#1728)                                                                                              | reproduce locally and conclude it is fixed                       |
| iOS flow 01 ❌ frame is SpringBoard's "Open in "WCPOS"?" prompt over the home screen, the flow passes on its retry, then flow 02 dies on the home screen; `app-console.log` has `ExpoFabricView.swift:212: Fatal error: The app context has been lost`, and in that process two concurrent manifest fetches and two `bundle scheme is file` lines about 1 s apart | The scheme prompt surfaced more than 60 s after `openLink` on a starved runner (run 38464219303): after leg 1's last prompt check, during the required wait that cannot answer it. Leg 2 re-issued the link while the prompt was still up, "Open" was tapped on both prompts, and SpringBoard delivered both links when the app finally started 3 min later. The dev launcher loaded the app twice, and a Fabric view bound to the discarded instance crashed. A dev-client artifact; release builds have no launcher | A leg re-issues the link only when no scheme prompt is up. Otherwise it logs `WCPOS_E2E scheme prompt from the previous launch leg still up` and answers the pending prompt (flows 01/02, pinned in `scripts/ci-workflows.test.mjs`) | read the crash as an app regression; add a third launch leg |
| Android flow 02 "Site does not seem to be a WordPress site", "!" on wifi and cellular icons; logcat `PROBE_DNS … FAIL`                   | Emulator booted without DNS                                                                                         | `-dns-server 8.8.8.8,1.1.1.1` plus a validated-internet guard before `adb reverse` (#1718)                                    | touch the store or the flow                                      |
| Seed step or flow 02 `add-user-button` timeout; store answers slowly or with a 200 that has no form fields                               | Dev store saturated or mid-redeploy                                                                                 | 16 php-fpm workers on dev-free/dev-pro (see §5); seed reads retry (#1810)                                                     | run fewer tests (ruled out 2026-09-01)                           |
| Android tablet flow 04/05 `drawer-item-pos is not visible` within seconds                                                                | Guard waited for a permanent rail to close                                                                          | `drawer-panel-permanent` marker; `open-drawer.yml` (#1814, #1827)                                                             | add a longer wait                                                |
| Flow 08 `new-order-tab` not visible after a void                                                                                         | Tab off the scrolled strip; the strip did not re-centre                                                             | Superseded 2026-10-28: the strip's + is outside the scroller                                                       |                                                                  |
| Flow 07 popover still open after Add; cart holds only flow 06's line                                                                     | Add press lost inside RN on the starved runner                                                                      | Logged re-tap after 10 s (#1832); app-side pending guard                                                                      | double the wait                                                  |
| Tablet flow 07 `"Small", id: cart-line-meta-Size is visible` fails while the cart line visibly shows `Size: Small`                       | Native merges nested `<Text>`, so the inner per-key testID is not in the hierarchy                                  | Assert the outer `cart-line-meta` with `text: ".*Size: …"` (#2364)                                                            |                                                                  |
| Flow 06 `cart-quantity-input` reads "3" but the assert fails on iPad                                                                     | Value is `3331`: the tap landed left of the digit, `eraseText` deleted nothing                                      | `selectTextOnFocus` on the native number input                                                                                | trust a screenshot of a narrow field; read the hierarchy         |
| iOS flow 08 keyboard up over the tab bar; taps hit keys                                                                                  | Search-clear refocus vs Enter race                                                                                  | Focus-verified dismissal, iOS-only (#1833)                                                                                    |                                                                  |
| iOS flow 06 `cart-quantity-input` not visible while the tile badge shows the product was added | iOS can report the covered cart tab as visible; the tap then hits the keyboard | `drop-search-keyboard.yml` presses Enter and waits for Return to disappear (#4374) | |
| iPad flow 02 consent alert already up after the URL was typed                                                                            | App reached sign-in without the flow's Connect/Add-user taps (trigger not established)                              | Flow 02 logs, skips those taps, and falls into the consent handling (#1841)                                                   |                                                                  |
| Android tablet flow 09, cold start shows the default ~60% split; post-relaunch band assert fails                                         | The relaunch killed the process ~300 ms after the swipe, before the single async RxState width write landed         | 3 s write settle before the relaunch in flow 09 (the write has no UI observable)                                              | read it as a persistence bug; the app has no debounce to shorten |
| iPad flow 02, connected-store card with "Sign in with WordPress" idle after the add-user tap; no consent alert, no login page            | Add-user press lost on the starved runner (tap COMPLETED, no reaction)                                              | Logged re-tap after 20 s when neither sign-in surface is up and the button is still there                                     | raise the 60 s wait                                              |
| iOS flow 02 `Element not found: add-user-button` on the re-tap, right after `add-user tap did not open sign-in within 20 s, tapping again`; the ❌ frame shows the consent alert ("… Wants to Use … to Sign In") over the store card | The first tap worked (the app logged AppSSO `canPerformAuthorizationWithURL` in the same second), but the alert arrived after the 20 s check and covered the button before the re-tap (iOS phone, run 47800391307) | The re-tap is `optional`; the 60 s wait after it finds the alert. Pinned by `scripts/maestro-auth-retap.test.mjs` | drop the logged line; make the re-tap required again |
| iOS flow 02 `"Use without an account\|Username or Email Address…" is visible` FAILED after tapping `Continue`; the ❌ frame shows the sign-in sheet with the store host in its title, a Cancel button and an empty page body | The simulator's web sign-in sheet stalled before the page rendered. Store probes were healthy (iPad, run 47800391307: median about 650 ms before the flows, 462 ms after). A runner stall: the app has no part in the sheet's page load | Flow 02 closes the sheet after 30 s without a form and opens it once more, logged as `WCPOS_E2E sign-in sheet showed no login form within 30 s` (#4357). Pinned by `scripts/maestro-auth-retap.test.mjs`. That reopening clears a stall is not proven until a run logs the line and then passes | read it as a store outage without the `[store-health]` lines; raise the 60 s wait |
| iOS "Application is not running" ~200 ms after launch                                                                                    | XCTest driver queried before scene activation; not a crash                                                          | Split stop/launch and a settle in `relaunch-app.yml`                                                                          | read it as a crash                                               |
| iOS flow 01 launcher says "The request timed out"; CFNetwork `-1001` for `localhost:8081/`, zero response bytes | Manifest exceeded the launcher's 10 s deadline. Run 34982744656: warm manifests 6.9–11.8 s after adding fingerprint runtime resolution; Expo recomputes it per request (expo/expo#46415). This timeout signature predates OTA (#1686). | Both CI jobs resolve the runtime once before Metro (iOS #2068, Android #2096 — the Android half was missed for a day); `app.config.ts` reuses that exact value only under E2E; `patches/@expo__cli@58.1.19.patch` stops Metro spawning `runtimeversion:resolve` per manifest for that string runtime (next row) | raise Maestro waits; blame a missing selector or the Updates tab |
| iOS relaunch (flows 03/08, either device) `${READY_ID}` / `search-products is visible` FAILED, then the retry fails too: ❌ frame is the splash with a full progress bar, the dev launcher's home screen ("Searching for development servers", localhost:8081 under Recently opened), or "There was a problem loading the project"; flow 01/02 `store-url-input` after `openLink` with the same frame. `app-console.log`: CFNetwork `summary for task` on the launcher's first manifest request at 4–10 s, `-1001` at exactly 10 s | Even with the runtime pinned to a string, `@expo/cli` 57 spawned a fresh `node expo-updates/bin/cli runtimeversion:resolve` (re-evaluating `app.config.ts`) inside EVERY manifest request, two per launch. Idle it is 0.25 s and the pre-warm curl reads 0.5–1.3 s, but on the loaded macOS runner the launcher's requests took 3.6–15 s (runs 38406849474, 38416689599, 38440174025, PR #2528's 38442564414): a first request over 10 s is a lost launch, and two slow ones push a relaunch to 40–50 s against the 40 s ready window. The spawn predates #2068 and no JS change is implicated, but the same request measured 3.6–4.8 s on 38231179510's green iOS phone job (10-12): why runner load rose by 10-13 was not established. The iPad lane hits the same 10 s timeouts and has so far recovered on its relaunch retry | `patches/@expo__cli@58.1.19.patch` serves a string runtime from the config the request already evaluated; `scripts/expo-cli-manifest-runtime.test.mjs` pins it. PR run 38458577411 (iOS phone, 10/10): first launcher manifest 0.5–1.5 s, launch→bundle GET 5.7–7.3 s (was 18–26 s), relaunch→engine ready 27–34 s (was 40–50 s), zero `-1001`, zero relaunch retries | widen the 40 s relaunch window or add a third relaunch; diagnose from the verdict line — compute launch→bundle-GET and the first two manifest task durations per pid from `app-console.log` and diff a green run |
| iOS flow 01 `[Failed]` at ~11 min with no screenshot and a near-empty `app-console.log`; job log `iOS driver not ready in time` twice, `maestro.log` all `xcTestDriverStatusCheck … Failed to connect` | Maestro's XCUITest runner took over 4 min to start `FlyingFox` on a sick runner (run 38428489800: 6 min; healthy is 20–80 s from `xctest_runner_*.log` creation to `starting server`) | The suite step retries this one string once (`driver startup flake`); 1 of the 40 `main` runs from 2026-09-19 to 10-13 | raise `MAESTRO_DRIVER_STARTUP_TIMEOUT` past 240 s; read it as an app failure |
| App log `engine.lane.tick`, `lane: change-signal`, `status: error`, message `incomplete-snapshot` or `identity-ambiguous` on a refresh collection (was RxDB `COL22` before #2072) | A numbered-page walk returned the same uuid twice. Either the same record repeated because the page window shifted mid-walk — in which case some other record is missing from the combined result — or two different remote records share one uuid, which is server-side identity corruption. | `refreshPrunable` throws before any write or prune, so the lane holds its checkpoint and re-walks from page 1 next tick; it clears itself once the server returns a stable page set. Regressions cover same-page repeat, cross-page repeat, identity collision and a shifted window | assume the refresh applied; swallow it; weaken a quantity assertion; infer causation from one red run — the run that surfaced this had the error at 16:46:57, recovered by 16:47:58, and flow 10 started at 16:58:05 in a new process |
| Android flows 03/08 `search-products is visible` after a relaunch; header rendered, body blank for the whole ready window; logcat `ActivityTaskManager: Displayed com.wcpos.main.dev` → next `START … wcpos-dev://` gap of 15–22 s (green baseline 40 ms); iOS green on the same JS | Metro fingerprints the whole project on every manifest request when the runtime version is a policy object, and expo-dev-launcher issues two serialized manifest requests (HEAD, then GET) per relaunch — the stall is in the launcher, before `Loading JS Bundle`. #2068 pre-resolved the runtime to a string only in the iOS job; the Android job started Metro without it (found on the first run after the dev client gained `expo-updates`, 2026-09-16) | Both jobs export `WCPOS_E2E_RUNTIME_VERSION` before `expo start` (#2096); `ota-updates-config.test.ts` pins it for every Metro start. Measured after: gap 1.4 s, relaunch-to-ready 22 s | widen the relaunch window; blame the `[wcpos] rebuilt storage indexes … stale-changelog-op` lines — the last green run and the passing iOS lane have the same ones (see roadmap `docs/research/2026-09-16-boot-replay-index-rebuild-false-positive.md`); diagnose from one run — download the last GREEN run's artifact and diff the same phase |
| Android flow 02 launcher home screen right after login; `store-option-.*` not visible; logcat `onBackKeyPressed()` then a CLOSE transition on the app's task, no app `showSoftInput` since the return from the auth tab | The post-login `hideKeyboard` (Back on Android) ran with no keyboard up: the 2.0 connect screen (`next` until the 2026-11-02 promotion, now `main`) unmounts the URL input once a site is saved (`packages/core/src/screens/auth/connect.tsx`) | Flow 02 runs that `hideKeyboard` only while `store-url-input` is visible (#2242)                                              | drop the guard; the 1.11 screen that kept the input focused has no E2E lane |
| iOS phone flow 04 `process-payment-button` never enabled, but the dialog shows method tiles, quick amounts and a keypad (not an empty body); app log has no `Payment form did not load` | Store serves v2 payment-methods, so checkout is the tender flow, which has no `process-payment-button`; its commit `checkout-commit` sits under the keypad | Flow 04 branches on `checkout-tab-payments` vs `process-payment-button`; tender path taps `checkout-quick-exact`, scrolls to `checkout-commit`, finishes on `receipt-new-sale` (#2242) | read it as the WKWebView stall above; raise the 180 s wait       |
| iPad flow 04 `checkout-dialog` not visible after ~60 s; the products column shows the tender pane (tiles, keypad, commit) with the cart still on the right | Tablet checkout is inline: the register switch (#2233) renders `checkout-tender-pane` in the products panel and no modal mounts | Flow 04's mode wait accepts the inline pane (`checkout-tab-payments`) (#2242)                                                 | wait longer for the dialog                                       |
| Android flow 02/04 `Element not found: filter-pill-remove-stock_status` right after the `when` saw it; ❌ frame is "Allow WCPOS to access this device's location?"; logcat `START … REQUEST_PERMISSIONS … GrantPermissionsActivity` on every cold start | The 2.0 Stripe Terminal bridge asks for location and Nearby devices when the POS mounts (store advertises Stripe Terminal); `openLink` relaunches never pre-grant | `answer-android-permission-dialogs.yml`, called by flow 02 after the first POS mount; the grant survives `stopApp` (#2242) | pre-grant with `launchApp` (rule 10); select the buttons by resource-id (the testID lint rejects non-app ids) |
| Phone/md flow 05 `drawer-item-pos is not visible`; `drawer-open-button` block SKIPPED | 2.0 hides the drawer header; each screen carries its own menu button (`pos-drawer-open-button`, `<bar>-menu`) | `open-drawer.yml` taps whichever is on screen (#2242) | add a wait; tap a coordinate |
| iOS phone flow 05 as above, and the Products tab has no register bar at all (search row at the top) after flow 04's `receipt-new-sale` | App bug first seen on `next`: after New sale the Products tab remounted without its register bar, the Cart tab kept its own (run 36898140001, screen.mp4 17:41:45 → 17:43:38) | No longer seen: iOS phone passes flow 05 on `main` push runs (run 44232539798, 2026-11-18); which change fixed it was not traced | route flow 05 through the Cart tab's bar to hide it |
| Flow 05 `screen-products` not visible; the app error report has `ProductsRoute › RetryableLazy › Lazy` with CLIENT151 "Unable to determine the production URL where additional JavaScript chunks are hosted because the global `location` variable is not defined" (`buildUrlForBundle` → `loadBundleAsync`) | Metro's lazy bundling under `--no-dev`: every drawer screen but POS is an `import()` (#2613), the lazy transform makes it a chunk fetch, and the runtime's production path needs `location`, which native has none of (run 42437065671) | Both Metro steps set `EXPO_NO_METRO_LAZY=1`, pinned by `ci-workflows.test.mjs` (#3417); shipped builds are not lazy either | drop `--no-dev` (dev-mode LogBox sits above the app); make `lazyRest` eager on native |
| Flow 01 `store-url-input` not visible at the 60 s mark on a cold runner; Metro's log shows the device's first bundle request as a full serialise (iOS phone run 42310653375: 58.9 s serialise, bundle at 63.5 s) | The pre-warm asked for the manifest without the dev client's `Forwarded` header, so Expo answered an absolute `127.0.0.1` URL and warmed that host's cache entry; the device asks on `localhost`, and the host is part of the bundle cache's key | The pre-warm sends `Forwarded: host="localhost:8081";proto=http` and resolves the relative URL Expo then returns, pinned by `ci-workflows.test.mjs` (#3417) | raise the client's 60 s limit; pre-warm a hand-built `/index.bundle` path |
| The seeded product is never found; the app logs `SYNC131 Unable to parse server response` with a `WordPress database error: Thread stack overrun` body | Flows 01 and 02 pinned `STORE_URL: dev-next` from the retired `next` lane while the workflow seeded dev-pro; a flow's env beats `-e`. dev-next runs a frozen plugin without wcpos/woocommerce-pos#2591, so its register sum query overruns MariaDB's default stack (#3206) | Flows 01 and 02 pin dev-pro, and `ci-workflows.test.mjs` holds the flows' store to the one the workflow seeds (#3417) | raise `thread_stack` on dev-next; pass the store with `-e` |
| Flow 04 `Assertion is false: id: cart-subtotal is visible` while the ❌ frame shows the line, the Subtotal row and a fresh "added to cart" toast; the `[store-health]` lines in the job log say the store answered in seconds | The add committed late, the id was never hidden. `cart-subtotal` exists only once the line is in the order; the add's local writes queue behind the engine's catalogue applies, and those stretch with the store's response times. 2026-11-08: both phones, 14 s and 30 s per add, dev-pro at load 39 with a PHP OOM on every boot's X-report receipt and the integrity-scan prune loop (#3425); the same adds measure 0.3–0.9 s on a quiet store (#3206) | The store-health probe before and after the flows labels the run environmental (same probe as deploy.yml); #3425 removed the prune loop | add a wait to the flow; look for an accessibility wrapper around the row; bisect the cart merges |
| Flow 04 `cart-subtotal is visible` FAILED in ~3 min on every device; the ❌ frame's cart column is "Which register is this device at?" with two rows, the bar pill reads "Choose register" | A second register on the E2E store (ui-climb's "Climb Register" on dev-pro 24128, run 43121066541). After flow 01's `clearState` the device is unbound, and the app auto-binds only when the store lists exactly one register (`use-register-binding.ts`) | `ensure-pos-ready.yml`: with `register-bar-pill` up it opens the Cart tab on a phone, taps the row of the device's own register (`E2E iPhone`, `E2E iPad`, `E2E Android phone` or `E2E Android tablet`, created by `scripts/e2e-native-seed.mjs`) and logs `WCPOS_E2E register picker shown, picking <name>`; `scripts/maestro-register-picker.test.mjs` pins the names (#4316) | delete the other register; pin the store to one register |
| Tablet flow 10 `10-cart-add-burst`: on iOS `"WCPOS E2E Simple" is visible` fails on every search retry after typing; on Android `false is true`, which is the `Last burst tap → quantity 20 within 15000 ms` gate | Open, mechanism not established. 3 of the 5 `main` push runs on 2026-11-17/18 (44169545811, 44196631459, 44232539798). It also fails with a healthy store (iOS tablet, run 44232539798, probe 555/587 ms), so store load alone does not explain it | Not handled; draft #3627 waits on the owner | read it as store slowness without the `[store-health]` lines; loosen the 15 s gate |
| Flow 06 `Add handler to cart commit is within 3000 ms (not touch-to-paint)` FAILED in `assert-cart-add-timing.yml`, any device (Android prints only `false is true` from that subflow); the `WCPOS_E2E_CART_ADD` sample's time sits between the `hooks` and `written` marks | The cart's own writes run one after the other and share the device's storage with background loops that write one row at a time (#3340). Measured on one Android tablet pair with the storage trace on, 22 Dec 2026: red run 51075097047, second add 4960 ms, 4687 ms of it from `hooks` to `written`; green run 51090343049, 841 ms with no storage call of 250 ms or more. The loops are the register session refresh (`refresh.ts`), which stores sessions closed over 7 days ago and deletes them again on every pass, and one-row writes to `coverageRecords`, which match coverage compaction (`compactRetention`). Expected but not proven for the reds on `main` and on iOS: push runs carry no storage trace. It is not a wait in `settled('write')`, as this row said before: that waits only for engine start-up, store switches, resets and disposal. The store-health probes were healthy in the #3340 failures checked up to 26 Nov. 2026-11-26, main 9436df84e, run 45894172365 attempt 2, iOS phone: second add 3321 ms, marks queued 73 / birthRead 109 / hooks 111 / written 2985 (2874 ms in the write); the first add 681 ms; probe median 2120 ms before the flows (2120/2156/1022, labelled healthy) and 521 ms after; iOS tablet passed flow 06 at the same sha. Earlier saturated-store cases: Android tablet run 44169545811, iOS tablet run 44218549118 (probe median 614 ms before, 2510 ms after) | Not handled: #3340 is open, and its fix is fewer background writes: a refresh that skips unchanged and expired sessions, and compaction that deletes in batches. The marks name the segment; a red whose time is elsewhere (`queued`, `birthRead`, `hooks`) is a new class | loosen the 3000 ms gate; read it as store slowness because the probe was slow; read it as a regression of the merges since the last green without the marks |
| Android, any flow: `##[error]adb transport never stabilised after the offline retry window`; teardown `adb emu kill` gets Connection refused on port 5554 | The emulator died mid-suite. After `device offline`, the suite step polls `adb get-state` for up to 180 s and never sees three `device` reads in a row (Android tablet run 44218549118, flow 02; seen once) | The suite step does not re-run on a dead transport; each poll is in `adb-state.log` in the `maestro-*` artifact | re-run the suite on a dead emulator; read it as an app crash without logcat's `Fatal signal` |
| Android phone flow 04 `id: (checkout-tab-payments\|process-payment-button) is visible` FAILED after the 60 s wait; the ❌ frame is all white; the hierarchy has `checkout-dialog-scrim` full-screen over an empty `KeyboardAvoidingView`; logcat repeats Maestro `Skipping invisible child … boundsInScreen: Rect(0, 128 - 1080, 2337)` from 1–2 s after the checkout tap until the timeout (a passing run logs none) | **An app bug, not latency: the cashier is left at a blank checkout.** The panel mounts and lays out, but its Reanimated `entering` fade (`FadeIn`, presentation `center`, `packages/components/src/lib/overlay/index.tsx`) never finishes, and Android reports a view at alpha 0 as invisible. Runs 44546458970, 44546619244, 44546930900 (#3678). In two of the three the panel was invisible before the order push landed. Seen on the CI emulator only; whether a real phone hits it is not established | #3679: native non-anchored panels enter through an animated style driven by `withTiming`, which is re-applied on every commit | raise flow 04's 60 s wait; read it as store load or overlapping jobs (both ruled out in #3678) |
| Android tablet flow 07 `variation-option-Small is visible` FAILED, or flow 08 `menu-add-fee` not found, after the flow's own re-tap; logcat repeats Maestro `Skipping invisible child … boundsInScreen: Rect(0, 0 - 2560, 1600)` from about 2 s after the first tap until the second tap | **An app bug: the popover opened, but nobody could see it.** Its Reanimated `entering` fade never ran, so it stayed at alpha 0, and the re-tap closed it. Read in the device log of run 51767928262 (flow 07); flow 08 opens through the same layer, its log was not read | anchored overlays and tooltips enter through an animated style, as the other panels do since #3679 (#3707) | raise the wait; add another re-tap (it closes the popover that is there) |
| Android tablet flow 04 `No visible element found: id: products-variations-style-inline` in `ensure-pos-ready` | The step #3809 added to `ensure-pos-ready` (centred scroll, wait until the segment reads checked) cannot see the segment on the Android tablet; which half fails was not traced | Reverted (#3860); every main run from 18510c372 to 796b417a0 was red on it (first 45525519682) | scope the step by device without a passing tablet run |
| Android tablet, any flow, `No visible element found: id: products-variations-style-inline` in `ensure-pos-ready` after a `products-settings-button` tap that settled in under 1 s; `maestro.log` shows `Swiping UP from center` and the ❌ frame has no sheet | The sheet opened, but its accessibility tree lagged and the scroll's first find missed. The swipe from the screen centre landed on the backdrop to the left of the side sheet and closed it (#3886 R16; run 46853122746 flow 06, run 47800391307 flow 06, run 47628835305 flow 09) | Optional 5 s wait for the segment before the Android scroll, with no re-tap: a sheet that never opens still fails here. #3954 (held) adds a named wait for the sheet itself. If no frame shows the sheet, suspect #3886's dead button instead | add a re-tap of the settings button; read it as the #3809 row above |
| iOS phone flow 07 `id: variable-product-tile-107940` not found on the re-tap; the ❌ frame is the drill view (breadcrumb "Productos > WCPOS E2E Variable", Large/Small tiles) though `ensure-pos-ready`'s inline steps all COMPLETED | Maestro calls the inline segment 100% visible (maestro.log `Visibility Percent: 1.0`) while the settings dialog's footer clips it, so `scrollUntilVisible` never scrolls and the tap lands on the footer: the setting stays drill (run 46059983059, 20:40:47-20:40:48) | `ensure-pos-ready` on iOS only centres the segment, waits until it reads `radio button, checked`, re-taps once with a `WCPOS_E2E` log line; Android keeps the plain tap (#3860); pinned by `scripts/maestro-variations-style.test.mjs` | put the centred step back on Android; read it as #1614's search-before-backfill race |
| Flow 04 `cart-subtotal is visible` fails; the ❌ frame's bar reads "Register · Cerrada" and the cart column shows the open-register card ("Abrir caja") with the add-timing readout at sequence 0, idle | The suite register on the shared store was closed by the web setup's stale-session cleanup (#4066); a closed register is price-check only, so the tile tap adds nothing (#4100). Since #4316 each device has its own register, and since #4367 the web cleanup never closes one: `scripts/e2e-native-seed.mjs` closes a session older than 24 hours there, before its own run's devices start | `ensure-pos-ready.yml` logs `WCPOS_E2E register closed at flow start, opening it` and opens it from the cart's card with the pre-filled last count. If the register has never been counted, nothing is pre-filled and the Open button is disabled, so the subflow types `0` first (log `WCPOS_E2E register never counted, opening it with 0`, pinned in `scripts/maestro-register-picker.test.mjs`) | read it as a slow add or an app regression; stop the cleanup closing the register |

When a red matches none of these, the thing to produce is a new row: the
signature, the mechanism with the evidence that established it, and where the
handling lives. A fix without a row is a fix nobody can recognise next time.

## 5. Environment facts that decide whether a red is yours

- **Dev stores.** The suite runs against dev-pro (and dev-free for the web
  suite). Both run **16 php-fpm workers** from `php/php-fpm-ondemand.conf` in
  the `wcpos-wordpress` repo. **Editing the file on the box does nothing
  durable**: every push to that repo redeploys all four sites, and dev-next's
  config-sync copies the repo's confs into the shared config volume, silently
  reverting box edits (two earlier bumps died that way before anyone noticed).
  Change the repo, merge, then restart the php containers; php-fpm reads its
  config at container start. Every merge there also recreates the containers,
  so a suite running at that moment sees a ~30 s blip.
- dev-next has its own worker ceiling under a separate ruling; the 16-worker
  ruling does not cover it.
- **Every plugin deploy restarts both dev stores' php containers.** The
  `deploy-dev` workflow in `woocommerce-pos` and `woocommerce-pos-pro` finds
  each store's php container by bind mount and restarts it to flush OPcache;
  a merge to either repo's `main` can produce two restarts (pro auto-dispatches
  after free). Each is 1–2 s of nginx 502 on dev-free and dev-pro with no
  store-side cause, no SSH login and no Coolify record. A flow that dies on
  exactly one 5xx, or a seed blip, in such a window is this, not a regression
  (2026-09-03 22:12/22:17 and 2026-09-04 06:33). Check
  `gh run list -R wcpos/woocommerce-pos-pro --workflow deploy-dev.yml` before
  reading the box.
- `ssh wcpos-prod` works only while the owner's machine is unlocked (the key
  lives in a 1Password agent). Overnight, the box is unreachable, which reads
  as an outage. Probe the store from outside before concluding anything.
- **Android emulators run 3 guest cores, 4 GB guest RAM (the profile default
  is 2 GB), a 576 MB VM heap, from a cached AVD quickboot snapshot.** Four
  cores produced a pathological input crawl (a flow at 42 min with 25-minute
  gaps between single keystrokes): the 16 GB runner also hosts Metro, the
  Maestro JVM, logcat and screen recording, and they need a core. Every
  AVD-shaping value is part of the snapshot cache key and pinned by
  `scripts/ci-workflows.test.mjs`; change them together, and delete stale AVD
  cache entries when you do (a dead entry is ~2 GB and evicts the dev client).
- iOS runs each flow under a 20-minute deadline; Android runs the whole suite
  in one Maestro process, so nothing kills a hung command mid-flow. A command
  that eventually returns produces a `[Passed]` at 45+ minutes that the timing
  gate fails afterwards; a command that never returns is killed by the suite
  step's 90-minute timeout, and the flow it was in has no verdict line at all.
- **Cache.** The dev client is keyed by fingerprint and platform in the
  repo's 10 GB LRU Actions cache. The turbo cache is saved once per OS per UTC
  day by `deploy.yml` on `main` only; PRs restore read-only. Before that
  change, a 360 MB turbo entry per commit evicted the dev client twice in one
  evening and the spend guard refused every PR run. If the cache is evicted,
  the resolve job recovers the build from the last ten `main` runs' stamped
  `e2e-builds` artifacts before it considers spending.

## 6. Tripwires

Run these before pushing anything under `apps/main/.maestro/**` or the
workflow. They exist because each caught a real regression.

```bash
pnpm --filter @wcpos/main test:e2e:native:check      # every testID a flow uses exists in the app
node --test scripts/maestro-search-input.test.mjs    # search-input retry shape per flow
node --test scripts/ci-workflows.test.mjs            # workflow structure: gates, retry counts, routing, cache split, recovery
pnpm test:scripts                                    # runs all of the above plus the other repo checks
```

`scripts/ci-workflows.test.mjs` runs the workflow's shell steps against fake
inputs (a fake `gh`, failing verdict files). When you change a step, change or
add its case in the same PR.

## 7. Still open

- **#1661**: the Android cold-start crash is a refcount fault in
  react-native-screens' `RNSScreenRemovalListener` (4.26.2 on RN 0.86.2). The
  relaunch hides it; the decisive test is a build without the delegate
  registration, or a screens bump, judged over many launches.
- The WebKit payment-frame stall's cause on the simulator is unknown; the
  watchdog only bounds it. Grep an iOS lane's app log for
  `Payment form did not load in time` to measure its rate.
- Retry-rate greps to run now and then across `main` runs (**in the
  `maestro-*` artifacts' `maestro.log`, not the job log**: `evalScript` output
  and the app's console never reach the job log, so a job-log grep reads zero
  for everything):
  `cold start never reached`, `tap did not close the popover`,
  `scheme prompt from the previous launch leg`,
  `still focused after Enter`, `consent alert already up`. When a rate climbs,
  the class has changed and the row above is stale. Beware: `maestro.log`
  repeats each retry block's command metadata on every evaluation, so grep for
  the output form of the line, not bare `WCPOS_E2E`.
- **Android load sampler:** every Android job writes `android-sampler.log` to
  the `maestro-*` artifact: every 30 s, `top` (8 busiest processes) and the
  app's `views total=… visible=…` counts: do 5–12 s hierarchy dumps track
  tree size (app) or emulator CPU (runner)? The counts come from `dumpsys
  activity top`, since `uiautomator` would fight Maestro for UiAutomation.
- **Tablet flow 10** (#3627, draft, waiting on the owner): see the §4 row.
  The iOS phone register-bar loss after New sale, once listed here for `next`,
  is no longer seen on `main` (§4).
