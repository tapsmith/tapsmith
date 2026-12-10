# MCP Server

Tapsmith includes a built-in [MCP](https://modelcontextprotocol.io/) server that lets AI coding agents run tests, interact with devices, and inspect results through a standardized tool interface. Both modes expose the same **18 tools** for device interaction, test execution, result browsing, watch mode, and session info.

## Quick start: UI mode and the plugin

1. Once: install the Tapsmith plugin in your coding agent ([below](#install-the-plugin)).
2. Whenever you want to watch the agent work: start UI mode in your project, `npx tapsmith test --ui`. Before or after the agent starts, either way works.
3. Ask the agent to write or fix a test. While UI mode is running it works in the UI session you have open: its test runs and device actions show in the UI as they happen, on the device the session is mirroring. With no UI session running, it works [headless](#stdio-mode) on a device of its own.

There is no URL to copy and nothing to register. The agent moves to a UI session you start later from its next tool call, with no restart ([how it follows UI mode](#one-server-that-follows-ui-mode)).

## Install the plugin

The Tapsmith plugin for Claude Code, Codex and Cursor does two things:

- registers one MCP server, `tapsmith`, started from the Tapsmith installed in your project, never a global or `npx`-cached copy. It works in the project's running UI-mode session when there is one, and headless on a device of its own when there is not;
- adds a `tapsmith` skill that walks the agent through finding locators, screen objects, running one test and reading a failed test's trace, and points it at the docs that ship with the installed version, in `node_modules/tapsmith/docs/`.

The plugin's server runs the project's copy of Tapsmith (`npm install -D tapsmith`). Installing the plugin first is fine, and is the usual order when the agent sets Tapsmith up itself: until Tapsmith is installed, the server has one tool, `tapsmith_setup_status`, and it and every call say Tapsmith is not installed yet and how to install it. It checks again every second and on every call, and starts the project's Tapsmith as soon as it finds it, with no restart. Agents that re-read a server's tools when it says they changed then list the `tapsmith_*` tools straight away; if yours still shows only `tapsmith_setup_status`, reconnect the server (`/mcp` in Claude Code) or start a new session. Codex reads a server's tools only when the session starts, so in Codex start a new session after installing Tapsmith. `tapsmith init` lists the plugin install for each coding agent it finds in the project.

Claude Code:

```bash
claude plugin marketplace add tapsmith/tapsmith
claude plugin install tapsmith@tapsmith
```

In a session, the same is `/plugin marketplace add tapsmith/tapsmith`, then `/plugin install tapsmith@tapsmith`.

Codex:

```bash
codex plugin marketplace add tapsmith/tapsmith
codex plugin add tapsmith@tapsmith
```

Or add the marketplace, then pick **Tapsmith** in Codex's `/plugins` browser. Start a new session after installing.

Cursor installs plugins from its plugin marketplace rather than a command. A team admin can import this repository (`https://github.com/tapsmith/tapsmith`) as a team marketplace, and the team then installs **Tapsmith** from it. To try it on your own, copy the plugin folder into Cursor's local plugins and reload the window:

```bash
git clone --depth 1 https://github.com/tapsmith/tapsmith.git tapsmith-plugin-src
mkdir -p ~/.cursor/plugins/local
cp -R tapsmith-plugin-src/plugins/tapsmith ~/.cursor/plugins/local/tapsmith
```

**Which project the server runs in.** In Claude Code, the project the session was opened in (`CLAUDE_PROJECT_DIR`); in Cursor, the workspace's first folder (`WORKSPACE_FOLDER_PATHS`); in Codex, the directory Codex was started in. The server runs there, with the Tapsmith installed in that folder or the nearest folder above it (the `node_modules/tapsmith` that `import "tapsmith"` would find), so start the agent from the folder that holds your `tapsmith.config.ts`. When the tests live in a folder one level below with its own Tapsmith config and `node_modules` (an `e2e/` package in a monorepo), that folder is used, as long as there is only one. Otherwise start the agent from the test project's folder, or set `TAPSMITH_PROJECT_DIR` to it in the environment you start the agent from. Codex passes only a few environment variables on to MCP servers, and not this one, so in Codex start it from the folder. When it cannot start Tapsmith (none installed, several candidate projects, a folder that does not exist), the server stays up and says why in every tool call, as above.

If you registered `tapsmith-ui` or `tapsmith-headless` by hand before, remove those registrations (`claude mcp remove tapsmith-ui`, `codex mcp remove tapsmith-headless`, and so on), so the agent does not see every tool two or three times. Also remove one registered under the name `tapsmith` (`codex mcp remove tapsmith`): in Codex a server of that name in your own config replaces the plugin's.

The plugin's version follows Tapsmith's releases. `claude plugin marketplace update tapsmith` or `codex plugin marketplace upgrade tapsmith` fetches a newer one.

The server follows UI mode when the project's Tapsmith is a version that has `tapsmith mcp-server --prefer-ui`. With an older one the plugin still works, headless only.

### One server that follows UI mode

The plugin's server is `tapsmith mcp-server --prefer-ui`. It holds no session of its own: before each tool call it looks for a running `tapsmith test --ui` session of the same project and passes the call to it, or to a headless server it starts when there is none.

- **Which UI session.** One started in the folder the server runs in, or with a config file in that folder (so `npx tapsmith test --ui -c e2e/tapsmith.config.ts` from a repo root is found by an agent working in `e2e/`). With several, the one on the server's own `--config` file, else the one started last. UI sessions of other projects are never used.
- **A UI session started later** is used from the next call. The headless session is ended first, which stops its daemon and frees its device. If that headless session already holds the device the UI session wants, `tapsmith test --ui` asks it to hand over as it starts and waits up to 10 seconds; you will see a line saying so. Calls the agent makes while that UI session is still starting wait for it (up to 30 seconds) instead of starting a new headless session. (macOS and Linux. On Windows, restart the agent's MCP server to free the device.)
- **A headless test run still going** when the UI session starts keeps running, and keeps its device. Calls made meanwhile (`tapsmith_stop_tests`, `tapsmith_suite_status`) go to that run. The first call after it ends moves to the UI session. A UI session that needs that same device cannot start while the run has it: after its 10-second wait it reports the device as in use, so start UI mode again once the run has ended.
- **A UI session that ends** is noticed on the next call, which runs headless. If it ends while a call is running, that call fails with a message saying it may not have completed; the server does not send it again by itself.
- **Each mode has its own state.** Results, the suite board and watches do not carry over, and the first tool result after a switch says that one happened. `tapsmith_session_info` ends with a `## Mode` section naming the mode, and when headless says how to start a UI session to watch the agent work. So do headless errors about a missing or held device.

To use it without the plugin, register that command yourself:

```bash
claude mcp add tapsmith -- npx tapsmith mcp-server --prefer-ui
codex mcp add tapsmith -- npx tapsmith mcp-server --prefer-ui
```

## Modes

The server above chooses between two modes, and each can also be registered by hand, as this section shows: for an MCP client the plugin does not cover, to connect to a UI session of another project or machine, or to keep an agent headless whatever UI sessions are running. Register each under its own name, so an agent can have both and you can tell them apart: **`tapsmith-ui`** for the UI session's HTTP endpoint, and **`tapsmith-headless`** for the stdio server. Registering a single mode by hand, prefer `tapsmith-ui` while a UI session is running: the agent then works in the session you can see.

### HTTP mode

When running `tapsmith test --ui`, a Streamable HTTP MCP endpoint is hosted alongside the UI. The agent shares the same daemon, device, and test session as the UI — test runs appear in the UI with full progress tracking, and both the agent and user share mutual exclusion (only one run at a time).

Multiple agents can connect to the same UI session at once: each gets its own MCP session but they all drive the same device and report into the same activity feed (the MCP panel shows how many clients are attached). If an agent's connection drops mid-call, it can simply reconnect — the session stays alive without restarting `tapsmith test --ui`.

To connect, copy the MCP URL from the MCP panel in the UI into any MCP client that supports Streamable HTTP transport. Replace the example URL below with the URL shown in the UI.

Claude Code:

```bash
claude mcp add tapsmith-ui --transport http http://localhost:9274/mcp
```

Codex CLI:

```bash
codex mcp add tapsmith-ui --url http://localhost:9274/mcp
```

Generic MCP config:

```json
{
  "mcpServers": {
    "tapsmith-ui": {
      "url": "http://localhost:9274/mcp"
    }
  }
}
```

The MCP panel in the UI shows the connection status and a live activity feed of all tool calls.

### Stdio mode

Configure your MCP client to launch `tapsmith mcp-server` over stdio. You normally do not run this command directly; Codex, Claude Code, or another MCP client starts it as a subprocess when needed. The agent gets its own headless test session, daemon, and device, fully independent from any UI session — a headless server never attaches to the worker daemons of a running `tapsmith test --ui`, so what it drives does not change when that run starts, scales, or ends. It also stays off the **devices** that UI session is driving: they are skipped when a device is auto-picked, and a config that pins one of them fails with a message naming the UI session rather than starting a second agent on it. Test files and projects are discovered lazily on the first test-management tool call, and every later `tapsmith_list_tests`, `tapsmith_run_tests`, `tapsmith_suite_status` or `tapsmith_session_info` call first picks up test files written, edited or deleted since — so a test the agent has just written can be run straight away. Changes to the config itself (`testMatch`, projects) take effect when the server restarts.

A multi-platform config gets one device and agent **per platform**, taken from
each project's own settings, and runs are routed to the device matching the
project's platform. `tapsmith_session_info` lists them. A platform that cannot
be provisioned — no emulator running, say — does not stop the session: it is
reported there, and a run targeting it fails with that reason while the other
platform keeps working.

Codex CLI:

```bash
codex mcp add tapsmith-headless -- npx tapsmith mcp-server
```

Claude Code:

```bash
claude mcp add tapsmith-headless -- npx tapsmith mcp-server
```

Generic MCP stdio config:

```json
{
  "mcpServers": {
    "tapsmith-headless": {
      "command": "npx",
      "args": ["tapsmith", "mcp-server"]
    }
  }
}
```

To use a non-default Tapsmith config, include the config flag in the command your MCP client launches:

```bash
codex mcp add tapsmith-headless-ios -- npx tapsmith mcp-server --config tapsmith.config.ios.mjs
claude mcp add tapsmith-headless-ios -- npx tapsmith mcp-server --config tapsmith.config.ios.mjs
```

If a UI server is already running when it starts, the plain stdio server stays headless and says so on stderr, pointing at the plugin or `--prefer-ui` to follow the UI session, and at the session's HTTP endpoint. Use HTTP mode when you want the agent and browser UI to share one visible session; use stdio when you want a standalone agent-owned session. With `--prefer-ui` the server makes that choice itself, call by call: see [One server that follows UI mode](#one-server-that-follows-ui-mode).

The session ends when the client closes the server's stdin or sends it SIGINT, SIGTERM or SIGHUP. Either way the server stops any run in progress, stops the daemon it started (and so that daemon's device agent) unless another MCP session in the project is still using it, and exits 0.

The daemon's output goes to `~/.tapsmith/daemons/mcp-daemon-<project-hash>.log` (one file per project directory; when a daemon starts and the file is over 5 MB, it is first moved to `.1`), or to the file named by [`TAPSMITH_DAEMON_LOG`](environment-variables.md). The server's own stderr names the file when it starts a daemon. When one fails to start, the tool's error says why: how the daemon ended, its last lines from this file, and the file's path.

## Tool Reference

### Choosing a device

Every device tool takes an optional `device` and `project`. You rarely need
either:

- **One platform** — including a `workers: 2` UI session driving several
  simulator clones — the tool acts on the session's **primary device**: worker
  0 in UI mode, the first device prepared in a headless session. Pass `device`
  only to single out one worker of a parallel run. On a headless session that
  has not prepared a device yet, the first device tool's `device` is the device
  it prepares for that platform, as a first `tapsmith_run_tests` `device` is.
- **More than one platform** (a multi-platform config) — there is no single
  default, so pass `project`. It selects that project's platform, and its
  primary device. `device` still works for a specific serial.

`tapsmith_session_info` lists the devices a session drives. A device the
session merely *sees* — another simulator, a peer session's device — cannot be
acted on: its daemon is pointed elsewhere.

Unless `device` names one, a headless session prepares the device your config
targets, as `tapsmith test` does: the `device` pin, else a booted simulator
whose name or UDID is `simulator`, else, on Android under
`deviceStrategy: 'avd-only'` (the default when `avd` is set), an emulator
running that AVD. Another booted simulator or a different emulator is never
taken instead. The server does not boot a simulator or launch an emulator
itself: when the configured one is not running, the first device tool or run
says so, names the devices that are, and suggests how to start it.

Before it starts the agent on that device, the server installs the app from
your config (`app` on iOS, `apk` on Android) unless the device already holds
it, by the same check `tapsmith test` makes (on a simulator or emulator, that
it holds this exact build). A simulator without
the app, or with an older build of it, is brought up to date rather than left
for the agent to fail on. When the agent still cannot start, the first device
tool or run fails with the reason the daemon gave, for example that the app
could not be launched.

A headless server never takes a device, or a daemon, that another running
Tapsmith session holds — a `tapsmith test` run, a UI session, or another MCP
server (see [Several sessions on one machine](./parallel-and-sharding.md#several-sessions-on-one-machine)).
It picks a free device instead (a free one of the configured simulator or AVD,
when the config names one; with none free, it refuses and says who holds the
others), and a pinned one that is held is refused with an error naming the
session that holds it.

A daemon the server finds rather than starts — on its `daemonAddress`, by
default `localhost:50051` — is used only if no other Tapsmith session started
it: a `tapsmith test` run's daemon is left to that run, even when the run
uses another HOME or has not picked its device yet, and the server
starts its own. A daemon you start by hand (`tapsmith-core --port 50051`) is
used. Nor is a found daemon ever moved to another platform: one that is
driving an Android device, or serves only Android devices, is not used for
iOS, and the other way round. An iOS config next to an Android `tapsmith test`
starts its own daemon instead of taking that run's. The
UI-mode endpoint only uses the UI session's own daemons, even when that
session had to start on a free port because another session held the
configured one.

For a project that drives several devices per test (`use.devices`, see
[Multi-device tests](./multi-device.md)), `device` also accepts a member's
**name** — `device: "bob"`. Such a project is discoverable without reading the
config: `tapsmith_list_tests` marks it `(drives 2 devices: alice, bob)`,
`tapsmith_session_info` lists the members beside the project and, once they
are provisioned, one `Device` line per member, and `tapsmith_list_devices`
labels each member with its `name` and `project`. `tapsmith_run_tests` runs
such a project against all of its devices, and every failure step it reports
(as does `tapsmith_list_results`) names the device it ran on.

The same rule governs `tapsmith_run_tests`, with one addition: if a requested
file runs under more than one project, the run is **refused** until you pass
`project`, rather than being sent to whichever project comes first. An unknown
project name is refused too, never ignored.

### Device interaction tools (both modes)

#### `tapsmith_snapshot`

Get the current screen's accessibility tree with copy-paste-ready Tapsmith locators for each interactive element. Use this first when writing tests to see what's on screen.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `device` | string | No | Device serial from `tapsmith_list_devices`. Defaults to the session's primary device — see [Choosing a device](#choosing-a-device). |

Returns a text representation of the accessibility tree with suggested locators like `device.getByRole("button", { name: "Login" })` for each interactive element.

Each suggestion is checked by the device's automation agent, with the same matching a test resolves locators with, and is offered only when it resolves to exactly the element it is listed against. They are checked in a few short batches; if checking stops early (the agent errors, or a slow device is still being checked after about 20 seconds, when no further batch is started), the elements checked so far keep their suggestions and a note says why the rest have none or are pinned by position. When nothing else singles an element out, its suggestion ends in `.first()`, `.nth(i)` or `.last()`, counted in the order the agent matches elements, so it depends on what else is on screen. If the agent cannot check any suggestion, or none resolves to its element (the screen changed while it was checked), the tree is still returned, without suggestions, followed by a note that says why; elements that were no longer on screen when the agent checked them are counted in a note too. A character that does not survive copy-paste, such as the icon-font glyph in a React Navigation tab's name, is written as a `\uXXXX` escape: JavaScript and `tapsmith_test_locator` read it back to the same character.

A WebView's content (a hybrid screen, or an Ionic or Capacitor app that is all WebView) is listed under a `webview (web content: device.webview() locators)` line, and a note after the tree says how to reach the page itself: `const webview = await device.webview()`, then `webview.getByRole()`, `webview.getByText()` or `webview.locator(css)`, which `tapsmith_test_locator` checks too. The suggestions under that line are native locators on the page's accessibility tree; the snapshot does not connect to the page to suggest `webview.` ones.

An app that is still launching has nothing on screen yet, so a screen with no elements is read again for up to 15 seconds before the result says `(empty screen)`.

#### `tapsmith_screenshot`

Capture a PNG screenshot of the device screen. Use when you need to visually verify what's on screen or when the accessibility tree is insufficient.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `device` | string | No | Device serial. Defaults to the session's primary device — see [Choosing a device](#choosing-a-device). |

Returns a base64-encoded PNG image.

#### `tapsmith_test_locator`

Test a Tapsmith locator against the current screen, resolved exactly as a test resolves it: the same SDK locator code and the device agent's own matching (it does not wait for a match to appear). Returns whether it matches, how many elements match, and details about each match. Check every locator with it before putting it in test code: a locator belongs in a test only once this tool counts exactly 1 match (or the `.first()`/`.nth()` you meant).

| Parameter | Type | Required | Description |
|---|---|---|---|
| `locator` | string | Yes | Tapsmith locator string, e.g. `device.getByRole("button", { name: "Login" })` |
| `device` | string | No | Device serial. Defaults to the session's primary device — see [Choosing a device](#choosing-a-device). |

Returns a JSON object with `matched` (boolean), `count` (number), and `elements` (array of matched elements with role, text, and bounds). With `.first()`, `.last()` or `.nth(n)`, `totalMatches` counts the matches before the position picked one; without one, `strictModeWarning` says when more than one element matches, which makes an action on the locator fail in a test. A `webview.*` locator is counted in the page (its matches have no `elements` list).

#### `tapsmith_tap`

Tap a UI element matching the given Tapsmith locator, as `await locator.tap()` in a test would: it waits up to 5 seconds for the element (or `timeout`), and a locator that matches more than one element is refused (strict mode) rather than tapping the first. A `webview.*` locator is clicked in the page.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `locator` | string | Yes | Tapsmith locator, e.g. `device.getByRole("button", { name: "Login" })` |
| `timeout` | number | No | How long the tap may take, waiting for the element included, in milliseconds (default 5000, at most 120000), as `tap({ timeout })` in a test (a tap on an element found just before it still gets up to a second). |
| `device` | string | No | Device serial. Defaults to the session's primary device — see [Choosing a device](#choosing-a-device). |

A tap answers with the [test line](#test-lines) that repeats it. When nothing matches the locator, the error is the one a test gets, which can list locators that match the same words on screen (see [Locators that match nothing](locators.md#locators-that-match-nothing)), and it ends by asking you to check a locator with `tapsmith_test_locator` before acting on it. `tapsmith_type` answers a miss the same way.

#### `tapsmith_type`

Type text into an element matching the locator, as `locator.type(text)` in a test would: it waits up to 5 seconds for the field to appear, then gives the typing a test's 30 seconds (a long string takes a while on iOS), which is also how long it waits for something covering the field, such as an open sheet, to go away. A `webview.*` field is filled in the page; without `clear` its current value is kept and the text appended. It answers with the [test line](#test-lines) that repeats it.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `locator` | string | Yes | Tapsmith locator for the text field |
| `text` | string | Yes | Text to type |
| `clear` | boolean | No | Clear existing text before typing (default: false). If the clear fails, the call returns that error and types nothing. |
| `timeout` | number | No | How long to wait for the field, in milliseconds (default 5000, at most 120000). A timeout over 30 seconds also gives the typing that long. |
| `device` | string | No | Device serial. Defaults to the session's primary device — see [Choosing a device](#choosing-a-device). |

#### `tapsmith_swipe`

Swipe on the device screen in the given direction. Use to scroll or navigate between screens.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `direction` | string | Yes | One of: `up`, `down`, `left`, `right` |
| `device` | string | No | Device serial. Defaults to the session's primary device — see [Choosing a device](#choosing-a-device). |

#### `tapsmith_press_key`

Press a device key.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `key` | string | Yes | Key name: `back`, `home`, `enter`, `tab`, `delete`, etc. |
| `device` | string | No | Device serial. Defaults to the session's primary device — see [Choosing a device](#choosing-a-device). |

#### `tapsmith_launch_app`

Launch an app on the device.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `package` | string | Yes | Android package name or iOS bundle ID |
| `clear_data` | boolean | No | Clear app data before launching (default: false) |
| `device` | string | No | Device serial. Defaults to the session's primary device — see [Choosing a device](#choosing-a-device). |

#### `tapsmith_run_code`

Run test statements on the device, written as a test body writes them, and see which pass. Use it to try an assertion before you write it into a test, or a step the other action tools do not have (a long press, a double tap, `scrollIntoView`, `dragTo`, a deep link, a coordinate tap): a wrong statement fails in seconds instead of costing a test run.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `code` | string | Yes | One or more statements, one per line or separated by `;` |
| `timeout` | number | No | How long each statement may wait for its element or assertion, `webview.` ones included, in milliseconds (default 5000, at most 120000). A `{ timeout }` written in a statement wins for that statement. Once its field is there, typing gets up to 30 seconds, as with `tapsmith_type`. |
| `device` | string | No | Device serial. Defaults to the session's primary device — see [Choosing a device](#choosing-a-device). |
| `project` | string | No | Project whose device to use, as on the other device tools. |

```
await device.getByLabel("Full name").type("Grace Hopper");
await expect(device.getByRole("button", { name: "Save" })).toBeEnabled();
await device.getByText("Row 40").scrollIntoView();
```

The statements run in order, on the SDK's own objects, so each behaves as the same line in a test: auto-waiting, strict mode, and the same errors. The first one that fails stops the run, and the result says where it stopped, which statements passed, which failed and why, and which did not run:

```
Stopped at statement 2 of 3 (line 2): it failed. 1 passed, 1 not run.
Statement 1 of 3 (line 1): OK
Test line: await device.getByLabel("Full name").type("Grace Hopper");
Statement 2 of 3 (line 2) failed: Expected element getByRole("button", { name: "Save" }) to be enabled, but it was not.
Not run: statement 3 (line 3).
```

Each passing statement answers with its [test line](#test-lines). An action's locator is checked by the device agent as the action resolves its element, as for `tapsmith_tap`, so a `.first()`/`.nth()` locator is replaced by one that matches the element alone when there is one. An assertion, `scrollIntoView()` and `waitFor()` are written as they ran, and flagged position-dependent when their locator picks its element by position.

**The code is parsed, never run as JavaScript.** Each statement must be one of:

- `await <locator>.<action>(…);`, where the action is `tap`, `doubleTap`, `longPress`, `type`, `clearAndType`, `clear`, `scroll`, `scrollIntoView`, `dragTo`, `setChecked`, `selectOption`, `focus`, `blur`, `pinchIn`, `pinchOut` or `waitFor`, or `click` or `fill` on a `webview.` locator;
- `await expect(<locator>).<matcher>(…);`, or `.not.<matcher>`, with any locator matcher (`toBeVisible`, `toBeHidden`, `toExist`, `toBeEnabled`, `toBeDisabled`, `toBeChecked`, `toBeEmpty`, `toBeFocused`, `toBeEditable`, `toBeInViewport`, `toHaveText`, `toContainText`, `toHaveCount`, `toHaveAttribute`, `toHaveAccessibleName`, `toHaveAccessibleDescription`, `toHaveRole`, `toHaveValue`; a `webview.` locator takes the WebView matchers);
- `await device.<method>(…);`, where the method is `openDeepLink`, `tapXY`, `longPressXY`, `dragXY`, `swipe`, `pressKey`, `pressBack`, `pressHome`, `pressRecentApps`, `hideKeyboard`, `inputText`, `setOrientation`, `setColorScheme`, `launchApp`, `terminateApp` (with its package), `bringToForeground`, `sendToBackground`, `wake`, `unlock`, `openNotifications`, `closeNotifications` or `openQuickSettings`.

Locators are written as in the [locator format](#locator-format) (`page.`, `this.device.` and a bare getter work too, and are written `device.` in the lines). Arguments are literals: strings, numbers, booleans, RegExp literals, arrays of them where the method takes one (`toHaveText([…])`), option objects and nested locators (`dragTo(device.getByText("Done"))`). Anything else is refused before any statement runs, with its line and column: a variable or a declaration (`webview.` needs none), an assignment, a function, another identifier, a missing `await`, a query whose value would need a variable (`count()`, `getText()`, `isVisible()`: assert it instead, with `toHaveCount()`, `toHaveText()` or `toBeVisible()`), and a method not listed above.

While a test run is in progress on the session, the tool is refused and nothing runs, because it would act on the device under the run; a run that starts between two statements stops it before the next one.

#### `tapsmith_list_devices`

List all connected mobile devices and emulators across all platforms. Returns serial numbers needed for the `device` parameter on other tools.

No parameters.

Returns a JSON array of device objects with `serial`, `model`, `platform` (android/ios), `os_version`, `is_emulator`, `state`, and `usable`. Usable devices come first. A device that is attached but cannot be used — an Android phone whose USB-debugging prompt was never accepted (`unauthorized`), an `offline` device, or one without USB permission on Linux (`no permissions (…)`) — is listed with `usable: false`, adb's state as `state`, and a `fix` with the same advice `tapsmith doctor` and `tapsmith list-devices` give. A device the session was using that has since disconnected (on either platform) is listed last with `usable: false` and `state: "Disconnected"`, or with adb's state and a `fix` when adb still lists it. In UI (HTTP) mode the list covers only the UI session's own devices, so an attached device the session is not using — usable or not — is not listed; use `tapsmith list-devices` for the whole machine.

### Test lines

Every action tool answers a successful action with `OK` and the test line that repeats it, as you would write it in the test with the `device` fixture. Write each line into the test file as you go:

```
OK
Test line: await device.getByRole("button", { name: "Sign in" }).tap();
```

| Tool | Line |
|---|---|
| `tapsmith_tap` | `await <locator>.tap();` (`.click()` for a `webview.` locator) |
| `tapsmith_type` | `await <locator>.type("…");`, or `.clearAndType("…")` with `clear` (`.fill("…")` for a `webview.` field, with the value the field ends up holding) |
| `tapsmith_swipe` | `await device.swipe("up");` |
| `tapsmith_press_key` | `await device.pressKey("back");` |
| `tapsmith_launch_app` | `await device.launchApp("com.example.app");`, with `{ clearData: true }` when `clear_data` was set |
| `tapsmith_run_code` | each passing statement, as a test writes it ([details](#tapsmith_run_code)) |

**The locator in a tap or type line is checked by the device agent**, with the matching a test resolves locators with, against the screen the action started on. The check is the action's own wait for its element: a locator without a position must match exactly one element there (strict mode), so the line names exactly the element that was tapped or typed into. It is checked before the action runs, so a tap that opens another screen, or removes the element, still answers with a checked line. It costs no extra round trip to the device. The receiver is written `device.` (or `webview.`) whichever spelling the tool was given (`page.`, `this.device.`, a bare `getByText(…)`).

A locator that picks its element by position (`.first()`, `.last()`, `.nth(n)`) is not unique by design. For one of those, before the action runs, the device agent checks the screen's candidate locators for that element (the ones `tapsmith_snapshot` would suggest), and:

- when one matches that element alone, the line uses it instead, and says which positional locator it replaces;
- when none does, the line keeps the position and is flagged `Test line (position-dependent):`, with a `// position-dependent` comment that goes into the test with it;
- when the check cannot finish (the agent errors, or about 5 seconds pass), the action still runs, and the result says the line could not be verified and gives none. Check a locator with `tapsmith_test_locator` before writing that step.

The check takes at most about 5 seconds, on top of the action's own `timeout`. If the action has to find its element again before it lands (the screen moved under it) and the position then picks a different element, the line is reported unverified too.

A `webview.` locator is checked by the page, which is where a test's WebView locators are resolved too. A line that acts on one needs `const webview = await device.webview();` earlier in the test, and the result says so. A positional `webview.` locator is flagged as position-dependent, with a comment saying no alternative was looked for: find one with `tapsmith_test_locator`.

A failed action gives no line. Lines use plain `device.` calls: if the test uses screen objects, move the locator into one.

### Response size

Every tool response is held to a fixed size: 100 KiB of text and 5 MiB of
images. An MCP client drops the whole connection when one message is too
large, so a single oversized result would otherwise end the session. A
response that would go over the limit is cut, and the text says so. Long text
keeps its start and its end, with a note in the middle saying how much was left
out and which tool or filter shows the rest. Images past the limit are dropped,
and a note gives their count.

### Test execution tools (both modes)

#### `tapsmith_run_tests`

Run Tapsmith test files and return structured results. Only one test run can execute at a time. In HTTP mode, runs appear in the UI with full progress tracking. In stdio mode, runs execute in the headless MCP session and results are available through `tapsmith_list_results`.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `files` | string[] | No | Omit it (or pass `[]`) to run every discovered test file, or every file of `project` when that is given. A whole-suite run (no `files`, `project` or `test`) runs project dependencies first, as `tapsmith test` does. Narrowed by `project` or `test`, the run covers just those files and, like a run of named files, does not run the projects they depend on: run a setup project by name first. With several projects and no `project`, a file that runs under more than one is refused, asking for a `project`. File paths — absolute, relative to the config's directory (`rootDir`) or the server's working directory, or globs matched the same way (e.g. `"tests/login.tapsmith.ts"`, `"**/login.tapsmith.ts"`). Use `tapsmith_list_tests` to find available files. An argument that matches no discovered file is named in the error rather than reported as an empty run — and a file that exists but that the config's `testMatch` (or `testIgnore`) leaves out is called out as such, as is a test file the session does not hold (a UI session started on a file argument or `--project`). |
| `test` | string | No | Run only the tests whose full name (`"Describe > test name"`) contains this text, case-insensitively (e.g. `"submits form"`). It can match more than one test, and it applies across every file in `files`. A filter that matches nothing is an error listing the available tests, never a silent pass. |
| `project` | string | No | Project name to target a specific platform/device (e.g. `"android"`, `"ios"`). Required when a requested file runs under more than one project: such a run is refused rather than sent to the first one. An unknown project name is refused too. |
| `device` | string | No | Device serial, or a `use.devices` member name, the run must use. Prefer `project` to pick a platform. A session keeps its devices for its whole life, so `device` can confirm the device a run would use — or, on a headless session, choose it: until a test run or a device tool needs a device (listing tests and reading session info do not), `device` pins the device the session will use. A device that cannot be set up is refused with the reason, and nothing is pinned. A device the session cannot use for the run is refused with the one it holds; it is never ignored. In HTTP (UI) mode it is accepted only when exactly one worker of the files' device target could take the run and holds that device, since each run goes to whichever of those workers is free. |

**On success:** returns a summary like "All tests passed: 5 passed, 0 skipped (12.3s)".

**On failure:** returns a report including:
- Failed test names with error messages
- Steps leading to the failure (from the trace)
- Device logs around the failure time
- Trace file path for further debugging with `tapsmith_read_trace`
- A screenshot at the moment of failure

The report stays small however many tests fail. Up to the first 10 failures are
shown in detail, with each error cut to 2,000 characters; when their traces are
long, fewer failures are shown in detail. The failures after those, up to the
50th, get one line each, and any after that are counted. Screenshots are attached for up to the first 3 failures
that have one, as many as fit the response limit. The report ends by pointing to `tapsmith_list_results`, which lists
every failure, and `tapsmith_read_trace` for a failure's steps. When failures are locators that matched nothing, it also names those locators and says what to do next: see the screen in the failure's trace, find a locator that matches with `tapsmith_snapshot` and `tapsmith_test_locator`, and change the test only once `tapsmith_test_locator` counts 1. When more than one test ran, it also says how to try locators on the screen where a test failed: run just that test.

When the run was one test and it failed, the report checks whether the device is still on the screen where it failed (`DEVICE HELD`), and for a locator that matched nothing it lists the elements on the device's screen closest to it, each with a locator the device agent checked finds it alone when there is one. See [Fix a failing test](#fix-a-failing-test).

A file that dies before any test reports — a failed import, a crashed or
timed-out worker — is reported as a single failure named
`<file> — file failed to run`, carrying the underlying error. It appears in
`tapsmith_list_results` and `tapsmith_suite_status` like any other failure.

**Progress notifications:** when the MCP client supplies a `progressToken` with the request, the tool emits `notifications/progress` every 10 seconds while the run executes, reporting live pass/fail counts. This keeps long suites alive past client-side idle timeouts (for example, Claude Code aborts a tool call after 300 seconds without output or progress), so a full suite can run in a single `tapsmith_run_tests` call instead of being sharded into small batches.

#### `tapsmith_read_trace`

Read a Tapsmith trace archive (.zip) and return step-by-step test execution data. Use to debug why a test failed.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `path` | string | Yes | Path to the trace `.zip` file |
| `include_screenshots` | boolean | No | Include base64 screenshots for each step (default: false) |
| `device_logs` | string | No | Include device logs: `errors` (default, error/warn only), `all`, or `none` |

Returns the test's result first: name, project, status and the test's error. It names the step
that failed with that error (the last one, if several did), or says that no step did, in which case
the error came from the test code, a hook or a timeout. It also lists the other steps marked as
failed, such as caught errors, soft assertions and `expect.poll()` retries. Then it returns trace
metadata (device, platform, test file, duration) and a step-by-step action list with status,
locators, durations, and error details. For a failed test whose trace captured the screen at the
failed step, a "Screen at the failed step" section lists the elements the screen showed (role and text),
so the failure reads without a screenshot. Device logs at the default `errors` level leave out known
React Native and Android framework noise (`FrameTracker` missed frames, `ViewManagerPropertyUpdater`
setter warnings, `RNScreens` "prop is not available on Android", `BridgelessReact` lifecycle lines and
`WindowOnBackDispatcher`) and say how many lines they hid; `all` shows them and
`none` leaves the logs out.
Each error, expected or actual value is cut to 2,000 characters. With
`include_screenshots`, the response holds the latest screenshots that fit the
response limit and says how many earlier ones it left out.

### Test session tools (both modes)

These tools operate on the current MCP test session. In HTTP mode that is the browser UI session; in stdio mode it is the standalone headless session created by the client-launched `tapsmith mcp-server` subprocess.

#### `tapsmith_list_tests`

List all test files, projects, and test names discovered by the current MCP test session. Call this before `tapsmith_run_tests` to get exact file paths, test names, and project names. Each call picks up test files written, edited or deleted since the previous one.

No parameters.

Returns a hierarchical tree showing:
- Available projects
- Test files with absolute paths
- Describe blocks (suites)
- Individual test names with their full names (for use with `tapsmith_run_tests`)

A file that fails to load (a missing import, a syntax error) has no tests to
list, so it is reported separately at the end of the tree as a warning with the
reason. The tree is only complete when no warning is shown. Running such a file
reports one failed result, `<file name> — failed to load`, carrying the load error;
the other files in the run still run.

#### `tapsmith_list_results`

Browse test results from the current session. Shows pass/fail/skip status, duration, and error messages.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `status` | string | No | Filter by status: `passed`, `failed`, or `skipped` |
| `file` | string | No | Filter by file path substring |
| `test` | string | No | Filter by test name: a case-insensitive substring of the full name (`"Describe > test name"`), matched the way `tapsmith_run_tests` matches its `test` |
| `details` | boolean | No | Include trace steps for failed tests (default: false) |

Returns a summary with counts, then per-test results including status, full name, duration, project, file path, and (when `details: true`) the steps and device logs leading to the failure.
Errors are shown in full when the whole list fits the response limit with them.
When it does not, each error is cut to 2,000 characters, and the results that
still do not fit are counted rather than shown. Narrow the list with the filters,
for example a test's name as `test`, to see the errors in full.

Only covers the most recent run — use `tapsmith_suite_status` for the whole-session board.

#### `tapsmith_suite_status`

Report the status of every test in the discovered test tree — `passed`, `failed`, `skipped`, or `not run` — accumulated across all test runs in the session. Unlike `tapsmith_list_results` (which only reflects the most recent run), results build up across batched `tapsmith_run_tests` calls and runs triggered from the UI, so this shows the complete suite board including tests that have not run yet.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `file` | string | No | Filter by file path substring |
| `details` | boolean | No | List every test with its status (default: false — per-file counts plus failed test names) |

Returns an overall summary (`Suite status: 27 passed, 2 failed, 1 skipped, 12 not run (30/42 tests run)`) followed by per-file counts, with failed test names and errors listed under each file.

#### `tapsmith_stop_tests`

Stop the currently running test execution and report the outcome. Works whether the run was started by the agent or by the user in the UI.

The stop takes effect immediately: the in-flight device command is cancelled and the current test is recorded as interrupted (`Stopped by user`) rather than riding out its timeout. A worker that fails to stop within a grace period is force-killed and respawned for the next run. The response reports the actual result (`Run stopped: X passed, Y failed, Z skipped, N interrupted`); partial results from the stopped run remain available via `tapsmith_list_results`.

No parameters.

#### `tapsmith_session_info`

Get configuration and environment info for the current test session. Useful for understanding the test environment before writing or running tests.

No parameters.

Returns session details: the config file backing the session, device serial, platform, app package, timeout, retries (always 0 in UI mode, which [never retries](ui-mode.md#each-test-runs-once)), and per-project settings (name, platform, package, test file count, dependencies).

Check the `Config:` line first — everything else is derived from it. A headless
session started outside a project directory may pick up a config you did not
intend, or find none at all and fall back to defaults; in the latter case it has
no app to launch, so a warning is returned here and on every failed run. A
UI-mode session reports the config `tapsmith test --ui` was launched with, which
is always a real one.

Paths inside a config are resolved relative to the config file's own directory,
so it does not matter which directory the MCP server was started in.

#### `tapsmith_watch`

Toggle watch mode on a test file. When enabled, the file automatically re-runs on save.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `file` | string | Yes | Absolute path to the test file |
| `test` | string | No | Specific test full name to watch (watches the whole file if omitted) |
| `project` | string | No | Project name to scope the watch to |

Returns a message indicating whether watch mode was enabled or disabled.

## Typical workflows

### UI-shared workflow

1. **Connect your agent** (once): [install the plugin](#install-the-plugin) or [register `--prefer-ui`](#one-server-that-follows-ui-mode), which follow the UI session from the next call. For a UI session of another project or machine, register the MCP URL shown in the MCP panel ([HTTP mode](#http-mode))
2. **Start the UI:** `tapsmith test --ui`
3. **Understand the environment:** call `tapsmith_session_info` to see platform, device, package, and project configuration
4. **Discover tests:** call `tapsmith_list_tests` to see the full test tree with file paths and test names
5. **Explore the screen:** use `tapsmith_snapshot` to see the accessibility tree with suggested locators, then `tapsmith_test_locator` on each locator you will use, until it counts exactly 1. Only then put it in test code
6. **Write the test as you walk the flow:** each action tool answers with the [test line](#test-lines) that repeats it; write each line into the test file as you go. Check each assertion with [`tapsmith_run_code`](#tapsmith_run_code) before writing it
7. **Run tests:** call `tapsmith_run_tests` with file paths and optional test name / project filters. On failure, the response includes error details, trace steps, and a screenshot
8. **Review results:** use `tapsmith_list_results` to browse the latest run (pass `details: true` to see trace steps for failures), and `tapsmith_suite_status` to see the whole suite's accumulated status including tests that have not run yet
9. **Debug failures:** use `tapsmith_read_trace` with the trace file path from the failure report for step-by-step debugging
10. **Iterate:** toggle `tapsmith_watch` on files being actively developed for automatic re-runs on save

### Headless stdio workflow

1. **Add the MCP server:** [install the plugin](#install-the-plugin) or [register `--prefer-ui`](#one-server-that-follows-ui-mode), which run headless while no UI session is running. To stay headless even when one is, register the plain server: `codex mcp add tapsmith-headless -- npx tapsmith mcp-server`
2. **Understand the environment:** call `tapsmith_session_info` to lazy-load config, connect a device, and show project settings
3. **Discover tests:** call `tapsmith_list_tests` to get file paths, test names, and project names from the headless session
4. **Explore the screen:** use `tapsmith_snapshot` and `tapsmith_test_locator` against the headless session's selected device, and put a locator in test code only once `tapsmith_test_locator` counts exactly 1
5. **Write the test as you walk the flow:** write the [test line](#test-lines) each action tool answers with into the test file as you go, and check each assertion with [`tapsmith_run_code`](#tapsmith_run_code) before writing it
6. **Run tests:** call `tapsmith_run_tests`; results are stored in the headless session for `tapsmith_list_results`
7. **Iterate:** use `tapsmith_watch` to re-run watched files on save, or `tapsmith_stop_tests` to terminate a running headless test run

### Fix a failing test

A test that fails on a locator can be fixed against the live app: the device stays on the screen where it failed.

1. **Run just that test:** call `tapsmith_run_tests` with its file and `test` set to its name (from `tapsmith_list_tests`), so the run is that one test
2. **Read the report:** when it fails, the report says `DEVICE HELD` with the screen it is still on and, for a locator that matched nothing, lists the elements there closest to it, with checked locators
3. **Try a fix on that screen:** check a replacement with `tapsmith_test_locator` until it counts exactly 1; `tapsmith_snapshot` shows the whole screen. Then run the fixed line itself, or the failed assertion, with [`tapsmith_run_code`](#tapsmith_run_code) on that screen: it fails in seconds with the error the test would get, or passes with the test line to write back
4. **Change the test and run it again:** the next `tapsmith_run_tests` resets the app as usual, so the test starts from its normal starting point

Nothing holds or pauses the device for this. The runner resets the app before a file or test, never after one, so after a failed run the device is normally left where the test stopped. The report says `DEVICE HELD` only when the device shows it: its screen now matches the one the failure's trace captured at the failed step, the last step whose error is the test's error, leaving out the test's `afterEach` and `afterAll` hooks. When no such step has a captured screen (for example, the test threw the error from its own code), there is nothing to compare, and the report says so. When the two differ, the report says so without claiming why. A step is captured when it starts, so the app may have moved on while the step waited; the test's own `afterEach` or `afterAll` hooks or a fixture's teardown may have moved it after the failure; or another device ran the test. For a locator that matched nothing it still lists the closest elements on the device's screen as it is now, to try once `tapsmith_snapshot` shows the screen the test failed on (`tapsmith_read_trace` shows the failure screen).

There is no screen report:

- **When more than one test ran.** A later test may have moved the screen. For a locator that matched nothing, the report says to run the one test that failed.
- **Without a trace.** The check needs the failure's trace. UI mode always records one; a headless session records one when the config's `trace` is not `'off'` (for example `trace: 'retain-on-failure'`).
- **For a device group.** A test on a [device group](#choosing-a-device) (`use.devices`) gets no screen report.

It works the same in [UI mode](#ui-shared-workflow) and [headless](#headless-stdio-workflow) sessions. In UI mode, a failed run leaves its device alone until you prepare it or run again. With several UI workers for the project, leave `device` out of these calls (`tapsmith_run_tests` refuses it there): the screen is checked on the device the device tools use, and when that is not the one that ran the test, its screen normally differs and the report does not say `DEVICE HELD`.

## Locator format

Device action tools (`tapsmith_tap`, `tapsmith_type`, `tapsmith_test_locator`) expect Tapsmith locator strings. These are the same expressions you'd write in test code:

```
device.getByRole("button", { name: "Login" })
device.getByText("Welcome")
device.getByText("Sign In", { exact: true })
device.getByDescription("Close menu")
device.getByTestId("submit-button")
device.getByPlaceholder("Email")
device.locator({ id: "com.myapp:id/input" })
device.getByRole("tab", { name: "Settings", selected: true })
```

`getByRole` takes the same options as in test code: `name` (a string or a RegExp), `exact`, and the state filters `checked`, `disabled`, `selected` and `expanded`. A locator with an option the tools don't recognize is rejected as invalid instead of run without it.

The `device.` is optional: `getByText("Welcome")`, a screen object's `this.device.getByText("Welcome")` and a Playwright-style `page.getByText("Welcome")` or `this.page.getByText("Welcome")` all read as `device.getByText("Welcome")`; `this.webview.` reads as `webview.`.

Chains work as in a test, because the string is built by the SDK's own locator code: scoped getters (`device.getByRole("list").getByText("Row 2")`), `.filter({ hasText, hasNotText, has, hasNot })`, `.and()`, `.or()`, and `.first()`, `.last()` or `.nth(n)`. A system alert over the app, such as an iOS permission prompt that the app's locators cannot see, is reached through `device.systemAlert()`: `tapsmith_tap` with `device.systemAlert().getByRole("button", { name: "Allow", exact: true })` answers it. A notification banner, or one in the notification list `openNotifications` opened, is reached through `device.notifications()` the same way: `device.notifications().getByText("New message from Ada")`. `.filter({ has, hasNot })` takes a single getter, as it only reads that getter in a test too. WebView locators start at `webview.` (`webview.getByText("Submit")`, `webview.locator("#email")`) and resolve in the WebView of the app the device reports as current (on iOS, the app the session was started for, even while another app is in front), and only in that app's own WebView. The connection is kept for the next call, so a run of calls is quick, and closed after 15 seconds without one, when another app becomes current (Android), or when a test run starts; while a run is in progress `webview.` locators are refused (two connections to one page can stall each other).

The string is read, never run as code: only locator-building calls with literal arguments (strings, numbers, booleans, RegExp literals and option objects) are accepted. Anything else, such as an action (`.tap()`), `await`, a variable or an expression, is rejected as invalid with an error naming it.

Use `tapsmith_snapshot` to see suggested locators for every interactive element on screen.

## Multi-project support

When the config defines multiple projects (e.g. `android` and `ios`), all session-aware tools respect project scoping:

- `tapsmith_run_tests` accepts a `project` parameter to target a specific project
- `tapsmith_list_tests` shows the full tree grouped by project
- `tapsmith_list_results` includes the project name for each result
- `tapsmith_watch` accepts a `project` parameter to scope the watch

Use `tapsmith_session_info` to see available projects and their configuration.

## Resources

The MCP server exposes a `tapsmith://api-reference` resource containing the complete Tapsmith API documentation (the [API reference](api-reference.md), as shipped with the installed Tapsmith version). Agents can list it with `resources/list` and read it with `resources/read` to learn the available methods and their signatures without needing external documentation.
