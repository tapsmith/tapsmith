// Types and pure helpers for the /benchmarks page. The types mirror the
// `Summary` contract in benchmarks/RESULTS-FORMAT.md; keep the two in step.
// Tested by scripts/sync-benchmarks.test.mjs (`npm test`).

export type Platform = 'android' | 'ios'

type Environment = {
  machine: string
  os: string
  xcode: string
  android: string
  ios: string
  animations: 'on' | 'off'
}

export type Tool = {
  id: string
  name: string
  version: string
  url: string
  license: string
  highlight: boolean
}

export type Scenario = {
  id: string
  kind: 'speed' | 'reliability' | 'journey'
  title: string
  description: string
}

export type MeasuredResult = {
  tool: string
  platform: Platform
  scenario: string
  status: 'measured'
  runs: number
  passed: number
  passRate: number
  medianMs: number | null
  p90Ms: number | null
  minMs: number | null
  maxMs: number | null
  lowPassRate: boolean
}

export type UnsupportedResult = {
  tool: string
  platform: Platform
  scenario: string
  status: 'unsupported'
  reason: string
  docsUrl: string | null
}

export type Result = MeasuredResult | UnsupportedResult

type Video = {
  platform: Platform
  scenario: 'J1'
  file: string
  poster: string
  tools: string[]
}

export type Summary = {
  schemaVersion: 1
  runDate: string
  environment: Environment
  tools: Tool[]
  scenarios: Scenario[]
  results: Result[]
  videos: Video[]
  // Set only in the development fixture, so sample numbers can never pass for real ones.
  _sample?: boolean
}

export const SCHEMA_VERSION = 1

const PLATFORMS: readonly Platform[] = ['android', 'ios']

export const PLATFORM_NAMES: Record<Platform, string> = { android: 'Android', ios: 'iOS' }

/** "4.32 s", "43.2 s", "123 s"; "—" when there is no time. */
export function formatSeconds(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—'
  const s = ms / 1000
  const digits = s < 10 ? 2 : s < 100 ? 1 : 0
  return `${s.toFixed(digits)} s`
}

/**
 * Pass rate as a whole percentage. Rounded down, so 49 of 50 is never shown as 100%.
 */
export function formatPercent(rate: number): string {
  const pct = rate >= 1 ? 100 : Math.floor(rate * 100)
  return `${pct}%`
}

/** "48/50 passed (96%)". */
export function formatPassRate(result: MeasuredResult): string {
  return `${result.passed}/${result.runs} passed (${formatPercent(result.passRate)})`
}

/** A signed difference in seconds, "+0.70 s" or "−0.20 s" (true minus sign). */
export function formatDelta(ms: number): string {
  const sign = ms < 0 ? '−' : '+'
  return `${sign}${formatSeconds(Math.abs(ms))}`
}

export function findResult(
  summary: Summary,
  tool: string,
  platform: Platform,
  scenario: string,
): Result | undefined {
  return summary.results.find(
    (r) => r.tool === tool && r.platform === platform && r.scenario === scenario,
  )
}

/** Platforms with at least one result, in a fixed order (Android, then iOS). */
export function platformsIn(summary: Summary): Platform[] {
  return PLATFORMS.filter((p) => summary.results.some((r) => r.platform === p))
}

export function scenariosOfKind(summary: Summary, kind: Scenario['kind']): Scenario[] {
  return summary.scenarios.filter((s) => s.kind === kind)
}

/** Tools (in the summary's order) with a result for any of the scenarios on a platform. */
export function toolsWithResults(
  summary: Summary,
  platform: Platform,
  scenarioIds: readonly string[],
): Tool[] {
  return summary.tools.filter((t) =>
    summary.results.some(
      (r) => r.tool === t.id && r.platform === platform && scenarioIds.includes(r.scenario),
    ),
  )
}

export type Bar = {
  tool: Tool
  result: Result
  /** Bar length as a percentage of the slowest measured median on the platform. */
  widthPct: number
}

/**
 * One bar per tool with a result for the scenario on the platform: measured
 * medians fastest first, then results without a time (nothing passed), then
 * unsupported ones. Ties keep the summary's tool order.
 */
export function scenarioBars(summary: Summary, platform: Platform, scenario: string): Bar[] {
  const rows: { tool: Tool; result: Result }[] = []
  for (const tool of summary.tools) {
    const result = findResult(summary, tool.id, platform, scenario)
    if (result) rows.push({ tool, result })
  }
  const medianOf = (r: Result) => (r.status === 'measured' ? r.medianMs : null)
  const max = Math.max(0, ...rows.map((r) => medianOf(r.result) ?? 0))
  const rank = (r: Result) => (r.status === 'unsupported' ? 2 : r.medianMs == null ? 1 : 0)
  return rows
    .map((row, index) => ({ ...row, index }))
    .sort((a, b) => {
      const byRank = rank(a.result) - rank(b.result)
      if (byRank !== 0) return byRank
      const am = medianOf(a.result)
      const bm = medianOf(b.result)
      if (am != null && bm != null && am !== bm) return am - bm
      return a.index - b.index
    })
    .map(({ tool, result }) => {
      const median = medianOf(result)
      // A sliver stays visible for very fast results; no bar at all without a time.
      const widthPct = median != null && max > 0 ? Math.max(2, (median / max) * 100) : 0
      return { tool, result, widthPct }
    })
}

export type TracingCost = {
  platform: Platform
  offMs: number
  onMs: number
  deltaMs: number
  /** deltaMs as a percentage of offMs. */
  deltaPct: number
}

/**
 * Tapsmith with tracing on (`tapsmith-trace`) against off (`tapsmith`) on J1,
 * or null unless both have a measured median.
 */
export function tracingCost(summary: Summary, platform: Platform): TracingCost | null {
  const off = findResult(summary, 'tapsmith', platform, 'J1')
  const on = findResult(summary, 'tapsmith-trace', platform, 'J1')
  if (off?.status !== 'measured' || on?.status !== 'measured') return null
  if (off.medianMs == null || on.medianMs == null || off.medianMs <= 0) return null
  const deltaMs = on.medianMs - off.medianMs
  return {
    platform,
    offMs: off.medianMs,
    onMs: on.medianMs,
    deltaMs,
    deltaPct: (deltaMs / off.medianMs) * 100,
  }
}

/** Release asset names are plain file names; anything else is never fetched or linked. */
export function isSafeAssetName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)
}
