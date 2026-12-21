#!/usr/bin/env node

// Copies the newest benchmark summary (benchmarks/results/<YYYY-MM-DD>-summary.json,
// format in benchmarks/RESULTS-FORMAT.md) into src/data/benchmarks.json for the
// /benchmarks page, or writes `null` when there is none, so the page shows its
// "coming soon" state. Then fetches the J1 videos and posters the summary names
// from the rolling `benchmark-videos` GitHub release into public/benchmarks/.
//
// To publish new videos:
//   gh release upload benchmark-videos j1-android.mp4 j1-android.jpg --clobber
//
// Failures never break the build: an unreadable or unknown-version summary is
// treated as no summary, and a video that can't be fetched is left out of the
// page (it only renders videos whose files exist).

import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isSafeAssetName, SCHEMA_VERSION } from '../src/lib/benchmarks.ts'

const REPO = 'tapsmith/tapsmith'
const RELEASE_URL = `https://github.com/${REPO}/releases/download/benchmark-videos`
const WEBSITE = resolve(import.meta.dirname, '..')

export const DEFAULTS = {
  resultsDir: resolve(WEBSITE, '..', 'benchmarks', 'results'),
  outFile: join(WEBSITE, 'src', 'data', 'benchmarks.json'),
  videoDir: join(WEBSITE, 'public', 'benchmarks'),
}

const SUMMARY_FILE = /^\d{4}-\d{2}-\d{2}-summary\.json$/

/** The newest `<YYYY-MM-DD>-summary.json` among file names, or null. ISO dates sort as strings. */
export function newestSummaryFile(names) {
  const summaries = names.filter((name) => SUMMARY_FILE.test(name)).sort()
  return summaries.at(-1) ?? null
}

/** Why a parsed summary can't be rendered, or null when it can. */
export function summaryProblem(summary, { allowSample }) {
  if (summary === null || typeof summary !== 'object' || Array.isArray(summary)) {
    return 'not a JSON object'
  }
  if (summary.schemaVersion !== SCHEMA_VERSION) {
    return `schemaVersion ${JSON.stringify(summary.schemaVersion)}, this site reads ${SCHEMA_VERSION}`
  }
  if (typeof summary.runDate !== 'string') return 'missing runDate'
  if (typeof summary.environment !== 'object' || summary.environment === null) {
    return 'missing environment'
  }
  for (const key of ['tools', 'scenarios', 'results', 'videos']) {
    if (!Array.isArray(summary[key])) return `missing ${key}[]`
  }
  if (summary._sample === true && !allowSample) {
    return 'it is sample data (website/scripts/fixtures), which is never published from CI'
  }
  return null
}

/**
 * Reads the newest summary in resultsDir. Returns { summary, file } or
 * { summary: null, file, reason } when there is none or it can't be used.
 */
export function readNewestSummary(resultsDir, { allowSample }) {
  const names = existsSync(resultsDir) ? readdirSync(resultsDir) : []
  const file = newestSummaryFile(names)
  if (!file) return { summary: null, file: null, reason: 'no summary in benchmarks/results' }
  let summary
  try {
    summary = JSON.parse(readFileSync(join(resultsDir, file), 'utf8'))
  } catch (err) {
    return { summary: null, file, reason: `unreadable (${err.message})` }
  }
  const problem = summaryProblem(summary, { allowSample })
  if (problem) return { summary: null, file, reason: problem }
  return { summary, file }
}

/** Asset file names (videos and posters) a summary needs, de-duplicated, unsafe names dropped. */
export function videoAssets(summary) {
  const names = new Set()
  for (const video of summary?.videos ?? []) {
    for (const name of [video?.file, video?.poster]) {
      if (isSafeAssetName(name)) names.add(name)
    }
  }
  return [...names]
}

async function download(name, videoDir, fetchImpl, log) {
  const out = join(videoDir, name)
  // A previous download is good enough for dev builds; CI always starts from a
  // clean checkout, so deploys pick up the latest assets.
  if (existsSync(out) && statSync(out).size > 0) {
    log(`[sync-benchmarks] public/benchmarks/${name} already present, skipping fetch.`)
    return
  }
  const partial = `${out}.partial`
  try {
    const res = await fetchImpl(`${RELEASE_URL}/${name}`, { redirect: 'follow' })
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
    await pipeline(Readable.fromWeb(res.body), createWriteStream(partial))
    renameSync(partial, out)
    log(`[sync-benchmarks] Downloaded ${name} (${(statSync(out).size / 1e6).toFixed(1)}MB).`)
  } catch (err) {
    if (existsSync(partial)) unlinkSync(partial)
    log(`[sync-benchmarks] Could not fetch ${name} (${err.message}). Building without it.`)
  }
}

export async function syncBenchmarks({
  resultsDir = DEFAULTS.resultsDir,
  outFile = DEFAULTS.outFile,
  videoDir = DEFAULTS.videoDir,
  allowSample = !process.env.CI,
  fetchImpl = globalThis.fetch,
  log = console.log,
} = {}) {
  const { summary, file, reason } = readNewestSummary(resultsDir, { allowSample })
  mkdirSync(resolve(outFile, '..'), { recursive: true })
  writeFileSync(outFile, JSON.stringify(summary) + '\n')
  if (!summary) {
    log(
      file
        ? `[sync-benchmarks] Ignoring ${file}: ${reason}. The page shows "coming soon".`
        : `[sync-benchmarks] No benchmark summary yet. The page shows "coming soon".`,
    )
    return { summary: null, file }
  }
  log(`[sync-benchmarks] Using ${file}.`)
  const assets = videoAssets(summary)
  if (assets.length > 0) {
    mkdirSync(videoDir, { recursive: true })
    for (const name of assets) await download(name, videoDir, fetchImpl, log)
  }
  return { summary, file }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await syncBenchmarks()
  } catch (err) {
    // Never fail the build over the benchmarks page.
    console.warn(`[sync-benchmarks] ${err.message}. Building without benchmark data.`)
    try {
      writeFileSync(DEFAULTS.outFile, 'null\n')
    } catch {
      // The page also treats a missing file as no data.
    }
  }
}
