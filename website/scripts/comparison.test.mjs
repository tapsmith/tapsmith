// Guards the comparison data the homepage table and the /compare/ pages share
// (src/lib/comparison.ts): every compared tool has a mark, a note and a source on every row,
// the homepage keeps its e2e column, and the pages' search text stays in range.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  COMPARE_PAGES,
  COMPARISON_ROWS,
  E2E_VERIFIED,
  TOOLS,
  homepageColumns,
  homepageRows,
  homepageVerified,
  monthLabel,
  oldestMonth,
} from '../src/lib/comparison.ts'

const TOOL_IDS = Object.keys(TOOLS)

describe('comparison data', () => {
  it('gives every compared tool a mark, a note and an https source on every row', () => {
    const missing = COMPARISON_ROWS.flatMap((row) =>
      TOOL_IDS.flatMap((tool) => {
        const note = row.notes[tool]
        const ok =
          ['Y', 'P', 'N'].includes(row.marks[tool]) &&
          note?.text.length > 0 &&
          note.sources.length > 0 &&
          note.sources.every((source) => source.startsWith('https://'))
        return ok ? [] : [`${row.feature}: ${tool}`]
      }),
    )
    assert.deepEqual(missing, [])
  })

  it('links every Tapsmith note to a page on the site', () => {
    const bad = COMPARISON_ROWS.filter((row) => !row.tapsmithNote.href.startsWith('/'))
    assert.deepEqual(
      bad.map((r) => r.feature),
      [],
    )
  })

  it('never repeats a feature', () => {
    const features = COMPARISON_ROWS.map((r) => r.feature)
    assert.equal(new Set(features).size, features.length)
  })

  it('keeps the homepage table shape: Tapsmith, then Appium, Maestro, Detox and e2e', () => {
    assert.deepEqual(homepageColumns, ['Appium', 'Maestro', 'Detox', 'e2e'])
    for (const row of homepageRows) assert.equal(row.length, 2 + homepageColumns.length)
  })

  it('dates each tool with a real day, none in the future', () => {
    for (const tool of Object.values(TOOLS)) {
      assert.match(tool.verified, /^\d{4}-\d{2}-\d{2}$/)
      const day = new Date(`${tool.verified}T00:00:00Z`)
      assert.ok(!Number.isNaN(day.getTime()), tool.id)
      assert.ok(day.getTime() <= Date.now(), `${tool.id} verified in the future`)
      assert.ok(tool.version.length > 0 && tool.versionSource.startsWith('https://'), tool.id)
    }
  })

  it('shows the oldest column date on the homepage, e2e included', () => {
    assert.equal(monthLabel('2026-12-21'), 'Dec 2026')
    // e2e older than every compared tool, and newer than one of them.
    assert.equal(oldestMonth(['2026-12-21', '2026-12-01', '2026-11-30']), 'Nov 2026')
    assert.equal(oldestMonth(['2026-11-30', '2026-10-02', '2026-12-21']), 'Oct 2026')
    assert.equal(
      homepageVerified,
      oldestMonth([...Object.values(TOOLS).map((t) => t.verified), E2E_VERIFIED]),
    )
  })
})

describe('compare page titles and descriptions', () => {
  // The ranges docs-seo.test.mjs sets for the docs pages.
  const pages = Object.entries(COMPARE_PAGES)

  it('has a page for every compared tool', () => {
    assert.deepEqual(Object.keys(COMPARE_PAGES).sort(), [...TOOL_IDS].sort())
  })

  it('keeps titles between 30 and 65 characters, suffix included, and unique', () => {
    const titles = pages.map(([, p]) => `${p.seoTitle} | Tapsmith`)
    for (const title of titles) assert.ok(title.length >= 30 && title.length <= 65, title)
    assert.equal(new Set(titles).size, titles.length)
  })

  it('keeps descriptions between 100 and 160 characters', () => {
    for (const [tool, p] of pages) {
      assert.ok(p.description.length >= 100 && p.description.length <= 160, tool)
    }
  })
})
