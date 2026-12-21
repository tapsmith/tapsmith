// The benchmarks page's link preview (og:image): the shop journey's medians on each platform, drawn
// from the same data as the page at build time, so it changes with each published run. Satori lays
// out the card with the site's font (Inter, from @fontsource) and sharp turns its SVG into a PNG.
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import type { APIRoute } from 'astro'
import satori from 'satori'
import sharp from 'sharp'
import {
  NOT_COMPARED,
  PLATFORM_NAMES,
  dayRangeLabel,
  formatSeconds,
  measuredBetween,
  platformsIn,
  scenarioBars,
  shortName,
  slowestMedian,
  type Summary,
} from '../../lib/benchmarks'

export const prerender = true

const WIDTH = 1200
const HEIGHT = 630
const PAD_X = 64
const PAD_Y = 52

const require = createRequire(import.meta.url)
const font = (weight: 400 | 500 | 600) => ({
  name: 'Inter',
  weight,
  style: 'normal' as const,
  data: readFileSync(require.resolve(`@fontsource/inter/files/inter-latin-${weight}-normal.woff`)),
})

// The page's light palette.
const INK = '#2d2926'
const INK_2 = '#5a5550'
const INK_3 = '#6b6560'
const MUTED = '#c9c4be'
const WARN = '#8a6200'
const ACCENT = '#b8562a'
const BAR = '#7a746e'
const TRACK = '#efece8'
const BG = '#fdfbf9'

type Node = { type: string; props: { style?: Record<string, unknown>; children?: unknown } }
const h = (style: Record<string, unknown>, ...children: unknown[]): Node => ({
  type: 'div',
  props: { style: { display: 'flex', ...style }, children },
})

function card(summary: Summary): Node {
  const platforms = platformsIn(summary)
  const measured = measuredBetween(summary)
  const columns = platforms.map((platform) => {
    // One scale for both platforms, and unranked times after the ranked ones, as on the page.
    const bars = scenarioBars(summary, platform, 'J1', slowestMedian(summary, 'J1')).filter(
      (b) => !NOT_COMPARED.includes(b.tool.id),
    )
    return h(
      { flexDirection: 'column', flex: 1, gap: 14 },
      h({ fontSize: 22, fontWeight: 600, color: INK, marginBottom: 4 }, PLATFORM_NAMES[platform]),
      ...bars.map(({ tool, result, widthPct }) => {
        const measuredTime = result.status === 'measured' && result.medianMs != null
        const low = result.status === 'measured' && result.lowPassRate
        const fill = low ? MUTED : tool.highlight ? ACCENT : BAR
        const imperfect = result.status === 'measured' && result.passed < result.runs
        const value = measuredTime ? formatSeconds(result.medianMs) : 'no passing run'
        const passes = imperfect ? `${result.passed}/${result.runs} passed` : ''
        return h(
          { alignItems: 'center', gap: 14, fontSize: 19 },
          h(
            {
              width: 128,
              flexShrink: 0,
              color: tool.highlight ? INK : INK_2,
              fontWeight: tool.highlight ? 600 : 400,
            },
            shortName(tool),
          ),
          h(
            { width: 190, height: 16, borderRadius: 4, backgroundColor: TRACK, flexShrink: 0 },
            h({ width: `${widthPct}%`, height: 16, borderRadius: 4, backgroundColor: fill }),
          ),
          h(
            {
              gap: 8,
              alignItems: 'baseline',
              color: low || !measuredTime ? INK_3 : INK,
              fontWeight: tool.highlight ? 600 : 500,
              whiteSpace: 'nowrap',
            },
            h({}, value),
            ...(passes ? [h({ fontSize: 15, fontWeight: 600, color: WARN }, passes)] : []),
          ),
        )
      }),
    )
  })
  return h(
    {
      // Satori sizes the content box: the padding comes off the canvas size.
      width: WIDTH - 2 * PAD_X,
      height: HEIGHT - 2 * PAD_Y,
      flexDirection: 'column',
      padding: `${PAD_Y}px ${PAD_X}px`,
      backgroundColor: BG,
      fontFamily: 'Inter',
      color: INK,
    },
    h({ fontSize: 26, fontWeight: 600, color: ACCENT }, 'Tapsmith'),
    h(
      { marginTop: 28, fontSize: 52, fontWeight: 600, letterSpacing: -1.5, lineHeight: 1.1 },
      'Mobile E2E testing benchmarks',
    ),
    h(
      { marginTop: 12, fontSize: 24, color: INK_2 },
      'Shop journey, about 40 steps: median time of each tool’s own command. Shorter is better.',
    ),
    h({ marginTop: 36, gap: 48 }, ...columns),
    h({ flexGrow: 1 }),
    h(
      { justifyContent: 'space-between', fontSize: 19, color: INK_3 },
      h({}, 'Run by the Tapsmith team · startup included · tapsmith.dev/benchmarks'),
      h({}, measured ? `Measured ${dayRangeLabel(measured.from, measured.to)}` : ''),
    ),
  )
}

export const GET: APIRoute = async () => {
  const dataFile = resolve(process.cwd(), 'src', 'data', 'benchmarks.json')
  const fallback = resolve(process.cwd(), 'public', 'og-image.jpg')
  // No results yet: the site's own card, so the meta tag never points at nothing.
  if (!existsSync(dataFile)) {
    const png = await sharp(fallback).png().toBuffer()
    return new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png' } })
  }
  const summary = JSON.parse(readFileSync(dataFile, 'utf8')) as Summary
  const svg = await satori(card(summary) as never, {
    width: WIDTH,
    height: HEIGHT,
    fonts: [font(400), font(500), font(600)],
  })
  const png = await sharp(Buffer.from(svg)).png().toBuffer()
  return new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png' } })
}
