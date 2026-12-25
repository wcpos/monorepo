# WCPOS Monorepo

React Native + Expo cross-platform POS client app.

## Local Agent Configuration

Coding standards live in `CODING_STANDARDS.md`; `/code-review` enforces them on the diff. They are not repeated here.

This repository keeps project-specific agent configuration local to the repo:

- `CLAUDE.md` — project overview and shared local agent policy.
- `AGENTS.md` — Codex/agent entrypoint and local discovery instructions.
- `.claude/rules/*.mdc` — local project rules.
- `CODING_STANDARDS.md` § Design — **must-read before any UI work** (screens, components, `global.css`, mockups, UI review); `.claude/rules/design.mdc` is the pointer that loads for UI files.
- `.claude/skills/*/SKILL.md` — local project skills.

Do not move these local rules or skills to global `~/.claude`, `~/.codex`, or other global agent configuration without explicit user approval.

Before substantial work, agents should read the local rules and discover local skills. If the user names a skill, check `.claude/skills` before falling back to global skill directories.

## Wiki

Architecture, product and operations docs live in the [WCPOS wiki](https://github.com/wcpos/wiki) (`wcpos/wiki`, private). It is **not** vendored in this repo — the wiki changes daily, so a pinned copy goes stale fast; always read a fresh copy.

- **Local agents** (on Paul's machine): read from the sibling clone at `/Users/kilbot/Projects/wiki`, but pull first — the clone can be stale:

  ```bash
  git -C /Users/kilbot/Projects/wiki pull --ff-only
  ```

- **Cloud/CI agents** (no sibling clone): fetch specific pages fresh via `gh api repos/wcpos/wiki/contents/<path> -H "Accept: application/vnd.github.raw"`, or `https://raw.githubusercontent.com/wcpos/wiki/main/<path>` if you have a token (the repo is private, so unauthenticated raw fetches fail).

Start with `INDEX.md` at the wiki root — one line per page — then fetch only the pages you need.

Relevant wiki pages (paths relative to the wiki repo root):

- `product/overview.md` — what WCPOS is, business context
- `architecture/client.md` — React Native app architecture, state management, data flow
- `product/features.md` — feature inventory (free vs Pro)
- `product/personas.md` — user personas and design implications

## Native E2E: dev client + Metro — builds are rare and cost real money

The `E2E Native` workflow (Maestro; phones on PRs that touch its inputs, all
four devices on every push to `main`) drives the `development`-profile **dev
client** — the same build developers use — and the JS under test comes from
**Metro on the test runner**, bundling the checked-out revision
(`expo start --no-dev --minify`). The dev client contains no JS, so
**JS-only changes never need a build**: every run tests the checked-out commit
for free. An EAS build happens only when `npx @expo/fingerprint` moves — native
deps, config plugins, app config, native code — historically once or twice a
month.

**Before writing or diagnosing a flow, read `apps/main/.maestro/README.md`.**
It holds the flow-authoring rules, the green baseline, every known failure
class with its signature and handling, and the tripwire scripts.

Builds that do happen are metered: $2 iOS / $1 Android against a $45/month
credit **shared with release builds** (Expo Starter plan; the Free plan's hard
limit is the same 15 + 15). History: nine ad-hoc dispatches on 2026-08-27/28
bought nine build pairs in sixteen hours verifying fixes one commit at a time.

- **Do not dispatch `e2e-native.yml` with `build=true` without asking the
  owner.** A dispatch defaults to `build=false` and fails fast on a cache miss
  instead of spending; a miss means the NATIVE fingerprint moved, which is
  rare and worth a human look anyway.
- Changes to the workflow, `apps/main/.maestro/**`, the seed script, or ANY
  app JS/TS need no build — dispatch freely, it runs from cache.
- When a native change genuinely needs a build, pass `platform=ios` or
  `platform=android` if only one platform is affected ($1–$2, not $3).
- Local runs are identical to CI: install the dev client, `npx expo start` in
  `apps/main` (Android: `adb reverse tcp:8081 tcp:8081`), then
  `maestro test apps/main/.maestro`.

## Mobile OTA lane (EAS Update)

Mobile release channels are `production` (store) and `adhoc` (internal).
Ship JS-only patches with `publish-mobile-update.yml` at the release SHA.
Updates reach only binaries with a matching fingerprint runtime version.
`apps/main/fingerprint.config.js` skips version fields so patch releases keep
the runtime version stable; it must not be removed. Native inputs still feed the hash.
A fingerprint move (native dep, config plugin, app config, native code) needs
`build.yml` instead: a store submit for `production`, a new internal build for `adhoc`.
The release train decides with
`eas fingerprint:compare --build-id <shipped build of that platform and profile>`
(adhoc builds carry plugins production does not, so compare like with like).

CI sets `EAS_BUILD_PROFILE` to match `--profile`; the CLI does not set it locally. Laptop users must do the same from `apps/main`:
`EAS_BUILD_PROFILE=development eas build --profile development`.
Use `adhoc` or `production` in both places for those profiles.

**Historical only — shipped 1.10.16 production baseline:** these binaries included
version fields in their hashes and can never receive updates from this OTA lane.
The OTA-capable cohorts below replaced it.

| Platform | Build ID | Runtime version |
| --- | --- | --- |
| Android | `2c2a5601-5db5-44ea-abaa-aee8be4fe048` | `0aeafa6969b108dab0f4082f117bc8ee488238a5` |
| iOS | `98efef84-0804-4d91-ba9e-92b656b3302f` | `d02402d0a158a9b73e6c6666647eeef5e67a2887` |

There is no single production hash: compare each platform with its shipped build of the same profile before OTA.

**OTA baseline: the newest finished `production` build of each platform.** The route job of
`release-native.yml` (`scripts/release/native-route.mjs`) compares the release commit's
fingerprint with that build's runtime: equal ships an EAS update, different routes the platform
to a store build. The baseline moves with every store build, so read it from the route job's log
or from `eas build:view <build-id> --json` in `apps/main`, never from a list in this file.

Cohorts so far, for reading old update logs (runtime versions, Android / iOS where known):

| Store builds | Runtime versions | Updates sent to them |
| --- | --- | --- |
| 1.10.18, from `e962c8b6` (after #2087), run 35059240821 | `050c0144c106f24ab23db6509c37f998f4c1dddd` / `612a275dcc877f7d400f203cd56c0b8f77490683` | — |
| 2.0.0, 13 Nov 2026 | `b5747f6d…`, `ee732a81…` | 2.0.3 |
| 2.0.5 | `909e2370399e282fd5e942a61a96c59c8f2a576a` / `8530a297a1955cef0eb780a960b96aba8933206d` | 2.0.6, 2.0.7 |

## E2E store-agnostic policy

Orders are created **through the POS UI** (the app stamps the correct cashier/store scope; `order-cleanup.ts` finalizes them); products/customers via the store API with the captured or writer credentials.


The `e2e-product-writer` (shop_manager) identity exists on every dev server with one shared credential pair (`E2E_PRODUCT_WRITER_USER/_PASS` Actions secrets); a new or moved server needs exactly one `wp user create` line and the specs skip-with-reason until it's run.

## Standing rulings

- **Web `multiInstance` is pinned to the storage engine, never set on its own.** On `main` (2.0) the engine is `sqlite-sahpool` and the flag is `false` with one live tab per origin (#2242, #2271); on `1.11.x` the engine is `opfs-filesystem` and the flag is `true` (#1057). The pair is enforced by `multi-instance-ruling.test.ts`; change both halves or neither, and never backport one lane's flag to the other. Read the Decision section of `packages/database/src/adapters/default/README.md` first.

- **Merge Gate runs on `pull_request_target` under org Actions policy 21969 (Paul, 2026-12-03/04).** GitHub blocks that event on public repos by default (permanent since 2026-12-02), so a gate that dies at startup on every PR (`startup_failure`, no jobs, no annotations, workflow file unchanged) means the repo is not on the policy. The fix is adding the repo to policy 21969 (or an identical repo-level policy: `allowed_events: ["pull_request_target"]` for `.github/workflows/merge-gate.yml`), a session's to do unasked on any wcpos public repo and noted in that repo's CLAUDE.md; re-firing the event, editing the workflow or converting the gate to `pull_request` does nothing. `gh api -H "X-GitHub-Api-Version: 2026-03-10" repos/wcpos/monorepo/actions/policies` lists the org policies visible to the repo (21969 shows there even on repos whose gate never uses the event, so a listing is not proof the repo is targeted — a gate that runs is; the org endpoint `orgs/wcpos/actions/policies/21969` needs the `admin:org` scope a session token lacks); a PR blocked before the policy needs one re-fire (empty commit, or close and reopen).

## Branch lanes

Four live trunks since 2026-12-22 (`next` was deleted on 2026-11-03 and re-cut from `main` on 2026-11-23; `2.0.x` was cut from `main` on 2026-12-22):

- **`main`** — the WCPOS 2.1 line, this branch: 2.1.0 since #4314 (2026-12-24). dev-free and dev-pro run it; its web lane is `@2.1`. 2.1 work branches from `origin/main` and targets `main`; a `main` merge never reaches a released 2.0 build by itself. Until 2.1.0 is released, nothing is dispatched from `main` for a released lane (a mobile update, a production build or web deploy, or a web bundle for `@2.0`).
- **`2.0.x`** — the released-2.0 patch lane, cut from `main` on 2026-12-22 (the 2.0 plugins stay `v2.0.x`, released, not a beta). A fix for a fault in a released 2.0 build is its own PR: branch from `origin/2.0.x` and target `2.0.x`. A fix 2.1 also needs is re-applied to `main` through a PR of its own. The branch has no ruleset yet, so a push there runs no tests and E2E on its PRs stops red: prove a `2.0.x` change on the hosted stores or its preview before merging, and say so in the PR.
- **`1.11.x`** — the stable patch line for merchants still on 1.11. A 1.11 fix branches from `origin/1.11.x` and targets `1.11.x`; it has no dev site and no E2E. A fix the released 2.0 builds also need is re-applied to `2.0.x` through a PR of its own, and to `main` through another when 2.1 needs it too.
- **`next`** — the development lane for work that ships after 2.0.x: v2.2.0 cashier permissions (roadmap#599) and v2.1.0 fiscal compliance (Paul, 2026-11-23: *"All work on permissions and fiscal compliance should be done on the next branch"*). That work branches from `origin/next` and targets `next`.

Never commit directly to a trunk — branch off the right one in a worktree and target the PR's base at the same lane. When the lane is not explicit, ask "main, 2.0.x, next or 1.11.x?" rather than defaulting.

### Web bundle ref per lane (cdn.wcpos.com, jsDelivr as fallback)

The plugin's loader asks `https://cdn.wcpos.com/manifest?ref=<lane>&…` for a signed build descriptor and loads the page from `https://cdn.wcpos.com/b/<build_id>/build/` (monorepo #2623, 2026-10-17). jsDelivr `https://cdn.jsdelivr.net/gh/wcpos/web-bundle@<ref>/build/` is the **fallback** only, used when the manifest service fails. A publish is live only when the manifest answers with the new `build_id`: check `curl -s 'https://cdn.wcpos.com/manifest?ref=next&plugin=2.0.0&worker=17.6.0&pro=2.0.0&site=<uuid>'`, never the green run. A run whose job list lacks "☁️ Publish to cdn.wcpos.com" moved web-bundle but deployed nothing (2026-10-21: four `--ref main` dispatches left dev-next on a three-day-old build). There is exactly **one ref per lane, named after the lane** (owner ruling, 2026-09-04):

- **`next` lane → `@next`** (live again since the monorepo `next` branch was re-cut from `main` on 2026-11-23; `@next` holds the last build from before the 2026-11-03 deletion until the first publish from the new branch) — `https://cdn.jsdelivr.net/gh/wcpos/web-bundle@next`. The `next` _branch_ of `wcpos/web-bundle` **is** the dev lane's tag; there is no versioned or prerelease tag for `next`, and nobody should ask for one. Publishing it deploys the page: `gh workflow run publish-web-bundle.yml --ref next -f monorepo_ref=next -f bundle_branch=next -f override_release_gate='I accept a red main'` (`--ref next` is mandatory: the dispatch runs the workflow FILE at that ref, and only `next`'s file has the cdn.wcpos.com job and the dev-next worker check; `monorepo_ref` is a branch name or a FULL SHA, the checkout step rejects a short SHA). `dev-next.wcpos.com` reads `@next` (`WCPOS_WEB_BUNDLE_REF=next` in its `wp-config.php`).
  - **The storage worker is not in the bundle.** The plugin serves `sqlite.worker.js` (`Frontend.php` hands the app `opfsWorker`), and on dev-next the active plugin is **woocommerce-pos-pro**, whose *vendored copy* of the free plugin is what the page loads — the free plugin dir there is inactive and its own deploy changes nothing. When `apps/main/public/sqlite.worker.js` changes (an rxdb bump), the bundle boots against a stale worker and every tab fails with `RxDB RM1 mainVersion X remoteVersion Y` → "Failed to create user database". The order is: (1) re-vendor the worker in `wcpos/woocommerce-pos` `next` (`assets/js/sqlite.worker.js`, byte-identical to `web-bundle@next`'s), merge; (2) `gh workflow run deploy-dev.yml --repo wcpos/woocommerce-pos-pro --ref next` (Pro runs `composer update` against free `dev-next` at build time); (3) verify by fetching the worker URL the POS page emits, not the free plugin's path. The publish workflow's last step checks dev-next for exactly this and names the two deploys when it fails.
- **Released lane → `@<major.minor>`** — `@2.0` since 2026-11-02 (the 2.0.x plugins load it; `@1.11` is frozen for plugins ≤ 1.11.x and moves only through a `1.11.x` train with `allow_frozen_lane`; `@1.10` stays frozen at `v1.10.40` for plugins ≤ 1.10.27). A worker whose `RXDB_VERSION` changes needs a NEW minor ref, never a patch on an existing one: plugins in the field keep their vendored worker, and RxDB remote storage refuses any version mismatch (`RM1`). The plugin derives that ref from its own version, and the release train cuts the tag; `publish-web-bundle.yml` never does.
- Publishing to the web-bundle `main` _branch_ is staging only. It moves nothing a released plugin loads.

**Patch compatibility rule (Paul, 2026-10-19).** Every patch on a lane is compatible with every other patch on that lane, in both directions: a `2.0.N` app or bundle works with any `2.0.M` plugin and vice versa. The lane ref above forces it (every plugin on `@<major.minor>` loads the newest bundle; desktop and mobile merchants update when they choose), and the RxDB rule is only its best-known case. So a `main` PR that touches a REST call, a response shape it reads, a header, an option, the sync protocol or a storage schema answers one question: *would this fail against the lane floor, the `<major.minor>.0` plugin, or any patch between it and the tip?* The floor, not "one patch older": a capability the plugin gained in 2.0.3 is absent on 2.0.0–2.0.2, and those merchants load the newest bundle too. Yes means feature-detect it (`bareAuthParamSupported`, the echo-probe gates in `packages/utils/src/sync-protocol.ts`) or bump the minor across every line; it never ships as a patch. `MINIMUM_WCPOS_PLUGIN_VERSION` always ends in `.0` (unit-tested); raising it is a minor. The rule and the train-time box live in roadmap `docs/releases/RELEASE-CHECKLIST.md`. The lane-floor E2E leg is filed as #2763 and not built yet; until it is, the question above is answered by review, not CI.
