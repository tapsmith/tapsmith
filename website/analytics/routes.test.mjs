import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

// Every request the function matches counts against the daily Pages Functions allowance,
// and the middleware only logs HTML pages. Static files must be excluded, or a busy day
// spends the allowance on images and stops page views being logged until midnight UTC.

const routes = JSON.parse(readFileSync(new URL('../public/_routes.json', import.meta.url)))

// `*` matches any characters, slashes included (Cloudflare's _routes.json rule syntax).
function matches(rule, path) {
  const pattern = rule.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
  return new RegExp(`^${pattern.join('.*')}$`).test(path)
}

function runsFunction(path) {
  return (
    routes.include.some((rule) => matches(rule, path)) &&
    !routes.exclude.some((rule) => matches(rule, path))
  )
}

describe('_routes.json', () => {
  it('skips the function for every static file in public/', () => {
    // Files only, folders included: the benchmarks sync writes videos under public/benchmarks/.
    const files = readdirSync(new URL('../public/', import.meta.url), {
      recursive: true,
      withFileTypes: true,
    })
      .filter(
        (entry) => entry.isFile() && entry.name !== '_routes.json' && entry.name !== '_headers',
      )
      .map((entry) =>
        relative(
          fileURLToPath(new URL('../public/', import.meta.url)),
          join(entry.parentPath, entry.name),
        ),
      )
    assert.ok(files.length > 0)
    for (const name of files) assert.equal(runsFunction(`/${name}`), false, name)
  })

  it('skips the function for generated sitemaps, llms.txt, images and hashed assets', () => {
    for (const path of [
      '/sitemap-index.xml',
      '/sitemap-0.xml',
      '/llms.txt',
      '/llms-full.txt',
      '/_astro/index.abc123.css',
      '/benchmarks/og.png',
      '/pagefind/pagefind.js',
    ]) {
      assert.equal(runsFunction(path), false, path)
    }
  })

  it('marks the production pages.dev host noindex for files the redirect cannot reach', () => {
    const headers = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8')
    assert.match(headers, /^https:\/\/tapsmith\.pages\.dev\/\*\n\s+X-Robots-Tag: noindex$/m)
    // A host-less rule would noindex tapsmith.dev itself.
    assert.doesNotMatch(headers, /^\/[^\n]*$/m)
  })

  it('runs the function for HTML pages', () => {
    for (const path of ['/', '/getting-started/', '/guides/locators/', '/404.html']) {
      assert.equal(runsFunction(path), true, path)
    }
  })

  it('stays within Cloudflare limits: at most 100 rules of at most 100 characters', () => {
    const rules = [...routes.include, ...routes.exclude]
    assert.ok(rules.length <= 100)
    for (const rule of rules) assert.ok(rule.length <= 100, rule)
  })
})
