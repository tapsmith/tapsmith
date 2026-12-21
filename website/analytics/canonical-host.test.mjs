import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { canonicalRedirect } from './canonical-host.ts'

const req = (url, method = 'GET') => new Request(url, { method })

describe('canonicalRedirect', () => {
  it('redirects the production pages.dev host to tapsmith.dev, keeping path and query', () => {
    const res = canonicalRedirect(req('https://tapsmith.pages.dev/docs/locators/?a=1&utm_source=x'))
    assert.equal(res?.status, 301)
    assert.equal(
      res?.headers.get('location'),
      'https://tapsmith.dev/docs/locators/?a=1&utm_source=x',
    )
  })

  it('redirects the root', () => {
    const res = canonicalRedirect(req('https://tapsmith.pages.dev/'))
    assert.equal(res?.headers.get('location'), 'https://tapsmith.dev/')
  })

  it('ignores case and a trailing dot in the host', () => {
    for (const host of ['TapSmith.Pages.Dev', 'tapsmith.pages.dev.']) {
      assert.equal(
        canonicalRedirect(req(`https://${host}/x`))?.headers.get('location'),
        'https://tapsmith.dev/x',
      )
    }
  })

  it('uses 301 for HEAD and 308 for other methods', () => {
    assert.equal(canonicalRedirect(req('https://tapsmith.pages.dev/', 'HEAD'))?.status, 301)
    assert.equal(canonicalRedirect(req('https://tapsmith.pages.dev/', 'POST'))?.status, 308)
  })

  it('leaves tapsmith.dev, www, previews, branch aliases and lookalikes alone', () => {
    for (const host of [
      'tapsmith.dev',
      'www.tapsmith.dev',
      'dcc37d57.tapsmith.pages.dev',
      'feat-x.tapsmith.pages.dev',
      'tapsmith.pages.dev.evil.com',
      'nottapsmith.pages.dev',
      'localhost:4321',
    ]) {
      assert.equal(canonicalRedirect(req(`https://${host}/docs/`)), undefined, host)
    }
  })
})
