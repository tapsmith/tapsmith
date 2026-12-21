import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import {
  edgesOver,
  failuresOf,
  findingSentence,
  formatDelta,
  formatPassRate,
  formatPercent,
  formatSeconds,
  isSafeAssetName,
  isTie,
  listJoin,
  measuredBetween,
  runsPerScenario,
  scenarioBars,
  slowestMedian,
  shortName,
  speedRank,
  suiteMembers,
  suiteRows,
  timedResults,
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

describe('comparisons', () => {
  const tool = (id, highlight = false) => ({
    id,
    name: id === 'appium' ? 'Appium (WebdriverIO)' : id,
    version: '1',
    url: '',
    license: 'MIT',
    highlight,
  })
  const res = (tool, scenario, medianMs, passed = 10, runs = 10, platform = 'android') => ({
    tool,
    platform,
    scenario,
    status: 'measured',
    runs,
    passed,
    passRate: passed / runs,
    medianMs,
    p90Ms: medianMs,
    minMs: medianMs,
    maxMs: medianMs,
    lowPassRate: passed / runs < 0.8,
  })
  const scenario = (id, kind, description = '') => ({ id, kind, title: id, description })
  const summary = {
    scenarios: [
      scenario('S1', 'speed'),
      scenario('S4', 'speed'),
      scenario('R4', 'reliability'),
      scenario('J1', 'journey'),
      {
        ...scenario('M1', 'suite', 'S1, S4 and J1 run by one command, so startup is paid once.'),
        members: ['S1', 'S4', 'J1'],
      },
    ],
    tools: [tool('tapsmith', true), tool('tapsmith-trace', true), tool('appium'), tool('b')],
    results: [
      res('tapsmith', 'S1', 1000),
      res('tapsmith', 'S4', 20_000),
      res('tapsmith', 'R4', 3000, 25, 25),
      res('tapsmith', 'J1', 10_000),
      res('tapsmith', 'M1', 25_000, 5, 5),
      // Tracing is a mode of Tapsmith: faster here, it still changes nothing.
      res('tapsmith-trace', 'J1', 1),
      res('appium', 'S1', 1040),
      res('appium', 'S4', 12_000, 3, 10),
      res('appium', 'R4', null, 0, 25),
      res('appium', 'J1', 15_000),
      res('b', 'S1', 2000),
      res('b', 'J1', 10_400, 9, 10),
      {
        tool: 'b',
        platform: 'android',
        scenario: 'S4',
        status: 'unsupported',
        reason: 'r',
        docsUrl: null,
      },
      res('tapsmith', 'J1', 30_000, 10, 10, 'ios'),
      res('appium', 'J1', 20_000, 10, 10, 'ios'),
      res('b', 'J1', 29_000, 10, 10, 'ios'),
    ],
  }

  it('counts medians within 5% as a tie, either way round', () => {
    assert.equal(isTie(1000, 1050), true)
    assert.equal(isTie(1050, 1000), true)
    assert.equal(isTie(1000, 1051), false)
  })

  it('orders timed results fastest first, without tracing or results with no time', () => {
    assert.deepEqual(
      timedResults(summary, 'android', 'J1').map((t) => t.tool.id),
      ['tapsmith', 'b', 'appium'],
    )
    assert.deepEqual(
      timedResults(summary, 'android', 'R4').map((t) => t.tool.id),
      ['tapsmith'],
    )
  })

  it('puts a time from too few passing runs after the ranked ones, on a shared scale', () => {
    // Appium's 12 s S4 passed 3 of 10: quicker than Tapsmith's 20 s, but listed after it.
    const bars = scenarioBars(summary, 'android', 'S4', slowestMedian(summary, 'S4'))
    assert.deepEqual(
      bars.map((b) => b.tool.id),
      ['tapsmith', 'appium', 'b'],
    )
    // J1's slowest median is iOS Tapsmith's 30 s: Android's bars are drawn against it.
    assert.equal(slowestMedian(summary, 'J1'), 30_000)
    const android = scenarioBars(summary, 'android', 'J1', slowestMedian(summary, 'J1'))
    assert.equal(Math.round(android.find((b) => b.tool.id === 'appium').widthPct), 50)
  })

  it('ranks a median as fastest, joint fastest or neither', () => {
    // Appium's 1040 is within 5% of Tapsmith's 1000: both are joint fastest.
    assert.equal(speedRank(summary, 'android', 'S1', 'tapsmith'), 'joint')
    assert.equal(speedRank(summary, 'android', 'S1', 'appium'), 'joint')
    assert.equal(speedRank(summary, 'android', 'S1', 'b'), null)
    // On iOS J1 nobody is within 5% of Appium's 20 s, so it is fastest on its own.
    assert.equal(speedRank(summary, 'ios', 'J1', 'appium'), 'fastest')
    assert.equal(speedRank(summary, 'ios', 'J1', 'b'), null)
    assert.equal(speedRank(summary, 'android', 'R4', 'tapsmith'), null)
    // A faster time from too few passing runs (appium, 3 of 10) is not ranked.
    assert.equal(speedRank(summary, 'android', 'S4', 'appium'), null)
  })

  it('finds where a competitor was faster or tied, timed scenarios only', () => {
    // Appium's faster android S4 time passed 3 runs in 10, too few to count as a win.
    assert.deepEqual(
      edgesOver(summary, 'tapsmith', 'appium').map((e) => [e.platform, e.scenario.id, e.kind]),
      [
        ['ios', 'J1', 'faster'],
        ['android', 'S1', 'tie'],
      ],
    )
    assert.deepEqual(
      edgesOver(summary, 'tapsmith', 'b').map((e) => [e.platform, e.scenario.id, e.kind]),
      [
        ['android', 'J1', 'tie'],
        ['ios', 'J1', 'tie'],
      ],
    )
  })

  it('lists a tool’s results with failed runs in page order', () => {
    assert.deepEqual(
      failuresOf(summary, 'appium').map((r) => `${r.platform} ${r.scenario}`),
      ['android S4', 'android R4'],
    )
    assert.deepEqual(failuresOf(summary, 'tapsmith'), [])
  })

  it('writes the finding sentence from the data, saying when it is a tie or a loss', () => {
    assert.equal(
      findingSentence(summary, 'android', 'J1', 'the journey'),
      'On Android, tapsmith (10.0 s) and b (10.4 s, 9 of 10 runs passed) ran the journey within 5% of each other, which we count as a tie.',
    )
  })

  it('writes the finding sentence when Tapsmith is not fastest', () => {
    assert.equal(
      findingSentence(summary, 'ios', 'J1', 'the journey'),
      'On iOS, Appium ran the journey fastest, in 20.0 s; tapsmith took 30.0 s.',
    )
    assert.equal(findingSentence(summary, 'ios', 'S1', 'it'), null)
  })

  it('reads suite members and sums their medians', () => {
    const m1 = summary.scenarios.find((s) => s.id === 'M1')
    assert.deepEqual(
      suiteMembers(summary, m1).map((s) => s.id),
      ['S1', 'S4', 'J1'],
    )
    const rows = suiteRows(summary, 'android', m1)
    assert.deepEqual(
      rows.map((r) => [r.tool.id, r.separateMs]),
      [['tapsmith', 31_000]],
    )
  })

  it('joins lists and shortens names', () => {
    assert.equal(listJoin([]), '')
    assert.equal(listJoin(['a']), 'a')
    assert.equal(listJoin(['a', 'b', 'c']), 'a, b and c')
    assert.equal(shortName(summary.tools[2]), 'Appium')
  })

  it('reads runs per scenario kind and the measured dates', () => {
    assert.equal(runsPerScenario(summary, 'speed'), 10)
    assert.equal(runsPerScenario(summary, 'reliability'), 25)
    assert.equal(runsPerScenario(summary, 'suite'), 5)
    assert.deepEqual(measuredBetween({ runDate: '2026-12-18' }), {
      from: '2026-12-18',
      to: '2026-12-18',
    })
    assert.deepEqual(
      measuredBetween({
        runDate: '2026-12-18',
        sessions: [
          { startedAt: '2026-12-18T02:00:00Z', finishedAt: '2026-12-18T09:00:00Z', resumedAt: [] },
          { startedAt: '2026-12-12T10:00:00Z', finishedAt: '2026-12-12T20:00:00Z', resumedAt: [] },
        ],
      }),
      { from: '2026-12-12', to: '2026-12-18' },
    )
    // A session that runs past midnight was still measuring on the later day.
    assert.deepEqual(
      measuredBetween({
        runDate: '2026-12-19',
        sessions: [
          { startedAt: '2026-12-19T02:24:03Z', finishedAt: '2026-12-19T17:40:00Z', resumedAt: [] },
          { startedAt: '2026-12-19T18:05:00Z', finishedAt: '2026-12-20T12:10:00Z', resumedAt: [] },
        ],
      }),
      { from: '2026-12-19', to: '2026-12-20' },
    )
    // Unfinished, but resumed on a later day.
    assert.deepEqual(
      measuredBetween({
        runDate: '2026-12-19',
        sessions: [
          {
            startedAt: '2026-12-19T02:24:03Z',
            finishedAt: null,
            resumedAt: ['2026-12-21T09:00:00Z'],
          },
        ],
      }),
      { from: '2026-12-19', to: '2026-12-21' },
    )
  })
})

describe('the sample fixture', () => {
  it('has a suite scenario, notes and failed-run times to render', () => {
    assert.ok(SAMPLE.scenarios.some((s) => s.kind === 'suite'))
    assert.ok(SAMPLE.results.some((r) => r.note?.url))
    assert.ok(SAMPLE.results.some((r) => r.scenario === 'M1' && r.failedMs?.length > 0))
  })
})
