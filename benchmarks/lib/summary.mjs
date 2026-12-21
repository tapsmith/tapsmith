// Pure aggregation, unit-tested in summary.test.mjs.

// Linear-interpolated percentile of sorted values (p in 0..1).
export function percentile(sorted, p) {
  if (sorted.length === 0) return null
  const i = (sorted.length - 1) * p
  const lo = Math.floor(i)
  const hi = Math.ceil(i)
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo))
}

export const LOW_PASS_RATE = 0.8

/**
 * A runs file narrowed to some of its tools: their entries, runs, exclusions and unsupported
 * scenarios. Lets one summary take each tool from the session that measured it.
 */
export function selectTools(file, toolIds) {
  const keep = new Set(toolIds)
  for (const id of keep) {
    if (!file.tools.some((t) => t.id === id)) throw new Error(`runs file started ${file.startedAt} has no ${id} runs`)
  }
  return {
    ...file,
    tools: file.tools.filter((t) => keep.has(t.id)),
    runs: file.runs.filter((r) => keep.has(r.tool)),
    excluded: (file.excluded ?? []).filter((r) => keep.has(r.tool)),
    unsupported: (file.unsupported ?? []).filter((u) => keep.has(u.tool)),
  }
}

// Timed runs per tool, platform and scenario, in the order they ran, at most maxRuns of each.
function timedGroups(file, maxRuns) {
  const groups = new Map()
  for (const run of file.runs) {
    if (run.warmup) continue
    const key = `${run.tool}|${run.platform}|${run.scenario}`
    if (!groups.has(key)) groups.set(key, [])
    const group = groups.get(key)
    if (maxRuns == null || group.length < maxRuns) group.push(run)
  }
  return groups
}

const median = (sorted) => percentile(sorted, 0.5)

// The middle of sorted values without percentile()'s rounding to whole milliseconds.
function middle(sorted) {
  const mid = sorted.length / 2
  return sorted.length % 2 ? sorted[Math.floor(mid)] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * How a control session's medians for one tool compare with the published ones, scenario by
 * scenario: ratio = control ÷ published, over the scenarios both have a time for. Below 1 means
 * the host ran faster in the control session.
 */
export function compareControl(results, controlFile, toolId, maxRuns) {
  const ratios = []
  let platform = null
  for (const [key, runs] of timedGroups(controlFile, maxRuns)) {
    const [tool, plat, scenario] = key.split("|")
    if (tool !== toolId) continue
    platform = plat
    const published = results.find((r) => r.tool === tool && r.platform === plat && r.scenario === scenario && r.status === "measured")
    const control = median(
      runs
        .filter((r) => r.passed)
        .map((r) => r.wallMs)
        .sort((a, b) => a - b),
    )
    if (published?.medianMs && control) ratios.push(control / published.medianMs)
  }
  if (ratios.length === 0) throw new Error(`control session started ${controlFile.startedAt} has no ${toolId} times to compare`)
  ratios.sort((a, b) => a - b)
  const round = (x) => Math.round(x * 1000) / 1000
  return {
    platform,
    tool: toolId,
    startedAt: controlFile.startedAt,
    scenarios: ratios.length,
    medianRatio: round(middle(ratios)),
    minRatio: round(ratios[0]),
    maxRatio: round(ratios.at(-1)),
  }
}

/**
 * options.maxRuns caps each tool's timed runs per scenario (the first ones, in run order), so a
 * session that ran more than the others is summarised the same way. options.controls are
 * { file, tool } sessions reported only as a check on drift between sessions, never as results.
 */
/**
 * The page promises a reason for every failure. Returns the failed results that have no note, and
 * the notes that match no failed result (stale after a rerun), each as "tool platform scenario".
 */
export function noteGaps(summary, notes) {
  const key = (x) => `${x.tool} ${x.platform} ${x.scenario}`
  const failed = summary.results.filter((r) => r.status === "measured" && r.passed < r.runs)
  const failedKeys = new Set(failed.map(key))
  return { unexplained: failed.filter((r) => r.note == null).map(key), stale: notes.map(key).filter((k) => !failedKeys.has(k)) }
}

export function summarize(runsFiles, scenarios, videos = [], { maxRuns = null, controls = [], notes = [] } = {}) {
  if (runsFiles.length === 0) throw new Error("no runs files")
  // Written by hand after reading the logs: why a tool failed a scenario, and what would make it
  // pass. Matched on tool, platform and scenario.
  const noteFor = (tool, platform, scenario) => {
    const n = notes.find((x) => x.tool === tool && x.platform === platform && x.scenario === scenario)
    return n ? { text: n.text, ...(n.url ? { url: n.url } : {}) } : null
  }
  const tools = new Map()
  const environment = {}
  const results = []
  const sessions = []
  for (const file of runsFiles) {
    Object.assign(environment, file.environment)
    for (const t of file.tools) {
      const prev = tools.get(t.id)
      if (prev && prev.version !== t.version) throw new Error(`${t.id} has two versions across runs files: ${prev.version} and ${t.version}`)
      tools.set(t.id, t)
    }
    for (const u of file.unsupported ?? []) {
      results.push({ tool: u.tool, platform: u.platform, scenario: u.scenario, status: "unsupported", reason: u.reason, docsUrl: u.docsUrl ?? null })
    }
    const groups = timedGroups(file, maxRuns)
    sessions.push({
      platform: file.runs[0]?.platform ?? null,
      tools: file.tools.map((t) => t.id),
      startedAt: file.startedAt,
      finishedAt: file.finishedAt ?? null,
      resumedAt: (file.resumes ?? []).map((r) => r.startedAt),
      environment: file.environment,
    })
    for (const [key, runs] of groups) {
      const [tool, platform, scenario] = key.split("|")
      const times = runs
        .filter((r) => r.passed)
        .map((r) => r.wallMs)
        .sort((a, b) => a - b)
      const failedMs = runs
        .filter((r) => !r.passed)
        .map((r) => r.wallMs)
        .sort((a, b) => a - b)
      const passRate = times.length / runs.length
      results.push({
        tool,
        platform,
        scenario,
        status: "measured",
        runs: runs.length,
        passed: times.length,
        passRate: Math.round(passRate * 1000) / 1000,
        medianMs: percentile(times, 0.5),
        p90Ms: percentile(times, 0.9),
        minMs: times[0] ?? null,
        maxMs: times.at(-1) ?? null,
        lowPassRate: passRate < LOW_PASS_RATE,
        // Every timed run: passing times (sorted) and how long each failed run took.
        timesMs: times,
        failedMs,
        note: noteFor(tool, platform, scenario),
      })
    }
  }
  const dupes = new Set()
  for (const r of results) {
    const key = `${r.tool}|${r.platform}|${r.scenario}`
    if (dupes.has(key)) throw new Error(`${key} appears in more than one runs file`)
    dupes.add(key)
  }
  // The date the newest data was measured; sessions say when each part was.
  const runDate = runsFiles
    .map((f) => f.startedAt)
    .sort()
    .at(-1)
    .slice(0, 10)
  return {
    schemaVersion: 1,
    runDate,
    environment,
    sessions: sessions.sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
    controls: controls.map(({ file, tool }) => compareControl(results, file, tool, maxRuns)),
    tools: [...tools.values()],
    // A suite run names the scenarios whose files it runs together.
    scenarios: scenarios.map(({ id, kind, title, description, files }) => ({
      id,
      kind,
      title,
      description,
      ...(files ? { members: files.map((f) => scenarios.find((s) => s.file === f)?.id ?? f) } : {}),
    })),
    results,
    videos,
  }
}
