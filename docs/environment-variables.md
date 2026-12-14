# Environment Variables

Reference for all environment variables recognized by Tapsmith.

Most users will never need to set any of these. They are primarily useful for debugging, CI customization, and advanced setups where the defaults do not apply.

## Daemon and Binary

| Variable | Description |
|---|---|
| `TAPSMITH_DAEMON_BIN` | Override the path to the `tapsmith-core` daemon binary. Checked before auto-resolution from npm packages, monorepo builds, and PATH. |
| `TAPSMITH_DAEMON_LOG` | Path to a file for daemon stdout/stderr. When set, the CLI redirects the spawned daemon's output to this file. `tapsmith mcp-server` appends its daemons' output here too, instead of to its default `~/.tapsmith/daemons/mcp-daemon-<project-hash>.log`. Useful for debugging daemon-side behavior (MITM proxy, agent startup, etc.). |
| `TAPSMITH_REUSE_DAEMON` | When set (any truthy value), the CLI connects to an existing daemon without killing it. Used internally by the MCP server's `tapsmith_run_tests` tool to avoid destroying a daemon owned by UI mode. |
| `TAPSMITH_AGENT_READ_HEADROOM_MS` | Milliseconds the daemon waits for an on-device agent to answer a command, *on top of* the caller's timeout (default `5000`). This is effectively the ceiling on a single UIAutomator hierarchy dump, which the agent runs uninterruptibly regardless of the caller timeout. Raise it on slow/CPU-starved CI emulators where a dump can exceed 5s and surface as `Agent command timed out`; do not lower it, as that turns a slow-but-completing dump into a hard timeout. |
| `TAPSMITH_FORCE_AGENT_INSTALL` | When set to a truthy value (anything but empty, `0`, `false`, `no` or `off`), the daemon reinstalls the Android agent APKs on every agent start. By default it skips an agent APK whose installed copy matches the configured one (compared by content hash) and installs it otherwise, including when the device can't report the installed copy's hash, so a rebuilt agent is still deployed automatically; use this if an installed agent is suspected to be broken in a way its bytes don't show. Read by the daemon from the environment it was started with, so set it in the environment the CLI, UI mode or the MCP server starts from. A daemon that is already running (a UI-mode or MCP session's, which `tapsmith_run_tests` reuses) keeps its original setting: restart that session with the variable set. |

## Debugging

| Variable | Description |
|---|---|
| `TAPSMITH_DEBUG` | Extra diagnostics from the TypeScript SDK. Set to `1`: the CLI then prints the full stack of an error that stops a run, `expect.poll()` logs each failed try, and a blocking Android system dialog is logged with the screen's hierarchy. `DEBUG` set to any value also turns on the stacks. |
| `RUST_LOG` | Control Rust daemon log verbosity (default `tapsmith_core=info,tonic=warn`). Examples: `RUST_LOG=info`, `RUST_LOG=tapsmith_core=debug`. The daemon's log is not shown in the terminal: read it with `TAPSMITH_DAEMON_LOG`, or in a trace recorded with `daemonLogs: true`. Useful for diagnosing MITM proxy issues, agent startup failures, and device communication problems. |
| `TAPSMITH_CLAIMS_DIR` | Where device claims are kept (default `~/.tapsmith/claims`). Sessions only see each other's claims when they use the same directory. |

## Telemetry

See [Telemetry](telemetry.md) for exactly what is (and is not) collected.

| Variable | Description |
|---|---|
| `TAPSMITH_TELEMETRY` | Set to `0` (or `false`, `no`, `off`) to disable anonymous usage telemetry for this process and every worker it forks. Equivalent to `telemetry: false` in the config, without editing a shared config. Cannot re-enable telemetry a config has switched off. |
| `DO_NOT_TRACK` | The cross-tool convention ([consoledonottrack.com](https://consoledonottrack.com)). Any value other than `0`, `false`, `no`, or `off` disables telemetry, as `TAPSMITH_TELEMETRY=0` does. |
| `TAPSMITH_TELEMETRY_ENDPOINT` | Send telemetry events to this URL instead of PostHog's EU capture endpoint — for organisations that want their own copy, must route through a proxy, or run a self-hosted PostHog. The payload is a standard PostHog capture envelope. Must be HTTPS (or plain HTTP only to a loopback host such as `localhost`); a cleartext remote endpoint is refused and telemetry is disabled for that process rather than sent in the clear, and redirects are never followed. |
| `TAPSMITH_TELEMETRY_DEBUG` | Dry run: set to `1` to print every event that would be sent to stderr, prefixed `[telemetry]`, and send nothing. The way to see exactly what leaves your machine. |

## iOS

| Variable | Description |
|---|---|
| `TAPSMITH_IOS_XCTESTRUN` | Path to the iOS agent `.xctestrun` file, used when the config does not set [`iosXctestrun`](configuration.md#all-options). A path to nothing stops the run before the agent starts. |
| `TAPSMITH_IOS_AGENT_LAUNCH` | How the daemon starts the iOS agent on a simulator. Unset, empty or `direct` (in any case), it launches the agent's prebuilt runner directly, which starts about 2 s sooner than xcodebuild, and falls back to `xcodebuild test-without-building` when that cannot be done, or when the runner stalls or exits while the start's 150 s window still has time for it. `xcodebuild`, or any other value, always uses xcodebuild. Physical devices always use xcodebuild. Read by the daemon, so set it in the environment the CLI or UI mode starts from. |
| `TAPSMITH_NO_KEYCHAIN_STATE` | Set to `1` to leave the iOS simulator's keychain alone: `clearAppData()` and app resets do not wipe it, and `saveAppState()`/`restoreAppState()` do not capture or swap it. Read by the daemon, so set it in the environment the CLI or UI mode starts from. |

## iOS Network Capture

| Variable | Description |
|---|---|
| `TAPSMITH_REDIRECTOR_APP` | Override the path to the mitmproxy Redirector app binary. Default search order: (1) this env var, (2) `/Applications/Mitmproxy Redirector.app/Contents/MacOS/Mitmproxy Redirector`, (3) `~/.tapsmith/redirector/` (auto-extracted from brew cask). |
| `TAPSMITH_IOS_SYSTEM_PROXY_FALLBACK` | Whether an iOS simulator whose Network Extension redirector fails may fall back to the host-wide macOS system proxy, which records every app on the Mac. `1`/`true`/`on`/`yes` always allows it, `0`/`false`/`off`/`no` never does; unset, it is allowed only when `CI` is set. Read by the daemon, so set it in the environment the CLI or UI mode starts from. See [When the Network Extension is unavailable](ios-network-capture.md#when-the-network-extension-is-unavailable). |

## CI and Reporters

| Variable | Description |
|---|---|
| `CI` | When set (and not `"false"`), Tapsmith skips the Android device-health preflight and disables interactive progress output. It also lets the daemon use the host-wide iOS system-proxy capture fallback (for the daemon, `0` and any casing of `false` also count as unset; override with `TAPSMITH_IOS_SYSTEM_PROXY_FALLBACK`). It also makes Tapsmith launch emulators headless, wait up to 5 minutes (instead of 2) for an iOS simulator to boot, skip the warning about an app build older than its source, and keep the HTML reporter from opening a browser. Most CI providers set this automatically. Reporter selection is no longer affected — `list` is the default everywhere; set `reporter: 'dot'` explicitly for compact CI output. |
| `GITHUB_ACTIONS` | When set (GitHub Actions sets it automatically), Tapsmith auto-adds the `github` reporter for inline annotations on test failures. |
| `TAPSMITH_JSON_OUTPUT_FILE` | Where the `json` reporter writes its report. Takes precedence over the reporter's `outputFile` option. |
| `GITHUB_STEP_SUMMARY` | Path to the GitHub Actions step summary file. The GitHub reporter writes a Markdown summary table when this is set. |

## Coding-agent plugin

| Variable | Description |
|---|---|
| `TAPSMITH_MCP_PREFER_UI` | `1` makes `tapsmith mcp-server` work in the project's running UI-mode session when there is one, and headless otherwise, as its `--prefer-ui` flag does ([One server that follows UI mode](mcp-server.md#one-server-that-follows-ui-mode)). The [coding-agent plugin](mcp-server.md#install-the-plugin) sets it. Set it to `0` in the environment you start the agent from to keep the plugin's server headless. |
| `TAPSMITH_PROJECT_DIR` | The folder whose Tapsmith the [coding-agent plugin](mcp-server.md#install-the-plugin) starts as its MCP server, when the agent's own project folder is not it (several Tapsmith projects below it, say). Read by the plugin's server command, so set it in the environment you start the agent from. Codex does not pass it on to MCP servers: in Codex, start the agent from that folder instead. |

## Android

| Variable | Description |
|---|---|
| `ANDROID_HOME` | Path to the Android SDK. Used to find `adb` (when it is not on `PATH`), `emulator`, and `avdmanager` binaries. Falls back to `ANDROID_SDK_ROOT`, and for `adb` and `emulator` then to Android Studio's default SDK location (`~/Library/Android/sdk` on macOS, `~/Android/Sdk` on Linux, `%LOCALAPPDATA%\Android\Sdk` on Windows). |
| `ANDROID_SDK_ROOT` | Alternate path to the Android SDK (deprecated by Google in favor of `ANDROID_HOME`, but still supported as a fallback). |
| `JAVA_HOME` | The JDK `tapsmith create-avd` runs the SDK's `sdkmanager` and `avdmanager` with. When it is unset and `java` is not on `PATH`, Tapsmith uses Android Studio's bundled JDK. |

## Internal (Set by Tapsmith)

These are set by Tapsmith internally and generally should not be modified by users.

| Variable | Description |
|---|---|
| `TAPSMITH_WORKER_ID` | Set by the CLI in parallel and watch mode. Identifies the current worker process. |
| `TAPSMITH_DEVICE_SESSION` | Set once by the CLI or MCP server at startup and inherited by every forked worker: the session that claims devices (see [Several sessions on one machine](parallel-and-sharding.md#several-sessions-on-one-machine)). Every process of one invocation claims as that session. Not intended to be set by hand. |
| `TAPSMITH_TELEMETRY_SESSION` | Set once by the CLI or MCP server at startup and inherited by every forked worker, so all of one invocation's telemetry events share a `session_id`. Not intended to be set by hand. |
| `TAPSMITH_DAEMON_ADDRESS` | Comma-separated daemon addresses. Used internally by MCP server mode. |
| `TAPSMITH_DAEMON_INSTANCE` | Set to a fresh value on each `tapsmith-core` a session starts. The daemon reports it back, so the session uses the daemon it started and never another one answering on the same port. Not intended to be set by hand. |
| `TAPSMITH_UI_DEV_URL` | Development server URL for UI mode's frontend. Internal use only. |

## Examples

### Debugging a daemon issue

```bash
RUST_LOG=tapsmith_core=debug TAPSMITH_DAEMON_LOG=daemon.log npx tapsmith test
# Then inspect daemon.log for MITM proxy, agent startup, and device communication logs
```

### Running in CI with a custom daemon binary

```bash
TAPSMITH_DAEMON_BIN=/usr/local/bin/tapsmith-core npx tapsmith test
```

### Verbose SDK debug output

```bash
TAPSMITH_DEBUG=1 npx tapsmith test tests/flaky.tapsmith.ts
```

### Tolerating a slow CI emulator

```bash
# Give a hierarchy dump up to 10s before the daemon declares a command timed out
TAPSMITH_AGENT_READ_HEADROOM_MS=10000 npx tapsmith test
```
