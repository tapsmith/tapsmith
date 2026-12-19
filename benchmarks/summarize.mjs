#!/usr/bin/env node
// Aggregates runs files (from run.mjs) into the summary the website reads:
//   node summarize.mjs results/<ts>-android-runs.json results/<ts>-ios-runs.json [--videos videos.json]
// Writes results/<run date>-summary.json. Format: RESULTS-FORMAT.md.
//
// When tools were measured in different sessions, take each from the session that measured it by
// naming them after a `#`, and cap every session at the same number of runs:
//   node summarize.mjs 'results/a-ios-runs.json#tapsmith,tapsmith-trace' 'results/b-ios-runs.json#maestro' \
//     --max-runs 25 --control 'results/a-ios-runs.json#mobilewright'
// --control reports how a tool's times in another session compare with its published ones: a check
// on how much the host drifted between sessions. Its runs are never published as results.
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { BENCH, SCENARIOS } from "./lib/tools.mjs"
import { noteGaps, selectTools, summarize } from "./lib/summary.mjs"

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    videos: { type: "string" },
    out: { type: "string" },
    "max-runs": { type: "string" },
    control: { type: "string", multiple: true, default: [] },
    notes: { type: "string" },
  },
})
if (positionals.length === 0) {
  console.error(
    "usage: node summarize.mjs <runs.json>[#tool,...]... [--max-runs n] [--control <runs.json>#tool]... [--notes notes.json] [--videos videos.json] [--out file]",
  )
  process.exit(2)
}

// "file.json#a,b" → the file narrowed to tools a and b; "file.json" → the whole file.
function load(arg) {
  const [file, tools] = arg.split("#")
  const runs = JSON.parse(readFileSync(file, "utf8"))
  return tools ? selectTools(runs, tools.split(",")) : runs
}

const maxRuns = values["max-runs"] == null ? null : Number(values["max-runs"])
if (maxRuns != null && !(Number.isInteger(maxRuns) && maxRuns > 0)) {
  console.error("--max-runs must be a positive whole number")
  process.exit(2)
}
const controls = values.control.map((arg) => {
  const [file, tool] = arg.split("#")
  if (!tool || tool.includes(",")) {
    console.error(`--control takes one tool: <runs.json>#<tool>, not ${arg}`)
    process.exit(2)
  }
  return { file: load(`${file}#${tool}`), tool }
})
const files = positionals.map(load)
const videos = values.videos ? JSON.parse(readFileSync(values.videos, "utf8")) : []
// results/notes.json: [{ tool, platform, scenario, text, url? }], why a tool failed a scenario.
const notes = values.notes ? JSON.parse(readFileSync(values.notes, "utf8")) : []
const summary = summarize(files, SCENARIOS, videos, { maxRuns, controls, notes })
const out = values.out ?? path.join(BENCH, "results", `${summary.runDate}-summary.json`)
writeFileSync(out, JSON.stringify(summary, null, 2) + "\n")
console.log(`wrote ${path.relative(process.cwd(), out)}`)
const gaps = noteGaps(summary, notes)
if (gaps.unexplained.length > 0) {
  console.warn(`no note for ${gaps.unexplained.length} failed result(s), so the page gives no reason for them:`)
  for (const k of gaps.unexplained) console.warn(`  ${k}`)
}
if (gaps.stale.length > 0) {
  console.warn(`${gaps.stale.length} note(s) match no failed result, so the page doesn't show them:`)
  for (const k of gaps.stale) console.warn(`  ${k}`)
}
