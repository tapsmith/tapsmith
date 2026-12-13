#!/usr/bin/env node
// Runs the benchmark: every tool's suite against one emulator or simulator, one scenario per
// CLI invocation, timed as the wall clock of the tool's command from spawn to exit.
//
//   node run.mjs --platform android --device emulator-5554
//   node run.mjs --platform ios --device <simulator UDID> --tool tapsmith,maestro --scenario S2,J1
//   node run.mjs --platform android --device emulator-5554 --verify     (1 run each, no warm-up)
//   node run.mjs --platform ios --device <UDID> --record --scenario J1  (screen recordings for videos)
//   node run.mjs --platform android --device emulator-5554 --resume results/<file>-runs.json
//     (carries on an interrupted timed run: same options, skips every run the file already has)
//
// Before every run, untimed: the tool's build of the app is installed, the app's data and
// permissions are reset, and every tool's on-device agent is stopped. Runs interleave the tools
// (round-robin per iteration), so drift on the host never lands on one tool.
// Writes results/<timestamp>-<platform>-runs.json (results/verify/ with --verify) as it goes, and logs
// to logs/<date>/. summarize.mjs turns runs files into the summary the website reads.
import { spawn } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { cpuNow, createDevice, describeHost, loadAverage, sh } from "./lib/device.mjs"
import { BENCH, SCENARIOS, TOOL_ENV, TOOLS, unsupportedFor } from "./lib/tools.mjs"

const { values: opts } = parseArgs({
  options: {
    platform: { type: "string" },
    device: { type: "string" },
    tool: { type: "string" },
    scenario: { type: "string" },
    runs: { type: "string", default: "10" },
    "reliability-runs": { type: "string", default: "50" },
    warmup: { type: "string", default: "1" },
    timeout: { type: "string", default: "300" },
    verify: { type: "boolean", default: false },
    record: { type: "boolean", default: false },
    // Quiet host, in CPU cores: the device itself idle, and the rest of the machine near its desktop
    // baseline (about 1 core here: window server, wallpaper, menu-bar apps).
    "max-device-cpu": { type: "string", default: "0.5" },
    "max-other-cpu": { type: "string", default: "2" },
    resume: { type: "string" },
  },
})

const platform = opts.platform
if (platform !== "android" && platform !== "ios") fail("--platform android|ios is required")
if (!opts.device) fail("--device <adb serial | simulator UDID> is required")
if (opts.resume && (opts.verify || opts.record)) fail("--resume is for timed runs, not --verify or --record")
const pick = (list, csv, key) => {
  if (!csv) return list
  const wanted = csv.split(",").map((s) => s.trim())
  const unknown = wanted.filter((w) => !list.some((x) => x[key] === w))
  if (unknown.length) fail(`unknown ${key === "id" ? "id" : key}: ${unknown.join(", ")}`)
  return list.filter((x) => wanted.includes(x[key]))
}
const tools = pick(TOOLS, opts.tool, "id")
const scenarios = pick(SCENARIOS, opts.scenario, "id")
const timedRuns = (s) => (opts.verify || opts.record ? 1 : s.kind === "reliability" ? Number(opts["reliability-runs"]) : Number(opts.runs))
const warmups = opts.verify || opts.record ? 0 : Number(opts.warmup)

// A timed run has the machine to itself: a second harness (the other platform, say) would load the
// host and share tool state (Appium's extension home, for one). Verify runs skip this.
const lockFile = path.join(BENCH, "logs", ".timed-run.lock")
if (!opts.verify) {
  mkdirSync(path.dirname(lockFile), { recursive: true })
  try {
    const holder = Number(readFileSync(lockFile, "utf8"))
    process.kill(holder, 0)
    console.error(`run.mjs: another timed run (pid ${holder}) is in progress; run one platform at a time.`)
    process.exit(1)
  } catch {}
  writeFileSync(lockFile, String(process.pid))
  process.on("exit", () => rmSync(lockFile, { force: true }))
}

// The tool's process running now: killed with its whole group if the harness is interrupted.
let current = null
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (current) {
      try {
        process.kill(-current.pid, "SIGKILL")
      } catch {}
    }
    stopLeftovers()
    process.exit(130)
  })
}

const device = createDevice(platform, opts.device)
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)
const logDir = path.join(BENCH, "logs", stamp)
const outDir = opts.verify ? path.join(BENCH, "results", "verify") : opts.record ? path.join(BENCH, "videos", "raw", stamp) : path.join(BENCH, "results")
mkdirSync(logDir, { recursive: true })
mkdirSync(outDir, { recursive: true })
const outFile = opts.resume ? path.resolve(opts.resume) : path.join(outDir, `${stamp}-${platform}-runs.json`)

const toolVersion = (tool) => {
  try {
    return tool.version((cmd, args) => sh(cmd, args, { cwd: tool.dir })) ?? "unknown"
  } catch {
    return "unknown"
  }
}
const record = opts.resume ? resumed() : {
  schemaVersion: 1,
  startedAt: new Date().toISOString(),
  finishedAt: null,
  environment: { ...describeHost(), [platform]: device.describe(), animations: "on" },
  tools: tools.map((t) => ({ id: t.id, name: t.name, version: toolVersion(t), url: t.url, license: t.license, highlight: t.highlight })),
  unsupported: tools.flatMap((t) =>
    unsupportedFor(t)
      .filter((u) => u.platforms.includes(platform))
      .map((u) => ({ tool: t.id, platform, scenario: u.scenario, reason: u.reason, docsUrl: u.docsUrl ?? null })),
  ),
  runs: [],
}
const save = () => writeFileSync(outFile, JSON.stringify(record, null, 2) + "\n")
save()

// Resuming: the same tools at the same versions on the same platform, or the runs wouldn't compare.
// The device may have been rebooted since, so each resume records the environment it ran in.
function resumed() {
  const prior = JSON.parse(readFileSync(outFile, "utf8"))
  if (prior.runs[0] && prior.runs[0].platform !== platform) fail(`${opts.resume} is a ${prior.runs[0].platform} run`)
  for (const t of tools) {
    const was = prior.tools.find((p) => p.id === t.id)
    if (!was) fail(`${opts.resume} has no ${t.id} runs to resume`)
    const now = toolVersion(t)
    if (was.version !== now) fail(`${t.id} is ${now} now, but ${opts.resume} ran ${was.version}`)
  }
  prior.finishedAt = null
  prior.resumes = [...(prior.resumes ?? []), { startedAt: new Date().toISOString(), environment: { ...describeHost(), [platform]: device.describe() } }]
  return prior
}
const done = (tool, scenario, iteration) => record.runs.some((r) => r.tool === tool.id && r.scenario === scenario.id && r.iteration === iteration)

const isUnsupported = (tool, scenario) => record.unsupported.some((u) => u.tool === tool.id && u.scenario === scenario.id)

// Interleave: for each iteration, every scenario, every tool.
const maxIterations = Math.max(...scenarios.map((s) => warmups + timedRuns(s)))
log(`${platform} ${opts.device}: ${tools.map((t) => t.id).join(", ")} × ${scenarios.map((s) => s.id).join(", ")}`)
log(`results → ${path.relative(BENCH, outFile)}, logs → ${path.relative(BENCH, logDir)}`)
// A resume follows a break (often a device reboot), so each tool first gets one untimed run of the
// next scenario it has to do, as the original run's warm-up did. Recorded as iteration -1.
if (opts.resume) {
  for (const tool of tools) {
    const next = pending().find((p) => p.tool === tool)
    if (next) await runOnce(tool, next.scenario, -1)
  }
}
for (let iteration = 0; iteration < maxIterations; iteration++) {
  for (const scenario of scenarios) {
    if (iteration >= warmups + timedRuns(scenario)) continue
    for (const tool of tools) {
      if (isUnsupported(tool, scenario) || done(tool, scenario, iteration)) continue
      await runOnce(tool, scenario, iteration)
    }
  }
}
record.finishedAt = new Date().toISOString()
save()
stopLeftovers()
log("done")

function pending() {
  const list = []
  for (let iteration = 0; iteration < maxIterations; iteration++) {
    for (const scenario of scenarios) {
      if (iteration >= warmups + timedRuns(scenario)) continue
      for (const tool of tools) if (!isUnsupported(tool, scenario) && !done(tool, scenario, iteration)) list.push({ tool, scenario, iteration })
    }
  }
  return list
}

async function runOnce(tool, scenario, iteration) {
  const warmup = iteration < warmups
  const label = `${tool.id} ${scenario.id} #${iteration < 0 ? "resume warm-up" : warmup ? "warm-up" : iteration - warmups + 1}`
  device.ensureBuild(tool.build)
  device.reset()
  stopLeftovers()
  // Wait for a quiet host: the device done with the last run, and no build or other emulator
  // running. Two quiet samples in a row, for at most about 5 minutes; then the run goes ahead and
  // its CPU figures say how busy the host was. (Verify runs check the suites, not timings, so they
  // don't wait.)
  let cpu = cpuNow(platform, opts.device)
  const isQuiet = (c) => c.device <= Number(opts["max-device-cpu"]) && c.other <= Number(opts["max-other-cpu"])
  for (let i = 0, quietInARow = 0; !opts.verify && i < 100 && quietInARow < 2; i++) {
    quietInARow = isQuiet(cpu) ? quietInARow + 1 : 0
    if (quietInARow < 2) {
      await sleep(1000)
      cpu = cpuNow(platform, opts.device)
    }
  }
  const load = loadAverage()

  const logFile = path.join(logDir, `${tool.id}-${platform}-${scenario.id}-${iteration}.log`)
  const [cmd, args] = tool.command({ scenario, platform, device: opts.device })
  const env = { ...process.env, ...TOOL_ENV, ...tool.env, BENCH_PLATFORM: platform, BENCH_DEVICE: opts.device, FORCE_COLOR: "0", CI: "1" }

  let stopRecording = null
  if (opts.record) {
    stopRecording = device.record(path.join(outDir, `${tool.id}-${platform}-${scenario.id}.mp4`))
    await sleep(1500) // the recorder's first frames
  }
  const recordingStart = Date.now()
  const started = performance.now()
  const { code, output } = await execTimed(cmd, args, { cwd: tool.dir, env }, Number(opts.timeout) * 1000)
  const wallMs = Math.round(performance.now() - started)
  if (stopRecording) {
    await sleep(1500)
    await stopRecording()
  }
  writeFileSync(logFile, output)

  const passed = code === 0
  record.runs.push({
    tool: tool.id,
    platform,
    scenario: scenario.id,
    iteration,
    warmup,
    wallMs,
    passed,
    error: passed ? null : output.trim().split("\n").slice(-15).join("\n"),
    log: path.relative(BENCH, logFile),
    loadAverage: Math.round(load * 100) / 100,
    hostCpu: cpu,
    ...(opts.record ? { recording: { file: `${tool.id}-${platform}-${scenario.id}.mp4`, commandStartMs: 1500, epochMs: recordingStart } } : {}),
  })
  save()
  log(`${label}: ${(wallMs / 1000).toFixed(1)} s ${passed ? "pass" : "FAIL"}`)
}

// Every tool starts cold: a background process a tool left running would make its next run warm, so
// it is stopped before each run. That is anything running from a suite folder (e2e's agent-device
// daemon, Mobilewright's mobilecli daemon) and the host side of e2e's iOS runner, which detaches from
// its run (its xcodebuild and the helpers it serves from ~/.agent-device). Nothing else is touched.
function stopLeftovers() {
  const LEFTOVER_PATTERNS = [path.join(BENCH, "suites") + path.sep, "AgentDeviceRunnerUITests", `${path.sep}.agent-device${path.sep}`]
  for (const line of sh("ps", ["-A", "-o", "pid=,command="]).split("\n")) {
    const m = line.trim().match(/^(\d+) (.*)$/)
    if (!m || Number(m[1]) === process.pid || !LEFTOVER_PATTERNS.some((p) => m[2].includes(p))) continue
    try {
      process.kill(Number(m[1]), "SIGKILL")
    } catch {}
  }
}

function execTimed(cmd, args, options, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...options, stdio: ["ignore", "pipe", "pipe"], detached: true })
    current = child
    let output = ""
    child.stdout.on("data", (d) => (output += d))
    child.stderr.on("data", (d) => (output += d))
    const timer = setTimeout(() => {
      output += `\n[bench] timed out after ${timeoutMs / 1000} s\n`
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch {}
    }, timeoutMs)
    child.on("error", (err) => {
      clearTimeout(timer)
      resolve({ code: -1, output: output + `\n[bench] ${err.message}\n` })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      // Anything the tool left running (a server its runner started, say) goes with it, so no
      // run inherits another's processes. Untimed: the clock stopped at exit.
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch {}
      resolve({ code, output })
    })
  })
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}
function log(message) {
  console.log(`[${new Date().toTimeString().slice(0, 8)}] ${message}`)
}
function fail(message) {
  console.error(`run.mjs: ${message}`)
  process.exit(2)
}
