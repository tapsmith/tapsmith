#!/usr/bin/env node

// Checks the built site's links to its custom pages (the compare pages and the benchmarks),
// which starlight-links-validator can't see: it knows only the docs pages, so astro.config.mjs
// excludes these paths from it. Every link to one of them, from any page, must name a page the
// build wrote, and an anchor on it must name an id on that page. Runs after `astro build`.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

/** Paths the links validator leaves out (keep in step with astro.config.mjs). */
export const CUSTOM_PAGES = [/^\/compare\//, /^\/benchmarks\/$/]

function htmlFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return htmlFiles(path)
    return entry.name.endsWith('.html') ? [path] : []
  })
}

/** The page a site path is served from, or undefined when the build has none. */
function pageFile(dist, path) {
  const file = join(dist, path, 'index.html')
  return existsSync(file) ? file : undefined
}

/** Every id="…" on a page. */
function idsOf(html) {
  return new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]))
}

/**
 * The broken links to custom pages in a built site: `<page>: <href>: <why>` for each one.
 */
export function brokenCustomPageLinks(dist) {
  const broken = []
  const idCache = new Map()
  for (const file of htmlFiles(dist)) {
    const html = readFileSync(file, 'utf8')
    const page = `/${relative(dist, file)}`.replace(/index\.html$/, '')
    for (const [, href] of html.matchAll(/\shref="([^"]*)"/g)) {
      const url = new URL(href, `https://tapsmith.dev${page}`)
      if (url.origin !== 'https://tapsmith.dev') continue
      const path = url.pathname
      if (!CUSTOM_PAGES.some((re) => re.test(path))) continue
      const target = pageFile(dist, path)
      if (!target) {
        broken.push(`${page}: ${href}: no page at ${path}`)
        continue
      }
      const anchor = decodeURIComponent(url.hash.slice(1))
      if (!anchor) continue
      if (!idCache.has(target)) idCache.set(target, idsOf(readFileSync(target, 'utf8')))
      if (!idCache.get(target).has(anchor))
        broken.push(`${page}: ${href}: no #${anchor} on ${path}`)
    }
  }
  return broken
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dist = resolve(import.meta.dirname, '..', 'dist')
  const broken = brokenCustomPageLinks(dist)
  if (broken.length > 0) {
    console.error(`check-site-links: ${broken.length} broken links to custom pages:`)
    for (const line of broken) console.error(`  ${line}`)
    process.exit(1)
  }
  console.log('check-site-links: links to the compare and benchmarks pages resolve')
}
