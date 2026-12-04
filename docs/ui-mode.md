# UI Mode

Tapsmith's UI mode is a browser-based interactive test runner with built-in MCP integration. Like [watch mode](watch-mode.md), it keeps the daemon, device, and agent alive across re-runs, so a re-run goes straight to the app reset and the tests instead of paying a cold run's setup. The tests and the app reset before each file or test still take their own time: about a second for a [warm reset](warm-reset.md), several seconds to clear and relaunch an app without in-app hooks, and longer for a React Native [Debug build](getting-started.md#debug-and-dev-client-builds-with-metro), which reloads its JavaScript from Metro at each launch.

## Starting UI mode

```bash
npx tapsmith test --ui
```

This opens an interactive web-based test runner in your browser. The UI server picks an available port automatically and prints the URL to the terminal.

![UI mode running a network-mocking test across Android and iOS, with the test tree, trace actions, mocked network response, and live device mirrors](images/ui-mode.png)

To set a specific port:

```bash
npx tapsmith test --ui --ui-port 8080
```

If another process already holds that port, `tapsmith test --ui` exits 1 at once, before it starts the daemon, a device or the app, saying to pass a different `--ui-port` or free the port.

The UI server and its MCP endpoint listen on `127.0.0.1` only, and answer only requests addressed to `127.0.0.1`, `localhost` or `[::1]`. Only the UI's own page can open its WebSocket or send it commands, so another site open in your browser, or another local app's page, cannot drive the session or read its results. Open the UI at the printed address (or through a port forward to `localhost`). A refused request gets `403 Forbidden` (an HTTP request with the reason in the body), and a refused connection to the UI's WebSocket is reported in the terminal with the origin it came from.

## Features

The UI provides:

- **Interactive test tree** -- tests are listed in a tree structure, grouped by file and `describe` block. When projects are configured, tests are grouped by project first. A file that fails to load (a missing import, an error thrown while loading) shows a single failed `<file name> — failed to load` row carrying the error; fixing the file brings its tests back. A `grep` / `grepInvert` in the config (at the root or in a project) or a `--grep` / `--grep-invert` flag narrows the tree the same way it narrows `tapsmith test`: the tests it leaves out are not listed, counted or run, and a file it selects no test in is not shown (a file that fails to load keeps its failed row: which of its tests the grep selects is unknown). Each project's tests are filtered by its own `grep` together with the root's.
- **Click to run** -- click any test, file, or project node to run it. You can also run the entire suite (the run button in the Tests toolbar, or `R`). While the search box or a Pass/Fail/Skip filter narrows the tree, that button becomes **Run visible tests** and runs only the tests the tree shows, under the projects it shows them in, as in Playwright's UI mode.
- **Live progress** -- test results stream into the UI in real time as tests execute. You see pass/fail status, duration, and error details as each test completes.
- **Result browsing** -- after a run, browse results with error messages, stack traces, screenshots, and trace data inline.
- **Watch mode toggle** -- toggle file-level watching from the UI. When a file's watch is enabled, it re-runs automatically on save (the same mechanism as `--watch` mode).
- **Interactive device mirror** -- the UI streams the device screen and lets you drive it with your mouse and keyboard: click to tap, drag to swipe/scroll, click-and-hold to long-press, and type to enter text. See [Interacting with the device mirror](#interacting-with-the-device-mirror).

### Each test runs once

UI mode never retries a failed test, as in Playwright's UI mode: whatever `retries` is set to — at the root of the config, on a project, with `test.use({ retries })` or with `test.describe.configure({ retries })` — every run, whether started from the tree, by a watched file or by an MCP agent, runs each test once. A failed test's actions, screenshots, hierarchies and error stay in place for you to inspect until you run it again, and that run replaces them. `tapsmith test`, `--workers`, `--watch` and `tapsmith mcp-server` keep the configured retries.

This only concerns retrying a test that failed. Waiting for a locator or assertion, and the recovery UI mode does when the device session fails under a file (it starts the session again and reruns the file), work as before. A trace mode that records only retries (`on-first-retry`, `on-all-retries`) records every test in UI mode, which needs the trace for its live view. A video mode that records only retries (`on-first-retry`, `on-all-retries`) records nothing in UI mode, and UI mode says so when it starts.

## Interacting with the device mirror

The live device mirror is interactive -- drive the device straight from the browser, with no attached debugger or window-switching:

- **Tap** -- click anywhere on the mirror.
- **Swipe / scroll** -- drag with the mouse; the screen tracks the drag.
- **Long-press** -- click and hold.
- **Text input** -- the mirror takes keyboard focus on click; type to enter text (Enter and Backspace are forwarded too).

These drive the same coordinate gestures exposed in the SDK (`device.tapXY`, `device.dragXY`, `device.longPressXY`, `device.inputText` -- see the [API reference](api-reference.md)).

**Lock toggle.** A lock control in the mirror header governs interactivity. It's unlocked (interactive) by default and **auto-locks while a test runs on the device it shows** so your input can't interfere with a running test. With several devices, the lock follows the device the mirror shows, and in the "All" grid each device locks only while it runs a test. You can override it at any time -- an explicit lock sticks until you unlock, while an unlock during a run lasts only for that run.

### Picking locators from the mirror

The pick button (crosshair icon) in the mirror header turns the mirror into an element picker. While picking, clicks are **not** forwarded to the device -- instead:

- **Hover** highlights the element under the cursor.
- **Click** selects the element and opens the **Locator** tab with suggested locators (role, text, test ID, ...). The device checks each suggestion and only those that find exactly the picked element are listed; for an element inside a WebView that no locator finds on its own, position variants (`.nth(i)`) that find it are listed instead. Picking inside a WebView (`webview.` suggestions) works on the device UI mode adopts as its primary, as in a single-device session; on other devices (more workers, device groups, or a session mixing platforms) a pick on web content takes the native element. The first fills the locator, and match highlights draw directly on the mirror.
- Editing the locator in the Locator tab updates the match count and highlights, so you can refine a locator against the real app state without running a test. With the Live source the device answers, resolving the locator exactly as a test would: chains (`.getByText()` on another locator, `.filter()`, `.and()`, `.or()`), positions and `webview.` locators work, and a WebView locator is counted in the page, its matches highlighted where they show inside the WebView. `device.` is optional (`this.device.` and `page.` read the same).

![Pick mode in the live device mirror: the picked element is highlighted on the device and the Locator tab lists suggested locators with match counts](images/ui-mode-pick-locator.png)

The Locator tab has a **Trace | Live** toggle showing which hierarchy it is bound to: `Trace` matches against the selected action's captured hierarchy (highlights draw on the screenshot), `Live` asks the device about its current UI (highlights draw on the mirror). Picking sets the source automatically -- the toggle lets you flip a locator between the two without re-picking. Switching to Live takes a fresh snapshot of the device UI.

A recorded hierarchy has no device to ask, so the `Trace` source -- like the standalone trace viewer's Locator tab -- matches with a re-implementation of the agents' rules, and says so: its counts are approximate, and the device decides at run time. It takes one getter, optionally followed by `.first()`, `.last()` or `.nth(n)`; a chained call shows an error naming the call. For an answer you can rely on, use the Live source.

Picking is read-only, so an explicit lock doesn't stop it, and it works against whatever is on screen: drive the app to the screen you care about, then pick. In multi-device mode, the picker targets the device tab you're viewing (it's unavailable in the "All" grid view).

While a test runs on the mirrored device, the picker and the Live source leave the device alone, because each reads the screen through the same agent the test is driving. The pick button is disabled (an armed pick is cancelled, and a pick the device is still checking is dropped), and the Locator tab says its Live checks are paused. They resume when the run ends. To pick or check a locator mid-run anyway, unlock the mirror for that run, or pick from the trace's screenshot instead.

## MCP integration

The UI server exposes a [Streamable HTTP](https://modelcontextprotocol.io/) MCP endpoint that AI coding agents (Claude Code, Cursor, Codex, etc.) can connect to. This gives agents the same tools as [`tapsmith mcp-server`](mcp-server.md) for test discovery, execution, result browsing, device interaction, and watch mode control -- all sharing the same session as the UI.

With the [Tapsmith plugin](mcp-server.md#install-the-plugin) installed in the agent, there is nothing to connect: its server finds this project's UI session and works in it, including one started after the agent. With no UI session running, it works headless on a device of its own.

The MCP endpoint listens on its own port, not the UI's: `http://127.0.0.1:9274/mcp` by default, or a free port when 9274 is taken (two UI sessions at once, say). The terminal prints the address as `MCP ready at …` when UI mode starts; the commands below use the default, so substitute the printed address if it differs. To connect an agent without the plugin:

```bash
claude mcp add tapsmith-ui --transport http http://localhost:9274/mcp
codex mcp add tapsmith-ui --url http://localhost:9274/mcp
```

The **Device activity** panel (the "MCP" button in the top rail) keeps these connect instructions — endpoint URL and the `claude mcp add` one-liner, both copyable — pinned above the feed whenever no agent is attached.

Both the UI user and the MCP agent share the same test session. Runs triggered by either side appear in the UI, and mutual exclusion ensures only one test run happens at a time.

See [MCP Server](mcp-server.md) for the full list of tools and usage patterns.

## Multi-project support

When your config defines multiple projects, the UI groups tests by project name. Each project routes to its own device (Android emulator, iOS simulator, physical device, etc.).

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  projects: [
    {
      name: "Pixel 6",
      use: {
        platform: "android",
        avd: "Pixel_6_API_34",
        apk: "./android/app-debug.apk",
        package: "com.example.myapp",
        launchEmulators: true,
      },
    },
    {
      name: "iPhone 16",
      use: {
        platform: "ios",
        simulator: "iPhone 16",
        app: "./ios/MyApp.app",
        package: "com.example.myapp",
      },
    },
  ],
});
```

Running a test from the "Pixel 6" project routes it to the Android emulator; running one from "iPhone 16" routes it to the iOS simulator. The UI handles this routing transparently.

If one project's device can't start (for example the Android emulator never comes online), UI mode still opens with the other projects' devices. A notice names the device target and the reason. That project's tests fail with `Device target "android Pixel_6" could not start: …` when you run them. Each run that includes them tries that device again, so once you fix the device, run them again.

## Workers

Every UI session runs tests in a persistent worker process per device. With a single device, that one worker attaches to the daemon and agent the CLI already set up — nothing is provisioned twice, and there is no per-run process start-up: clicking Run goes straight to the runner (the declared app reset, then your tests).

When `workers > 1`, one worker per device is started, files are dispatched across them in parallel, and per-worker device screens are displayed in the UI.

If you open the page before the workers are ready (the URL is printed as soon as the server is up, and a tab left open from an earlier session reconnects on its own), the top bar shows **Starting workers…** with how many are up (a worker runs one device, or a whole device group), and each device appears as soon as startup ends. A run started before then — from the page, an MCP agent or a watched file — waits for the workers (the page says so, and **Stop** cancels it) and begins once they are ready.

```bash
npx tapsmith test --ui --workers 4
```

### The device is prepared before you click Run

After a run finishes (and after startup), the worker resets the app in the background to the state the next run will need — the declared `appReset` policy of the file you have selected, or the file you last ran. When you click Run, the worker only verifies the session and the trace records the reset as **satisfied by background preparation** instead of paying for it inline. On iOS that check is quick. On Android it also waits up to a second, twice, for the screen to settle: about a second in all, or two on a screen that keeps animating.

The device chip in the top rail shows the state: **ready** (prepared, with what it was prepared for and how long it took in the tooltip), **preparing…**, **stale** (the device is not prepared for the next run, and why), or nothing when preparation between runs is off. Preparation starts as soon as a run ends (a warm reset takes about a second, and the trace keeps every post-action screenshot), but holds off while you are interacting with the mirror so the screen is not yanked away under your finger. An MCP agent's device action (a tap, typing, a swipe, a key press, an app launch, or a `tapsmith_run_code` block) gets the same treatment: no preparation starts on its own while it runs, and one already resetting its device finishes before the action starts, so an agent never acts on a half-reset app. Clicking **Prepare device now** still resets the device straight away, even mid-action. Once something touches the device — a gesture on the mirror, or an MCP agent's tap, typing or app launch — the app is held on the screen it was driven to, so you can pick locators there and an agent's next step finds the screen it left; the next run resets it first. The same hold applies after a run you **stopped**, or one where a test **failed** on that device, so you can inspect it. A held device stays as it is — through selecting other tests and runs on other devices — until you click **Prepare device now** or run a test on it. One exception: when you have edited source files, the next run first restarts every worker to load the new code, and a device whose worker cannot reuse the session's original connection (a second device, or a session spanning platforms) is relaunched then.

Right-click the chip for **Prepare device now**, **Cancel preparation**, and the **Prepare device between runs** toggle (remembered in this browser). Background preparations, mirror gestures and worker recycles all appear in the **Device activity** panel alongside MCP tool calls; a segmented filter (**All | Agent | Device**) narrows the feed to one stream, with a "N hidden" count so filtered rows are never mistaken for lost ones. The filter resets to All each session — the interleaved view is where cause meets effect (an agent's tap next to the device going stale, or a run next to the preparation that follows it).

Teams can set the session default in the config — `ui: { prepareBetweenRuns: false }`, or `ui: { prepareDelayMs: 5000 }` for a quiet period after each run (useful when `onReset` has backend side effects, or on personal physical devices). An explicit choice in the chip menu still wins for that person.

### Fresh code on every run

Test files are re-imported on every run. Files they import — page objects, fixtures, helpers — live in the worker's module cache, so when one of those changes under your project root the UI recycles the worker (a ~1–2 s process restart against the same daemon; the device is untouched). A change during a run is applied as soon as the run ends. Use **Respawn worker** (right-click the device in the top bar) if a device session ever needs to be rebuilt from scratch.

### Rebuilt apps are reinstalled

Before each test file runs, its worker checks that the device still holds the app build the config names (`apk`, or `app` on an iOS simulator, with `package` naming the app; without `package` nothing is re-checked), the same check `tapsmith test` makes when it starts. When the build differs — you rebuilt it (`./gradlew assembleRelease`, `xcodebuild`), or another tool installed a different build of the app — the worker reinstalls it and relaunches it from cleared data before the file runs. The reinstall shows in **Device activity** and the terminal, and as a warning on the run's first test: `Reinstalled app-release.apk (build changed since the last run)`. When nothing changed, the check only reads file sizes and timestamps (on the device and on disk), so a run does not pay for comparing the builds' contents (the first run after a reinstall compares them once). A build that is no longer there (removed by a clean that has not finished building), or one that will not install, fails that file's tests with the reason (the missing path Tapsmith looked for, or the install error), and the next run checks again. A physical iPhone is not re-checked: as at startup, an installed app is kept whatever its build, so restart UI mode with `--force-install` after rebuilding for one.

### Config changes apply without a restart

UI mode watches `tapsmith.config.*` and the local files it imports (a shared config another one extends, a module of constants), and reloads it when you save one of them. The command line's flags (`--grep`, `--project`, `--device`, `--trace`, file arguments) still win over the reloaded config, as they did at startup. A save during a run waits for the run to end; the run keeps the settings it started with. What a reload changes:

| Change | Effect |
| --- | --- |
| Test selection: `testMatch`, `testIgnore`, `grep`, `grepInvert`, projects added, removed or given new `dependencies` | The tests are discovered again and the tree rebuilt. The latest run's results stay for tests that still exist. |
| Run settings: `timeout`, `retries`, `screenshot`, `trace`, `video`, `typingDelay`, `doubleTapInterval`, `appReset` and its options, `baseURL`, `extraHTTPHeaders`, and the same keys in a project's `use` | Taken from the next run, without restarting the session. Editing a file the config imports also restarts the test worker, as editing any other imported file does. |
| `ui: { … }` | Applied at once, except where you have chosen otherwise in the device chip's menu: as at startup, a choice this browser remembers wins. |
| A project's device target: `platform`, `device`, `devices`, `avd`, `simulator`, `app`, `apk`, `package`, `activity`, `agentApk`, `reducedMotion`, …, or a new project on a device the session has not set up | Not applied. A banner names the changes and asks you to restart UI mode. None of that save is applied, so a project never points at a device the session has not set up. |
| What the session was started with: `workers`, `daemonAddress`, `daemonBin`, `rootDir`, `outputDir` | Not applied; the banner asks you to restart UI mode. The rest of the save is applied. |

A short notice says what each reload did (for example `Config reloaded: re-discovered tests (12 files, 2 added)`). A save that does not load, does not validate, or selects no test leaves the session on the config it had, and a banner shows the error and the file until a save loads. MCP clients attached to the session see the reloaded config in `tapsmith_session_info` and `tapsmith_list_tests` without reconnecting, and `tapsmith_session_info` reports a failed reload or a pending restart as a warning.

Watch mode (`tapsmith test --watch`) and the standalone `tapsmith mcp-server` do not reload the config: restart them after editing it.

## Mutual exclusion

Only one test run can be active at a time, whether triggered from the UI or from an MCP agent. While a run is in progress, the UI's run buttons are disabled, and an agent's `tapsmith_run_tests` returns an error saying a run is already in progress (the agent can wait, or stop it with `tapsmith_stop_tests`). Both sides see the same results.
