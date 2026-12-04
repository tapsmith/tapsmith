# Watch Mode

Tapsmith's watch mode provides fast terminal-based iteration by keeping the daemon, device, and agent alive across re-runs. That removes the setup that dominates a cold run (starting the daemon, booting or selecting the device, starting the agent): a re-run goes straight to the app reset and the tests. Those still take their own time. A [warm reset](warm-reset.md) with in-app hooks takes about a second. Clearing and relaunching an app without hooks takes several seconds, and longer for a React Native [Debug build](getting-started.md#debug-and-dev-client-builds-with-metro), which reloads its JavaScript from Metro at each launch.

## Starting watch mode

```bash
npx tapsmith test --watch
npx tapsmith test -w
```

You can combine `--watch` with other flags:

```bash
npx tapsmith test --watch --workers 2
npx tapsmith test -w tests/login.tapsmith.ts
```

## How it works

Watch mode starts the daemon, connects to a device, installs the agent, and then enters a persistent loop:

1. **Watches test files** using [chokidar](https://github.com/paulmillr/chokidar). The set of watched files is determined by the `testMatch` patterns in your config (`**/*.tapsmith.ts` in a config written by `tapsmith init`; `**/*.test.ts`, `**/*.spec.ts` and `**/*.tapsmith.ts` when the config sets none).
2. **On file change**, forks a child process to run just the changed file. Each re-run gets a fresh Node.js ESM module cache, so changes to test files, helper modules, and page objects are all picked up automatically.
3. **Only re-runs the changed file** -- not the entire suite. If you change `tests/login.tapsmith.ts`, only that file runs.

The persistent device session is what makes this fast. A normal `npx tapsmith test` run pays the full cost of daemon startup, device detection, agent installation, and app launch on every invocation. Watch mode pays that cost once and then only resets the app before each re-run.

Rebuilding the app does not need a restart. Before each re-run, watch mode checks that the device still holds the build the config names (`apk`, or `app` on an iOS simulator, with `package` naming the app; without `package` nothing is re-checked), the same check `tapsmith test` makes when it starts, and when it differs reinstalls it and relaunches it from cleared data. It prints `Reinstalled app-release.apk (build changed since the last run)` and the run's first test carries the same line as a warning. When nothing changed, the check only reads file sizes and timestamps, so a re-run stays fast (the first re-run after a reinstall compares the builds once). A physical iPhone is not re-checked (an installed app is kept whatever its build): restart watch mode with `--force-install` after rebuilding for one.

## Keyboard shortcuts

While watch mode is running, these keys are available:

| Key | Action |
|---|---|
| `a` | Run all test files |
| `f` | Re-run the files that had failures |
| `Enter` | Re-run the last run's files |
| `q` | Quit (Ctrl+C also quits) |

After each run, watch mode prints the reporter's output and summary, then this key list. `Enter` appears once there is a run to repeat, with the names of the files it re-runs.

## Configuration

Watch mode uses the same `tapsmith.config.ts` as normal runs. No additional configuration is needed. The `testMatch` patterns control which files are watched, and all other options (timeout, retries, screenshot mode, trace config, etc.) apply as usual.

Watch mode also works with [projects](ui-mode.md#multi-project-support). When your config defines multiple projects, watch mode detects which project(s) a changed file belongs to and re-runs it on the correct device. If a file matches multiple projects (e.g. both an Android and iOS project share `**/*.test.ts`), it re-runs on all matching devices. If one project's device can't start, watch mode runs the other projects. That project's files fail with the device target and the reason, and each re-run that includes them tries that device again.

## Multi-worker watch

When `workers > 1` and multiple devices are available, watch mode initializes a pool of persistent worker processes -- one per device. Re-runs are dispatched to available workers using work-stealing, so parallel re-runs happen naturally when you save multiple files in quick succession.

```bash
npx tapsmith test --watch --workers 4
```

Each worker gets its own daemon instance and device connection. Workers remain alive for the duration of the watch session.

If only one device is available despite `workers > 1`, watch mode falls back to single-worker mode automatically.

A pinned device (`--device`, or `device` in the config) hosts one worker, so watch mode stays on exactly that device whatever `workers` says, and prints a note when it caps the count. `--device` combined with a `--workers N` the pin leaves unusable (in a single-platform config, any N > 1 when there is more than one file to spread) is refused.

## New file detection

Watch mode detects new test files added while it is running. If you create a new file that matches your `testMatch` patterns, it is picked up and run immediately. Deleted files are removed from the watch set.

Changes to the config file (`tapsmith.config.ts`) are detected but not hot-reloaded. Watch mode prints a message asking you to restart.

## Comparison with UI mode

| Feature | `test` | `--watch` | `--ui` |
|---|---|---|---|
| Fast re-run | No (full setup each time) | Yes (persistent session) | Yes (persistent session) |
| File watching | No | Yes | Yes (toggle per file) |
| Interactive UI | No | No (terminal only) | Yes (browser) |
| MCP server | No | No | Yes (HTTP endpoint) |
| Multi-worker | Yes | Yes | Yes |
| Keyboard shortcuts | No | Yes (a/f/Enter/q) | N/A (browser UI) |
| Trace viewer integration | Post-run only | Post-run only | Inline in results |
| Config changes | Next run | Restart | Reloaded (device targets need a restart) |

## Tips

- **Use watch mode for focused development.** When you are iterating on a single test or a small set of tests, `--watch` gives you the fastest feedback loop without leaving the terminal.
- **Use [UI mode](ui-mode.md) for exploration and debugging.** When you need to browse results, inspect traces, or let an AI agent drive the tests, UI mode provides the richer interface.
- **Watch and UI are mutually exclusive.** If you pass both `--watch` and `--ui`, the UI takes precedence (it has its own built-in watch capability).
- **Sharding is not supported.** Neither watch mode nor UI mode can be combined with `--shard`, since both are designed for interactive local development rather than CI distribution.
