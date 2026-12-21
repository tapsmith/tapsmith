// <lastmod> for the sitemap: when each page's content last changed, taken from git (the
// changelog, which is built from GitHub Releases, from the release dates it lists).
//
// A date is only ever reported when git can vouch for it. In a shallow clone (the default
// `actions/checkout`) every file's "last commit" is the one commit that was fetched, so
// every page would claim the same, wrong date; there, and anywhere git cannot answer, a page
// gets no <lastmod> at all (the sitemap protocol makes it optional) rather than a wrong one.
// The workflows that build the site fetch full history for this reason.

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..')

/**
 * @param {string[]} args
 * @param {string} cwd
 * @returns {string | undefined} trimmed stdout, or undefined when git fails or is missing
 */
function git(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return undefined
  }
}

/** @param {string | undefined} iso @returns {string | undefined} normalised UTC ISO date */
function toIso(iso) {
  if (!iso) return undefined
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

/**
 * Whether git's history here is complete enough to date a file.
 * @param {string} repoRoot
 */
export function hasFullHistory(repoRoot = REPO_ROOT) {
  return git(['rev-parse', '--is-shallow-repository'], repoRoot) === 'false'
}

/**
 * The date of the newest commit touching any of `paths` (relative to `repoRoot`), as a UTC
 * ISO string, or undefined when there is no trustworthy answer (shallow clone, no git, no
 * commit touches them).
 * @param {string[]} paths
 * @param {string} [repoRoot]
 */
export function lastCommitDate(paths, repoRoot = REPO_ROOT) {
  const existing = paths.filter((p) => existsSync(join(repoRoot, p)))
  if (existing.length === 0 || !hasFullHistory(repoRoot)) return undefined
  return toIso(git(['log', '-1', '--format=%cI', '--', ...existing], repoRoot))
}

/**
 * The date of the newest release the changelog page shows. The page is generated at build
 * time from the published GitHub Releases (scripts/sync-releases.mjs), each headed
 * `_Released December 21, 2026_`, so its newest such date is when its content last changed,
 * and the placeholder page, which lists none, has no date. Not from git: a tag exists before
 * its release is published, and the page says the release date.
 * @param {string} [repoRoot]
 */
export function changelogDate(repoRoot = REPO_ROOT) {
  let page
  try {
    page = readFileSync(
      join(repoRoot, 'website', 'src', 'content', 'docs', 'changelog.md'),
      'utf-8',
    )
  } catch {
    return undefined
  }
  const times = [...page.matchAll(/^_Released ([A-Z][a-z]+ \d{1,2}, \d{4})(?: · pre-release)?_$/gm)]
    // Dates are rendered in UTC; Date.parse reads this form in local time, so pin it.
    .map((m) => Date.parse(`${m[1]} UTC`))
    .filter((time) => !Number.isNaN(time))
  return times.length > 0 ? new Date(Math.max(...times)).toISOString() : undefined
}

/**
 * Source files (relative to the repo root) whose changes change the page at `pathname`, or
 * undefined for a page this does not know how to date. The docs pages are synced from docs/
 * by scripts/sync-docs.mjs, which names each page after its source file (`/guides/locators/`
 * comes from docs/locators.md, a test holds it to that). The pages under /reference/api/ are
 * slices of one file, so they have no source of their own and no date.
 * @param {string} pathname e.g. `/guides/locators/`
 * @param {(path: string) => boolean} [exists]
 * @returns {string[] | undefined}
 */
export function sourcesFor(pathname, exists = (p) => existsSync(join(REPO_ROOT, p))) {
  // The homepage's comparison table reads its data from src/lib/comparison.ts.
  if (pathname === '/') return ['website/src/pages/index.astro', 'website/src/lib/comparison.ts']
  const compared = /^\/compare\/tapsmith-vs-([a-z]+)\/$/.exec(pathname)
  if (compared) {
    return [
      `website/src/compare/${compared[1]}.mdx`,
      'website/src/lib/comparison.ts',
      'website/src/components/ComparisonTable.astro',
      'website/src/components/ComparePage.astro',
    ]
  }
  if (pathname === '/benchmarks/') {
    return [
      'website/src/pages/benchmarks.astro',
      'website/src/lib/benchmarks.ts',
      'website/src/components/BenchmarkNotes.astro',
      'benchmarks/results',
    ]
  }
  // One source file, split into eleven pages: a commit to any section would re-date them all.
  if (pathname.startsWith('/reference/api/')) return undefined
  const slug = pathname
    .replace(/^\/|\/$/g, '')
    .split('/')
    .pop()
  if (!slug) return undefined
  const source = `docs/${slug}.md`
  return exists(source) ? [source] : undefined
}

/**
 * The <lastmod> for the page at `url`, or undefined.
 * @param {string} url absolute page URL, as the sitemap integration passes it
 * @param {string} [repoRoot]
 */
export function lastmodFor(url, repoRoot = REPO_ROOT) {
  const { pathname } = new URL(url)
  if (pathname === '/changelog/') return changelogDate(repoRoot)
  const sources = sourcesFor(pathname, (p) => existsSync(join(repoRoot, p)))
  return sources && lastCommitDate(sources, repoRoot)
}

/**
 * `serialize` for `@astrojs/sitemap`: adds <lastmod> where there is one.
 * @param {string} [repoRoot]
 */
export function withLastmod(repoRoot = REPO_ROOT) {
  /** @param {{ url: string, lastmod?: string }} item */
  return (item) => {
    const lastmod = lastmodFor(item.url, repoRoot)
    return lastmod ? { ...item, lastmod } : item
  }
}
