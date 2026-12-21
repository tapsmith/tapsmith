#!/usr/bin/env node
// Composites the screen recordings of a `run.mjs --record` session into one side-by-side video:
// every tool's recording starts at the moment its command was spawned, plays in real time under
// its name, shows a finish badge with its time when its command exits, and then holds its last
// frame until the slowest tool finishes. A shared clock runs above.
//
//   node video.mjs videos/raw/<stamp>/<stamp>-android-runs.json [--scenario J1] [--out videos]
//
// Writes <out>/<scenario>-<platform>.mp4 and <out>/<scenario>-<platform>-poster.jpg, and prints
// the `videos` entry for summarize.mjs. Needs ffmpeg and ffprobe on PATH. Labels are drawn with
// sharp (SVG → PNG), so ffmpeg needs no font support.
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import sharp from "sharp"

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { scenario: { type: "string", default: "J1" }, out: { type: "string", default: "videos" }, height: { type: "string", default: "900" } },
})
if (positionals.length !== 1) {
  console.error("usage: node video.mjs <record runs.json> [--scenario J1] [--out videos]")
  process.exit(2)
}
const runsFile = path.resolve(positionals[0])
const rawDir = path.dirname(runsFile)
const record = JSON.parse(readFileSync(runsFile, "utf8"))
const runs = record.runs.filter((r) => r.scenario === values.scenario && r.recording)
if (runs.length === 0) throw new Error(`no recordings of ${values.scenario} in ${runsFile}`)
const platform = runs[0].platform
const names = new Map(record.tools.map((t) => [t.id, t]))
const outDir = path.resolve(values.out)
const work = path.join(rawDir, "work")
mkdirSync(outDir, { recursive: true })
mkdirSync(work, { recursive: true })

const FPS = 30
const PANEL_H = Number(values.height) // device picture height
const HEADER_H = 90
const CLOCK_H = 110
const GAP = 16
const TAIL_S = 2 // after the slowest tool finishes
const durationS = Math.max(...runs.map((r) => r.wallMs)) / 1000 + TAIL_S

const probe = (file) => {
  const out = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file], { encoding: "utf8" })
  const [w, h] = out.trim().split(",").map(Number)
  return { w, h }
}
const svgPng = (svg, file) => sharp(Buffer.from(svg)).png().toFile(file)
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;")
const FONT = "-apple-system, 'SF Pro Display', Helvetica, Arial, sans-serif"
// The largest font size, up to `max`, at which `text` fits in `width` (bold sans: ~0.6 em a character).
const fit = (text, width, max) => Math.max(12, Math.min(max, Math.floor(width / (text.length * 0.6))))

const panels = []
for (const run of runs) {
  const tool = names.get(run.tool)
  const file = path.join(rawDir, run.recording.file)
  const { w, h } = probe(file)
  const width = Math.round((w / h) * PANEL_H / 2) * 2
  const header = path.join(work, `${run.tool}-header.png`)
  const badge = path.join(work, `${run.tool}-badge.png`)
  const accent = tool.highlight ? "#4f46e5" : "#374151"
  await svgPng(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${HEADER_H}"><rect width="100%" height="100%" fill="#ffffff"/>
     <text x="50%" y="58" text-anchor="middle" font-family="${FONT}" font-size="${fit(tool.name, width - 16, 34)}" font-weight="700" fill="${accent}">${esc(tool.name)}</text></svg>`,
    header,
  )
  const label = run.passed ? `✓ ${(run.wallMs / 1000).toFixed(1)} s` : `✗ failed, ${(run.wallMs / 1000).toFixed(1)} s`
  const badgeW = Math.min(340, width - 24)
  await svgPng(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${PANEL_H}"><rect width="100%" height="100%" fill="rgba(17,24,39,0.55)"/>
     <rect x="${(width - badgeW) / 2}" y="${PANEL_H / 2 - 55}" width="${badgeW}" height="110" rx="24" fill="${run.passed ? "#16a34a" : "#dc2626"}"/>
     <text x="50%" y="${PANEL_H / 2 + 16}" text-anchor="middle" font-family="${FONT}" font-size="${fit(label, badgeW - 24, 46)}" font-weight="700" fill="#ffffff">${label}</text></svg>`,
    badge,
  )
  // The recording's first ~1.5 s are before the command was spawned (run.mjs waits for the
  // recorder to start), so the panel starts there.
  panels.push({ run, file, width, header, badge, startS: run.recording.commandStartMs / 1000, endS: run.wallMs / 1000 })
}

// A shared clock: one PNG per tenth of a second.
const totalW = panels.reduce((n, p) => n + p.width, 0) + GAP * (panels.length + 1)
const clockDir = path.join(work, "clock")
mkdirSync(clockDir, { recursive: true })
const ticks = Math.ceil(durationS * 10)
const title = `${platform === "ios" ? "iOS" : "Android"} · ${values.scenario} shop journey · real time`
for (let i = 0; i <= ticks; i++) {
  await svgPng(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${CLOCK_H}"><rect width="100%" height="100%" fill="#f3f4f6"/>
     <text x="${GAP * 2}" y="70" font-family="${FONT}" font-size="${fit(title, totalW - 360, 40)}" font-weight="600" fill="#111827">${esc(title)}</text>
     <text x="${totalW - GAP * 2}" y="72" text-anchor="end" font-family="'SF Mono', Menlo, monospace" font-size="56" font-weight="700" fill="#111827">${(i / 10).toFixed(1)} s</text></svg>`,
    path.join(clockDir, `${String(i).padStart(5, "0")}.png`),
  )
}

// ffmpeg graph: each panel = header over (trimmed recording, padded with its last frame, with the
// badge from its finish time), then all panels side by side under the clock.
const inputs = []
const filters = []
panels.forEach((p, i) => {
  inputs.push("-i", p.file, "-loop", "1", "-i", p.header, "-loop", "1", "-i", p.badge)
  const v = i * 3
  filters.push(
    `[${v}:v]trim=start=${p.startS},setpts=PTS-STARTPTS,fps=${FPS},scale=${p.width}:${PANEL_H},tpad=stop_mode=clone:stop_duration=${durationS},trim=duration=${durationS}[rec${i}]`,
    `[rec${i}][${v + 2}:v]overlay=enable='gte(t,${p.endS})'[done${i}]`,
    `[${v + 1}:v][done${i}]vstack=shortest=1,pad=${p.width + GAP}:${PANEL_H + HEADER_H}:${GAP}:0:color=white[p${i}]`,
  )
})
const clockInput = panels.length * 3
inputs.push("-framerate", "10", "-i", path.join(clockDir, "%05d.png"))
filters.push(`${panels.map((_, i) => `[p${i}]`).join("")}hstack=inputs=${panels.length},pad=${totalW}:${PANEL_H + HEADER_H + GAP}:0:0:color=white[row]`)
filters.push(`[${clockInput}:v]fps=${FPS},trim=duration=${durationS}[clock]`)
filters.push(`[clock][row]vstack,format=yuv420p,scale=trunc(iw/2)*2:trunc(ih/2)*2[out]`)

const base = `${values.scenario.toLowerCase()}-${platform}`
const mp4 = path.join(outDir, `${base}.mp4`)
execFileSync(
  "ffmpeg",
  ["-y", "-v", "error", ...inputs, "-filter_complex", filters.join(";"), "-map", "[out]", "-t", String(durationS), "-r", String(FPS), "-c:v", "libx264", "-preset", "slow", "-crf", "26", "-movflags", "+faststart", "-an", mp4],
  { stdio: "inherit" },
)
const poster = path.join(outDir, `${base}-poster.jpg`)
execFileSync("ffmpeg", ["-y", "-v", "error", "-sseof", "-0.5", "-i", mp4, "-frames:v", "1", "-q:v", "3", poster], { stdio: "inherit" })

const entry = { platform, scenario: values.scenario, file: path.basename(mp4), poster: path.basename(poster), tools: panels.map((p) => p.run.tool) }
writeFileSync(path.join(outDir, `${base}.json`), JSON.stringify(entry, null, 2) + "\n")
console.log(JSON.stringify(entry))
