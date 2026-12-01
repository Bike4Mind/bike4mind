# Mobile E2E (Maestro)

One Maestro suite, run unchanged against the iOS app (`apps/ios`) and the Android app (`apps/android`). It is the
drift detector for the parity model: a journey that passes on one platform and fails on the other fails that
platform's lane in `.github/workflows/mobile-e2e.yml` (the lanes are separate jobs).

Both apps use the bundle/application id `com.bike4mind.app`, so flows address elements the same way on both:

- iOS: `accessibilityIdentifier("...")`
- Android: `Modifier.testTag("...")`, exposed as resource ids (`testTagsAsResourceId` is set once in `MainActivity`)
- Flows use `id: <name>`; give both platforms the same name. Where the layouts genuinely differ (for example
  sign-out sits behind Settings on iOS and in the top bar on Android), the flow branches with `when: platform:`.

## Layout

```
flows/              top-level flows: the blocking pass (non-recursive on purpose)
flows/quarantine/   flows that run non-blocking (see below)
subflows/           shared steps (sign-in, start a chat, ...), never run on their own
scripts/            run-flows.sh (the one entry point CI and humans use), fetch-otc.js
```

| Flow | Tags | Needs |
|---|---|---|
| `00-launch` | `smoke` | nothing; both platforms |
| `01-sign-in`, `02-start-chat`, `04-sign-out` | `live` | staging test user (below); both platforms |
| `03-agent-approval` | `fixture`, `ios-only` | nothing (iOS canned data, `B4M_UI_FIXTURES`); Android does not render approvals yet |

Tags are how a platform opts out: `run-flows.sh android` excludes `ios-only` and `fixture`. Retire `ios-only` when
the Android client gains the feature, and add the matching test tags.

## Running it

Staging test user, from your shell or CI secrets (never committed):

| Env var | CI secret | Meaning |
|---|---|---|
| `B4M_E2E_SERVER_URL` | `MOBILE_E2E_SERVER_URL` | origin of the staging server the Debug build signs in to |
| `B4M_E2E_EMAIL` | `MOBILE_E2E_EMAIL` | staging test user; the address must end in `-e2e@test.com` |
| `B4M_E2E_CLEANUP_SECRET` | `MOBILE_E2E_CLEANUP_SECRET` | the staging stage's `E2E_CLEANUP_SECRET`; lets `fetch-otc.js` read the login one-time code so no mailbox is needed |

Sign-in is the real flow: the app's web sign-in sheet, email, one-time code. No tokens are injected.
Without all three, `run-flows.sh` skips the `live` flows and prints a loud warning (a GitHub annotation in CI).

```bash
# iOS: build the Debug app (apps/ios: make build), install it on a booted simulator, then
apps/mobile-e2e/scripts/run-flows.sh ios
# Android: install the Debug APK (apps/android: ./gradlew :app:assembleDebug) on a running emulator, then
apps/mobile-e2e/scripts/run-flows.sh android
```

Install Maestro (needs a JDK 17+) from the pinned release in `.github/workflows/mobile-e2e.yml`, or see
https://docs.maestro.dev. Reports and screenshots land in `$REPORT_DIR` (default `./report`, gitignored).

## What runs when (CI cost)

A 15-minute blocking lane on every mobile PR is too much, so `mobile-e2e.yml` is selective:

| Trigger | Lanes | Flows |
|---|---|---|
| PR touching only `apps/ios` or only `apps/android` | that platform only | smoke + fixture (`MOBILE_E2E_SCOPE=smoke`, no staging secrets) |
| PR touching `apps/mobile-e2e`, the runner or the workflow itself | both | full (live flows too) |
| push to `main`, nightly schedule, Run workflow (choose `smoke` or `full`) | both | full by default |

Both lanes are currently non-blocking (`continue-on-error` on the jobs): the apps have no production build yet, so a
red lane is a signal, not a merge gate. Drop it from the `ios` and `android` jobs once they ship.

To get the full pass on a PR that only touches an app, run the workflow from the Actions tab on the PR branch.
Locally, `MOBILE_E2E_SCOPE=smoke scripts/run-flows.sh <platform>` runs the fast pass.

## Installable builds from CI

CI uploads the builds it tests as workflow artifacts (kept 7 days), on the workflow run's summary page:

| Artifact | Workflow | Contents |
|---|---|---|
| `ios-simulator-app` | `mobile-e2e.yml`, `iOS simulator` job | zipped `Bike4Mind.app`, a **simulator** build |
| `android-debug-apk` | `android.yml` | the debug APK |

The iOS artifact only exists when the `iOS simulator` lane ran: on a PR touching `apps/ios`, `apps/mobile-e2e` or
the workflow files, nightly, on a push to `main` that touches the mobile apps, or on a manual run. The Android one
needs the `android.yml` path filter to match.
The iOS build runs on a Mac simulator, not on a phone. It is a Debug build for the runner's architecture only
(arm64), so it installs on an Apple silicon Mac's simulator but not on an Intel Mac's.

GitHub serves every artifact as a zip. `gh run download` extracts that outer zip for you; a browser download
needs an `unzip` first. Then:

```bash
gh run download <run-id> -n ios-simulator-app
unzip Bike4Mind-simulator.app.zip && xcrun simctl install booted Bike4Mind.app

gh run download <run-id> -n android-debug-apk
adb install app-debug.apk
```

## Flake policy: quarantine, never delete

A flaky flow must not block merges and must not be deleted (deleting hides the drift it was written to catch).

- **Quarantine:** `git mv flows/<name>.yaml flows/quarantine/<name>.yaml` and fix its `runFlow` paths
  (`../subflows/` becomes `../../subflows/`). Add a `quarantine` tag and a one-line comment saying why and
  linking the tracking issue. The flow keeps running in the non-blocking step of both lanes, so its results
  stay visible.
- **Un-quarantine:** once it has passed on both lanes for a week of runs, `git mv` it back, restore the paths,
  and drop the comment.
- A quarantined flow that fails never fails the lane. A flow on the blocking pass that fails does.
