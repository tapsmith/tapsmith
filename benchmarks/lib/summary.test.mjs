import assert from "node:assert/strict"
import { test } from "node:test"
import { percentile, summarize } from "./summary.mjs"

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
