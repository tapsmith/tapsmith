// Types and pure helpers for the /benchmarks page. The types mirror the
// `Summary` contract in benchmarks/RESULTS-FORMAT.md; keep the two in step.
// Tested by scripts/sync-benchmarks.test.mjs (`npm test`).

export type Platform = 'android' | 'ios'

export type Environment = {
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
  kind: 'speed' | 'reliability' | 'journey' | 'suite'
  title: string
  description: string
  /** A suite run's scenarios, the files it runs by one command. */
  members?: string[]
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
  /** Every passing run's time, sorted. From December 2026. */
  timesMs?: number[]
  /** How long each failed run took before it failed. From December 2026. */
  failedMs?: number[]
  /** Hand-written: why it failed, and what would make it pass. */
  note?: { text: string; url?: string } | null
}

export type UnsupportedResult = {
  tool: string
  platform: Platform
  scenario: string
  status: 'unsupported'
  reason: string
  docsUrl: string | null
}

type Result = MeasuredResult | UnsupportedResult

type Video = {
  platform: Platform
  scenario: 'J1'
  file: string
  poster: string
  tools: string[]
}

/** One runs file the summary took results from: which tools it measured, where and when. */
type Session = {
  platform: Platform
  tools: string[]
  startedAt: string
  finishedAt: string | null
  resumedAt: string[]
  environment: Partial<Environment>
}

/**
 * A tool rerun in a later session only to check drift: its medians there ÷ its published medians,
 * over `scenarios` scenarios. Below 1 means the host ran faster in the later session.
 */
type Control = {
  platform: Platform
  tool: string
  startedAt: string
  scenarios: number
  medianRatio: number
  minRatio: number
  maxRatio: number
}

export type Summary = {
  schemaVersion: 1
  /** The date the newest data was measured. */
  runDate: string
  environment: Environment
  /** Optional: summaries before December 2026 have neither. */
  sessions?: Session[]
  controls?: Control[]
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

type Bar = {
  tool: Tool
  result: Result
  /** Bar length as a percentage of the slowest measured median on the platform. */
  widthPct: number
}

/**
 * One bar per tool with a result for the scenario on the platform: ranked
 * medians fastest first, then times from fewer than 80% of runs (unranked),
 * then results without a time (nothing passed), then unsupported ones. Equal
 * times keep the summary's tool order.
 */
export function scenarioBars(
  summary: Summary,
  platform: Platform,
  scenario: string,
  /** The time a full bar stands for; by default the slowest median here. */
  scaleMs?: number,
): Bar[] {
  const rows: { tool: Tool; result: Result }[] = []
  for (const tool of summary.tools) {
    const result = findResult(summary, tool.id, platform, scenario)
    if (result) rows.push({ tool, result })
  }
  const medianOf = (r: Result) => (r.status === 'measured' ? r.medianMs : null)
  const max = scaleMs ?? Math.max(0, ...rows.map((r) => medianOf(r.result) ?? 0))
  // Ranked times, then times from too few passing runs (unranked), then no time, then unsupported.
  const rank = (r: Result) =>
    r.status === 'unsupported' ? 3 : r.medianMs == null ? 2 : r.lowPassRate ? 1 : 0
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

type TracingCost = {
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

/** The most timed runs any result of a kind has (10 per speed scenario, say), or null. */
export function runsPerScenario(summary: Summary, kind: Scenario['kind']): number | null {
  const ids = new Set(scenariosOfKind(summary, kind).map((s) => s.id))
  const counts = summary.results.flatMap((r) =>
    r.status === 'measured' && ids.has(r.scenario) ? [r.runs] : [],
  )
  return counts.length > 0 ? Math.max(...counts) : null
}

/**
 * First and last day (YYYY-MM-DD, UTC) any session was measuring: its start, each resume and its
 * finish, since a session often runs past midnight. The run date when there are no sessions.
 */
export function measuredBetween(summary: Summary): { from: string; to: string } {
  const days = (summary.sessions ?? [])
    .flatMap((s) => [s.startedAt, ...s.resumedAt, ...(s.finishedAt ? [s.finishedAt] : [])])
    .map((t) => t.slice(0, 10))
    .sort()
  return days.length > 0
    ? { from: days[0], to: days.at(-1)! }
    : { from: summary.runDate, to: summary.runDate }
}

/** Release asset names are plain file names; anything else is never fetched or linked. */
export function isSafeAssetName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)
}

/** A median within this factor of another counts as a tie (benchmarks/SPEC.md: within 5%). */
const TIE_RATIO = 1.05

/** Whether two medians are close enough to count as a tie. */
export function isTie(aMs: number, bMs: number): boolean {
  const [lo, hi] = aMs <= bMs ? [aMs, bMs] : [bMs, aMs]
  return hi <= lo * TIE_RATIO
}

/** Tools that are modes of Tapsmith rather than competitors, left out of every comparison. */
export const NOT_COMPARED: readonly string[] = ['tapsmith-trace']

/** The tool the page compares the others with: the first highlighted one. */
export function ownTool(summary: Summary): Tool | undefined {
  return summary.tools.find((t) => t.highlight && !NOT_COMPARED.includes(t.id))
}

type Timed = { tool: Tool; result: MeasuredResult; medianMs: number }

/**
 * The results a scenario's ranking is made from on a platform, fastest first: those with a median
 * from enough passing runs (a lowPassRate time rests on too few runs to rank), tools in
 * NOT_COMPARED left out. Ties keep the summary's tool order.
 */
/** The slowest median of a scenario on any platform: one scale for its charts side by side. */
export function slowestMedian(summary: Summary, scenario: string): number {
  return Math.max(
    0,
    ...summary.results.map((r) =>
      r.scenario === scenario && r.status === 'measured' && r.medianMs != null ? r.medianMs : 0,
    ),
  )
}

export function timedResults(summary: Summary, platform: Platform, scenario: string): Timed[] {
  const rows: Timed[] = []
  for (const tool of summary.tools) {
    if (NOT_COMPARED.includes(tool.id)) continue
    const result = findResult(summary, tool.id, platform, scenario)
    if (result?.status === 'measured' && result.medianMs != null && !result.lowPassRate) {
      rows.push({ tool, result, medianMs: result.medianMs })
    }
  }
  return rows.sort((a, b) => a.medianMs - b.medianMs)
}

/**
 * Where a median places among the ranked ones: 'fastest' when no other is within 5% of the
 * quickest, 'joint' for every median within 5% of the quickest when there are several, else null.
 */
export function speedRank(
  summary: Summary,
  platform: Platform,
  scenario: string,
  toolId: string,
): 'fastest' | 'joint' | null {
  const timed = timedResults(summary, platform, scenario)
  const own = timed.find((t) => t.tool.id === toolId)
  if (!own || timed.length < 2) return null
  const front = timed.filter((t) => isTie(t.medianMs, timed[0].medianMs))
  if (!front.includes(own)) return null
  return front.length > 1 ? 'joint' : 'fastest'
}

/** Scenario kinds whose times are compared between tools (stress scenarios are read by passes). */
const TIMED_KINDS: readonly Scenario['kind'][] = ['journey', 'suite', 'speed']

export type Edge = {
  platform: Platform
  scenario: Scenario
  /** 'faster': the other tool's median is lower by more than 5%; 'tie': within 5% either way. */
  kind: 'faster' | 'tie'
  own: MeasuredResult & { medianMs: number }
  other: MeasuredResult & { medianMs: number }
}

/**
 * Timed scenarios where `otherId` was faster than `ownId` or tied with it, on every platform,
 * in page order (journey, suite, then speed scenarios; Android before iOS). A lowPassRate time on
 * either side isn't compared.
 */
export function edgesOver(summary: Summary, ownId: string, otherId: string): Edge[] {
  const edges: Edge[] = []
  const scenarios = TIMED_KINDS.flatMap((k) => scenariosOfKind(summary, k))
  for (const scenario of scenarios) {
    for (const platform of platformsIn(summary)) {
      const own = findResult(summary, ownId, platform, scenario.id)
      const other = findResult(summary, otherId, platform, scenario.id)
      if (own?.status !== 'measured' || other?.status !== 'measured') continue
      if (own.medianMs == null || other.medianMs == null) continue
      if (own.lowPassRate || other.lowPassRate) continue
      const pair = {
        own: own as MeasuredResult & { medianMs: number },
        other: other as MeasuredResult & { medianMs: number },
      }
      if (isTie(own.medianMs, other.medianMs))
        edges.push({ platform, scenario, kind: 'tie', ...pair })
      else if (other.medianMs < own.medianMs)
        edges.push({ platform, scenario, kind: 'faster', ...pair })
    }
  }
  return edges
}

/**
 * A tool's results with at least one failed run: journey, suite, speed, then stress scenarios, each
 * Android before iOS.
 */
export function failuresOf(summary: Summary, toolId: string): MeasuredResult[] {
  const out: MeasuredResult[] = []
  const kinds: Scenario['kind'][] = [...TIMED_KINDS, 'reliability']
  for (const scenario of kinds.flatMap((k) => scenariosOfKind(summary, k))) {
    for (const platform of platformsIn(summary)) {
      const r = findResult(summary, toolId, platform, scenario.id)
      if (r?.status === 'measured' && r.passed < r.runs) out.push(r)
    }
  }
  return out
}

/** "a", "a and b", "a, b and c". */
export function listJoin(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? ''
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}

/** "Appium" from "Appium (WebdriverIO)": a tool's name without its parenthetical. */
export function shortName(tool: Tool): string {
  return tool.name.replace(/\s*\([^)]*\)\s*$/, '')
}

/** "3 of 10 runs passed" when any run failed, else null. */
function passNote(r: MeasuredResult): string | null {
  return r.passed < r.runs ? `${r.passed} of ${r.runs} runs passed` : null
}

/**
 * One sentence on a scenario's result on a platform, from Tapsmith's side: its median and the
 * nearest competitor's, saying when they tie. Null when Tapsmith has no time there.
 */
export function findingSentence(
  summary: Summary,
  platform: Platform,
  scenario: string,
  what: string,
): string | null {
  const own = ownTool(summary)
  if (!own) return null
  const timed = timedResults(summary, platform, scenario)
  const mine = timed.find((t) => t.tool.id === own.id)
  if (!mine) return null
  const on = `On ${PLATFORM_NAMES[platform]}`
  // "12.3 s (9 of 10 runs passed)", or inside brackets already, "12.3 s, 9 of 10 runs passed".
  const time = (t: Timed) => {
    const note = passNote(t.result)
    return note ? `${formatSeconds(t.medianMs)} (${note})` : formatSeconds(t.medianMs)
  }
  const inner = (t: Timed) => {
    const note = passNote(t.result)
    return note ? `${formatSeconds(t.medianMs)}, ${note}` : formatSeconds(t.medianMs)
  }
  if (timed[0] === mine) {
    const next = timed[1]
    if (!next) return `${on}, ${own.name} ran ${what} in ${time(mine)}.`
    if (isTie(mine.medianMs, next.medianMs)) {
      return `${on}, ${own.name} (${inner(mine)}) and ${shortName(next.tool)} (${inner(next)}) ran ${what} within 5% of each other, which we count as a tie.`
    }
    return `${on}, ${own.name} ran ${what} in ${time(mine)}; the next fastest, ${shortName(next.tool)}, took ${time(next)}.`
  }
  const best = timed[0]
  const tie = isTie(mine.medianMs, best.medianMs) ? ', within 5%, which we count as a tie' : ''
  return `${on}, ${shortName(best.tool)} ran ${what} fastest, in ${time(best)}; ${own.name} took ${time(mine)}${tie}.`
}

/** The scenarios a suite run runs by one command. */
export function suiteMembers(summary: Summary, suite: Scenario): Scenario[] {
  const ids = new Set(suite.members ?? [])
  return summary.scenarios.filter((s) => s.kind !== 'suite' && ids.has(s.id))
}

type SuiteRow = {
  tool: Tool
  result: Result
  /**
   * The same tests run one file per command: the sum of their medians. Null unless every one of
   * them has a median.
   */
  separateMs: number | null
}

/** One row per tool with a result for the suite scenario on the platform, in the summary's order. */
export function suiteRows(summary: Summary, platform: Platform, suite: Scenario): SuiteRow[] {
  const members = suiteMembers(summary, suite)
  const rows: SuiteRow[] = []
  for (const tool of summary.tools) {
    const result = findResult(summary, tool.id, platform, suite.id)
    if (!result) continue
    let separateMs: number | null = members.length > 1 ? 0 : null
    for (const m of members) {
      const r = findResult(summary, tool.id, platform, m.id)
      if (separateMs == null || r?.status !== 'measured' || r.medianMs == null) {
        separateMs = null
        break
      }
      separateMs += r.medianMs
    }
    rows.push({ tool, result, separateMs })
  }
  return rows
}

// "18 December 2026"; the input unchanged when it isn't a date.
export function dayLabel(
  day: string,
  parts: 'full' | 'day' | 'dayMonth' | 'monthYear' = 'full',
): string {
  const d = new Date(`${day.slice(0, 10)}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return day
  return d.toLocaleDateString('en-GB', {
    ...(parts !== 'monthYear' ? { day: 'numeric' } : {}),
    ...(parts !== 'day' ? { month: 'long' } : {}),
    ...(parts === 'full' || parts === 'monthYear' ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  })
}

// "12–18 December 2026", "30 November – 2 December 2026" or "18 December 2026".
export function dayRangeLabel(from: string, to: string): string {
  if (from.slice(0, 10) === to.slice(0, 10)) return dayLabel(from)
  const sameYear = from.slice(0, 4) === to.slice(0, 4)
  const sameMonth = sameYear && from.slice(5, 7) === to.slice(5, 7)
  if (sameMonth) return `${dayLabel(from, 'day')}–${dayLabel(to)}`
  return `${dayLabel(from, sameYear ? 'dayMonth' : 'full')} – ${dayLabel(to)}`
}
