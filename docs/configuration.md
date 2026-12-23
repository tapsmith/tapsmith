# Configuration

Tapsmith is configured through a `tapsmith.config.ts` file in your project root. All options have sensible defaults, so a minimal config is just a few lines.

## Basic Setup

Create `tapsmith.config.ts` in your project root:

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  testMatch: ["**/*.tapsmith.ts"],
  apk: "./app/build/outputs/apk/debug/app-debug.apk",
  package: "com.example.myapp",
});
```

Tapsmith also supports `tapsmith.config.js` and `tapsmith.config.mjs` if you prefer plain JavaScript.
Without `--config`, Tapsmith uses the first of `tapsmith.config.ts`, `tapsmith.config.js` and
`tapsmith.config.mjs` that exists in the working directory. If that file cannot be loaded (a syntax
error, an import that does not resolve, an exception at the top level), the command stops with the
error and the file's path; it never falls back to another candidate or to the defaults. The
defaults apply only when no config file exists, and `tapsmith test` does not run without one: it
says so and names the `init` command that creates it (`npx tapsmith init`, or your package
manager's equivalent).

[UI mode](ui-mode.md#config-changes-apply-without-a-restart) reloads the config when you save it or a
local file it imports; watch mode and `tapsmith mcp-server` read it once, at start.

The config must be the file's default export (`export default defineConfig({ ... })`), and Tapsmith
checks it before doing any work, because a config runs without type-checking. An unknown option, a
value of the wrong type or a value outside the allowed set (at the top level, in a project or in a
project's `use`) stops the command with every problem and the file's path:

```text
Invalid config file /path/to/tapsmith.config.ts:
  - unknown option 'timout' (did you mean 'timeout'?)
  - platform must be 'android' or 'ios' (got "iOS"; did you mean 'ios'?)
```

`apk` lets Tapsmith install the app under test itself, and `package` is what it
launches and resets: without `package`, the app is installed but never launched or
reset between test files. For iOS, set `platform: "ios"`, `app`, `package` and
`simulator` (see [Minimal (iOS)](#minimal-ios)). `activity` is optional and mainly
useful as a stability hint when you want Tapsmith to launch a specific activity.
For emulator-managed runs, the recommended path is to set `avd`, which turns `launchEmulators` on.

## All Options

| Option | Type | Default | Description |
|---|---|---|---|
| `platform` | `"android" \| "ios"` | `"android"` | Target platform. **Required for iOS**: it is not inferred from `app`, and a config (or project `use`) that sets `app`, `simulator` or `iosXctestrun` without `platform` is treated as Android: the run looks for an Android device (and fails there when there is none), and is refused when tests start (`tapsmith doctor` flags it as `config-platform`). |
| `apk` | `string` | none | Path to the APK under test (Android), relative to `rootDir`. Installed unless the device already holds this exact build. A path to nothing fails the run before any test, rather than testing whatever build is installed. |
| `app` | `string` | none | Path to the .app bundle under test (iOS), relative to `rootDir`. A path to nothing fails the run before any test. For simulators, build a simulator-slice `.app`. For physical devices, the `.app` must be code-signed with a profile matching the device — see [iOS physical devices](./ios-physical-devices.md). |
| `package` | `string` | none | Package name (Android) or bundle identifier (iOS) of the app under test. An Android package name may contain letters, digits, dots and underscores; an iOS bundle identifier letters, digits, dots, hyphens and underscores. Tapsmith launches the app before tests and resets it between test files only when this is set; without it, tests start on whatever is on screen. |
| `activity` | `string` | none | Activity to launch the app with (Android only), as `.MainActivity` or a full class name. Used on every launch: the first one, app resets, `restartApp()` and recovery relaunches. Usually not needed: without it Tapsmith starts the app's launcher activity, preferring the app's own over a debug tool's such as LeakCanary's. |
| `timeout` | `number` | `30000` | Default timeout in milliseconds for actions and assertions. Each test body also gets a safety timeout of 3× this value; that budget counts only time spent in test code — time inside slow device operations (app launches, deep links, state saves), which carry their own bounded deadlines and may run long while Tapsmith recovers a struggling device, is excluded, backstopped by a hard wall-clock cap of 5× the test timeout. Each `beforeAll`/`beforeEach`/`afterEach`/`afterAll` hook gets a budget of its own of the same length ([hook timeouts](api-reference.md#hook-timeouts)). |
| `typingDelay` | `number` | `0` | Delay in milliseconds between keystrokes when typing text. Helps prevent dropped characters on slow CI simulators/emulators. Can be overridden per-call via `type("text", { delay: 50 })`. On iOS it also changes how typing is checked: see [`typingDelay` on iOS](#typingdelay-on-ios). |
| `retries` | `number` | `0` | Number of times to retry a failed test. A retry starts from a freshly reset app, with the enclosing `beforeAll` hooks run again (see [Retries start from a fresh app](writing-tests.md#retries-start-from-a-fresh-app)). The [`--retries`](api-reference.md#tapsmith-test---retries-n) CLI flag overrides it. [UI mode](ui-mode.md#each-test-runs-once) never retries. |
| `maxFailures` | `number` | `0` | Stop a `tapsmith test` run once this many tests have failed; `0` is no limit. Mirrors Playwright's `maxFailures`. The [`--max-failures` and `-x`](api-reference.md#tapsmith-test---max-failures-n--tapsmith-test--x) CLI flags override it. UI mode, watch mode and MCP runs ignore it. |
| `screenshot` | `ScreenshotMode` | `"only-on-failure"` | When to capture screenshots: `"always"`, `"only-on-failure"`, or `"never"`. |
| `testMatch` | `string[]` | `["**/*.test.ts", "**/*.spec.ts", "**/*.tapsmith.ts"]` | Glob patterns for discovering test files. `tapsmith init` sets `["**/*.tapsmith.ts"]`, a suffix Jest and Vitest don't run ([why](getting-started.md#tapsmith-tests-and-your-unit-tests)). To exclude files, use a project's `testIgnore` ([Projects](writing-tests.md#filtering-with-testmatch-and-testignore)); there is no root-level `testIgnore`. Test discovery skips `node_modules`, `dist` and a native app's generated directories (`Pods`, `ios/build`, `DerivedData`, `build` under `android/`, `.cxx`, `.gradle`, `.expo`, `vendor/bundle`, `.yarn`, and the output Gradle and `xcodebuild -derivedDataPath build` write inside any other `build` directory: Gradle's `intermediates`, `tmp`, `generated`, `kotlin`, `outputs`, `bin`, `classes`, `reports`, `kspCaches` and `xcode-frameworks`, and xcodebuild's `Build`, `SourcePackages`, `Logs`, `SDKExplicitPrecompiledModules` and `*.noindex`), and inside `rootDir`, UI and watch mode don't watch them, `.git` or the `outputDir` for new test files. Discovery matches these names case-sensitively. |
| `daemonAddress` | `string` | `"localhost:50051"` | Address of the Tapsmith daemon (host:port). If another process holds that port (another live Tapsmith session's daemon, one still starting, or anything else), this session starts its own daemon on a free port instead of taking it over or stopping it. |
| `daemonBin` | `string` | auto-resolved | Path to the `tapsmith-core` binary. If unset, Tapsmith auto-resolves it from several common locations (including npm packages and monorepo build outputs) before falling back to `PATH`. |
| `device` | `string` | none (Tapsmith picks a device) | Explicit single-device override. Useful for debugging or forcing one specific physical device/emulator/simulator. |
| `devices` | `number \| { name: string; device?: string }[]` | none (one device) | Drive several devices from one test — `devices: 2`, or named members optionally pinned to a serial (at most 10). Project-level only. Tests receive them as the `devices` fixture. See [Multi-device tests](./multi-device.md). |
| `deviceStrategy` | `"prefer-connected" \| "avd-only"` | contextual | Optional override for device selection (Android). Defaults to `"avd-only"` when `avd` is set, otherwise `"prefer-connected"`. On CI, a default `"avd-only"` whose AVD is not on the machine uses the connected devices instead, with a note ([CI Setup](ci-setup.md#the-avd-in-a-config-from-tapsmith-init)); an explicit `"avd-only"` turns that off. |
| `rootDir` | `string` | the directory the config is loaded from | Root for test discovery, and the base for relative paths elsewhere in the config (`app`, `apk`, agent artifacts). A relative `rootDir` resolves against the directory the config is loaded from — the working directory for `tapsmith test`, including `tapsmith test -c ../other/tapsmith.config.mjs`, and the config file's own directory for an MCP server that found a config elsewhere. Unset, it *is* that directory. |
| `outputDir` | `string` | `"tapsmith-results"` | Directory for traces, screenshots and videos. Each run [removes what earlier runs wrote there](#output-of-earlier-runs). |
| `agentApk` | `string` | auto-resolved | Path to the Tapsmith agent APK (Android). When installed via npm, the APK from `@tapsmith/agent-android` is used automatically. Only set this to override with a custom build. |
| `agentTestApk` | `string` | auto-resolved | Path to the Tapsmith agent test APK (Android). When installed via npm, the APK from `@tapsmith/agent-android` is used automatically. Only set this to override with a custom build. |
| `iosXctestrun` | `string` | auto-resolved | Path to the iOS agent `.xctestrun` file. **Simulator and device builds are NOT interchangeable** — build one with `xcodebuild -destination 'platform=iOS Simulator,…'` for simulators, or `tapsmith ios build-agent` for physical devices. Use one project per target with its own `iosXctestrun`. When omitted, Tapsmith uses the `TAPSMITH_IOS_XCTESTRUN` [environment variable](environment-variables.md) if it is set, and otherwise finds the agent build itself (for physical devices, see [iOS physical devices](./ios-physical-devices.md)). |
| `simulator` | `string` | none | iOS simulator name or UDID. Run `xcrun simctl list devices` to see available simulators. There is no default: an iOS config with neither `simulator` nor `device` uses the single paired physical device if there is one, and otherwise the run fails before any test starts, saying it found neither. For physical iOS devices, use `device` with the UDID instead — see [iOS physical devices](./ios-physical-devices.md). |
| `reporter` | `ReporterConfig` | `list` | Reporter output configuration. Defaults to `list` everywhere, including CI. |
| `workers` | `number` | `1` | Number of parallel workers. Each worker needs its own device/emulator/simulator. |
| `shard` | `{ current: number; total: number }` | none | Shard specification for splitting a run across multiple machines. Usually set via `--shard=x/y`. |
| `projects` | `ProjectConfig[]` | none | Named groups of test files, each with its own `testMatch`, `testIgnore`, `dependencies`, `workers`, `grep`/`grepInvert` and `use` overrides. Mirrors Playwright's `projects`. See [Projects with Per-Device Targeting](#projects-with-per-device-targeting). |
| `launchEmulators` | `boolean` | `true` when `avd` is set, else `false` | Automatically launch Android emulators of `avd` when the run needs devices that aren't running, up to the requested worker count. Set it to `false` to keep an `avd` config from launching any. |
| `avd` | `string` | none | AVD name for the emulators Tapsmith launches (Android). When set, Tapsmith launches repeated instances of this AVD, and `launchEmulators` defaults to `true`. |
| `emulatorLaunchOptions` | `{ headless?: boolean; args?: string[] }` | window locally, headless in CI | How Tapsmith launches the emulators it boots (Android). Locally the emulator opens a window and quick-boots from the AVD's snapshot; `headless: true` runs it without a window (a slower cold boot). CI, SSH and Linux without a display are always headless. `args` are extra `emulator` arguments. Root config only. See [How Tapsmith launches emulators](#how-tapsmith-launches-emulators). |
| `trace` | `TraceMode \| Partial<TraceConfig>` | `"off"` | Trace recording mode. See [TraceMode](#tracemode) below. |
| `video` | `VideoMode \| Partial<VideoConfig>` | `"off"` | Continuous video recording of the device screen. See [VideoMode](#videomode) below. |
| `grep` | `RegExp \| RegExp[]` | none | Run only tests whose fullName (`describe > test`) matches at least one of these regular expressions; the rest are left out of the run (not listed or counted as skipped). Mirrors Playwright's `grep` and the `--grep` / `-g` CLI flag. |
| `grepInvert` | `RegExp \| RegExp[]` | none | Leave out the tests whose fullName matches any of these regular expressions (they are not run, listed or counted as skipped). Mirrors Playwright's `grepInvert` and the `--grep-invert` CLI flag. |
| `baseURL` | `string` | none | Base URL for the `request` fixture. Relative paths in `request.get("/path")` are resolved against this. |
| `extraHTTPHeaders` | `Record<string, string>` | none | Default headers sent with every `request` fixture call (e.g., `Authorization`). Per-request headers override these when names collide. |
| `doubleTapInterval` | `number` | `100` | Default interval in milliseconds between the two taps in `doubleTap()`. Can be overridden per-call via `doubleTap({ intervalMs: 150 })`. Ignored on iOS simulators, which send the two taps about 120 ms apart. |
| `appReset` | `'auto' \| 'clear' \| 'restart' \| 'warm' \| 'none'` | `'auto'` | How the app is reset to a known state before tests (see [Test isolation](writing-tests.md#test-isolation)). `auto` = `warm` when the app's in-app reset hooks are detected ([`@tapsmith/react-native`](warm-reset.md)) or `resetAppDeepLink` is set, otherwise `clear`. Overridable per project and per `test.use()` scope. A scope with `appState` restores the archive instead, cold, unless the app's hooks report that nothing was written since the last restore ([Keeping restored app state between tests](warm-reset.md#keeping-restored-app-state-between-tests)). |
| `appResetScope` | `'auto' \| 'file' \| 'test'` | `'auto'` | Reset once per test file, or before every test. `auto` = `file` — one reset at file/scope entry. Set `'test'` on scopes that need a reset before every test (still warm when the app mounts `@tapsmith/react-native`). |
| `appResetRoute` | `string` | none | Where the declared reset leaves the app: a path (`'/settings'`), resolved against the URL prefix `@tapsmith/react-native` publishes, or a full deep link (`'myapp:///settings'`). A warm reset lands on it in the same delivery; after any other reset the runner opens it as a deep link. Unset: the app's launch route. No effect with `appReset: 'none'`. Most useful per scope with `test.use()`; see [Starting on a screen](writing-tests.md#starting-on-a-screen). |
| `appResetColdEvery` | `number` | `10` | With `appReset: 'warm'`, deliver every Nth reset cold (terminate + relaunch) so long all-warm iOS simulator sessions can't drift from a fresh launch. `0` disables. |
| `ui.prepareBetweenRuns` | `boolean` | `true` | [UI mode](ui-mode.md): prepare the device (run the declared app reset) in the background between runs. Set `false` when resets have side effects the team must control (backend calls in `onReset`, rate limits) or on personal physical devices. A person's explicit toggle in the device chip menu still wins for them. |
| `ui.prepareDelayMs` | `number` | `0` | [UI mode](ui-mode.md): quiet time in milliseconds after a run before background preparation starts. |
| `reducedMotion` | `'reduce' \| 'no-preference'` | `'no-preference'` | `'reduce'` turns the device's animations off for the run, like Playwright's `reducedMotion`. On Android, Tapsmith sets the window, transition and animator duration scales to 0 when it selects the device, so screen transitions finish at once, and puts the device's own values back when the session ends. If a run is killed before it can, the next Tapsmith session on that device restores them. A scale you change during the run is left as you set it. Apps see this as the system's "Remove animations" setting, so an app that reads it (or relies on animator callbacks) can behave differently; that is why it is opt-in. On an iOS simulator, it makes UIKit animations run ten times faster (UIKit's `UIAnimationDragCoefficient`) in every app launched from then on, and puts the simulator back the same way; apps do not see it as Reduce Motion. Not applied on physical iOS devices. `'no-preference'` leaves the device's settings alone. Root config only. See [Turning animations off](ci-setup.md#turning-animations-off). |
| `telemetry` | `boolean` | `true` | Anonymous usage telemetry — one event per test-file run with the run mode, platform, pass/fail counts, failure categories, and SDK/Node/OS versions, plus one when a run fails before its first test file, under a random per-machine id. Never test names, locators, app identifiers, or paths. Set `false` to opt out; `TAPSMITH_TELEMETRY=0` does the same per shell. See [Telemetry](telemetry.md). |
| `resetAppDeepLink` | `string` | none | Deep link the app handles by clearing its own state and navigating to the start screen. Setting it makes `appReset: 'auto'` resolve to `warm`. Do not expose this route in production builds. |
| `resetAppWaitMs` | `number` | `750` | Time in milliseconds to wait after navigating the `resetAppDeepLink` before continuing. Gives the app time to finish resetting. |

### `typingDelay` on iOS

On iOS, `type()` into a field that already holds text first moves the caret to the end of that text (a tap to focus the field can leave it mid-text). When the field reports where its caret is, the move is checked, and the read-back usually checks that the field holds its text followed by the typed text. A field that doesn't report its caret gets the move unchecked. Any delay above `0` also makes typing check what arrived:

- The first key is sent alone and waited for. The rest go at least `typingDelay` apart, at most 100 a second. A burst's rate is rounded to whole keys a second, and a delay over a second sends them one at a time.
- The field is then read back, and typed again a key at a time if keys came out short or out of order. The action fails if the field changed the text.
- A first key that replaces text the field selected as it took the focus (`selectTextOnFocus`) is taken as typing into an empty field. Into a field holding just that key's character, where a replaced selection and a lost key look the same, the action fails and says so.

With no delay, the first key is sent alone and waited for (a React Native field can re-render as it takes its first character, and keys arriving meanwhile come out of order), the rest goes at once, as key events at 100 a second, and the field is read back once it holds still:

- A field that moves the focus on by itself (one box per digit) gets the rest a key at a time, following the focus, and the fields are read back together, as with a typing delay. If the app moves the focus only while the rest arrives (it is slow to), the field shows the keys short: once the focus has moved, the text is typed again that way, emptying each field it reaches.
- If the field still has the focus, and its keys came out of order, or fewer than half are missing and what it shows is not the start of the text, it is emptied and typed again (a field that held text gets that text back, followed by the typed text), then read back: first as a typing delay types (the first key alone, then the rest), then, if that comes out wrong too, a key at a time, each waited for. The action fails if the text still does not go in. A field that ends up exactly as it did the first time (it filters out a character it does not take) is left as it is.
- A field still changing when the action's timeout runs out (a slow app catching up on the keys) fails the action.
- Anything else the field shows is left as it is. A field can format, filter or limit what is typed (an input mask, a digits-only filter, `maxLength`: a field showing the start of the text stopped taking keys), the app can remove the field or move the focus away from the text fields, and a read-back cannot tell those from lost keys.
- Secure fields, `device.inputText()` and text with a control character (a tab, a newline) are not read back.

Emptying a field to type it again, and `clear()`, go a round at a time: select all and delete, then, while anything is left, move the caret to the end and delete what is left. They go on while each round leaves fewer characters. A field counts as empty only once it stays empty for a moment, so a field that puts a stale value back is emptied again.

### `ScreenshotMode`

```typescript
type ScreenshotMode = "always" | "only-on-failure" | "never";
```

- `"always"` -- Capture a screenshot after every test, pass or fail.
- `"only-on-failure"` -- Capture a screenshot only when a test fails. This is the default.
- `"never"` -- Never capture screenshots.

### `ReporterConfig`

```typescript
type ReporterDescription = string | [string, Record<string, unknown>];
type ReporterConfig = ReporterDescription | ReporterDescription[];
```

Built-in reporter names are:

- `"list"`
- `"line"`
- `"dot"`
- `"json"`
- `"junit"`
- `"html"`
- `"github"`
- `"blob"`

Examples:

```typescript
reporter: "list"
reporter: ["json", { outputFile: "tapsmith-report.json" }]
reporter: [["html", { outputFolder: "tapsmith-report" }], "list"]
```

### `TraceMode`

```typescript
type TraceMode = "off" | "on" | "on-first-retry" | "on-all-retries" | "retain-on-failure" | "retain-on-first-failure" | "retain-on-failure-and-retries";
```

- `"off"` -- No tracing.
- `"on"` -- Record and keep traces for every test.
- `"on-first-retry"` -- Record traces only on the first retry of a failed test.
- `"on-all-retries"` -- Record traces on every retry.
- `"retain-on-failure"` -- Always record, but delete the trace zip if the test passes.
- `"retain-on-first-failure"` -- Always record, but only keep traces for the first failure (attempt 0).
- `"retain-on-failure-and-retries"` -- Always record, and keep the trace for any run that failed **or** that is a retry. For a flaky test (fails then passes on retry) this keeps both the failing first run and the passing retry, so you can compare them. Mirrors Playwright's mode of the same name.

The retry-only modes (`"on-first-retry"`, `"on-all-retries"`) require `retries >= 1` to ever produce a trace; the runner warns at startup if `retries` is 0. [UI mode](ui-mode.md#each-test-runs-once), which never retries, records every test under them.

Any other value — in the string form or as `mode` in the object form, at the root, in a project's `use`, or in `test.use()` — fails config loading with `trace must be one of 'off', 'on', … (got "…")`, so a typo in an untyped `.js`/`.mjs` config cannot silently turn recording off. `false`, `null` and `''` mean `"off"` (so `trace: process.env.CI ? 'on' : false` works). `video` is checked the same way.

### `TraceConfig`

For fine-grained control, pass an object instead of a mode string:

```typescript
interface TraceConfig {
  mode: TraceMode;               // Recording mode (default: "off")
  screenshots: boolean;          // Capture before/after screenshots (default: true)
  snapshots: boolean;            // Capture view hierarchy XML (default: true)
  sources: boolean;              // Include test source files (default: true)
  attachments: boolean;          // Reserved: accepted, but nothing is recorded
                                 // under it yet (default: true)
  network: boolean;              // Record HTTP/HTTPS traffic in the trace (default: true)
  deviceLogs: boolean;           // Stream device logs — Android logcat / iOS
                                 // simulator syslog — into the trace (default: true)
  daemonLogs: boolean;           // Stream the tapsmith-core daemon's own logs
                                 // (gRPC, ADB/simctl, device events) into the
                                 // trace, shown under the `daemon` source
                                 // (default: false; RUST_LOG=tapsmith_core=debug
                                 // for debug detail)
  networkHttpPorts?: number[];   // Android: additional cleartext HTTP/1.1 or HTTP/2 ports.
                                 // Defaults still include HTTP 80 and HTTPS 443.
                                 // Firebase emulators: [8080, 9099, 5001, 9199].
  networkHosts?: string[];       // Hostname allowlist (glob patterns). When set,
                                 // only entries whose host matches a pattern are
                                 // kept in the trace archive.
  networkIgnoreHosts?: string[]; // Hostname denylist (glob patterns). Entries
                                 // whose host matches a pattern are dropped.
                                 // Combines with `networkHosts`: entry is kept
                                 // iff it matches allow AND does NOT match deny.
  networkPassthroughHosts?: string[]; // Hosts (glob patterns, matched against the
                                 // TLS SNI) whose connections bypass MITM
                                 // interception entirely -- tunneled end-to-end,
                                 // no capture, no route matching. Use for
                                 // certificate-pinned or embedded-root clients.
                                 // HTTP/2 and gRPC are captured only when the
                                 // client trusts Tapsmith's MITM CA.
}
```

When a trace records network (`network: true`, the default, with tracing on), each test starts capture at its beginning, on an HTTP proxy the Rust daemon starts once and keeps up for the session, with the device's traffic routed through it. HTTPS traffic is decrypted using an auto-generated CA certificate installed on the device. `network: false` only keeps traffic out of the trace: `device.route()` and the network waits still work, because the proxy also starts for them without a trace (see [Network prerequisites](network.md#prerequisites)).

### Scrubbing system noise from traces

On **Android emulators** capture is device-wide (an `iptables` redirect on rootable images, otherwise the global HTTP proxy setting), so every app and system process on the emulator routes through it — including Google Play Services, connectivity checks, push, ad attribution, etc. On **physical iOS** a system-wide Wi-Fi proxy has the same characteristic. (iOS simulators are the exception: the macOS Network Extension redirector filters per-PID.)

Two patterns, pick whichever fits:

**Allowlist** — only keep entries from your app's hosts:

```typescript
trace: {
  mode: "on",
  networkHosts: ["*.myapp.com", "api.partner.example"],
}
```

**Denylist** — keep everything except known-noisy hosts:

```typescript
trace: {
  mode: "on",
  networkIgnoreHosts: [
    // Android emulator system traffic
    "connectivitycheck.gstatic.com",
    "*.googleapis.com",
    "play.googleapis.com",
    "mtalk.google.com",
    "android.clients.google.com",
    "www.google.com",
    "clients*.google.com",
    // iOS background (physical devices only)
    "*.apple.com",
    "*.icloud.com",
    "captive.apple.com",
  ],
}
```

Both accept glob patterns (`*` matches any single segment, `**` or a leading `*.` matches any number). Matching is case-insensitive. When both are set, the entry is kept iff it matches the allowlist AND does NOT match the denylist — deny wins.

### Bypassing interception for pinned hosts

`networkHosts`/`networkIgnoreHosts` filter what is *kept in the trace* — the traffic is still intercepted. `networkPassthroughHosts` is different: matching connections are never decrypted at all. The proxy tunnels them end-to-end to the real server, so the app sees the genuine server certificate. Use it when the app pins certificates for a host (MITM would break those connections):

```typescript
trace: {
  mode: "on",
  networkPassthroughHosts: ["pinned-api.myapp.com"],
}
```

Tunneled connections appear in the trace as a single `CONNECT` entry marked `passthrough`, and `device.route()` cannot match them. Tapsmith can also tunnel a host dynamically when an HTTP/2-capable client rejects the generated MITM certificate, which is common for SDKs that use embedded root certificates. On iOS, `firestore.googleapis.com` is tunneled by default for that reason; on Android, where Firestore honours the platform trust store, it is captured. See [network.md](network.md#http2-grpc-and-passthrough-connections).

Example:

```typescript
trace: {
  mode: "retain-on-failure",
  screenshots: true,
  snapshots: true,
  sources: false,
  network: true,
  deviceLogs: true,
}
```

### `VideoMode`

```typescript
type VideoMode = "off" | "on" | "on-first-retry" | "on-all-retries" | "retain-on-failure" | "retain-on-first-failure" | "retain-on-failure-and-retries";
```

The mode set is identical to `TraceMode` and the semantics match exactly — `"on"` records every test, `"retain-on-failure"` records but discards passing-test videos, etc.

Note that `"retain-on-failure"` still pays the recording/encoding cost for every test and only discards the file afterwards. The retry-only modes (`"on-first-retry"`, `"on-all-retries"`) start no recorder at all on the first attempt, which avoids that cost entirely on healthy runs — but they require `retries >= 1` to ever produce a video (the runner warns at startup if `retries` is 0, and in [UI mode](ui-mode.md#each-test-runs-once), which never retries, whatever `retries` is). This mirrors Playwright's `on-first-retry` caveat.

### `VideoConfig`

```typescript
interface VideoConfig {
  mode: VideoMode;             // Recording mode (default: "off")
  size?: { width: number; height: number }; // Output resolution. Honoured on
                               // Android only (passed as
                               // `screenrecord --size WxH`); iOS records at
                               // native resolution and emits a one-time
                               // warning when `size` is set.
}
```

Recordings land in `<outputDir>/videos/` as MP4 files and are surfaced as
`TestResult.videoPath`. The HTML reporter embeds them inline. Implementation:
Android uses `adb shell screenrecord` (3-min hard cap per recording, accepted
in v1); iOS Simulator uses `xcrun simctl io recordVideo`; iOS physical
devices use `ffmpeg -f avfoundation` and require `ffmpeg` on `PATH`. See the
full reference at [api-reference.md#video-recording](./api-reference.md#video-recording).

## Output of earlier runs

As in Playwright, `tapsmith test` starts by removing the output of earlier runs from `outputDir`, before any device
starts: their traces, failure screenshots and videos, and JSON or JUnit reports written there. The
[HTML reporter](api-reference.md#built-in-reporters) replaces its report when it writes a new one.

Unlike Playwright, the folder itself is not emptied. Tapsmith records each file it writes there (in
`<outputDir>/.tapsmith-output/`), and removes only those, and only while they are unchanged. These always stay:

- files you put there, such as an [`appState` archive](writing-tests.md), logs, or screenshots a test saved itself;
- output of a run that is still going, such as another `tapsmith test` or a UI-mode session in the same project;
- `.last-run.json`, the record of failed tests that [`--last-failed`](api-reference.md#tapsmith-test---last-failed) reads;
- output written by a version of Tapsmith that kept no record. Delete the folder once after upgrading, if you want it gone.

UI mode and watch mode remove earlier output once, when the session starts, and keep everything from then on. An MCP
server does so with its first `tapsmith_run_tests`. `merge-reports`, `show-report` and
`verify` remove nothing from `outputDir`.

To keep the output of two runs made one after the other, say Android and then iOS in one CI job, give each its own
`outputDir`:

```typescript
outputDir: process.env.TEST_OUTPUT_DIR ?? "tapsmith-results",
```

## Example Configurations

### Minimal (Android)

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  apk: "./app-debug.apk",
  package: "com.example.myapp",
});
```

### Minimal (iOS)

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  platform: "ios",
  app: "./build/Build/Products/Debug-iphonesimulator/MyApp.app",
  package: "com.example.myapp",
  simulator: "iPhone 17",
});
```

`platform` and `simulator` are both required here: Tapsmith infers neither. See
[Build the app under test](getting-started.md#build-the-app-under-test) for where
the `.app` comes from.

### Custom Timeout

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  apk: "./app-debug.apk",
  timeout: 15_000, // 15 seconds instead of 30
});
```

### Auto-Launch The App

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  apk: "./app-release.apk",
  package: "com.example.myapp",
});
```

If your app has an unusual launcher setup, you can also provide `activity`, but
most apps do not need it: Tapsmith starts the app's launcher activity, and when a
debug build has a second one (LeakCanary adds a "Leaks" launcher icon) it picks the
app's own. Set `activity` when Tapsmith picks the wrong one, or when a launch fails
with "couldn't resolve the launcher activity". Tapsmith then starts it on every
launch, including app resets and `restartApp()`:

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  apk: "./app-release.apk",
  package: "com.example.myapp",
  activity: ".MainActivity", // Optional
});
```

### Testing Expo / React Native Dev Builds

Tapsmith launches the app under test by its package name / bundle identifier, and
the install step (`apk` / `app`) is optional. That means you can drive an **Expo
development build** — a debug build with the `expo-dev-client` runtime that
connects to a Metro dev server — exactly like a release build. The launch path
(`monkey` / `am start` on Android, `simctl launch` on iOS) does not care whether
the binary is debug, release, or a dev client.

The cleanest setup is to **omit `apk`/`app`** and point Tapsmith at `package`
only. Tapsmith detects that the app is already installed and skips installation,
launching the existing dev build, which reconnects to Metro on its own:

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  // No `apk` / `app` — the dev build is already installed.
  platform: "android", // required when there's no apk/app to infer it from
  package: "com.example.myapp",
});
```

Workflow:

1. Build and install the dev client once. With EAS:
   `eas build --profile development --platform android` then `adb install <build>.apk`.
   Or let Expo install it for you: `npx expo run:android` / `npx expo run:ios`.
2. Start Metro: `npx expo start --dev-client`. On an Android emulator, make Metro
   reachable from the device with `adb reverse tcp:8081 tcp:8081` (`expo start`
   usually sets this up for you).
3. Run Tapsmith pointing at `package` only. It launches the installed dev build,
   which connects back to Metro.

#### Skipping the Expo dev launcher and dev menu

A bare dev client opens cold to the **dev launcher** (the "Development servers"
list) rather than your app, and can surface the **dev menu** overlay at launch.
Neither is something you want a test run to land on. These are two separate
screens, controlled independently.

The cleanest fix is build-time, via the `expo-dev-client` config plugin in your
`app.json` / `app.config.js`. It bakes the behaviour into the build, so there is
no per-test setup to maintain:

```json
{
  "expo": {
    "plugins": [
      ["expo-dev-client", {
        "launchMode": "most-recent",
        "defaultLaunchURL": "http://localhost:8081",
        "showMenuAtLaunch": false
      }]
    ]
  }
}
```

- `launchMode: "most-recent"` (with `defaultLaunchURL`) launches straight into the
  dev server and skips the server-selection launcher screen.
- `showMenuAtLaunch: false` stops the dev menu overlay from appearing at launch.
  `false` is the default, but setting it explicitly keeps the intent clear.

Rebuild the dev client after changing the plugin config. This is preferred over a
runtime hook because it is set once per build rather than repeated in test setup.

If you can't rebuild (or want a one-off), open the dev-client deep link at runtime
instead — the same link the `npx expo start --dev-client` QR code encodes — in a
`beforeAll` hook:

```typescript
test.beforeAll(async ({ device }) => {
  // <scheme> is your app's URL scheme; the url is the Metro bundler address.
  // On an Android emulator, use http://localhost:8081 (with `adb reverse`);
  // on a physical device, use your machine's LAN IP, e.g. http://192.168.1.20:8081.
  await device.openDeepLink(
    "myapp://expo-development-client/?url=http://localhost:8081",
  );
});
```

The in-app dev menu is otherwise only triggered manually (shake / Cmd-D), so it
won't interfere with a run.

Notes and caveats:

- **`platform` is required** when you omit `apk`/`app`, since Tapsmith normally
  infers the platform from those fields.
- **Don't use the `apk`/`app` install field for a raw dev client on a fresh or
  CI device.** A dev-client binary is inert until it can reach Metro, so
  installing it on a clean emulator without a reachable Metro server won't give
  you a runnable app. For a self-contained artifact that installs and runs like a
  release build, use an Expo **preview** build
  (`eas build --profile preview`), which bundles the JS — then the normal
  `apk`/`app` config works directly.
- This path works by virtue of the launch-by-id design; it isn't a separately
  tested Expo integration.

### CI Configuration (Android)

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  apk: "./app/build/outputs/apk/debug/app-debug.apk",
  timeout: 60_000, // Longer timeout for slower CI emulators
  retries: 2, // Retry failed tests up to 2 times
  reducedMotion: "reduce", // Turn the emulator's animations off for the run
  screenshot: "always", // Capture screenshots for every test
  outputDir: "test-artifacts", // CI-friendly output directory
  reporter: ["junit", { outputFile: "tapsmith-junit.xml" }],
});
```

### CI Configuration (iOS)

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  platform: "ios",
  app: "./build/MyApp.app",
  package: "com.example.myapp",
  simulator: "iPhone 17",
  timeout: 60_000,
  retries: 2,
  screenshot: "always",
  outputDir: "test-artifacts",
  reporter: ["junit", { outputFile: "tapsmith-junit.xml" }],
});
```

### Custom Test Patterns

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  apk: "./app-debug.apk",
  testMatch: [
    "e2e/**/*.test.ts",
    "integration/**/*.spec.ts",
  ],
});
```

### Parallel Emulator Configuration

This is the recommended setup for parallel local or CI runs when you want Tapsmith
to manage emulator instances for you:

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  apk: "./app-release.apk",
  package: "com.example.myapp",
  workers: 4,
  launchEmulators: true,
  avd: "Pixel_9_API_35",
});
```

With this setup, Tapsmith will try to launch repeated read-only instances of the
same AVD for all workers.

Emulators Tapsmith launches keep running after the run, so the next run can reuse
them instead of booting again. At the start of a run, Tapsmith only stops an
unhealthy emulator that it can tell it launched: one whose command line has
Tapsmith's launch arguments (`-avd`, an explicit `-port` and `-read-only`). An
emulator you start from Android Studio, or from the command line without
`-read-only`, is left running, even if it is unhealthy or
sits on a port an earlier Tapsmith emulator used. An unhealthy one is skipped, and
Tapsmith launches its own emulator on a free port. Tapsmith also leaves its own
emulators running when `adb devices` can't list them reliably (adb isn't on
`PATH`, the command fails or times out, or its answer changes between two looks
while adb restarts), and when another Tapsmith session is using the emulator.

If you want the opposite behavior, set `deviceStrategy: "prefer-connected"` to
let Tapsmith reuse unrelated healthy connected devices first even when `avd` is
configured.

On CI there is one exception: when `avd` is set without `deviceStrategy`, the AVD
is not on the CI machine, and a device is connected (an emulator the workflow
booted, as `android-emulator-runner` does), Tapsmith uses the connected devices,
boots nothing, and prints a note saying so. With an explicit
`deviceStrategy: "prefer-connected"` it does the same without the note: it never
tries to boot an AVD the CI machine lacks to fill more workers. This is what lets a config written
by `tapsmith init` on your machine run in the [CI workflows](ci-setup.md). Locally
a missing AVD is still an error, since a connected device may be someone else's.

### How Tapsmith launches emulators

Tapsmith starts the `emulator` binary from your Android SDK: `$ANDROID_HOME/emulator`,
then `$ANDROID_SDK_ROOT/emulator`, then the default SDK location (`~/Library/Android/sdk`
on macOS, `~/Android/Sdk` on Linux, `%LOCALAPPDATA%\Android\Sdk` on Windows), then
`PATH`. If it is not in any of them, the run stops at once and names the places it
looked. Install **Android Emulator** from Android Studio's SDK Manager (SDK Tools tab),
or set `ANDROID_HOME`.

Every emulator is launched `-read-only`, so several can run from one AVD and nothing is
written back to it. On a machine with a display, the emulator opens a **window**, uses the
AVD's own GPU setting (the host GPU by default), and quick-boots from the AVD's saved snapshot (the one Android Studio saves when
you close it), without saving anything back. With `--workers N`, each worker's emulator
opens its own window.

In CI (`CI` set, or a CI system such as Jenkins or Azure Pipelines), over SSH, and on Linux with no display, it runs **headless** instead: no
window, a software GPU and a cold boot. You can choose that locally too:

```typescript
export default defineConfig({
  avd: "Pixel_9_API_35",
  emulatorLaunchOptions: { headless: true },
});
```

A headless launch is several times slower. On an M1 Max it took about 38 s from launch
to a healthy device, against about 10 s with a window. A headless emulator cannot load the
snapshot Android Studio saved, because that snapshot was taken with the windowed
renderer, so it cold-boots every time. `headless: false` never forces a window where
there is nothing to show it on: Tapsmith launches headless and warns.

`args` adds arguments after Tapsmith's own, for example
`emulatorLaunchOptions: { args: ["-memory", "4096"] }`. Arguments that would change the
AVD, the console port or read-only mode (`-avd`, `@name`, `-port`, `-ports`,
`-read-only`) are refused there, because Tapsmith sets those itself. `-no-window` in
`args` counts as `headless: true`.

These options apply when Tapsmith launches an emulator. An emulator left running by an
earlier run is reused as it was launched. When it is headless and this run would open a
window (or the other way round), the run says so. To relaunch it with the current
options, stop it with `adb -s <serial> emu kill` and run again.

The emulator's output goes to a log file of its own in the system temp directory, named
`tapsmith-emulator-<port>-<pid>-<n>.log` after its console port, the Tapsmith process and
the launch. If the emulator exits while it is booting, the run reports why straight away,
instead of waiting for the boot timeout. The most common case is an AVD that is already
open writable, from Android Studio for example: the emulator will not start a read-only
instance beside it, so close that emulator or point `avd` at another AVD. If it is still
running but has not booted by the timeout, the run quotes the last lines of that log and
gives its path, then stops the emulator (SIGTERM, then SIGKILL). An emulator that will not
exit even then stays in Tapsmith's record of the emulators it launched, so it is never left
running untracked.

Tapsmith launches every emulator with `-crash-report-mode never` and `-no-metrics`, so the
emulator never waits on a crash-report or metrics prompt that nobody will answer.

On macOS, App Nap slows a windowed emulator down once its window is hidden, or once the
display sleeps while you are away. A slowed emulator stops answering, and the run fails
with adb timeouts. So before it launches a windowed emulator, Tapsmith turns App Nap off
for the emulator. It sets the standard `NSAppSleepDisabled` setting for each of the
emulator's windowed `qemu-system-*` programs (on Apple silicon, `qemu-system-aarch64` and
`qemu-system-armel`), says so the first time, and gives the commands that undo it:

```bash
defaults delete qemu-system-aarch64 NSAppSleepDisabled
defaults delete qemu-system-armel NSAppSleepDisabled
```

The setting also covers emulators you start yourself, and the emulator reads it only at
launch. If you have set it to false, Tapsmith leaves it alone and warns at each windowed
launch. A windowed emulator that an older Tapsmith version launched still has App Nap on.
When a run reuses one, it says so, and gives the command to stop the emulator so the next
run relaunches it. Headless emulators have no window, so App Nap never slows them down.

When Tapsmith launches an emulator, and again at the end of the run, it says that the
emulator stays running for the next run and gives the command to stop it, such as
`adb -s emulator-5554 emu kill`.

### Explicit Device Override

If you need to reproduce an issue on one known device, set `device` or use the
`--device` CLI flag:

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  apk: "./app-debug.apk",
  device: "emulator-5554",
});
```

The CLI flag takes precedence over the config file:

```bash
# Overrides the device from config
npx tapsmith test --device R5CR10XXXXX
```

The flag wins over every device pin the config declares: root `device`, a project's `use.device`, and the primary member's `device` of a `devices` group (the other members keep theirs). In a config spanning Android and iOS it replaces only the pins of projects on the serial's own platform. On Android, a serial adb does not list fails the run with a "not connected" error naming the serial; on iOS, a UDID that no simulator or device on this Mac knows is refused (when the Mac's simulator and device listings both answer) up front, also naming it. Either way the run never falls back to the config's device. A serial whose platform no project to run targets (an iOS UDID with an Android-only selection, or the reverse) is refused too, instead of being ignored.

A pinned device hosts one worker, so `device` (or `--device`) caps its run to
a single worker in every mode, and `--device` with a `--workers N` the run
cannot use (any N > 1 when every project runs on that device's platform and
there is more than one file to spread) is refused. In a config spanning Android and iOS, the pin applies only to the
projects of its own platform. For multi-worker runs, set `avd` (with `launchEmulators`, which it turns on) instead of `device`.

### Custom Daemon Address

If you are running the Tapsmith daemon on a different host or port:

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  apk: "./app-debug.apk",
  daemonAddress: "192.168.1.100:50051",
});
```

A daemon shuts down, stopping the iOS agents it started, when the process
that launched it exits. That keeps a killed test run from leaving a daemon and
its agents behind. If you start `tapsmith-core` yourself and want it to keep
running after the shell or CI step that started it ends, pass
`--outlive-parent` (and stop it with `kill` when you are done):

```bash
nohup tapsmith-core --port 50051 --outlive-parent &
```

### Custom Agent APK Paths

If you build the Tapsmith agent artifacts outside the default location, point Tapsmith
at them explicitly:

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  apk: "./app-debug.apk",
  agentApk: "../agent/app/build/outputs/apk/debug/app-debug.apk",
  agentTestApk: "../agent/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk",
});
```

### Projects with Per-Device Targeting

Mirroring Playwright's `projects` concept, you can define named groups of test
files that each target their own device. This is the canonical way to run the
same suite against Android and iOS in a single `tapsmith test` invocation.

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  // Top-level fields are inherited by every project as defaults.
  package: "com.example.app",
  timeout: 30_000,

  projects: [
    {
      name: "Pixel 6",
      use: {
        platform: "android",
        avd: "Pixel_6_API_34",
        apk: "./android/app-debug.apk",
        launchEmulators: true,
      },
    },
    {
      name: "iPhone 16",
      use: {
        platform: "ios",
        simulator: "iPhone 16",
        app: "./ios/MyApp.app",
      },
    },
  ],
});
```

Each project provisions its own device, daemon, and agent. There are two ways
to control parallelism:

**Global budget** (Playwright-style): the top-level `workers` field is split
across projects proportionally to file count, with at least 1 per device target
(projects with the same device settings share their workers).

```typescript
export default defineConfig({
  workers: 4,
  projects: [
    { name: "Pixel 6", use: { /* ... */ } },
    { name: "iPhone 16", use: { /* ... */ } },
  ],
});
```

**Explicit per-project workers** (recommended for multi-device configs):
each project sets its own `workers` count. While the global `workers` is
unset, these are **additive** — they do not consume from a global budget —
so you can mix explicit and unset projects in the same config. When the
global `workers` is set (in the config or with `--workers`), the total is
fitted to it, though every device target with tests keeps at least one worker.

```typescript
export default defineConfig({
  projects: [
    { name: "Pixel 6",   workers: 2, use: { /* ... */ } },
    { name: "iPhone 16", workers: 1, use: { /* ... */ } },
  ],
});
```

With `tapsmith test`, the Android project runs on 2 devices and the iOS project
runs on 1 — concurrently. The total worker count (3) is computed automatically.

Every device target with tests gets at least one worker, whatever the
budget, so an Android project and an iOS project run on two workers at once
even with `workers: 1`. To run one platform at a time, select its project
with `--project`. [Parallel Execution and Sharding](parallel-and-sharding.md#per-project-workers)
has the full allocation rules.

The same configuration also works with `--ui` and `--watch`. UI mode shows
each project's tests grouped under its name, and routes file execution to
the matching device. Watch mode re-runs only the affected project's files
on its own device when you edit a test.

Inside a project, the `use` field accepts the same device-shaping fields
as the top-level config (`platform`, `avd`, `simulator`, `app`, `apk`,
`package`, `iosXctestrun`, `launchEmulators`, etc.) plus the existing
`timeout`, `screenshot`, `retries`, `trace`, `video`, `appReset`,
`appResetScope`, and `appState` overrides.

> **Note:** A single project must not mix Android (`avd`/`apk`) and iOS
> (`simulator`/`app`) fields. Tapsmith validates this at startup.

### Multi-Device Tests (Device Groups)

A project can declare that every one of its tests drives several devices at
once — the mobile analogue of Playwright's multi-context tests:

```typescript
export default defineConfig({
  package: "com.example.chat",
  projects: [
    {
      name: "chat",
      testMatch: ["**/multi-user/**"],
      use: {
        platform: "android",
        avd: "Pixel_9_API_35",
        devices: [{ name: "alice" }, { name: "bob" }],
      },
    },
  ],
});
```

Tests receive the group as the `devices` fixture (`device` is `devices[0]`).
Each member gets its own daemon, agent, app install and app reset; a member
can be pinned with `device: "<serial>"`. See [Multi-device tests](./multi-device.md).

### Sharded Runs

Use sharding when you want to split a suite across multiple CI jobs:

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  apk: "./app-debug.apk",
  shard: { current: 1, total: 4 },
});
```

In practice, most users set this via the CLI instead:

```bash
npx tapsmith test --shard=1/4
```

### Warm App Reset

The fastest reset is one the app performs itself. React Native / Expo apps get it by wrapping their root navigator in `@tapsmith/react-native`'s `<TapsmithTestHooks>` once — Tapsmith detects the hooks automatically and `appReset: 'auto'` becomes `warm · per file` — the same isolation as before, without relaunching the app. A warm reset takes about a second, or 2–3 s for a Debug build on an Android emulator; clear + relaunch takes 7–13 s on an iOS simulator and 1–3 s on an Android emulator (see [Test isolation](writing-tests.md#test-isolation)). Scopes that need per-test isolation opt in with `appResetScope: 'test'`; see the [Warm app reset guide](warm-reset.md).

Apps without the module can expose a deep link that resets state (much faster than a full clear + relaunch). `appReset: 'auto'` then resolves to `warm · per file`:

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  apk: "./app-debug.apk",
  package: "com.example.myapp",
  resetAppDeepLink: "myapp://reset",
  resetAppWaitMs: 1000, // Wait 1s after the deep link for the reset to complete
});
```

Tapsmith navigates the deep link instead of clearing app data and relaunching. The deep link handler should clear app state and land on whatever screen your tests expect to start from. Keep this handler out of production builds, for example behind a test-only build flavor or equivalent guard. The reset appears in the trace as a `resetApp` step in the **APP RESET** section preceding **BEFORE ALL** (or **BEFORE EACH** with `appResetScope: 'test'`); if the deep link fails, Tapsmith falls back to a full clear and records why.

The reset is delivered to the running app (warm). On iOS simulators the daemon bounds the warm window: every `appResetColdEvery` resets (default 10), on a retry attempt, or after two warm resets in a row fail to verify, the next reset cold-relaunches the app with the URL instead — and the trace says so (`cold relaunch: warm-window bound reached (10 resets)`). Android, a physical iPhone and an Expo development build (`expo-dev-client`) cannot take a link cold: there a retry is delivered warm, and the periodic and verification-failure triggers relaunch the app another way (a declared warm policy clears it, `device.resetApp()` restarts it; see [warm reset](warm-reset.md#bounding-the-warm-window-on-ios-simulators)). Deep links opened *inside* a test with `device.openDeepLink()` are always delivered warm when possible.

### API Request Fixture

Configure defaults for the `request` fixture used in tests:

```typescript
import { defineConfig } from "tapsmith";

export default defineConfig({
  apk: "./app-debug.apk",
  baseURL: "https://api.example.com",
  extraHTTPHeaders: {
    Authorization: "Bearer my-ci-token",
    "X-Test-Run": "true",
  },
});
```

With `baseURL` set, relative paths in `request.get("/users")` resolve to `https://api.example.com/users`. Per-request headers override `extraHTTPHeaders` when names collide.

## Config File Resolution

Tapsmith searches for configuration files in this order:

1. `tapsmith.config.ts`
2. `tapsmith.config.js`
3. `tapsmith.config.mjs`

Tapsmith loads the first file that exists. If that file cannot be loaded, the command stops with
the error; it does not try the next candidate. Tapsmith uses the default values for all options
only when no config file exists (`tapsmith test` refuses to run without one).

`.ts` config files need no TypeScript loader in your environment: Tapsmith imports them natively
when Node can, and otherwise through its bundled `tsx`.
