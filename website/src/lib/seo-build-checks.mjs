// What the built site must carry for search engines. The unit tests cover the pieces; this
// covers the wiring (Starlight's route middleware, the sitemap integration, the page heads),
// which a Starlight or Astro upgrade could break while the build stays green.
// Run by scripts/check-seo-build.mjs after `astro build`.

const CANONICAL = /<link\b[^>]*\brel=["']?canonical["']?[^>]*>/g
const LD_JSON = /<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g

/** @param {string} html @returns {string[]} the hrefs of every canonical link */
function canonicals(html) {
  return [...html.matchAll(CANONICAL)].map((tag) => /href="([^"]*)"/.exec(tag[0])?.[1] ?? '')
}

/** @param {string} html @returns {any[]} every JSON-LD block, parsed (flattening @graph) */
function structuredData(html) {
  return [...html.matchAll(LD_JSON)].flatMap((block) => {
    const data = JSON.parse(block[1])
    return (Array.isArray(data) ? data : [data]).flatMap((node) => node['@graph'] ?? [node])
  })
}

/**
 * @param {{ home: string, notFound: string, docsPage: string, comparePage: string,
 *   sitemap: string, robots: string, fullHistory: boolean }} built the built files' text; `fullHistory` says whether the build
 *   could date pages (a shallow clone gets no <lastmod>, by design)
 * @returns {string[]} what is wrong, empty when all is well
 */
export function seoProblems({
  home,
  notFound,
  docsPage,
  comparePage,
  sitemap,
  robots,
  fullHistory,
}) {
  const problems = []

  const homeCanonicals = canonicals(home)
  if (homeCanonicals.length !== 1 || homeCanonicals[0] !== 'https://tapsmith.dev/') {
    problems.push(
      `the homepage needs exactly one canonical, https://tapsmith.dev/ (found: ${JSON.stringify(homeCanonicals)})`,
    )
  }
  const types = structuredData(home).map((node) => node['@type'])
  for (const type of ['Organization', 'WebSite', 'SoftwareApplication']) {
    if (!types.includes(type)) problems.push(`the homepage has no ${type} JSON-LD`)
  }

  if (canonicals(notFound).length > 0) {
    problems.push('the 404 page must not carry a canonical (Starlight would point it at /404/)')
  }

  if (!structuredData(docsPage).some((node) => node['@type'] === 'BreadcrumbList')) {
    problems.push('a docs page has no BreadcrumbList JSON-LD')
  }

  // The /compare/ pages are custom StarlightPage routes: their own TechArticle, plus the
  // BreadcrumbList the route middleware gives every page in the sidebar.
  const compareTypes = structuredData(comparePage).map((node) => node['@type'])
  for (const type of ['TechArticle', 'BreadcrumbList']) {
    if (!compareTypes.includes(type)) problems.push(`a compare page has no ${type} JSON-LD`)
  }
  if (canonicals(comparePage).length !== 1) {
    problems.push('a compare page needs exactly one canonical')
  }

  if (!/^Sitemap: https:\/\/tapsmith\.dev\/sitemap-index\.xml$/m.test(robots)) {
    problems.push('robots.txt has no Sitemap line for sitemap-index.xml')
  }

  const lastmods = [...sitemap.matchAll(/<lastmod>([^<]*)<\/lastmod>/g)].map((m) => m[1])
  if (lastmods.some((date) => Number.isNaN(Date.parse(date)))) {
    problems.push('the sitemap has a <lastmod> that is not a date')
  }
  if (fullHistory) {
    // The homepage is dated from its own file, a docs page from the doc it is synced from, a
    // compare page from its prose and the comparison data.
    for (const path of ['/', '/getting-started/', '/compare/tapsmith-vs-maestro/']) {
      if (!sitemap.includes(`<loc>https://tapsmith.dev${path}</loc><lastmod>`)) {
        problems.push(
          `the sitemap has no <lastmod> for ${path} although git history is complete (is the sitemap integration wired in, does the checkout fetch full history, does the page's source file still exist?)`,
        )
      }
    }
  }
  return problems
}
