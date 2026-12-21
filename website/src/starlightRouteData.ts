// Starlight route middleware (https://starlight.astro.build/guides/route-data/): adjusts the
// <head> Starlight renders for every docs page, from its route data.
import { defineRouteMiddleware } from '@astrojs/starlight/route-data'
import { breadcrumbList, jsonLdScript } from './lib/structured-data.mjs'

// The heading and the wrapper Starlight puts around it (anchor link, spacing) each take the
// size of the level below
const API_HEADING_SIZES = [2, 3, 4, 5]
  .map(
    (level) =>
      `.sl-markdown-content :is(h${level},.sl-heading-wrapper.level-h${level}):not(:where(.not-content *)){font-size:var(--sl-text-h${level + 1})}`,
  )
  .join('')

export const onRequest = defineRouteMiddleware((context) => {
  const route = context.locals.starlightRoute

  // Starlight canonicalises the 404 page to /404/, which is not a page that exists.
  if (route.id === '404') {
    route.head = route.head.filter((tag) => !(tag.tag === 'link' && tag.attrs?.rel === 'canonical'))
    return
  }

  // API reference pages are sections of docs/api-reference.md, whose headings sync-docs
  // re-levels so the outline goes h1 -> h2 -> h3 (scripts/sync-docs.mjs, rebaseHeadings).
  // Most were a level deeper before: show each a size smaller, as they were, and keep the
  // table of contents to the h2s (the methods), as it was. The TOC's scroll tracking reads
  // maxHeadingLevel, so lowering it (not only dropping the entries) keeps the h2 a reader is
  // in highlighted while they are in one of its h3s.
  if (route.id.startsWith('reference/api/')) {
    route.head.push({ tag: 'style', content: API_HEADING_SIZES })
    if (route.toc) {
      route.toc.maxHeadingLevel = 2
      route.toc.items = route.toc.items.map((item) => ({ ...item, children: [] }))
    }
  }

  const breadcrumbs = breadcrumbList(route.sidebar)
  if (breadcrumbs) {
    route.head.push({
      tag: 'script',
      attrs: { type: 'application/ld+json' },
      content: jsonLdScript(breadcrumbs),
    })
  }
})
