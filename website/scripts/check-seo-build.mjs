#!/usr/bin/env node

// Checks the built site (dist/) for what search engines need from it; see
// src/lib/seo-build-checks.mjs. Run after `npm run build` (the website CI job does).

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { hasFullHistory } from '../src/lib/lastmod.mjs'
import { seoProblems } from '../src/lib/seo-build-checks.mjs'

const dist = resolve(import.meta.dirname, '..', 'dist')
const read = (path) => {
  try {
    return readFileSync(join(dist, path), 'utf-8')
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
    console.error(`SEO check failed: ${path} is missing from dist/ (run \`npm run build\` first)`)
    process.exit(1)
  }
}

const problems = seoProblems({
  home: read('index.html'),
  notFound: read('404.html'),
  docsPage: read('guides/locators/index.html'),
  comparePage: read('compare/tapsmith-vs-maestro/index.html'),
  sitemap: read('sitemap-0.xml'),
  robots: read('robots.txt'),
  fullHistory: hasFullHistory(),
})

if (problems.length > 0) {
  console.error(`SEO check failed:\n${problems.map((p) => `  - ${p}`).join('\n')}`)
  process.exit(1)
}
console.log('SEO check passed')
