# Results format

The harness writes two files per benchmark session to `benchmarks/results/`:

- `<date>-runs.json`: every run, unaggregated (the raw record, for anyone re-analysing).
- `<date>-summary.json`: the aggregate `summarize.mjs` computes from it. **The website reads only
  this**, through `website/scripts/sync-benchmarks.mjs`, which copies the newest summary into the
  site at build time.

`schemaVersion` is bumped for any change an existing reader could misread.

## `<date>-runs.json`

```ts
type RunsFile = {
  schemaVersion: 1
  startedAt: string // ISO 8601
  finishedAt: string
  environment: Environment
  tools: Tool[]
  runs: Run[]
  // Set when the run was carried on with --resume (after a device reboot, say): when, and the
  // environment the rest ran in.
  resumes?: { startedAt: string; environment: Environment }[]
  // Runs taken out of `runs` by hand because the environment, not the tool, failed them (a stalled
  // device, say), each with the reason. Summaries ignore them; the runs were then done again.
  excluded?: (Run & { reason: string })[]
}

type Run = {
  tool: string // Tool.id
  platform: "android" | "ios"
  scenario: string // Scenario.id, e.g. "S2"
  iteration: number // 0 = warm-up (never aggregated)
  wallMs: number // the tool's CLI process, spawn to exit
  passed: boolean
  error: string | null // last lines of the tool's output on failure
  log: string // path of the run's full output, relative to benchmarks/
  loadAverage: number // the host's 1-minute load average as the run started
  hostCpu: { device: number; other: number } // CPU cores in use as the run started: the device's own processes, and the rest
  position?: number | null // where the tool ran in its round's shuffled order (from December 2026)
  waitedMs?: number // how long the run waited for a quiet host before starting
}
```

## `<date>-summary.json`

```ts
type Summary = {
  schemaVersion: 1
  runDate: string // YYYY-MM-DD: the day the newest data was measured
  environment: Environment // merged across sessions; sessions say which applies to which tool
  // Each runs file the summary took results from (narrowed to the tools taken from it). Added in
  // December 2026; older summaries have none.
  sessions?: {
    platform: "android" | "ios"
    tools: string[] // Tool.ids
    startedAt: string
    finishedAt: string | null
    resumedAt: string[]
    environment: Partial<Environment>
  }[]
  // A tool rerun in a later session only to check drift between sessions (`--control`): its
  // medians there ÷ its published medians, over the scenarios both have a time for. Never results.
  controls?: {
    platform: "android" | "ios"
    tool: string
    startedAt: string // the control session
    scenarios: number
    medianRatio: number // below 1: the host ran faster in the control session
    minRatio: number
    maxRatio: number
  }[]
  tools: Tool[]
  scenarios: Scenario[]
  results: Result[]
  videos: Video[]
}

type Environment = {
  machine: string // e.g. "MacBook Pro (M1 Max, 64 GB)"
  os: string // e.g. "macOS 27.2"
  xcode: string // e.g. "Xcode 27.2"
  android: string // e.g. "Emulator, Android 16 (API 36), Pixel 8 profile, arm64"
  ios: string // e.g. "Simulator, iPhone 17, iOS 26.4"
  animations: "on" | "off" // Android system animation scales during the runs
}

type Tool = {
  id: string // "tapsmith", "tapsmith-trace", "maestro", "appium", "detox", "e2e", "mobilewright"
  name: string // display name, e.g. "Tapsmith (tracing on)"
  version: string
  url: string // the project's homepage
  license: string // SPDX id
  highlight: boolean // true for Tapsmith's own entries
}

type Scenario = {
  id: string // "S1".."S7", "R1".."R5", "J1"
  kind: "speed" | "reliability" | "journey" | "suite" // suite: several files run by one command
  members?: string[] // a suite run's scenario ids, e.g. ["S1", "S2", "J1"]
  title: string // e.g. "20 sequential taps"
  description: string // one sentence on what it isolates
}

type Result =
  | {
      tool: string
      platform: "android" | "ios"
      scenario: string
      status: "measured"
      runs: number // timed runs (warm-ups excluded)
      passed: number
      passRate: number // 0..1
      // Timing stats over passed runs only; null when none passed.
      medianMs: number | null
      p90Ms: number | null
      minMs: number | null
      maxMs: number | null
      lowPassRate: boolean // passRate < 0.8: show the time greyed out with a footnote
      timesMs?: number[] // every passing run's time, sorted (from December 2026)
      failedMs?: number[] // how long each failed run took before it failed
      note?: { text: string; url?: string } | null // hand-written (summarize.mjs --notes): why it failed
    }
  | {
      tool: string
      platform: "android" | "ios"
      scenario: string
      status: "unsupported"
      reason: string // e.g. "Detox can't tap system permission dialogs"
      docsUrl: string | null
    }

type Video = {
  platform: "android" | "ios"
  scenario: "J1"
  file: string // file name on the `benchmark-videos` GitHub release, e.g. "j1-android.mp4"
  poster: string // poster image file name on the same release
  tools: string[] // Tool.ids, left to right / top to bottom as composited
}
```
