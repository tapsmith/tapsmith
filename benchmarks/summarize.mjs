#!/usr/bin/env node
// Aggregates runs files (from run.mjs) into the summary the website reads:
//   node summarize.mjs results/<ts>-android-runs.json results/<ts>-ios-runs.json [--videos videos.json]
// Writes results/<run date>-summary.json. Format: RESULTS-FORMAT.md.
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { BENCH, SCENARIOS } from "./lib/tools.mjs"
import { summarize } from "./lib/summary.mjs"

const { values, positionals } = parseArgs({ allowPositionals: true, options: { videos: { type: "string" }, out: { type: "string" } } })
if (positionals.length === 0) {
  console.error("usage: node summarize.mjs <runs.json>... [--videos videos.json] [--out file]")
  process.exit(2)
}
const files = positionals.map((f) => JSON.parse(readFileSync(f, "utf8")))
const videos = values.videos ? JSON.parse(readFileSync(values.videos, "utf8")) : []
const summary = summarize(files, SCENARIOS, videos)
const out = values.out ?? path.join(BENCH, "results", `${summary.runDate}-summary.json`)
writeFileSync(out, JSON.stringify(summary, null, 2) + "\n")
console.log(`wrote ${path.relative(process.cwd(), out)}`)
