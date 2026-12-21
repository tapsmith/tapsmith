// Guards the search-facing text of every docs page: a unique <title> of a
// useful length and a meta description in the range search engines show.
// Runs the real doc sync, so it checks what the site is built from.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, it, before } from 'node:test'

const WEBSITE = resolve(import.meta.dirname, '..')
const DOCS_OUT = join(WEBSITE, 'src', 'content', 'docs')

const TITLE_MIN = 30
const TITLE_MAX = 65 // about what a result shows before truncating, suffix included
const DESC_MIN = 100
const DESC_MAX = 160

function pagesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return pagesUnder(path)
    return /\.mdx?$/.test(entry.name) ? [path] : []
  })
}

function readPage(path) {
  const text = readFileSync(path, 'utf-8')
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? ''
  const quoted = (re) => {
    const raw = re.exec(frontmatter)?.[1]
    return raw === undefined ? undefined : raw.replace(/\\"/g, '"')
  }
  return {
    page: relative(DOCS_OUT, path),
    description: quoted(/^description: "(.*)"$/m),
    // The <title> a page asks Starlight to render in place of its default
    title: quoted(/^head:\n {2}- tag: title\n {4}content: "(.*)"$/m),
  }
}

describe('docs page titles and descriptions', () => {
  let pages = []

  before(() => {
    execFileSync(process.execPath, [join(WEBSITE, 'scripts', 'sync-docs.mjs')], { stdio: 'pipe' })
    pages = pagesUnder(DOCS_OUT).map(readPage)
  })

  it('syncs the docs pages', () => {
    assert.ok(pages.length > 30, `expected the full docs set, found ${pages.length} pages`)
  })

  it('gives every page its own search title (seoTitle in sync-docs.mjs)', () => {
    const missing = pages.filter((p) => p.title === undefined).map((p) => p.page)
    assert.deepEqual(missing, [])
  })

  it('never reuses a title', () => {
    const owners = new Map()
    for (const { page, title } of pages) {
      if (title !== undefined) owners.set(title, [...(owners.get(title) ?? []), page])
    }
    const clashes = [...owners].filter(([, list]) => list.length > 1)
    assert.deepEqual(clashes, [])
  })

  it(`keeps titles between ${TITLE_MIN} and ${TITLE_MAX} characters`, () => {
    const bad = pages
      .filter(
        (p) => p.title !== undefined && (p.title.length < TITLE_MIN || p.title.length > TITLE_MAX),
      )
      .map((p) => `${p.page}: ${p.title.length} chars: ${p.title}`)
    assert.deepEqual(bad, [])
  })

  it(`keeps descriptions between ${DESC_MIN} and ${DESC_MAX} characters`, () => {
    const bad = pages
      .filter(
        (p) =>
          p.description === undefined ||
          p.description.length < DESC_MIN ||
          p.description.length > DESC_MAX,
      )
      .map((p) => `${p.page}: ${p.description?.length ?? 'no'} chars`)
    assert.deepEqual(bad, [])
  })
})
