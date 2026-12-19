# Benchmarks

Tapsmith against Maestro, Appium (WebdriverIO), Detox, e2e (by TesterArmy) and Mobilewright: the
same scenarios, on the same app, on the same emulator or simulator. The method is in
[SPEC.md](SPEC.md). The results, once published, are on [tapsmith.dev/benchmarks](https://tapsmith.dev/benchmarks/).

| Folder | What it is |
|---|---|
| `app/` | The benchmark app (Expo, React Native): a hub screen with one entry per scenario |
| `suites/<tool>/` | Each tool's tests, written the way that tool's docs recommend. Its `package.json` (or for Maestro, the installed CLI) pins the tool's version |
| `run.mjs` | The harness: runs the suites and times each tool's command |
| `summarize.mjs` | Turns runs into the summary the website reads ([RESULTS-FORMAT.md](RESULTS-FORMAT.md)) |
| `video.mjs` | Composites screen recordings into the side-by-side video |
| `results/` | Published runs and summaries |

## Scenarios

| ID | Scenario | Kind |
|---|---|---|
| S1 | Launch to first assertion | speed |
| S2 | 20 sequential taps | speed |
| S3 | Type 50 characters | speed |
| S4 | Scroll a 500-row list to row 420 and tap it | speed |
| S5 | 10 tab switches, 5 pushes and 5 pops | speed |
| S6 | Wait for content that arrives 2 s after a tap | speed |
| S7 | Accept the system location-permission dialog | speed |
| R1 | Taps beside an auto-paging carousel | reliability |
| R2 | A toast shown for 1.5 s | reliability |
| R3 | A button the keyboard covers | reliability |
| R4 | An overlay that slides in late and swallows taps | reliability |
| R5 | A PIN pad that animates in | reliability |
| J1 | Shop journey: sign in, search, options, basket, checkout (about 40 steps) | journey |

## Setup

Needs macOS with Xcode, the Android SDK (with an emulator), a JDK 17, Node.js 22.12+, CocoaPods,
[Maestro](https://docs.maestro.dev/getting-started/installing-maestro) and ffmpeg (for videos).

Maestro runs on the JDK in `BENCH_MAESTRO_JAVA_HOME` (default `/opt/homebrew/opt/openjdk`). On
Apple silicon that must be an arm64 JDK: an x86_64 one runs under Rosetta and slows every Maestro
run (its own startup took 4.7 s against 1.9 s). The results record the Java version and architecture
in Maestro's version string.

```bash
cd benchmarks
npm ci && npm run setup          # every suite's dependencies, and Appium's drivers
app/build.sh android             # the release build every tool runs…
app/build.sh android detox       # …and Detox's instrumented one
app/build.sh ios
app/build.sh ios detox
```

## Run

Boot one emulator or simulator and pass it to the harness. Run one platform at a time (the harness
refuses a second timed run) and keep the machine otherwise idle. Before each run it waits until the
device is idle (`--max-device-cpu`, default 0.5 cores) and the rest of the machine is near its
desktop baseline (`--max-other-cpu`, default 2 cores), measured over one second, twice in a row.

```bash
node run.mjs --platform android --device emulator-5554
node run.mjs --platform ios --device <simulator UDID>
node summarize.mjs results/<timestamp>-android-runs.json results/<timestamp>-ios-runs.json
```

Useful options:

- `--tool tapsmith,maestro` and `--scenario S2,J1` to run a subset.
- `--resume results/<file>-runs.json` carries on an interrupted timed run, with the same options.
  It refuses if a tool's version has changed, skips every run the file already has, and first gives
  each tool one untimed warm-up (the device may have been rebooted). A run that the environment
  rather than the tool failed (a stalled device, say) can be moved by hand from `runs` to
  `excluded`, with a reason; a resume then does it again.
- `--verify`: each scenario once per tool, no warm-up, into `results/verify/`. Use it after changing
  a suite or the app.
- `--runs 10`, `--reliability-runs 50`, `--warmup 1`: the defaults.

Each run's full output is in `logs/<timestamp>/`.

## Published results (December 2026)

`results/2026-12-18-summary.json` takes each tool from the session that measured it, all on one
machine, capped at 25 runs per reliability scenario:

```bash
node summarize.mjs \
  'results/2026-12-18T02-20-22-android-runs.json#tapsmith,tapsmith-trace' \
  'results/2026-12-18T07-49-12-ios-runs.json#tapsmith,tapsmith-trace' \
  results/2026-12-12T21-28-56-android-runs.json \
  'results/2026-12-12T23-47-19-ios-runs.json#maestro,appium,detox' \
  'results/2026-12-12T10-19-46-android-runs.json#appium,detox' \
  results/2026-12-13T23-43-02-android-runs.json results/2026-12-13T19-45-43-ios-runs.json \
  --max-runs 25 \
  --control 'results/2026-12-18T02-20-22-android-runs.json#mobilewright' \
  --control 'results/2026-12-18T07-49-12-ios-runs.json#mobilewright'
```

- `2026-12-12T10-19-46-android-runs.json`: Appium and Detox on Android, interleaved (with a
  Tapsmith build that is no longer published). The emulator stalled after about 10.5 hours; it was
  rebooted and the run resumed twice. The runs the stall failed, and the first cold runs after the
  reboot, are in `excluded` with the reason.
- `2026-12-12T21-28-56-android-runs.json`: Maestro on Android, rerun on a native arm64 JDK (the
  first run used an x86_64 JDK under Rosetta).
- `2026-12-12T23-47-19-ios-runs.json`: Maestro, Appium and Detox on iOS, interleaved.
- `2026-12-13T19-45-43-ios-runs.json` and `2026-12-13T23-43-02-android-runs.json`: e2e and
  Mobilewright, rerun once the harness stopped the host daemons they leave behind, so that every
  tool starts cold. Mobilewright's numbers matched its first run to within about 2%; e2e's were
  0.4 s (Android) to 1 s (iOS) slower.
- `2026-12-18T02-20-22-android-runs.json` and `2026-12-18T07-49-12-ios-runs.json`: Tapsmith from
  main (9da31b55), with Mobilewright again as a control on drift. Xcode had moved from 27.2 to
  27.3. Android ran 50 runs per reliability scenario by mistake; the summary keeps the first 25 of
  each, as for every other tool. The iOS run was paused once (to free the machine) and resumed.
  Mobilewright ran a median 2.8% (Android) and 4.6% (iOS) faster than in its published session, so
  these sessions favour Tapsmith by about that much; the page says so.

Mobilewright's control runs are only compared, never published.

## Videos

```bash
node run.mjs --platform ios --device <UDID> --record --scenario J1
node video.mjs videos/raw/<timestamp>/<timestamp>-ios-runs.json --out videos
```

`video.mjs` writes `videos/j1-ios.mp4`, a poster image and the `videos` entry for the summary
(`node summarize.mjs … --videos videos.json`, a JSON array of those entries). The website fetches
the files from the `benchmark-videos` GitHub release:
`gh release upload benchmark-videos videos/j1-*.mp4 videos/j1-*-poster.jpg --clobber`.

## Disagree with a suite?

Open a pull request. Changes that make a suite more idiomatic are welcome even when they make that
tool faster.
