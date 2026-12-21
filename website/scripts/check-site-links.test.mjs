import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { brokenCustomPageLinks } from './check-site-links.mjs'

describe('brokenCustomPageLinks', () => {
  const dist = mkdtempSync(join(tmpdir(), 'site-links-'))
  after(() => rmSync(dist, { recursive: true, force: true }))
  const page = (path, body) => {
    const file = join(dist, path, 'index.html')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `<html><body>${body}</body></html>`)
  }

  page('compare/tapsmith-vs-maestro', '<h2 id="speed">Speed</h2>')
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
      '<a href="/guides/network/">a docs page, left to the validator</a>',
    ].join(''),
  )

  it('reports only the links that name no page or no anchor', () => {
    assert.deepEqual(brokenCustomPageLinks(dist), [
      '/guides/locators/: /compare/tapsmith-vs-detox/: no page at /compare/tapsmith-vs-detox/',
      '/guides/locators/: /compare/tapsmith-vs-maestro/#nope: no #nope on /compare/tapsmith-vs-maestro/',
    ])
  })
})
