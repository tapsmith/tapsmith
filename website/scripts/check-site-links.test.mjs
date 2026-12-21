import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { brokenSiteLinks } from './check-site-links.mjs'

describe('brokenSiteLinks', () => {
  const dist = mkdtempSync(join(tmpdir(), 'site-links-'))
  after(() => rmSync(dist, { recursive: true, force: true }))
  const page = (path, body) => {
    const file = join(dist, path, 'index.html')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `<html><body>${body}</body></html>`)
  }

  page(
    'compare/tapsmith-vs-maestro',
    [
      '<h2 id="speed">Speed</h2>',
      '<a href="/guides/locators/">ok docs page</a>',
      '<a href="/guides/locators/#roles">ok docs anchor</a>',
      '<a href="/logo.png">ok file</a>',
      '<a href="/guides/renamed/">missing docs page</a>',
      '<a href="/guides/locators/#gone">missing docs anchor</a>',
      '<a href="/missing.png">missing file</a>',
    ].join(''),
  )
  writeFileSync(join(dist, 'logo.png'), '')
  page('benchmarks', '<p>results</p>')
  page(
    'guides/locators',
    [
      '<a href="/compare/tapsmith-vs-maestro/">ok</a>',
      '<a href="/compare/tapsmith-vs-maestro/#speed">ok anchor</a>',
      '<a href="https://tapsmith.dev/benchmarks/">ok absolute</a>',
      '<a href="../../compare/tapsmith-vs-maestro/">ok relative</a>',
      '<a href="/compare/tapsmith-vs-detox/">missing page</a>',
      '<a href="/compare/tapsmith-vs-maestro/#nope">missing anchor</a>',
      '<a href="https://example.com/compare/x/">external</a>',
      '<a href="/guides/network/">a docs page link from a docs page, left to the validator</a>',
      '<h2 id="roles">Roles</h2>',
    ].join(''),
  )

  it('reports only the links that name no page, file or anchor', () => {
    assert.deepEqual(brokenSiteLinks(dist).sort(), [
      '/compare/tapsmith-vs-maestro/: /guides/locators/#gone: no #gone on /guides/locators/',
      '/compare/tapsmith-vs-maestro/: /guides/renamed/: no page at /guides/renamed/',
      '/compare/tapsmith-vs-maestro/: /missing.png: no file at /missing.png',
      '/guides/locators/: /compare/tapsmith-vs-detox/: no page at /compare/tapsmith-vs-detox/',
      '/guides/locators/: /compare/tapsmith-vs-maestro/#nope: no #nope on /compare/tapsmith-vs-maestro/',
    ])
  })
})
