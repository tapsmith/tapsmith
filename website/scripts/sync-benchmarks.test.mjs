import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import {
  formatDelta,
  formatPassRate,
  formatPercent,
  formatSeconds,
  isSafeAssetName,
  scenarioBars,
  tracingCost,
} from '../src/lib/benchmarks.ts'
import {
  newestSummaryFile,
  readNewestSummary,
  syncBenchmarks,
  videoAssets,
} from './sync-benchmarks.mjs'

const SAMPLE = JSON.parse(
  readFileSync(new URL('./fixtures/benchmarks-summary.sample.json', import.meta.url), 'utf8'),
)

// A real-looking summary: the sample without its sample marker.
function realSummary(overrides = {}) {
  const { _sample: _s, _comment: _c, ...rest } = structuredClone(SAMPLE)
  return { ...rest, ...overrides }
}

const quiet = () => {}

describe('newestSummaryFile', () => {
  it('picks the newest date from the file name, not the listing order', () => {
    assert.equal(
      newestSummaryFile([
        '2026-03-01-summary.json',
        '2026-12-24-summary.json',
        '2026-11-30-summary.json',
      ]),
      '2026-12-24-summary.json',
    )
  })

  it('ignores runs files and other names', () => {
    assert.equal(
      newestSummaryFile([
        '2026-01-01-summary.json',
        '2027-01-01-runs.json',
        'latest-summary.json',
        '2027-01-01-summary.json.bak',
        'README.md',
      ]),
      '2026-01-01-summary.json',
    )
  })

  it('returns null when there is no summary', () => {
    assert.equal(newestSummaryFile([]), null)
    assert.equal(newestSummaryFile(['2026-01-01-runs.json']), null)
  })
})

describe('syncBenchmarks', () => {
  let dir
  let resultsDir
  let outFile
  let videoDir
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sync-benchmarks-'))
    resultsDir = join(dir, 'results')
    outFile = join(dir, 'data', 'benchmarks.json')
    videoDir = join(dir, 'videos')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const failingFetch = async () => {
    throw new Error('offline')
  }
  const read = () => JSON.parse(readFileSync(outFile, 'utf8'))

  it('writes null when the results directory does not exist', async () => {
    const { summary } = await syncBenchmarks({
      resultsDir,
      outFile,
      videoDir,
      fetchImpl: failingFetch,
      log: quiet,
    })
    assert.equal(summary, null)
    assert.equal(read(), null)
  })

  it('copies the newest summary', async () => {
    mkdirSync(resultsDir)
    writeFileSync(
      join(resultsDir, '2026-02-01-summary.json'),
      JSON.stringify(realSummary({ runDate: '2026-02-01' })),
    )
    writeFileSync(
      join(resultsDir, '2026-10-05-summary.json'),
      JSON.stringify(realSummary({ runDate: '2026-10-05' })),
    )
    writeFileSync(join(resultsDir, '2026-12-01-runs.json'), '{}')
    const { file } = await syncBenchmarks({
      resultsDir,
      outFile,
      videoDir,
      fetchImpl: failingFetch,
      log: quiet,
    })
    assert.equal(file, '2026-10-05-summary.json')
    assert.equal(read().runDate, '2026-10-05')
  })

  it('writes null for an unreadable or unknown-version newest summary, without throwing', async () => {
    mkdirSync(resultsDir)
    writeFileSync(join(resultsDir, '2026-02-01-summary.json'), '{ not json')
    assert.equal(readNewestSummary(resultsDir, { allowSample: true }).summary, null)
    await syncBenchmarks({ resultsDir, outFile, videoDir, fetchImpl: failingFetch, log: quiet })
    assert.equal(read(), null)

    writeFileSync(
      join(resultsDir, '2026-03-01-summary.json'),
      JSON.stringify(realSummary({ schemaVersion: 2 })),
    )
    const { reason } = readNewestSummary(resultsDir, { allowSample: true })
    assert.match(reason, /schemaVersion 2/)
  })

  it('refuses sample data unless allowed (CI never publishes it)', async () => {
    mkdirSync(resultsDir)
    writeFileSync(join(resultsDir, '2026-01-01-summary.json'), JSON.stringify(SAMPLE))
    assert.equal(readNewestSummary(resultsDir, { allowSample: false }).summary, null)
    assert.equal(readNewestSummary(resultsDir, { allowSample: true }).summary._sample, true)
  })

  it('fetches each video and poster once, and keeps going when a fetch fails', async () => {
    mkdirSync(resultsDir)
    writeFileSync(join(resultsDir, '2026-01-01-summary.json'), JSON.stringify(realSummary()))
    const requested = []
    const fetchImpl = async (url) => {
      requested.push(url)
      if (url.endsWith('.jpg')) return new Response(null, { status: 404 })
      return new Response('video-bytes')
    }
    await syncBenchmarks({ resultsDir, outFile, videoDir, fetchImpl, log: quiet })
    assert.deepEqual(requested.sort(), [
      'https://github.com/tapsmith/tapsmith/releases/download/benchmark-videos/j1-android-sample.jpg',
      'https://github.com/tapsmith/tapsmith/releases/download/benchmark-videos/j1-android-sample.mp4',
      'https://github.com/tapsmith/tapsmith/releases/download/benchmark-videos/j1-ios-sample.jpg',
      'https://github.com/tapsmith/tapsmith/releases/download/benchmark-videos/j1-ios-sample.mp4',
    ])
    assert.equal(readFileSync(join(videoDir, 'j1-ios-sample.mp4'), 'utf8'), 'video-bytes')
    assert.equal(existsSync(join(videoDir, 'j1-ios-sample.jpg')), false)
    assert.equal(existsSync(join(videoDir, 'j1-ios-sample.jpg.partial')), false)
  })

  it('fetches nothing when there is no summary', async () => {
    let calls = 0
    await syncBenchmarks({
      resultsDir,
      outFile,
      videoDir,
      fetchImpl: async () => {
        calls++
        return new Response('x')
      },
      log: quiet,
    })
    assert.equal(calls, 0)
    assert.equal(existsSync(videoDir), false)
  })
})

describe('videoAssets', () => {
  it('drops names that are not plain file names', () => {
    const summary = {
      videos: [
        { file: 'j1.mp4', poster: '../../secret.jpg' },
        { file: 'sub/dir.mp4', poster: 'j1.jpg' },
        { file: 'j1.mp4', poster: null },
      ],
    }
    assert.deepEqual(videoAssets(summary), ['j1.mp4', 'j1.jpg'])
    assert.equal(isSafeAssetName('.hidden'), false)
  })
})

describe('formatting', () => {
  it('formats milliseconds as seconds with precision by magnitude', () => {
    assert.equal(formatSeconds(850), '0.85 s')
    assert.equal(formatSeconds(4321), '4.32 s')
    assert.equal(formatSeconds(43_210), '43.2 s')
    assert.equal(formatSeconds(123_456), '123 s')
    assert.equal(formatSeconds(null), '—')
  })

  it('never rounds a pass rate up to 100%', () => {
    assert.equal(formatPercent(0.995), '99%')
    assert.equal(formatPercent(1), '100%')
    assert.equal(formatPercent(0), '0%')
    assert.equal(formatPassRate({ passed: 49, runs: 50, passRate: 0.98 }), '49/50 passed (98%)')
  })

  it('formats signed differences with a true minus sign', () => {
    assert.equal(formatDelta(700), '+0.70 s')
    assert.equal(formatDelta(-200), '−0.20 s')
  })
})

describe('picking results', () => {
  const measured = (tool, medianMs, extra = {}) => ({
    tool,
    platform: 'android',
    scenario: 'J1',
    status: 'measured',
    runs: 10,
    passed: 10,
    passRate: 1,
    medianMs,
    p90Ms: medianMs,
    minMs: medianMs,
    maxMs: medianMs,
    lowPassRate: false,
    ...extra,
  })
  const tool = (id) => ({ id, name: id, version: '1', url: '', license: 'MIT', highlight: false })
  const summary = {
    tools: ['a', 'b', 'c', 'd', 'tapsmith', 'tapsmith-trace'].map(tool),
    results: [
      measured('a', 30_000),
      { tool: 'b', platform: 'android', scenario: 'J1', status: 'unsupported', reason: 'x' },
      measured('c', null, { passed: 0, passRate: 0, lowPassRate: true }),
      measured('d', 15_000),
      measured('tapsmith', 10_000),
      measured('tapsmith-trace', 11_000),
      measured('a', 1, { platform: 'ios' }),
    ],
  }

  it('orders bars fastest first, then no time, then unsupported, scaled to the slowest', () => {
    const bars = scenarioBars(summary, 'android', 'J1')
    assert.deepEqual(
      bars.map((b) => [b.tool.id, Math.round(b.widthPct)]),
      [
        ['tapsmith', 33],
        ['tapsmith-trace', 37],
        ['d', 50],
        ['a', 100],
        ['c', 0],
        ['b', 0],
      ],
    )
  })

  it('computes the tracing cost only when both Tapsmith runs have a median', () => {
    assert.deepEqual(tracingCost(summary, 'android'), {
      platform: 'android',
      offMs: 10_000,
      onMs: 11_000,
      deltaMs: 1000,
      deltaPct: 10,
    })
    assert.equal(tracingCost(summary, 'ios'), null)
  })
})
