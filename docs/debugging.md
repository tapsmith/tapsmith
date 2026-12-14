# Debugging

When a Tapsmith test fails, the framework gives you several layers of diagnostic information -- from simple error messages up to full step-by-step trace replays. This guide walks through each debugging tool and technique, starting with what you see immediately when a test fails and progressing to more advanced approaches.

## When a Test Fails

A failed test prints four things: the error message, a code snippet pointing to the failing line, the stack frames in your own code, and paths to the screenshot and trace (when enabled).

```
Running tests from 1 file(s)

  ✓ [1] › tests/checkout.tapsmith.ts › app launches and shows products (1.2s)
  ✗ [2] › tests/checkout.tapsmith.ts › can complete checkout (30.0s)
        Element getByText("Place Order", { exact: true }) was not found after waiting 30000ms. …

          12 |   await device.getByText("Add to Cart", { exact: true }).tap()
        > 13 |   await device.getByText("Place Order", { exact: true }).tap()
          14 |   await expect(device.getByText("Order Confirmed")).toBeVisible()

        at tests/checkout.tapsmith.ts:13:55
        Screenshot: tapsmith-results/screenshots/can_complete_checkout-1710345600000.png
        Trace: npx tapsmith show-trace tapsmith-results/traces/trace-can_complete_checkout-1710345600000.zip
```

The error message tells you _what_ went wrong. The code snippet tells you _where_. The screenshot shows you the actual state of the device at the moment of failure. And the trace lets you replay every step leading up to the failure.

When retries are enabled, intermediate failures (attempts before the last) are shown with a red `✗` but do not count toward the final result. Only the final attempt determines pass or fail.

## Using the Trace Viewer

The trace viewer is the most powerful debugging tool in Tapsmith. It records screenshots, view hierarchy snapshots, console output, device logs, and network requests at each test step, then lets you scrub through a timeline to understand exactly what happened.

### Opening a trace

```bash
npx tapsmith show-trace tapsmith-results/traces/trace-can_complete_checkout-1710345600000.zip
```

This starts a local server and opens the trace viewer in your browser. You can also drag and drop a `.zip` file onto the trace viewer page.

### Actions panel (left sidebar)

The left panel shows a chronological list of every action and assertion your test performed. Each entry displays:

- An icon for the action type (tap, type, swipe, assertion, etc.)
- The locator used (e.g., `getByText("Submit")`)
- Duration in milliseconds
- Pass/fail status -- failed actions are highlighted in red

Click any action to jump to that point in the timeline. Groups created with `device.tracing.group()` appear as collapsible sections.

**Keyboard navigation:** Use arrow keys or `j`/`k` to move between actions. This makes it fast to step through a test one action at a time.

### Screenshot panel (center)

The center panel shows before/after screenshots for the selected action:

- **Before** -- the screen state before the action executed
- **Action** -- the "before" screenshot with an overlay showing where the tap or swipe landed (coordinates and gesture path)
- **After** -- the screen state after the action completed

Comparing before and after screenshots is often the fastest way to understand why a test failed -- you can see exactly what the app looked like at each step.

### Detail tabs (right sidebar)

The right sidebar has several tabs:

**Source tab** -- Shows your test source code with the current line highlighted. Useful for understanding which part of the test you are looking at.

**Hierarchy tab** -- Displays the view hierarchy (Android XML or iOS accessibility tree) at the moment of the selected action. The tree is searchable -- type a text string or class name to find elements. This is essential for understanding _why_ a locator did not match: you can see exactly what elements were present and what their properties were.

**Console tab** -- Shows `console.log`, `console.warn`, and `console.error` output from your test code, along with device logs (Android logcat or iOS syslog) captured during the test. Messages are color-coded by level. If your test logs diagnostic information, it will appear here timestamped alongside the actions.

**Network tab** -- Displays HTTP/HTTPS requests captured during the test (when network capture is enabled). Shows method, URL, status code, duration, and response size. Click a decrypted row to see request/response headers and bodies. Passthrough connections appear as `CONNECT passthrough` rows without bodies; configure `networkPassthroughHosts` for pinned or embedded-root hosts that Tapsmith cannot decrypt. See [Trace Viewer](trace-viewer.md) for network capture setup details.

**Errors tab** -- For failed actions, shows the full error message, stack trace, and (for assertions) the expected vs. actual values.

## Screenshots

Tapsmith captures screenshots to help you see what the device screen looked like when something went wrong.

### Screenshot modes

Configure when screenshots are captured in `tapsmith.config.ts`:

```typescript
import { defineConfig } from "tapsmith"

export default defineConfig({
  screenshot: "only-on-failure",  // default
})
```

| Mode | Behavior |
|------|----------|
| `"only-on-failure"` | Capture a screenshot when a test fails. This is the default. |
| `"always"` | Capture a screenshot after every test, pass or fail. Useful in CI. |
| `"never"` | Never capture screenshots. |

You can also override the mode per-describe block:

```typescript
describe("visual regression suite", () => {
  test.use({ screenshot: "always" })

  test("home screen layout", async ({ device }) => {
    // screenshot captured regardless of pass/fail
  })
})
```

### Where screenshots are saved

Screenshots land in `<outputDir>/screenshots/` (by default `tapsmith-results/screenshots/`). Files are named with the test name and a timestamp:

```
tapsmith-results/screenshots/
  can_complete_checkout-1710345600000.png
  shows_error_on_invalid_credentials-1710345601234.png
```

### Element-level screenshots

You can capture a screenshot of a specific element, cropped to its bounding box:

```typescript
const png = await device.getByRole("image", { name: "Chart" }).screenshot()
```

This returns a `Buffer` containing PNG image data. Useful for visual comparisons or attaching to test reports.

## Retries

Retries let you re-run a failed test automatically, which is useful for handling inherent flakiness in mobile testing (animations, slow emulators, race conditions).

### Configuring retries

Set retries in your config:

```typescript
import { defineConfig } from "tapsmith"

export default defineConfig({
  retries: 2,  // retry failed tests up to 2 times
})
```

Or override per-describe block:

```typescript
describe("flaky network screen", () => {
  test.use({ retries: 3 })

  test("loads data from API", async ({ device }) => {
    // this test gets 3 retry attempts if it fails
  })
})
```

### How retry attempts work

When a test fails and retries are configured, Tapsmith re-runs the entire test from scratch, on a freshly reset app with the enclosing `beforeAll` hooks run again (see [Retries start from a fresh app](writing-tests.md#retries-start-from-a-fresh-app)). Each attempt is independent:

1. **Attempt 0** (the original run) -- if this passes, no retries happen.
2. **Attempt 1** (first retry) -- the app is reset, `beforeAll` and `beforeEach` run again, then the test body.
3. **Attempt 2** (second retry, if `retries >= 2`) -- same as above.

The final status is determined by the last attempt. If attempt 2 passes, the test is reported as "passed" (marked as "flaky" in reporters that support it). `afterEach` hooks run after every attempt, including failed ones.

### When the device session breaks

If a test fails because the device session broke (the automation agent lost its connection, the device rebooted), Tapsmith recovers the session and runs the test file again, so its `beforeAll` hooks run against the recovered app. If that run hits the same kind of error, Tapsmith stops the file there. Each test it did not reach is reported as failed (or skipped, if it would have been skipped anyway), with an error that starts `Did not run:` and names the error that stopped the file, so the summary and every report still count all of the file's tests. With `--workers`, the worker that hit the error twice is retired and the file runs again on another worker.

### Tracing only retried tests

To minimize overhead, you can record traces only when a test is being retried:

```bash
npx tapsmith test --trace on-first-retry
```

This skips trace recording on the initial run (attempt 0) and only starts recording on the first retry. If the test passes on the first try, no trace overhead is incurred. The available retry-aware trace modes are:

| Mode | Records on | Keeps trace when |
|------|-----------|-----------------|
| `on-first-retry` | First retry only | Always (when recorded) |
| `on-all-retries` | All retries | Always (when recorded) |
| `retain-on-failure` | Every attempt | Test fails |
| `retain-on-failure-and-retries` | Every attempt | Run fails **or** is a retry |

See [Configuration](configuration.md#tracemode) for the complete list of trace modes.

## Console and Device Logs

### Test console output

Standard `console.log`, `console.warn`, and `console.error` calls in your test code appear in two places:

1. The terminal output (as usual)
2. The trace viewer's Console tab (when tracing is enabled)

This means you can add diagnostic logging to your tests and review it later in the trace:

```typescript
test("checkout flow", async ({ device }) => {
  const itemCount = await device.getByRole("listitem").count()
  console.log(`Found ${itemCount} items in cart`)

  await device.getByText("Checkout", { exact: true }).tap()
  console.log("Navigated to checkout screen")
})
```

### Device logs (logcat / syslog)

When tracing is enabled, Tapsmith streams device-level logs into the trace:

- **Android** -- logcat output from the device
- **iOS** -- simulator syslog output

Device logs are enabled by default in the trace config (`deviceLogs: true`). To disable them:

```typescript
import { defineConfig } from "tapsmith"

export default defineConfig({
  trace: {
    mode: "retain-on-failure",
    deviceLogs: false,
  },
})
```

Device logs appear in the trace viewer's Console tab alongside your test's `console.log` output, timestamped and interleaved chronologically.

### Verbose daemon logs

For low-level debugging of the Tapsmith daemon (gRPC, device communication, agent lifecycle), set `RUST_LOG`:

```bash
RUST_LOG=tapsmith_core=debug TAPSMITH_DAEMON_LOG=daemon.log npx tapsmith test
```

The daemon's log does not go to the terminal: [`TAPSMITH_DAEMON_LOG`](#tapsmith_daemon_log) sends it to a file, and `trace: { mode: "on", daemonLogs: true }` records it into the trace, under the `daemon` source. For even more detail:

```bash
RUST_LOG=tapsmith_core=trace TAPSMITH_DAEMON_LOG=daemon.log npx tapsmith test
```

See [Environment Variables for Debugging](#environment-variables-for-debugging) for more options.

## Common Error Patterns

### Timeout: element not found

```
Element getByText("Submit", { exact: true }) was not found after waiting 30000ms. …
```

The message goes on to list the locators that do match the same words on screen, if any, such as `Nothing matches it, but on screen now this locator matches: getByText("Submit") (1 element).` (see [Locators that match nothing](locators.md#locators-that-match-nothing)). For a tap (`tap()`, `doubleTap()`, `longPress()`, `setChecked()`), it then says `It may be off-screen in a scrollable list: tap() does not scroll, so scroll it into view first with await locator.scrollIntoView() …`, unless one of those locators finds an on-screen element showing exactly your words (in any case), since the element is then probably on screen under that locator (or a title or caption with the same words is, and the element may still need scrolling to). When an unnamed `getByRole()` misses a role that iOS shows only with a name, the message gives that more specific hint instead. It ends by pointing at UI mode's picker and the MCP tool `tapsmith_test_locator`, which find a locator that matches.

**What happened:** Tapsmith polled the UI hierarchy for 30 seconds and never found an element matching your locator.

**Common causes and fixes:**

- **The element does not exist yet** -- the screen has not finished loading or navigating. Add a `waitFor()` on a preceding element, or increase the timeout:
  ```typescript
  await device.getByText("Products").waitFor()
  await device.getByText("Submit", { exact: true }).tap()
  ```
- **The locator is wrong** -- the text does not match exactly, or the element uses a different role. Start with the near misses the message lists. Then pick the element in UI mode, or check a locator with the `tapsmith_test_locator` MCP tool ([Finding locators](locators.md#finding-locators)). The trace viewer's Hierarchy tab shows what was on screen when the test failed.
- **The element is off-screen** -- taps do not scroll, unlike a Playwright click, by design so both platforms behave the same. On Android an off-screen row is not in the accessibility tree at all, so a tap reports it not found and says it may be off-screen. Scroll to it first with `scrollIntoView()` (pass `{ direction: "up" }` for a row above the screen), then tap:
  ```typescript
  await device.getByText("Submit", { exact: true }).scrollIntoView()
  await device.getByText("Submit", { exact: true }).tap()
  ```

### Element is off-screen

```
Element getByText("Item 1", { exact: true }) is off-screen: it was found, but no part of it was on screen after waiting 30000ms. tap() does not scroll, so scroll it into view first with await locator.scrollIntoView({ direction: "up" }), then tap() it.
```

**What happened:** the element is in the hierarchy (iOS lists off-screen elements) but no part of it was on screen for the whole action timeout. Taps do not scroll for you, so the tap waited for it to come into view and then gave up.

A row that is on screen but clipped by its list or covered, for example scrolled under a header above the list or just below the list behind a tab bar, fails the same way with a slightly different message:

```
Element getByText("Item 1", { exact: true }) was still not hittable by the end of the 30000ms timeout: it may be clipped by its list or covered (for example behind a header or a tab bar). tap() does not scroll, so scroll it into view first with await locator.scrollIntoView() (or scroll() the list that holds it), then tap() it.
```

`scrollIntoView()` scrolls such a row inside the part of its list where content shows: past the list's edge, or under a bar the app draws over the list's top or bottom edge. If something else covers it, move the list itself with `scroll()`.

**Fix:** scroll to it first with `scrollIntoView()`, using the direction the error names, then tap. For an element in a horizontal list, scroll that list with `scroll()`.

### Timeout: assertion did not pass

```
Expected element getByText("Success") to be visible, but it was not. …
```

**What happened:** An `expect(...).toBeVisible()` (or similar assertion) polled until the timeout expired without the condition becoming true.

**Fixes:** Same as above -- check that the element actually appears. If the app needs more time, increase the assertion timeout:

```typescript
await expect(device.getByText("Success")).toBeVisible({ timeout: 60_000 })
```

### Element is disabled

```
Element getByText("Submit", { exact: true }) is disabled after waiting 30000ms
```

**What happened:** Tapsmith found the element, but it was disabled (not interactive) for the entire timeout period. Tapsmith auto-waits for elements to become enabled before performing actions like `tap()`.

**Fixes:** Check why the element is disabled. Often it is because a form is incomplete or a loading state has not resolved. Ensure all prerequisites (form fields filled, data loaded) are met before interacting with the element.

### Action failed

```
Error: Failed to tap element: …
```

**What happened:** The element was found, enabled and on screen, but the device could not perform the action on it. The message after the colon is the device's reason. An element that is clipped fails earlier, with the "not hittable" message [above](#element-is-off-screen). One that something stays drawn over for the whole action timeout fails with `Element is covered by …` instead, naming the cover (the keyboard, a control, a loading overlay, a bar laid over its list or an overlay laid over the screen): dismiss it, wait for it to go, or scroll the element out from under it ([Covered elements](api-reference.md#elementhandletapoptions-promisevoid)).

**Fixes:**

- Wait for animations to complete with `device.waitForIdle()`
- Check the element's bounding box: `const box = await element.boundingBox()`

### Device connectivity errors

```
Error: 14 UNAVAILABLE: failed to connect to all addresses
```

**What happened:** The Tapsmith SDK could not reach the daemon, or the daemon could not reach the device.

**Fixes:**

1. Run `npx tapsmith doctor` to check system health
2. Verify your device/emulator is running: `adb devices` (Android) or `xcrun simctl list devices booted` (iOS)
3. Check that no other process is using port 50051 (the default daemon port)
4. If using a custom `daemonAddress`, verify the daemon is running at that address

### Timed out waiting for iOS agent to start

```
Timed out waiting for iOS agent to start on simulator 6CBAE0DB-… after 150s. Killed xcodebuild, which reported no error, so the start was slow or stuck (see …). The machine is busy (load average 612.7 on 10 CPUs), which slows every step of starting the agent, and it did not start in 2 attempts: run fewer workers or close other heavy work (on CI, use a larger runner or run fewer jobs on it).
  Last ping: Failed to connect to agent socket: Connection refused (os error 61)
  xcodebuild output (last lines):
  Command line invocation: …
```

**What happened:** Tapsmith starts the iOS agent and waits up to 150 s for it to answer. On a simulator it launches the agent's prebuilt runner directly (`simctl launch`), and starts it with `xcodebuild test-without-building` instead when that cannot be done or the runner does not start; on a physical device it always uses xcodebuild. It did not answer in time on two starts: Tapsmith retries the start once, and within each start a direct launch that stalls or exits falls back to xcodebuild, and xcodebuild is relaunched once, while time is left. The message names the process it stopped on the last start (xcodebuild in the example, or the runner's `simctl launch`), says whether that process reported an error and, when more work is waiting to run than the Mac has CPUs, how busy the machine was. Under heavy load (other simulators, Xcode builds, emulators, a parallel run with many workers), every step of starting the agent slows down together: booting the simulator, installing the runner, launching the app.

**Fixes:**

1. **The machine is busy:** run fewer workers (`--workers`), quit other simulators and heavy processes, and run again. The next run usually starts without any change. On CI, use a larger runner or run fewer jobs on it.
2. **The process named in the message reported an error:** the excerpt under the message shows it. Rebuild the agent for this Tapsmith version (`npx tapsmith ios build-agent` for a physical device; for a simulator, delete `~/.tapsmith/ios-simulator-agent/<version>` and Tapsmith rebuilds it), and check that `iosXctestrun` names a current build.
3. **Neither:** the runner may be stuck on the simulator. Reboot the simulator (`xcrun simctl shutdown <udid> && xcrun simctl boot <udid>`) and run again. [`TAPSMITH_DAEMON_LOG`](#tapsmith_daemon_log) records what the start was doing when it ran out of time.
   To rule out the direct launch on a simulator, stop every Tapsmith session using the simulator (UI mode, watch mode, an MCP server), so that no running daemon or agent is reused, then run again with `TAPSMITH_IOS_AGENT_LAUNCH=xcodebuild`.

### A device target could not start

```
!  Worker devices: 1/2 worker device(s) ready; ios iPhone 15 Pro could not start: Tapsmith's daemon did not answer within 76 s. The machine is busy (load average 612.7 on 10 CPUs), which slows down the daemon, the device and the app alike: run fewer workers or close other heavy work, then try again.
Device target ios iPhone 15 Pro could not start; its 6 test file(s) are reported as failed. The other device targets still run.
```

**What happened:** A run with more than one device target (an Android and an iOS project, or two simulators) prepares each target's devices and workers before any test runs. One target could not start, so each of its test files is reported as one failed test with the reason, and the other targets run as usual (see [Parallel and sharding](parallel-and-sharding.md)). The reason is the first thing to read: a device that was not found, an agent that did not start, or, as above, Tapsmith's daemon not answering in time while it set up the device.

**Fixes:** Follow the reason. When it says the machine is busy, run fewer workers or close other heavy work and run again: nothing needs to change in your project. When a target fails every time, run its project alone (`npx tapsmith test --project <name>`) to see its whole start, and run `npx tapsmith doctor`.

### The agent stopped answering

```
findElements failed: The Tapsmith agent on the device stopped answering (no answer for 2.9s); it may have crashed or been stopped. Failed to connect to agent socket: the agent closed the connection without answering (not listening yet, or its process is gone)
```

**What happened:** The on-device agent that reads the screen and performs actions is gone: its process crashed, was killed (for example by `adb shell am force-stop dev.tapsmith.agent`, or by Android under memory pressure). An assertion or action fails with this error, however long its timeout, once its reads have been failing to reach the agent for two seconds, counted from when the first of them was sent, since waiting longer cannot bring the agent back. The two seconds decide when a failure is final, not how long a read can take: one read can spend up to several seconds trying to connect before it fails, and if it alone spans the two seconds, its failure is final. A shorter failure that is followed by a read that reaches the agent is retried as usual.

**Fixes:** Tapsmith recovers the session and runs the file again (see [When the device session breaks](#when-the-device-session-breaks)), so a one-off crash costs one retry. If it keeps happening, look in the device log for why the agent stopped (`adb logcat`, around the time of the failure), and check that nothing in the test or the app stops `dev.tapsmith.agent`.

### The agent refused the connection

```
Failed to connect to agent socket: the agent refused this daemon's token (wrong token)
The Tapsmith agent on device emulator-5554 is from an older Tapsmith build: it never sent the authentication challenge this Tapsmith version requires, so it cannot be used. Update @tapsmith/agent-android to this Tapsmith version, or point agentApk …
```

**What happened:** The on-device agent only listens on the device's loopback interface, and every connection starts with a challenge that only a holder of your agent token can answer. Tapsmith keeps that token in `~/.tapsmith/agent-token` (readable only by you) and hands it to the agent when it starts it. The token itself is never sent over the connection, so other apps on the device and other machines on the network can neither drive your device nor learn the token. The first message means the agent was started with a different token, by another user on this machine or before the token file was replaced. The second means the agent on the device, or the iOS agent build Tapsmith found, is from a Tapsmith version that predates the token (or the agent is hung).

**Fixes:** Tapsmith restarts the agent when it cannot connect, which resolves a token mismatch. An older agent build has to be replaced, as the message says: update `@tapsmith/agent-android` to your Tapsmith version or point `agentApk` and `agentTestApk` at a current build, or rebuild the iOS agent for your Tapsmith version. If you build Tapsmith from source, the iOS simulator agent cache in `~/.tapsmith/ios-simulator-agent/<version>` is kept per version, not per source change, so delete that version's directory once and the next run rebuilds it. Do not delete `~/.tapsmith/agent-token` while sessions are running: Tapsmith creates a new one, and agents started with the old one then refuse the daemon until they are restarted.

### Device is unresponsive or not connected (Android)

```
Device emulator-5554 is unresponsive. Reconnecting it (adb reconnect)...
```

**What happened:** Before a local `tapsmith test` run, Tapsmith checks that the Android device answers adb. When it does not, Tapsmith recovers it in steps, from the least to the most disruptive:

1. A device that answers slowly (a busy host) is accepted as it is.
2. `adb -s <serial> reconnect` reconnects only that device.
3. As a last resort, Tapsmith restarts the ADB server (`adb kill-server`), and prints a note first. A restart disconnects **every** adb client on the machine: Android Studio, logcat, scrcpy, and other Tapsmith sessions. So Tapsmith skips the restart while another Tapsmith session is using an Android device. The error then names that session.

A serial that adb does not list at all (`Device … is not connected: adb does not list it`) fails at once, with the devices adb does list, without restarting adb: usually the serial is wrong. Check the `device` in your config or the `--device` flag. If the device is attached and adb has lost track of it (after the host slept, say), restarting adb yourself brings it back.

**Fixes:**

1. Restart a frozen emulator (`adb -s <serial> emu kill`, then boot it again), or reconnect a USB cable
2. Once the other sessions have finished, restart adb yourself: `adb kill-server && adb start-server`
3. Run `adb devices -l` to see what adb reports for the device

### A system dialog is blocking the device (Android)

```
session preflight failed during startup launch: A system dialog is blocking the device: "Pixel Launcher isn't responding" (com.google.android.apps.nexuslauncher). Tapsmith dismissed it 4 times and it kept coming back. …
```

**What happened:** Before the tests start, and before each test, Tapsmith checks that the app is on screen. When another package's "isn't responding" or "keeps stopping" dialog covers it, Tapsmith dismisses the dialog and checks again (you will see `Dismissing system dialog …` lines). This error means the dialog kept coming back. That usually happens on an overloaded emulator: a cold boot on a busy host can leave the launcher or Google Play services unresponsive for minutes.

**Fixes:**

- Close other emulators and heavy apps on the host, then run again
- Give the AVD more CPU cores and RAM (Android Studio → Device Manager → Edit)
- Cold-boot the emulator, or wipe its data if the dialog shows up on every boot

When the dialog belongs to **the app under test**, your app hung or crashed, so Tapsmith does not treat it as noise. It logs `The app under test is showing a system dialog: …`, closes the dialog and relaunches the app, the same recovery it runs when the agent drops. In `tapsmith test` runs, a recovery before a test retries the file so `beforeAll` hooks run again. A dialog whose owner Tapsmith cannot read also goes to that recovery, which dismisses it however it can. If the dialog keeps coming back, the run fails with that message. Check `adb logcat` for the cause. `TAPSMITH_DEBUG=1` also logs the screen's hierarchy when a dialog is found.

The affected test's result carries a warning, even when the test then passes. In a `tapsmith test` run the recovery retries the file, so the warning is printed under the attempt it interrupted and again in the run's flaky summary:

```
  ✗ [2] › tests/login.test.ts › signs in (6.4s)
        ⚠ The app under test (com.example.app) showed "Example isn't responding"; Tapsmith dismissed it.
```

The warning is in the result's `warnings` (the JSON reporter, `merge-reports` and MCP `run_tests`/`list_results` show it too) and in the test's trace as a `systemDialog` step. Another package's dialog is not a warning on the test. It appears only as a `systemDialog` step in the trace, beside the `Dismissing system dialog …` log line.

#### When the dialog comes up during a test

A dialog can also come up while a test runs, for example a launcher that stops responding on a freshly booted CI emulator. It takes focus and covers the app: while it is up, locators cannot find the app's elements, and typed keys would go to the dialog. So before each action that touches the screen or sends a key (taps, typing, swipes, scrolls, key presses) and each locator lookup, and while either waits for its element, the Android agent checks for such a dialog and answers it:

| Whose dialog | What Tapsmith does | Reported as |
|---|---|---|
| Another app's | Presses **Close app**. The system restarts that app clean, where **Wait** would leave it hung | A `systemDialog` step in the trace |
| The app under test's "isn't responding" | Presses **Wait**, since the app may only be slow | A warning on the test, and a `systemDialog` step |
| The app under test's "keeps stopping" | Nothing: the app has crashed. The action fails because its element is not found, and the next test's preflight relaunches the app | The test's failure; the failure screenshot and the trace show the dialog |
| The system's own ("Process system isn't responding") | Presses **Wait**. **Close app** would restart the whole runtime | A `systemDialog` step |
| One whose owner Tapsmith cannot read | Nothing, since it may be the app's own | The action fails (usually because its element is not found while the dialog is up); the failure screenshot and the trace show the dialog |

The owner comes from the dialog's window title in `dumpsys window`, as in the preflight. Tapsmith answers at most three dialogs per action, so one that keeps coming back does not hold the test. Screenshots, hierarchy dumps and locator suggestions (the trace's captures, MCP and UI-mode snapshots, the element picker) never answer a dialog, so they show it. A dialog answered outside a test (by a tap or a locator check in UI mode or MCP, in an `afterAll` hook, or in a run you stopped) shows up on the next test that runs; its trace step's log says when it was answered.

```
  ✓ [2] › tests/login.test.ts › signs in (8.1s)
        ⚠ The app under test (com.example.app) stopped responding and showed "Example isn't responding"; Tapsmith pressed Wait. Check the app's logs (adb logcat) for what blocked its main thread.
```

### A system alert is covering the app (iOS)

```
Element getByRole("button", { name: "Sign in" }) was not found after waiting 5000ms. A system alert is covering the app: "Open in “my-app”?" (buttons: Cancel, Open). Locators only see the app under test, so nothing behind the alert can be found, tapped or typed into until it is closed: answer it with device.systemAlert().getByRole("button", { name: "Cancel", exact: true }).tap(), or close it on the device. …
```

**What happened:** iOS draws some alerts outside your app, in SpringBoard (the home screen process): "Open in “App”?" confirmations for links, and permission prompts. Locators only see the app under test, so while such an alert is up they cannot find anything behind it, and `type()` cannot focus a field (its error names the alert the same way). The failure screenshot shows the alert.

The usual one is **"Open in “App”?"**. `npx expo run:ios` ends by opening a link to your app (`<scheme>://?__expo_url=…`) with `xcrun simctl openurl`, and the simulator asks for confirmation. The alert stays up when the app is closed and relaunched, so it would cover every test. Tapsmith cancels a leftover "Open in" prompt when a session starts, when it relaunches the app, and (at most every 15 seconds) when it resets it, and says so:

```
[tapsmith] A system alert left on the device, "Open in “my-app”?", was covering the app; Tapsmith pressed Cancel before using the app. Something outside the test opened a link to the app (npx expo run:ios does when it finishes).
```

The trace also shows it, as a `systemDialog` step on the test that was running when Tapsmith collected it. Tapsmith presses **Cancel**, not **Open**: Open would deliver a link no test asked for. A prompt that comes up during a run may stay up until the next of those checks; while it is up, errors name it. Prompts that Tapsmith's own `device.openDeepLink()` raises are answered with Open, as before. Tapsmith recognises the English prompt only.

**Leftover permission prompts and other alerts.** A permission prompt ("“my-app” Would Like to Send You Notifications") that a test raised and never answered would otherwise stay up for every later test and run, even after the app is uninstalled. So Tapsmith answers any system alert still up **when a test ends** and **before every app reset** (which is also the first thing each test file, and so each run, does), and says so:

```
[tapsmith] A system alert was still up when the test ended: "“my-app” Would Like to Send You Notifications". Tapsmith pressed Allow, so it does not cover the app in the next test. A test that raises an alert should answer it before it ends, with device.systemAlert().getByRole("button", { name: "Allow", exact: true }).tap().
[tapsmith] A system alert left on the device, "“my-app” Would Like to Send You Notifications", was covering the app; Tapsmith pressed Allow before resetting the app. An earlier test or run raised it and never answered it.
```

Each is also a `systemDialog` step in the trace (on the test that ended, or in its APP RESET group). Tapsmith follows the same rule as for prompts on physical devices: it presses an accepting button (**Allow**, **OK**, **Allow While Using App**, …), never **Don’t Allow**, because iOS asks for a permission only once per app and a denial stays until the app is reinstalled. An alert with no such button is left up, and errors name it. "Open in" prompts are still cancelled. On a simulator, Tapsmith does not answer an alert in the middle of a test: one that comes up during a test is the test's, and its errors name it until the test answers it or ends. (On a physical device, Tapsmith also accepts a permission prompt during a test, when a locator first misses its element.) An alert that the app raises as a reset launches it is left for the test too. One the app raises when it is launched before the reset (the run's first launch, or UI mode preparing the app between runs) is still up when that reset starts, so it is answered.

**Fixes**, for an alert that the error names:

- If your test raises it on purpose, answer it by its button's name with [`device.systemAlert()`](api-reference.md#devicesystemalert-locatorscope), for example `await device.systemAlert().getByRole("button", { name: "Allow", exact: true }).tap()`. The same line answers Android's permission dialog
- If no button can be pressed safely (only **Don’t Allow**, or buttons Tapsmith does not know), close it on the simulator (or device), then run again

### "SpringBoard quit unexpectedly" (iOS simulator)

Now and then, as an iOS simulator run or session ends, macOS shows a crash dialog: **SpringBoard quit unexpectedly**. The crash report (in `~/Library/Logs/DiagnosticReports/SpringBoard-*.ips`) is an `EXC_BAD_ACCESS` in `XCTAutomationSupport`, in `-[XCTAutomationSession initWithAccessibilityFramework:dataSource:]`.

**What happened:** This is a bug in Apple's XCTest support inside the simulator, not in your app or your tests. When the last XCTest session on a simulator ends, the simulator turns off its UI-automation mode, and SpringBoard (the simulator's home screen) sometimes crashes while it does. Tapsmith's iOS agent is an XCTest session, so it can happen whenever one stops: at the end of a run, and when Tapsmith restarts the agent during one. Other XCTest-based tools hit the same crash. It has been seen on Xcode 27.1 with iOS 26.4 simulators, after a few percent of agent sessions (1–6% in the measurements so far) on a simulator that had been running for hours. The simulator restarts SpringBoard by itself.

**What to do:**

- Nothing, usually: dismiss the dialog (or choose **Ignore**). On a Mac with Xcode, `tapsmith doctor` reports these crashes from the last 7 days as `ios-springboard-crashes`, so you can tell them apart from a crash of your own.
- To get a notification instead of the dialog for every crash report on your Mac, run `defaults write com.apple.CrashReporter UseUNC 1` (`defaults delete com.apple.CrashReporter UseUNC` undoes it). This is a macOS-wide setting, so Tapsmith never changes it for you.

### Tapsmith was loaded without `import.meta.dirname`

```
Error: Tapsmith was loaded without `import.meta.dirname`, so it cannot locate its own files.
```

**What happened:** Tapsmith is an ES module. In a package without `"type": "module"` (the npm default, and most React Native and Expo apps), TypeScript test and config files are compiled to CommonJS, and the loader compiles Tapsmith along with them. The tsx that ships with Tapsmith handles this, so `tapsmith test` needs no change to your project. tsx 4.21.0 and earlier, and other transforms that stub out `import.meta` (some bundlers and require hooks), don't provide `import.meta.dirname`, and Tapsmith cannot find its own files without it.

**Fixes:**

1. Run tests through the Tapsmith CLI (`npx tapsmith test`), which uses the tsx it ships with
2. If you register tsx yourself (for example `node --import tsx`), upgrade it (4.21.1 and later handle this)
3. Or add `"type": "module"` to your `package.json`

### Tests don't see your app changes

Tapsmith tests the build your config names (`apk` or `app`), not your source code, so a change reaches the tests only after a rebuild ([After you change the app](getting-started.md#after-you-change-the-app)). When files in the app's project are newer than the build, Tapsmith says so: `tapsmith test` prints a warning before the run, UI mode shows a notice before each run, watch and MCP runs add a warning to a test result, and a test that fails in that state says so in its error:

```text
⚠ src/app/todos.tsx changed after app-release.apk was built. Tapsmith tests the installed build, not your source: rebuild the app to test the change.
```

The check compares modification times: it looks at the app's project folder (the one above the build's `android/` or `ios/` folder, the Kotlin Multiplatform project around an `iosApp/`, or the native project the build is in), skipping `node_modules`, build output and folders whose names start with a dot, and leaves out Tapsmith's test files and the helper modules they import (screen objects, fixtures), and native and Flutter test folders. A module a test imports counts as a helper when it sits in a top-level folder that holds test files (`tests/`, `e2e/`), or when none of your app's own JavaScript or TypeScript imports it, as with a `screens/` folder only the tests use. Tapsmith reads the app's imports for this and gives up after a few seconds, or when a file in the app does not parse (a Flow-typed `.js` file) or imports something that does not resolve; a helper that a stray file in your test folder imports without any test importing that file counts as app code too. Such a helper then counts as app code and an edit to it warns. In the other direction, a module that only a route file or an alias unknown to the TypeScript config reaches counts as a helper, so an edit to it does not warn. A module the app imports too, such as shared test ids, is app code: editing it still needs a rebuild. A file saved since the build is not counted when Tapsmith knows its content is what the build was made from: it remembers each file's content from a run made before you changed it (in `~/.tapsmith/stale-build/`), and after you switch git branches and back it compares the file with the commit you built from. If a warning remains after a rebuild that found nothing to rebuild, the files were saved without a change Tapsmith could see: a clean build, or touching the build file, clears it. It counts JavaScript, TypeScript and the JSON, images and fonts the bundle embeds only when the build has its JavaScript bundled in (a Release build). Native sources, Android resources, assets and Gradle files, iOS storyboards, property lists, strings, build settings, asset catalogs and the `Podfile`, a Flutter app's `pubspec.yaml` and `assets/`, and `app.json` or `app.config.*` always count. A build in Xcode's DerivedData is checked against the project Xcode built it from. A build kept in a separate test project (a downloaded APK beside your tests) is not checked. It is skipped in CI, where the pipeline builds the app from the same checkout.

## Debugging Locators

When a test fails because an element was not found, the next step is usually figuring out _what elements are actually on screen_ and _what locators would match them_.

### Using the trace viewer Hierarchy tab

If you have a trace, open it and select the action that failed. The Hierarchy tab shows the complete view hierarchy at that moment. You can search by text, class name, or resource ID to find the element you are looking for. This often reveals mismatches: the text might be slightly different ("Log In" vs "Log in"), or the element might have a different role than expected.

### Using the MCP server snapshot tool

When working interactively (with `--ui` mode or an AI coding agent), the `tapsmith_snapshot` tool returns the accessibility tree with suggested locators for each interactive element:

```
- [1] button "Settings"
- [2] textfield "Email"
- [3] text "Welcome back, Sam"
- [4] switch "Dark Mode" [checked]

## Suggested Locators
[1] device.getByRole("button", { name: "Settings" })
[2] device.getByRole("textfield", { name: "Email" })
[3] device.getByText("Welcome back, Sam")
[4] device.getByRole("switch", { name: "Dark Mode" })
```

This shows you exactly which locators Tapsmith would use for each element on screen. See [MCP Server](mcp-server.md) for setup.

### Checking locator matches programmatically

Use `.exists()` and `.count()` to debug locator issues in your test code:

```typescript
// Does the element exist at all?
const exists = await device.getByText("Submit", { exact: true }).exists()
console.log("Submit exists:", exists)

// How many elements match?
const count = await device.getByRole("button").count()
console.log("Button count:", count)

// List every match's text — one hierarchy read
console.log("Buttons:", await device.getByRole("button").allTextContents())

// Per-element details: each handle from all() is a live locator, so every
// find() here is one hierarchy read (~0.7 s on an emulator) — fine for a
// handful of elements, slow for a long list
const buttons = await device.getByRole("button").all()
for (const btn of buttons) {
  const info = await btn.find()
  console.log("Button:", info.text, info.contentDescription)
}
```

### The escape hatch: `device.locator()`

When `getByRole()`, `getByText()`, and other accessible locators do not work, `device.locator()` gives you access to native identifiers:

```typescript
// By resource ID (Android) or accessibility identifier (iOS)
await device.locator({ id: "com.myapp:id/submit_btn" }).tap()

// By class name
await device.locator({ className: "com.myapp.widget.CustomButton" }).tap()

// By XPath (Android only, last resort)
await device.locator({
  xpath: "//android.widget.Button[@text='OK']",
}).tap()
```

See the [Locators Guide](locators.md) for the full priority hierarchy and when to use each approach.

### The ESLint plugin

Tapsmith's ESLint plugin warns when you use low-priority locators (test IDs, resource IDs, XPath) where a higher-priority accessible locator would work. The [Locators Guide](locators.md#eslint-plugin) has the setup for a TypeScript project. That setup also reports actions and assertions that are missing an `await`.

| Rule | What it catches |
|------|----------------|
| `tapsmith/prefer-role` | `locator({ className })` for standard widgets that have roles |
| `tapsmith/prefer-accessible-locators` | `getByTestId()` or `locator({ id })` when accessible locators exist |
| `tapsmith/no-bare-locator-xpath` | `locator({ xpath })` without an explanatory comment |
| `tapsmith/prefer-app-reset-option` | a `beforeEach` that only restarts/clears the app — declare `test.use({ appReset })` instead |

## Flaky Test Mitigation

Mobile tests are inherently more flaky than web tests due to animations, platform inconsistencies, and slower CI emulators. Here are the most common causes and their solutions.

### Animations and transitions

**Problem:** A tap lands while a screen transition is still animating, or an assertion checks before the animation completes.

**Solutions:**

```typescript
// Wait for the UI to settle after navigation
await device.getByRole("button", { name: "Next" }).tap()
await device.waitForIdle()
await expect(device.getByText("Step 2")).toBeVisible()

// Or wait for a specific element to appear before continuing
await device.getByText("Loading").waitFor({ state: "hidden" })
await device.getByText("Content loaded").waitFor()
```

### Race conditions with network data

**Problem:** The test proceeds before data loads, or data arrives at unpredictable times.

**Solutions:**

```typescript
// Wait for a loading indicator to disappear
await device.getByRole("progressbar").waitFor({ state: "hidden" })

// Or wait for the data to appear directly
await expect(device.getByRole("listitem")).toHaveCount(5, { timeout: 15_000 })

// Use network interception to control timing
await device.route("**/api/data", async (route) => {
  await route.fulfill({ json: { items: mockItems } })
})
```

### Slow CI emulators and dropped keystrokes

**Problem:** Emulators in CI are slower than local machines, causing timeouts or missed keystrokes during `type()`.

**Solutions:**

```typescript
import { defineConfig } from "tapsmith"

const isCI = process.env.CI === "true"

export default defineConfig({
  timeout: isCI ? 60_000 : 30_000,  // longer timeout in CI
  typingDelay: isCI ? 50 : 0,       // add delay between keystrokes in CI
  retries: isCI ? 2 : 0,            // retry in CI
})
```

Or add a per-call delay for specific inputs:

```typescript
await device.getByPlaceholder("OTP Code").type("123456", { delay: 50 })
```

### Capturing flake diagnostics

Use `retain-on-failure` tracing to capture full diagnostics only when tests fail:

```bash
npx tapsmith test --trace retain-on-failure
```

This records every test but only keeps the trace archive when a test fails, giving you full visibility into the failure without the storage overhead of tracing passing tests. In CI, upload traces as artifacts so you can download and replay them locally:

```yaml
- name: Run tests
  run: npx tapsmith test --trace retain-on-failure

- name: Upload traces
  if: failure()
  uses: actions/upload-artifact@v4
  with:
    name: tapsmith-traces
    path: tapsmith-results/traces/
    retention-days: 30
```

See [CI Setup](ci-setup.md) for the complete workflow.

## `tapsmith doctor`

The `tapsmith doctor` command runs a non-interactive system health check across all Tapsmith dependencies. Run it whenever something is not working or after setting up a new environment:

```bash
npx tapsmith doctor
npx tapsmith doctor -c tapsmith.config.android.mjs   # judge a specific config
```

Doctor checks the platforms your config targets: an Android-only project is not failed for a missing Xcode, and an iOS-only one skips the Android checks, each with a `– skipped: …` line. A config with both Android and iOS projects warns, rather than fails, when this machine lacks one platform's tools but has the other's (a Linux CI job running only the Android projects). Before there is a config, it checks whatever is installed and warns, rather than fails, about a missing ADB or Xcode — but when neither platform can run on the machine it fails with a `no-platform` error and exits 1.

Config-dependent checks (app APK path, whether an Android config's `package` is installed when it has no `apk`, AVD system image) follow the loaded config: the AVD checks verify the AVD(s) your Android projects actually use — top-level `avd` or per-project `use.avd`, merged the way `tapsmith test` merges them — and mentions other AVDs on the machine only as context.

Warnings and failures print a suggested fix on a `↳` line beneath them — where possible a ready-to-run command. For a config pointing at a Google Play AVD, the fix is never destructive: it names a capture-capable AVD you already have to set as `avd`, or else suggests `npx tapsmith create-avd` to create a new one beside it (your existing AVD and its data are left alone).

Example output, for a config with both Android and iOS projects:

```
Tapsmith Doctor

  Core
  ✓ Node.js 22.12.0
  ✓ Tapsmith daemon found (/Users/you/.npm/.../tapsmith-core)
  ✓ Config file found (tapsmith.config.ts)

  Android
  ✓ ADB 35.0.1
  ✓ ANDROID_HOME (/Users/you/Library/Android/sdk)
  ✓ 1 device connected (emulator-5554)
  ✓ Android agent (@tapsmith/agent-android)
  ✓ App APK exists (app-debug.apk)
  ✓ Android emulator found (/Users/you/Library/Android/sdk/emulator/emulator)

  iOS
  ✓ Xcode 16.2
  ✓ iOS simulators available (3 iOS simulators)
  ✓ Simulator xctestrun found (TapsmithAgentUITests.xctestrun)

  Network Capture
  ✓ MITM CA exists (~/.tapsmith/ca.pem)
  ✓ Configured AVD Pixel_7 supports HTTPS capture (google_apis)
  ✓ mitmproxy installed (Homebrew cask)
  ✓ Network Extension enabled
  ✓ macOS system proxy not set by Tapsmith

17 checks passed
```

The checks cover:

- **Core:** Node.js version, daemon binary presence, config file (and iOS-only fields set without `platform`)
- **Android:** ADB, ANDROID_HOME, connected devices, agent APKs, app APK, and the emulator binary when an `avd` is configured
- **iOS:** Xcode, simulators, xctestrun file (macOS only)
- **Network Capture:** MITM CA certificate, AVD system image compatibility (Google Play images can't capture HTTPS — see [Android emulator image requirements](network.md#android-emulator-image-requirements)), mitmproxy installation, Network Extension status, and a macOS system proxy left behind by an exited daemon (with the command to clear it)

The `No Android devices connected` warning only appears when a run needs a device someone else starts. When every Android project names an `avd` (and pins no `device`, with `launchEmulators` left on), Tapsmith launches that emulator itself, so the check passes with nothing running, once the Android emulator is installed and the AVD exists on the machine (if the AVD is missing, the warning names the `npx tapsmith create-avd` command that makes it).

Exit code is 0 when all checks pass (warnings are acceptable), 1 when any hard error is found. `tapsmith doctor --json` prints the same checks for scripts and AI agents, with a `fix` field wherever there is one.

## Stepping Through Tests

### Watch mode

Watch mode re-runs tests automatically when you save a file, giving you a fast edit-run-debug loop:

```bash
npx tapsmith test --watch
```

Or use the short form:

```bash
npx tapsmith test -w
```

When you edit a test file, Tapsmith detects the change and re-runs that file immediately. This is much faster than a full test run because the daemon and device stay connected between runs.

Watch mode cannot be combined with `--shard` (sharding is for CI distribution, not interactive development).

### UI mode

UI mode opens an interactive web interface for test selection and execution:

```bash
npx tapsmith test --ui
```

Optionally specify a port:

```bash
npx tapsmith test --ui --ui-port 8080
```

UI mode provides:

- A test tree showing all discovered test files, suites, and individual tests
- Click-to-run individual tests or groups
- Real-time progress tracking with inline results
- Built-in file watching (re-runs on save)
- An MCP server endpoint for AI coding agents (see [MCP Server](mcp-server.md))

When multiple projects are configured, the UI groups tests by project and routes execution to the correct device.

## Environment Variables for Debugging

### `TAPSMITH_DAEMON_LOG`

Capture all daemon (Rust) output to a file for later analysis:

```bash
TAPSMITH_DAEMON_LOG=daemon.log npx tapsmith test
```

This redirects the daemon's stdout and stderr to the specified file. The daemon's output does not go to the terminal, so this file (or a trace with `daemonLogs: true`) is where you read it, for example to share it with someone. With several workers, each runs its own daemon: worker 0 writes to the file you name, and worker N to a file beside it named with `.worker-N` before the extension (`daemon.worker-1.log`).

You don't need it to find out why a daemon failed to start. Without it, Tapsmith keeps the daemon's stderr while it starts, and the start error quotes the daemon's last lines. With it, the error quotes what that daemon wrote to the file and gives the file's path.

The headless MCP server (`tapsmith mcp-server`) always writes its daemons' output to a file: this one when it is set, otherwise `~/.tapsmith/daemons/mcp-daemon-<project-hash>.log`. The server logs the path on its stderr when it starts a daemon.

### `RUST_LOG`

Control the verbosity of the Rust daemon logs:

```bash
# Debug-level logs for the Tapsmith daemon
RUST_LOG=tapsmith_core=debug TAPSMITH_DAEMON_LOG=daemon.log npx tapsmith test

# Trace-level (very verbose — includes gRPC message details)
RUST_LOG=tapsmith_core=trace TAPSMITH_DAEMON_LOG=daemon.log npx tapsmith test

# Combine with other Rust crate logs
RUST_LOG=tapsmith_core=debug,tonic=info TAPSMITH_DAEMON_LOG=daemon.log npx tapsmith test
```

The `RUST_LOG` variable uses the [`tracing-subscriber` `EnvFilter`](https://docs.rs/tracing-subscriber/latest/tracing_subscriber/filter/struct.EnvFilter.html) syntax, which accepts comma-separated `target=level` pairs (the same shape as `env_logger`'s). Unset, the daemon logs at `tapsmith_core=info,tonic=warn`. As in the examples above, pair it with `TAPSMITH_DAEMON_LOG` to read the output: the daemon's log does not reach the terminal. Common levels: `error`, `warn`, `info`, `debug`, `trace`.

### `TAPSMITH_DEBUG`

Enable debug output from the TypeScript SDK:

```bash
TAPSMITH_DEBUG=1 npx tapsmith test
```

This prints additional diagnostic information from the SDK layer: the full stack of an error that stops a run, each failed try of an `expect.poll()`, and the screen's hierarchy when an Android system dialog blocks the app.

### Combining environment variables

For maximum visibility into a hard-to-debug failure:

```bash
RUST_LOG=tapsmith_core=debug \
  TAPSMITH_DAEMON_LOG=daemon.log \
  TAPSMITH_DEBUG=1 \
  npx tapsmith test --trace on tests/problematic.tapsmith.ts
```

This gives you:

1. Verbose daemon logs saved to `daemon.log`
2. SDK debug output in the terminal
3. A full trace archive with screenshots, hierarchy, console, network, and device logs
