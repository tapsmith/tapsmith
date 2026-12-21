#!/usr/bin/env node

// Checks the links starlight-links-validator can't see. It knows only the docs pages, so
// astro.config.mjs excludes the custom pages (the compare pages and the benchmarks) from it, and
// it never reads the links on the custom pages or the homepage. Each such link (to a custom page
// from anywhere, or to anywhere on the site from a custom page or the homepage) must name a page
// or file the build wrote, and an anchor on a page must name an id there. Runs after `astro build`.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Paths the links validator leaves out (keep in step with astro.config.mjs). */
export const CUSTOM_PAGES = [/^\/compare\//, /^\/benchmarks\/$/]

function htmlFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return htmlFiles(path)
    return entry.name.endsWith('.html') ? [path] : []
  })
}

/** Pages the links validator doesn't read the links on. */
const UNVALIDATED_PAGES = [/^\/$/, ...CUSTOM_PAGES]

/** A site path names a file (`/og.png`) rather than a page (`/guides/`). */
const isFilePath = (path) => /\.[a-z0-9]+$/i.test(path)

/** The page a site path is served from, or undefined when the build has none. */
function pageFile(dist, path) {
  const file = join(dist, decodeURIComponent(path), 'index.html')
  return existsSync(file) ? file : undefined
}

/** Every id="…" on a page. */
function idsOf(html) {
  return new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]))
}

/**
 * The broken links the links validator can't see in a built site: `<page>: <href>: <why>` for
 * each one.
 */
export function brokenSiteLinks(dist) {
  const broken = []
  const idCache = new Map()
  for (const file of htmlFiles(dist)) {
    const html = readFileSync(file, 'utf8')
    const page = `/${relative(dist, file)}`.replace(/index\.html$/, '')
    const checkAll = UNVALIDATED_PAGES.some((re) => re.test(page))
    for (const [, href] of html.matchAll(/\shref="([^"]*)"/g)) {
      const url = new URL(href, `https://tapsmith.dev${page}`)
      if (url.origin !== 'https://tapsmith.dev') continue
      const path = url.pathname
      if (!checkAll && !CUSTOM_PAGES.some((re) => re.test(path))) continue
      if (isFilePath(path)) {
        if (!existsSync(join(dist, decodeURIComponent(path))))
          broken.push(`${page}: ${href}: no file at ${path}`)
        continue
      }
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dist = resolve(import.meta.dirname, '..', 'dist')
  const broken = brokenSiteLinks(dist)
  if (broken.length > 0) {
    console.error(`check-site-links: ${broken.length} broken links:`)
    for (const line of broken) console.error(`  ${line}`)
    process.exit(1)
  }
  console.log(
    'check-site-links: links on and to the homepage, compare and benchmarks pages resolve',
  )
}
