// schema.org JSON-LD for the pages that do not get it from a template of their own: the
// homepage (src/pages/index.astro) and the docs pages (src/starlightRouteData.ts). The
// benchmarks page builds its own TechArticle.

const SITE = 'https://tapsmith.dev'

/**
 * Serialised for an inline `<script type="application/ld+json">`: `<` is escaped so no
 * string in the data (a page title) can close the script element.
 * @param {unknown} data
 */
export function jsonLdScript(data) {
  return JSON.stringify(data).replace(/</g, '\\u003c')
}

/** Organization, WebSite and SoftwareApplication for the homepage, as one graph. */
export function homepageGraph() {
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Organization',
        '@id': `${SITE}/#organization`,
        name: 'Tapsmith',
        url: `${SITE}/`,
        logo: `${SITE}/logo.png`,
        sameAs: ['https://github.com/tapsmith/tapsmith', 'https://www.npmjs.com/package/tapsmith'],
      },
      {
        '@type': 'WebSite',
        '@id': `${SITE}/#website`,
        name: 'Tapsmith',
        url: `${SITE}/`,
        publisher: { '@id': `${SITE}/#organization` },
      },
      {
        '@type': 'SoftwareApplication',
        '@id': `${SITE}/#software`,
        name: 'Tapsmith',
        description:
          'Tapsmith is a mobile app testing framework for iOS and Android with a Playwright-style TypeScript API: locators, auto-waiting, assertions, network mocking, a trace viewer, UI mode and an MCP server for coding agents.',
        url: `${SITE}/`,
        applicationCategory: 'DeveloperApplication',
        // The platforms it covers: it drives iOS and Android devices from macOS or Linux hosts.
        operatingSystem: 'iOS, Android, macOS, Linux',
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
        publisher: { '@id': `${SITE}/#organization` },
        sameAs: ['https://github.com/tapsmith/tapsmith', 'https://www.npmjs.com/package/tapsmith'],
      },
    ],
  }
}

/**
 * @typedef {{ type: 'link', label: string, href: string, isCurrent: boolean }} SidebarLink
 * @typedef {{ type: 'group', label: string, entries: SidebarEntry[] }} SidebarGroup
 * @typedef {SidebarLink | SidebarGroup} SidebarEntry
 */

/** @param {SidebarEntry[]} entries @returns {SidebarLink | undefined} */
function firstLink(entries) {
  for (const entry of entries) {
    if (entry.type === 'link') return entry
    const nested = firstLink(entry.entries)
    if (nested) return nested
  }
  return undefined
}

/**
 * The sidebar labels leading to the current page: its groups, then the page itself.
 * @param {SidebarEntry[]} entries
 * @returns {{ label: string, href: string }[] | undefined} undefined when the page is not in
 *   the sidebar
 */
function trail(entries) {
  for (const entry of entries) {
    if (entry.type === 'link') {
      if (entry.isCurrent) return [{ label: entry.label, href: entry.href }]
      continue
    }
    const inner = trail(entry.entries)
    if (inner) {
      // A group has no page of its own; it links to the first page inside it. On that page
      // itself the crumb would point at the page it is the parent of, so it is left out.
      const first = firstLink(entry.entries)
      const here = inner[inner.length - 1]
      if (!first || first.href === here.href) return inner
      return [{ label: entry.label, href: first.href }, ...inner]
    }
  }
  return undefined
}

/**
 * BreadcrumbList for a docs page: Home, then the sidebar group(s) holding the page, then the
 * page. Names are sidebar labels (short), not the page's SEO title. Undefined for a page that
 * is not in the sidebar (the 404 page).
 * @param {SidebarEntry[]} sidebar
 */
export function breadcrumbList(sidebar) {
  const path = trail(sidebar)
  if (!path) return undefined
  const crumbs = [{ label: 'Home', href: '/' }, ...path]
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: crumbs.map((crumb, i) => {
      const last = i === crumbs.length - 1
      return {
        '@type': 'ListItem',
        position: i + 1,
        name: crumb.label,
        // Google requires an item URL on every crumb but the last.
        ...(last ? {} : { item: new URL(crumb.href, SITE).href }),
      }
    }),
  }
}
