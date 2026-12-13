# Tapsmith benchmarks: methodology and scenario spec (draft)

Status: draft for review, Dec 11 2026. Once agreed, the public parts become
`benchmarks/README.md` and the methodology section of the website's `/benchmarks` page.

## Goal

Publish speed **and reliability** numbers for Tapsmith and the main alternatives that a
sceptical reader (or a competitor's maintainer) can rerun and fail to fault. The page's claim is
only as strong as its weakest methodological choice, so fairness comes before flattering numbers.

## Tools compared

| Tool | Licence | Test style used | Notes |
|---|---|---|---|
| Tapsmith | Apache-2.0 | TypeScript, `device.getBy*` locators | Measured with tracing off **and** on (`--trace on`) |
| Maestro | Apache-2.0 | YAML flows | Official CLI, not maestro-runner |
| Appium + WebdriverIO | Apache-2.0 / MIT | WDIO + UiAutomator2 / XCUITest drivers | Recommended `waitForDisplayed` style, no implicit waits |
| Detox | MIT | Jest + Detox | Gray-box: needs an instrumented build of the same app (the only tool that gets a different binary). Run with `--reuse`, since the harness installs the build for every tool. Can't do S7 (no access to system dialogs): shown as not supported |
| e2e (`@e2e-dev/mobile`, by TesterArmy) | Apache-2.0 | Locator + assertion steps only | Its natural-language agent steps are out of scope (non-deterministic, model-dependent) and not reported |
| Mobilewright | Apache-2.0 | TypeScript, Playwright-style | Closest API to Tapsmith |

Speedrun is deliberately not included. All tools are open source, so no benchmark-forbidding
licence terms apply; still credit each project and link its docs.

Versions are pinned in `benchmarks/versions.json` and printed on the page. Each tool is the latest
stable release at run time.

## The app

A new Expo/React Native app in `benchmarks/app` (RN so Detox can take part). Shaped like a small
real app (sign-in, tabs, list, detail, form, settings), not a test fixture. Rules:

- Every element a test touches has the same `testID` / accessibility label on both platforms,
  so no tool needs platform-specific locators.
- Release builds (Hermes, no dev menu, no Metro) for every tool except Detox's instrumented build,
  which is also a release build.
- Deterministic: no network (bundled data), fixed seeds, animations at their real speed (no
  reduced motion), no random delays except where a scenario defines one.
- Reset between runs: uninstall-free data clear (`pm clear` / simctl container wipe) done by the
  harness, not by each tool, so reset cost is equal and excluded from timings.

A small native variant (SwiftUI + Compose) is a later phase, to show results aren't RN-specific.
Detox sits that out.

## Scenarios

Each scenario is one test per tool, written idiomatically for that tool (its documented waiting
style, no sleeps). Test retries are off in every suite, including e2e, which retries a failed test by
default under CI: a run that passes only on a second attempt counts as a failure. Retries inside a
tool's own actions and assertions (auto-waiting) are part of what is measured and stay on.

### Speed: microbenchmarks

| ID | Scenario | What it isolates |
|---|---|---|
| S1 | Launch to first assertion | Cold app launch plus first query |
| S2 | 20 sequential taps on a counter, assert final value | Per-tap round trip |
| S3 | Type 50 characters into a field, assert value | Text entry |
| S4 | Scroll a 500-row list until row 420 is visible, tap it | Scroll-to-find |
| S5 | 10 tab switches and 5 push/pop navigations | Transition waiting |
| S6 | Tap "Load", content appears after 2 s, assert it | Waiting for async UI without polling overhead |
| S7 | Accept a system permission dialog | Leaving the app's own hierarchy |

Row 420 is beyond the default scroll limit of Tapsmith and Mobilewright (10 swipes), Maestro (20 s)
and e2e (30 s), so their S4 suites raise it: to 50 swipes (100 for Mobilewright, whose iOS swipes
travel unevenly), 90 s for e2e, and 180 s for Maestro, whose slower swipes need longer. Tools that scroll until the element shows or the list ends need nothing.
The Mobilewright, Detox and WebdriverIO suites allow 300 s per test, since S4 on a loaded host outlasts their
defaults. Tapsmith keeps its default (three times the 30 s action timeout, 90 s), which a config can only raise
together with the action timeout. Maestro and e2e have no per-test timeout.

### Reliability: stress scenarios

Each runs 50 times per tool. The metric is the **pass rate**, with time as a secondary column.

| ID | Scenario | Failure mode it probes |
|---|---|---|
| R1 | Tap a button next to an auto-paging carousel | Taps cancelled by concurrent scroll |
| R2 | Assert a toast that shows for 1.5 s | Waiting precision |
| R3 | Type into a field, dismiss the keyboard the tool's own way, tap the submit button it covered | Keyboard handling and occlusion |
| R4 | Tap a button while an overlay slides in late (300 ms) | Tapping through or behind overlays |
| R5 | Type a PIN on a keypad that appears with an animation | Input during transitions |

### Journey

| ID | Scenario |
|---|---|
| J1 | Sign in, browse a list, open detail, add to basket, check out with a form, verify the confirmation (~40 steps) |

J1 gives the headline number and the side-by-side videos.

## Measurement

- **What's timed:** the wall clock of the tool's own CLI command for one test file, from spawn to
  exit. This includes the tool's startup cost, because users pay it. S1 (launch to first assertion)
  shows that fixed cost on its own, so the other scenarios can be read against it.
- **Runs:** 1 untimed warm-up, then N=10 timed runs per scenario per tool (50 for R*). Report
  the median, p90 and min–max. Runs are interleaved across tools (round-robin), so thermal drift or
  background noise doesn't land on one tool.
- **A failed run** counts against the pass rate and is excluded from the timing stats. A tool under
  80% pass rate on a speed scenario has its time shown greyed out with a footnote.
- **Quiet host:** no builds, adb or simctl calls outside the harness during a timed queue. The
  harness waits before each run until the device is idle and the rest of the machine is near its
  desktop baseline, measured as CPU over one second (the load average lags: it stays high for a
  minute or two after a heavy run on an already idle emulator). Each run records both figures.
- **Native binaries:** every tool runs natively on the host's architecture (on Apple silicon,
  Maestro on an arm64 JDK, not an x86_64 one under Rosetta).
- **Device state:** one emulator or simulator, the same image and resolution for every tool. Before
  each run the app is reset and every tool's on-device agent is stopped.
- **Cold start, every tool:** before each run the harness also stops any process a tool left running
  from its own suite folder. e2e (agent-device) and Mobilewright (mobilecli) leave a background daemon
  between runs by design. e2e's saves it about 0.6 s a run on Android, and Mobilewright's makes no
  measurable difference. So every tool's figure includes its full startup, as on a first run.

## Environment

One local environment: an Apple Silicon Mac (model stated) running an Android emulator (API 36,
Pixel 8 profile) and an iOS simulator (iPhone 17 Pro, iOS 26.4). The page states the hardware, OS,
Xcode/SDK and every tool version. CI-runner numbers are out of scope for now; anyone can rerun
locally with the one command below.

## Fairness process

1. Each tool's suite lives in `benchmarks/suites/<tool>/` and is the most idiomatic code we can
   write by following that tool's docs. No private APIs, no workarounds that a normal user wouldn't
   know.
2. Before publishing, open an issue or discussion with each project inviting a review of its suite.
   Accept fixes that make a suite more idiomatic even when they make that tool faster. Credit them.
3. If a tool can't do a scenario at all, show "not supported" rather than a failure, with a docs
   link.
4. Tapsmith gets no app-side hooks: the black-box tools and Tapsmith run the identical release
   binary.

## Outputs

- `benchmarks/results/<date>.json`: every run (tool, version, scenario, platform, ms,
  pass/fail, failure message). It's the single source for the page.
- `benchmarks/run.mjs`: one command reruns everything or a filter (`--tool`, `--scenario`,
  `--platform`).
- Refreshing the page means rerunning locally and committing a new results JSON (reviewed in a PR).
- Videos: J1 recorded per tool (`simctl io recordVideo` / `adb screenrecord`), started together
  and composited with ffmpeg `xstack`, plus a running timer and a finish badge. Published as looping
  MP4/WebM with a poster image (reusing the `tools/promo` tooling).

## Website page (`/benchmarks`)

1. Headline: J1 median per tool per platform (bar chart) with pass-rate badges, and the
   side-by-side video.
2. Speed microbenchmarks table (S1–S7), then the reliability table (R1–R5).
3. Tracing cost: Tapsmith with tracing on vs off.
4. Methodology summary, environment and versions, run date, and a "rerun it yourself" command
   with a repo link.
5. "Disagree with a suite? Open a PR": link to the suites.

## Out of scope (for now)

- CI-runner numbers.
- e2e's natural-language agent steps.
- Sharded or parallel throughput (multiple workers).
