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

export function summarize(runsFiles, scenarios, videos = []) {
  if (runsFiles.length === 0) throw new Error("no runs files")
  const tools = new Map()
  const environment = {}
  const results = []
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
    const groups = new Map()
    for (const run of file.runs) {
      if (run.warmup) continue
      const key = `${run.tool}|${run.platform}|${run.scenario}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(run)
    }
    for (const [key, runs] of groups) {
      const [tool, platform, scenario] = key.split("|")
      const times = runs.filter((r) => r.passed).map((r) => r.wallMs).sort((a, b) => a - b)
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
      })
    }
  }
  const dupes = new Set()
  for (const r of results) {
    const key = `${r.tool}|${r.platform}|${r.scenario}`
    if (dupes.has(key)) throw new Error(`${key} appears in more than one runs file`)
    dupes.add(key)
  }
  const runDate = runsFiles.map((f) => f.startedAt).sort()[0].slice(0, 10)
  return {
    schemaVersion: 1,
    runDate,
    environment,
    tools: [...tools.values()],
    scenarios: scenarios.map(({ id, kind, title, description }) => ({ id, kind, title, description })),
    results,
    videos,
  }
}
