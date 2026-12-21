import assert from "node:assert/strict"
import { test } from "node:test"
import { compareControl, noteGaps, percentile, selectTools, summarize } from "./summary.mjs"

const scenarios = [{ id: "S2", file: "s2", kind: "speed", title: "t", description: "d" }]
const tool = { id: "x", name: "X", version: "1", url: "u", license: "MIT", highlight: false }
const run = (wallMs, passed = true, warmup = false) => ({ tool: "x", platform: "android", scenario: "S2", iteration: 0, warmup, wallMs, passed })
const file = (runs, extra = {}) => ({ startedAt: "2026-12-11T10:00:00Z", environment: { os: "macOS" }, tools: [tool], runs, ...extra })

test("percentile interpolates and handles empty input", () => {
  assert.equal(percentile([], 0.5), null)
  assert.equal(percentile([10], 0.9), 10)
  assert.equal(percentile([10, 20, 30, 40], 0.5), 25)
  assert.equal(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 0.9), 91)
})

test("summarize excludes warm-ups and failed runs from timings", () => {
  const s = summarize([file([run(999, true, true), run(100), run(300), run(200), run(50, false)])], scenarios)
  const [r] = s.results
  assert.equal(r.runs, 4)
  assert.equal(r.passed, 3)
  assert.equal(r.passRate, 0.75)
  assert.equal(r.medianMs, 200)
  assert.equal(r.minMs, 100)
  assert.equal(r.maxMs, 300)
  assert.equal(r.lowPassRate, true)
  assert.equal(s.runDate, "2026-12-11")
})

test("summarize gives null timings when nothing passed", () => {
  const [r] = summarize([file([run(10, false)])], scenarios).results
  assert.equal(r.medianMs, null)
  assert.equal(r.passRate, 0)
})

test("summarize carries unsupported scenarios", () => {
  const s = summarize([file([], { unsupported: [{ tool: "x", platform: "ios", scenario: "S7", reason: "r", docsUrl: null }] })], scenarios)
  assert.deepEqual(s.results, [{ tool: "x", platform: "ios", scenario: "S7", status: "unsupported", reason: "r", docsUrl: null }])
})

test("summarize refuses mixed tool versions and duplicate results", () => {
  const other = { ...file([run(1)]), tools: [{ ...tool, version: "2" }] }
  assert.throws(() => summarize([file([run(1)]), other], scenarios), /two versions/)
  assert.throws(() => summarize([file([run(1)]), file([run(1)])], scenarios), /more than one runs file/)
})

const toolY = { ...tool, id: "y", name: "Y", version: "2" }
const runOf = (t, wallMs, extra = {}) => ({ tool: t, platform: "android", scenario: "S2", iteration: 1, warmup: false, wallMs, passed: true, ...extra })

test("selectTools keeps only the named tools' entries, runs and unsupported scenarios", () => {
  const f = file([runOf("x", 100), runOf("y", 200)], {
    tools: [tool, toolY],
    unsupported: [{ tool: "y", platform: "ios", scenario: "S7", reason: "r", docsUrl: null }],
    excluded: [{ ...runOf("y", 1), reason: "stall" }],
  })
  const only = selectTools(f, ["x"])
  assert.deepEqual(
    only.tools.map((t) => t.id),
    ["x"],
  )
  assert.deepEqual(
    only.runs.map((r) => r.tool),
    ["x"],
  )
  assert.deepEqual(only.unsupported, [])
  assert.deepEqual(only.excluded, [])
  assert.throws(() => selectTools(f, ["z"]), /no z runs/)
})

test("one tool may come from one session and another from a second, but not the same tool twice", () => {
  const a = file([runOf("x", 100), runOf("y", 999)], { tools: [tool, toolY] })
  const b = file([runOf("y", 200)], { tools: [toolY], startedAt: "2026-12-18T02:00:00Z" })
  const s = summarize([selectTools(a, ["x"]), b], scenarios)
  assert.deepEqual(
    s.results.map((r) => [r.tool, r.medianMs]),
    [
      ["x", 100],
      ["y", 200],
    ],
  )
  assert.equal(s.runDate, "2026-12-18", "the date of the newest data")
  assert.deepEqual(
    s.sessions.map((x) => [x.startedAt, x.tools]),
    [
      ["2026-12-11T10:00:00Z", ["x"]],
      ["2026-12-18T02:00:00Z", ["y"]],
    ],
  )
  assert.throws(() => summarize([a, b], scenarios), /more than one runs file/)
})

test("maxRuns keeps the first timed runs of each tool and scenario, after the warm-up", () => {
  const runs = [runOf("x", 999, { warmup: true }), runOf("x", 100), runOf("x", 200), runOf("x", 300, { passed: false })]
  const [r] = summarize([file(runs)], scenarios, [], { maxRuns: 2 }).results
  assert.equal(r.runs, 2)
  assert.equal(r.passRate, 1)
  assert.equal(r.medianMs, 150)
})

test("compareControl gives control ÷ published per scenario, over scenarios both timed", () => {
  const published = [
    { tool: "y", platform: "android", scenario: "S1", status: "measured", medianMs: 1000 },
    { tool: "y", platform: "android", scenario: "S2", status: "measured", medianMs: 2000 },
    { tool: "y", platform: "android", scenario: "S3", status: "measured", medianMs: null },
  ]
  const control = file(
    [runOf("y", 900, { scenario: "S1" }), runOf("y", 2100, { scenario: "S2" }), runOf("y", 500, { scenario: "S3" }), runOf("x", 1, { scenario: "S1" })],
    { tools: [tool, toolY] },
  )
  const c = compareControl(published, control, "y", null)
  assert.deepEqual(c, { platform: "android", tool: "y", startedAt: "2026-12-11T10:00:00Z", scenarios: 2, medianRatio: 0.975, minRatio: 0.9, maxRatio: 1.05 })
  assert.throws(() => compareControl([], control, "y", null), /no y times/)
})

test("results carry every passing time, failed-run durations and a hand-written note", () => {
  const runs = [runOf("x", 300), runOf("x", 100), runOf("x", 900, { passed: false })]
  const notes = [{ tool: "x", platform: "android", scenario: "S2", text: "why", url: "u" }]
  const [r] = summarize([file(runs)], scenarios, [], { notes }).results
  assert.deepEqual(r.timesMs, [100, 300])
  assert.deepEqual(r.failedMs, [900])
  assert.deepEqual(r.note, { text: "why", url: "u" })
  assert.equal(summarize([file(runs)], scenarios).results[0].note, null)
})

test("noteGaps lists failed results without a note and notes that match no failure", () => {
  const s2 = { id: "S3", file: "s3", kind: "speed", title: "t", description: "d" }
  const s3 = { id: "S4", file: "s4", kind: "speed", title: "t", description: "d" }
  const runs = [run(100), run(50, false), { ...run(100), scenario: "S3" }, { ...run(100, false), scenario: "S4" }]
  const notes = [
    { tool: "x", platform: "android", scenario: "S4", text: "Why S4 fails." },
    { tool: "x", platform: "ios", scenario: "S2", text: "From an older run." },
  ]
  const summary = summarize([file(runs)], [scenarios[0], s2, s3], [], { notes })
  assert.deepEqual(noteGaps(summary, notes), { unexplained: ["x android S2"], stale: ["x ios S2"] })
})
